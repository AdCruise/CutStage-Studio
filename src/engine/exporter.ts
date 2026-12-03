import { Muxer, ArrayBufferTarget } from 'mp4-muxer';
import type { EditorProjectState } from '../types/editor';
import { getSourceTimeForTimeline, type TimelineSegment } from '../utils/compositorMath';
import { StudioCompositor, type MediaElementsPool } from './compositor';
import type { FacecamSegmenterEngine } from './segmenter';

export interface ExportOptions {
  width: number;
  height: number;
  fps: number;
  onProgress: (ratio: number) => void;
  signal: AbortSignal;
}

export interface ExportResult {
  blob: Blob;
  url: string;
  extension: 'mp4' | 'webm';
}

function yieldToMainThread(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof MessageChannel !== 'undefined') {
      const ch = new MessageChannel();
      ch.port1.onmessage = () => resolve();
      ch.port2.postMessage(null);
    } else {
      setTimeout(resolve, 0);
    }
  });
}

async function seekVideoPrecise(
  video: HTMLVideoElement,
  targetSec: number,
  toleranceSec = 0.015,
): Promise<void> {
  const clamped = Math.min(Math.max(0, targetSec), Math.max(0, (video.duration || targetSec) - 0.02));
  if (Math.abs(video.currentTime - clamped) <= toleranceSec && video.readyState >= 2) {
    return;
  }
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      video.removeEventListener('seeked', finish);
      resolve();
    };
    const timer = setTimeout(finish, 420);
    video.addEventListener('seeked', finish);
    try {
      video.currentTime = clamped;
    } catch {
      finish();
    }
  });
}

async function loadVideoForExport(url: string): Promise<HTMLVideoElement> {
  const video = document.createElement('video');
  video.src = url;
  video.crossOrigin = 'anonymous';
  video.playsInline = true;
  video.preload = 'auto';
  await new Promise<void>((resolve, reject) => {
    const onReady = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error('Failed to load video for export'));
    };
    const cleanup = () => {
      video.removeEventListener('loadeddata', onReady);
      video.removeEventListener('canplay', onReady);
      video.removeEventListener('error', onError);
    };
    video.addEventListener('loadeddata', onReady);
    video.addEventListener('canplay', onReady);
    video.addEventListener('error', onError);
    video.load();
  });
  await seekVideoPrecise(video, 0, 0.03);
  return video;
}

async function mixExportAudioBuffer(
  state: EditorProjectState,
  durationSec: number,
  sampleRate = 48000,
): Promise<AudioBuffer | null> {
  const sources: { url: string; volume: number; segments: TimelineSegment[] }[] = [];
  if (
    state.screen.kind === 'video' &&
    state.screen.segments.length > 0 &&
    state.screen.mediaUrl &&
    !state.screen.muted &&
    state.screen.volume > 0
  ) {
    sources.push({
      url: state.screen.mediaUrl,
      volume: state.screen.volume,
      segments: state.screen.segments,
    });
  }
  if (
    state.facecam.kind === 'video' &&
    state.facecam.segments.length > 0 &&
    state.facecam.mediaUrl &&
    !state.facecam.muted &&
    state.facecam.volume > 0
  ) {
    sources.push({
      url: state.facecam.mediaUrl,
      volume: state.facecam.volume,
      segments: state.facecam.segments,
    });
  }
  if (sources.length === 0) return null;

  try {
    const totalSamples = Math.max(1, Math.ceil(durationSec * sampleRate));
    const offline = new OfflineAudioContext(2, totalSamples, sampleRate);
    let added = 0;

    await Promise.all(
      sources.map(async (item) => {
        try {
          const res = await fetch(item.url);
          const buf = await res.arrayBuffer();
          const decoded = await offline.decodeAudioData(buf);
          const gain = offline.createGain();
          gain.gain.value = item.volume;
          gain.connect(offline.destination);

          for (const seg of item.segments) {
            const segDur = Math.max(0, Math.min(durationSec, seg.end) - seg.start);
            if (segDur <= 0.02 || seg.sourceStart >= decoded.duration) continue;
            const src = offline.createBufferSource();
            src.buffer = decoded;
            src.connect(gain);
            src.start(seg.start, seg.sourceStart, Math.min(segDur, decoded.duration - seg.sourceStart));
            added++;
          }
        } catch {
          // Video file may have no audio track — continue cleanly
        }
      }),
    );

    if (added === 0) return null;
    return await offline.startRendering();
  } catch {
    return null;
  }
}

async function pickWebCodecsH264Config(
  width: number,
  height: number,
  fps: number,
): Promise<VideoEncoderConfig | null> {
  if (typeof VideoEncoder === 'undefined' || typeof VideoFrame === 'undefined') {
    return null;
  }
  // High-crispness bitrates preserve sharp screen text, chart lines, and face edges
  const bitrate = width * height > 1_200_000 ? 12_000_000 : 7_500_000;
  const profiles: { codec: string; latencyMode: LatencyMode }[] = [
    { codec: 'avc1.640028', latencyMode: 'quality' },
    { codec: 'avc1.4d002a', latencyMode: 'quality' },
    { codec: 'avc1.420028', latencyMode: 'realtime' },
    { codec: 'avc1.42002a', latencyMode: 'realtime' },
    { codec: 'avc1.42001f', latencyMode: 'realtime' },
  ];
  for (const item of profiles) {
    try {
      const support = await VideoEncoder.isConfigSupported({
        codec: item.codec,
        width,
        height,
        bitrate,
        framerate: fps,
        latencyMode: item.latencyMode,
        hardwareAcceleration: 'prefer-hardware',
      });
      if (support.supported && support.config) {
        return support.config;
      }
    } catch {
      // Try next H.264 profile
    }
  }
  return null;
}

async function exportWithWebCodecsMp4(
  state: EditorProjectState,
  exportMedia: MediaElementsPool,
  segmenter: FacecamSegmenterEngine,
  options: ExportOptions,
  videoConfig: VideoEncoderConfig,
  mixedAudioPromise: Promise<AudioBuffer | null>,
): Promise<ExportResult> {
  const { width, height, fps, onProgress, signal } = options;
  const duration = Math.max(1, state.duration);
  const totalFrames = Math.max(1, Math.round(duration * fps));

  const exportCanvas = document.createElement('canvas');
  exportCanvas.width = width;
  exportCanvas.height = height;
  const ctx = exportCanvas.getContext('2d', { alpha: false });
  if (!ctx) throw new Error('Canvas 2D context unavailable');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  const compositor = new StudioCompositor();
  segmenter.resetTemporalHistory();

  const mixedAudio = await mixedAudioPromise;
  let audioConfig: AudioEncoderConfig | null = null;
  if (mixedAudio && typeof AudioEncoder !== 'undefined' && typeof AudioData !== 'undefined') {
    try {
      const sup = await AudioEncoder.isConfigSupported({
        codec: 'mp4a.40.2',
        numberOfChannels: 2,
        sampleRate: 48000,
        bitrate: 160_000,
      });
      if (sup.supported) {
        audioConfig = sup.config ?? {
          codec: 'mp4a.40.2',
          numberOfChannels: 2,
          sampleRate: 48000,
          bitrate: 160_000,
        };
      }
    } catch {
      audioConfig = null;
    }
  }

  const target = new ArrayBufferTarget();
  const muxer = new Muxer({
    target,
    video: {
      codec: 'avc',
      width,
      height,
      frameRate: fps,
    },
    ...(audioConfig
      ? {
          audio: {
            codec: 'aac',
            numberOfChannels: 2,
            sampleRate: 48000,
          },
        }
      : {}),
    fastStart: 'in-memory',
    firstTimestampBehavior: 'offset',
  });

  let encoderError: Error | null = null;
  const videoEncoder = new VideoEncoder({
    output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
    error: (err) => {
      encoderError = err instanceof Error ? err : new Error(String(err));
    },
  });
  videoEncoder.configure(videoConfig);

  let audioEncoder: AudioEncoder | null = null;
  if (audioConfig && mixedAudio) {
    audioEncoder = new AudioEncoder({
      output: (chunk, meta) => muxer.addAudioChunk(chunk, meta),
      error: (err) => {
        encoderError = err instanceof Error ? err : new Error(String(err));
      },
    });
    audioEncoder.configure(audioConfig);
  }

  const frameDurationUs = Math.round(1_000_000 / fps);
  const seekTol = Math.min(0.015, 0.45 / fps);
  let lastYieldMs = performance.now();

  for (let i = 0; i < totalFrames; i++) {
    if (signal.aborted) {
      videoEncoder.close();
      audioEncoder?.close();
      throw new Error('Export cancelled');
    }
    if (encoderError) {
      videoEncoder.close();
      audioEncoder?.close();
      throw encoderError;
    }

    const t = i / fps;
    const seekJobs: Promise<void>[] = [];

    if (exportMedia.screenVideo) {
      const srcT = getSourceTimeForTimeline(state.screen.segments, t);
      if (srcT !== null) seekJobs.push(seekVideoPrecise(exportMedia.screenVideo, srcT, seekTol));
    }
    if (exportMedia.facecamVideo) {
      const fcT = getSourceTimeForTimeline(state.facecam.segments, t);
      if (fcT !== null) seekJobs.push(seekVideoPrecise(exportMedia.facecamVideo, fcT, seekTol));
    }
    if (exportMedia.bgVideo) {
      const bgT = getSourceTimeForTimeline(state.background.segments, t);
      if (bgT !== null) {
        const bgDur = Math.max(0.1, exportMedia.bgVideo.duration || duration);
        seekJobs.push(seekVideoPrecise(exportMedia.bgVideo, bgT % bgDur, seekTol));
      }
    }

    if (seekJobs.length > 0) {
      await Promise.all(seekJobs);
    }

    compositor.renderFrame(ctx, width, height, state, t, exportMedia, segmenter, {
      showSelectionOverlay: false,
      immediateLayout: true,
    });

    const frame = new VideoFrame(exportCanvas, {
      timestamp: i * frameDurationUs,
      duration: frameDurationUs,
    });
    videoEncoder.encode(frame, { keyFrame: i % fps === 0 });
    frame.close();

    onProgress(0.04 + Math.min(0.88, ((i + 1) / totalFrames) * 0.88));

    if (videoEncoder.encodeQueueSize > 10) {
      await new Promise((r) => setTimeout(r, 4));
      lastYieldMs = performance.now();
    } else if (performance.now() - lastYieldMs > 28) {
      await yieldToMainThread();
      lastYieldMs = performance.now();
    }
  }

  // Feed audio buffer chunks if present
  if (audioEncoder && mixedAudio) {
    const ch0 = mixedAudio.getChannelData(0);
    const ch1 = mixedAudio.numberOfChannels > 1 ? mixedAudio.getChannelData(1) : ch0;
    const chunkFrames = 2048;
    for (let offset = 0; offset < mixedAudio.length; offset += chunkFrames) {
      if (signal.aborted) break;
      const count = Math.min(chunkFrames, mixedAudio.length - offset);
      const planar = new Float32Array(count * 2);
      planar.set(ch0.subarray(offset, offset + count), 0);
      planar.set(ch1.subarray(offset, offset + count), count);
      const audioData = new AudioData({
        format: 'f32-planar',
        sampleRate: 48000,
        numberOfFrames: count,
        numberOfChannels: 2,
        timestamp: Math.round((offset / 48000) * 1_000_000),
        data: planar,
      });
      audioEncoder.encode(audioData);
      audioData.close();
    }
    await audioEncoder.flush();
    audioEncoder.close();
  }

  onProgress(0.96);
  await videoEncoder.flush();
  videoEncoder.close();
  muxer.finalize();

  const blob = new Blob([target.buffer], { type: 'video/mp4' });
  const url = URL.createObjectURL(blob);
  onProgress(1);
  return { blob, url, extension: 'mp4' };
}

function pickRecorderMimeType(): { mimeType: string; extension: 'mp4' | 'webm' } {
  const candidates: { mimeType: string; extension: 'mp4' | 'webm' }[] = [
    { mimeType: 'video/webm;codecs=vp9,opus', extension: 'webm' },
    { mimeType: 'video/webm;codecs=vp8,opus', extension: 'webm' },
    { mimeType: 'video/webm;codecs=vp9', extension: 'webm' },
    { mimeType: 'video/webm;codecs=vp8', extension: 'webm' },
    { mimeType: 'video/webm', extension: 'webm' },
  ];
  for (const item of candidates) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(item.mimeType)) {
      return item;
    }
  }
  return { mimeType: '', extension: 'webm' };
}

async function exportWithMediaRecorder(
  state: EditorProjectState,
  exportMedia: MediaElementsPool,
  segmenter: FacecamSegmenterEngine,
  options: ExportOptions,
): Promise<ExportResult> {
  const { width, height, fps, onProgress, signal } = options;
  const duration = Math.max(1, state.duration);

  const exportCanvas = document.createElement('canvas');
  exportCanvas.width = width;
  exportCanvas.height = height;
  const ctx = exportCanvas.getContext('2d', { alpha: false });
  if (!ctx) throw new Error('Canvas 2D context unavailable');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  const compositor = new StudioCompositor();
  segmenter.resetTemporalHistory();

  let audioCtx: AudioContext | null = null;
  const tracks: MediaStreamTrack[] = [];
  const canvasStream = exportCanvas.captureStream(fps);
  canvasStream.getVideoTracks().forEach((t) => tracks.push(t));

  if (exportMedia.screenVideo || exportMedia.facecamVideo) {
    try {
      audioCtx = new AudioContext();
      const dest = audioCtx.createMediaStreamDestination();
      if (exportMedia.screenVideo) {
        const src = audioCtx.createMediaElementSource(exportMedia.screenVideo);
        const gain = audioCtx.createGain();
        gain.gain.value = state.screen.muted ? 0 : state.screen.volume;
        src.connect(gain);
        gain.connect(dest);
      }
      if (exportMedia.facecamVideo) {
        const src = audioCtx.createMediaElementSource(exportMedia.facecamVideo);
        const gain = audioCtx.createGain();
        gain.gain.value = state.facecam.muted ? 0 : state.facecam.volume;
        src.connect(gain);
        gain.connect(dest);
      }
      dest.stream.getAudioTracks().forEach((t) => tracks.push(t));
    } catch {
      // Audio skipped
    }
  }

  const combinedStream = new MediaStream(tracks);
  const { mimeType, extension } = pickRecorderMimeType();
  const recorder = new MediaRecorder(combinedStream, {
    videoBitsPerSecond: width * height > 1_200_000 ? 12_000_000 : 7_500_000,
    ...(mimeType ? { mimeType } : {}),
  });

  const chunks: BlobPart[] = [];
  recorder.ondataavailable = (e) => {
    if (e.data && e.data.size > 0) chunks.push(e.data);
  };

  const cleanup = () => {
    exportMedia.screenVideo?.pause();
    exportMedia.facecamVideo?.pause();
    exportMedia.bgVideo?.pause();
    combinedStream.getTracks().forEach((t) => t.stop());
    if (audioCtx && audioCtx.state !== 'closed') {
      audioCtx.close().catch(() => {});
    }
  };

  await Promise.all([
    exportMedia.screenVideo ? seekVideoPrecise(exportMedia.screenVideo, 0) : Promise.resolve(),
    exportMedia.facecamVideo ? seekVideoPrecise(exportMedia.facecamVideo, 0) : Promise.resolve(),
    exportMedia.bgVideo
      ? (() => {
          exportMedia.bgVideo.loop = true;
          exportMedia.bgVideo.muted = true;
          return seekVideoPrecise(exportMedia.bgVideo, 0);
        })()
      : Promise.resolve(),
  ]);

  compositor.renderFrame(ctx, width, height, state, 0, exportMedia, segmenter, {
    showSelectionOverlay: false,
    immediateLayout: true,
  });

  return new Promise<ExportResult>((resolve, reject) => {
    let rafId = 0;
    let settled = false;
    let stopping = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cancelAnimationFrame(rafId);
      if (recorder.state !== 'inactive') {
        try {
          recorder.stop();
        } catch {
          // ignore
        }
      }
      cleanup();
      reject(err);
    };

    signal.addEventListener('abort', () => fail(new Error('Export cancelled')), { once: true });

    recorder.onstop = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const blob = new Blob(chunks, { type: mimeType || 'video/webm' });
      const url = URL.createObjectURL(blob);
      onProgress(1);
      resolve({ blob, url, extension });
    };

    recorder.onerror = () => fail(new Error('MediaRecorder error during export'));

    recorder.start(200);
    exportMedia.screenVideo?.play().catch(() => {});
    exportMedia.facecamVideo?.play().catch(() => {});
    exportMedia.bgVideo?.play().catch(() => {});

    const startWall = performance.now();

    const step = () => {
      if (signal.aborted || settled || stopping) return;
      const elapsedSec = (performance.now() - startWall) / 1000;
      const clampedTime = Math.min(duration, elapsedSec);

      if (exportMedia.screenVideo) {
        const scrT = getSourceTimeForTimeline(state.screen.segments, clampedTime);
        if (scrT !== null && !exportMedia.screenVideo.seeking && Math.abs(exportMedia.screenVideo.currentTime - scrT) > 0.25) {
          exportMedia.screenVideo.currentTime = Math.min(exportMedia.screenVideo.duration || scrT, scrT);
        }
      }
      if (exportMedia.facecamVideo) {
        const fcT = getSourceTimeForTimeline(state.facecam.segments, clampedTime);
        if (fcT !== null && !exportMedia.facecamVideo.seeking && Math.abs(exportMedia.facecamVideo.currentTime - fcT) > 0.25) {
          exportMedia.facecamVideo.currentTime = Math.min(exportMedia.facecamVideo.duration || fcT, fcT);
        }
      }

      compositor.renderFrame(ctx, width, height, state, clampedTime, exportMedia, segmenter, {
        showSelectionOverlay: false,
        immediateLayout: true,
      });

      onProgress(Math.min(0.99, clampedTime / duration));

      if (elapsedSec >= duration) {
        stopping = true;
        cancelAnimationFrame(rafId);
        if (recorder.state === 'recording') {
          try {
            recorder.requestData();
          } catch {
            // ignore
          }
          setTimeout(() => {
            if (recorder.state === 'recording') {
              recorder.stop();
            }
          }, 120);
        }
        return;
      }

      rafId = requestAnimationFrame(step);
    };

    rafId = requestAnimationFrame(step);
  });
}

export async function exportComposition(
  state: EditorProjectState,
  sharedMedia: MediaElementsPool,
  segmenter: FacecamSegmenterEngine,
  options: ExportOptions,
): Promise<ExportResult> {
  const { width, height, fps, onProgress } = options;
  onProgress(0.01);

  const duration = Math.max(1, state.duration);
  // Prepare all video decoders and mixed audio buffer concurrently
  const [exportScreenVideo, exportFaceVideo, exportBgVideo, h264Config] = await Promise.all([
    state.screen.kind === 'video' && state.screen.mediaUrl
      ? loadVideoForExport(state.screen.mediaUrl)
      : Promise.resolve(null),
    state.facecam.kind === 'video' && state.facecam.mediaUrl
      ? loadVideoForExport(state.facecam.mediaUrl)
      : Promise.resolve(null),
    state.background.kind === 'video' && state.background.mediaUrl
      ? loadVideoForExport(state.background.mediaUrl)
      : Promise.resolve(null),
    pickWebCodecsH264Config(width, height, fps),
  ]);

  const mixedAudioPromise = h264Config
    ? mixExportAudioBuffer(state, duration, 48000)
    : Promise.resolve(null);

  onProgress(0.03);

  const exportMedia: MediaElementsPool = {
    screenVideo: exportScreenVideo,
    screenImage: sharedMedia.screenImage,
    facecamVideo: exportFaceVideo,
    bgVideo: exportBgVideo,
    bgImage: sharedMedia.bgImage,
  };

  try {
    if (h264Config) {
      try {
        return await exportWithWebCodecsMp4(
          state,
          exportMedia,
          segmenter,
          options,
          h264Config,
          mixedAudioPromise,
        );
      } catch (err) {
        if (options.signal.aborted) throw err;
      }
    }
    return await exportWithMediaRecorder(state, exportMedia, segmenter, options);
  } finally {
    if (exportScreenVideo) exportScreenVideo.src = '';
    if (exportFaceVideo) exportFaceVideo.src = '';
    if (exportBgVideo) exportBgVideo.src = '';
  }
}
