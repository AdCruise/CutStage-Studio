import { Muxer, ArrayBufferTarget } from 'mp4-muxer';
import { ALL_FORMATS, BlobSource, Input, VideoSampleSink, type VideoSample } from 'mediabunny';
import type { EditorProjectState } from '../types/editor';
import {
  doesTrackExceedSource,
  getSourceTimeForTimeline,
  resolveLoopedSourceTime,
  type TimelineSegment,
} from '../utils/compositorMath';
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

interface DecodedCanvasFrame {
  getSource: () => CanvasImageSource;
  width: number;
  height: number;
  close: () => void;
}

interface FastVideoTrackReader {
  duration: number;
  nextFrame: (timelineIdx: number) => Promise<DecodedCanvasFrame | null>;
  close: () => Promise<void>;
}

interface FastReadersPool {
  screen: FastVideoTrackReader | null;
  face: FastVideoTrackReader | null;
  bg: FastVideoTrackReader | null;
}

async function openFastVideoTrackReader(
  url: string,
  timestampsByFrame: (number | null)[],
  loopModulo = false,
): Promise<FastVideoTrackReader | null> {
  if (typeof VideoDecoder === 'undefined') return null;

  let input: Input | null = null;
  let iterator: AsyncGenerator<VideoSample | null, void, unknown> | null = null;
  let started = false;

  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    const blob = await res.blob();
    input = new Input({
      formats: ALL_FORMATS,
      source: new BlobSource(blob),
    });

    const videoTrack = await input.getPrimaryVideoTrack();
    if (!videoTrack) {
      input.dispose();
      return null;
    }

    const decodable = await videoTrack.canDecode();
    if (!decodable) {
      input.dispose();
      return null;
    }

    const duration = Math.max(0.05, await videoTrack.computeDuration());
    const maxSampleTime = Math.max(0.005, duration - 0.015);
    const sink = new VideoSampleSink(videoTrack, {
      hardwareAcceleration: 'no-preference',
    });

    const activeTimestamps: number[] = [];
    const activeSet = new Uint8Array(timestampsByFrame.length);
    for (let i = 0; i < timestampsByFrame.length; i++) {
      const raw = timestampsByFrame[i];
      if (raw === null) continue;
      const clamped = loopModulo
        ? resolveLoopedSourceTime(raw, duration).targetSec
        : Math.min(maxSampleTime, Math.max(0, raw));
      activeTimestamps.push(clamped);
      activeSet[i] = 1;
    }

    // Partition into monotonic runs so looped or cut clips still stream via fast samplesAtTimestamps()
    const monotonicRuns: number[][] = [];
    for (let k = 0; k < activeTimestamps.length; k++) {
      const ts = activeTimestamps[k];
      const curRun = monotonicRuns[monotonicRuns.length - 1];
      if (!curRun || ts + 0.0005 < curRun[curRun.length - 1]) {
        monotonicRuns.push([ts]);
      } else {
        curRun.push(ts);
      }
    }

    let runIdx = 0;
    if (monotonicRuns.length > 0) {
      iterator = sink.samplesAtTimestamps(monotonicRuns[0]);
    }

    const scratchCanvas = document.createElement('canvas');
    const scratchCtx = scratchCanvas.getContext('2d');
    const ownedInput = input;

    const wrapSample = (sample: VideoSample | null): DecodedCanvasFrame | null => {
      if (!sample) return null;
      const dw = Math.max(2, sample.displayWidth || sample.squarePixelWidth || 2);
      const dh = Math.max(2, sample.displayHeight || sample.squarePixelHeight || 2);
      const needsTransform =
        sample.rotation !== 0 ||
        sample.flip ||
        sample.pixelAspectRatio.num !== sample.pixelAspectRatio.den;

      if (!needsTransform) {
        return {
          getSource: () => sample.toCanvasImageSource(),
          width: dw,
          height: dh,
          close: () => sample.close(),
        };
      }

      if (scratchCanvas.width !== dw || scratchCanvas.height !== dh) {
        scratchCanvas.width = dw;
        scratchCanvas.height = dh;
      }
      if (scratchCtx) {
        sample.draw(scratchCtx, 0, 0, dw, dh);
      }
      sample.close();
      return {
        getSource: () => scratchCanvas,
        width: dw,
        height: dh,
        close: () => {},
      };
    };

    started = true;
    return {
      duration,
      nextFrame: async (timelineIdx: number): Promise<DecodedCanvasFrame | null> => {
        if (!activeSet[timelineIdx]) return null;
        while (iterator) {
          const { value, done } = await iterator.next();
          if (!done) {
            return wrapSample(value ?? null);
          }
          runIdx++;
          if (runIdx < monotonicRuns.length) {
            iterator = sink.samplesAtTimestamps(monotonicRuns[runIdx]);
          } else {
            iterator = null;
          }
        }
        return null;
      },
      close: async () => {
        try {
          await iterator?.return?.();
        } catch {
          // ignore
        }
        try {
          ownedInput.dispose();
        } catch {
          // ignore
        }
      },
    };
  } catch {
    if (!started && input) {
      try {
        await iterator?.return?.();
      } catch {
        // ignore
      }
      try {
        input.dispose();
      } catch {
        // ignore
      }
    }
    return null;
  }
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
  toleranceSec = 0.018,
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
    const timer = setTimeout(finish, 110);
    video.addEventListener('seeked', finish);
    try {
      video.currentTime = clamped;
    } catch {
      finish();
    }
  });
}

async function advanceVideoForExport(
  video: HTMLVideoElement,
  targetSec: number,
  frameDurSec: number,
  signal: AbortSignal,
): Promise<void> {
  const safeDur = Math.max(0.05, (video.duration || targetSec) - 0.02);
  const clamped = Math.min(Math.max(0, targetSec), safeDur);
  const diff = clamped - video.currentTime;
  const tol = Math.max(0.012, frameDurSec * 0.45);

  // Random seek only at start, on true backwards jumps, or across big timeline cuts
  if (diff < -0.14 || diff > 0.9 || video.readyState < 2) {
    if (!video.paused) video.pause();
    await seekVideoPrecise(video, clamped, tol);
    return;
  }

  // Already at or slightly ahead of target frame -> 0ms reuse; slow down slightly if leading
  if (diff <= tol && video.readyState >= 2) {
    if (!video.paused) {
      try {
        video.playbackRate = diff < -0.02 ? 0.5 : 1;
      } catch {
        // ignore
      }
    }
    return;
  }

  // Stream forward continuously on DOM-mounted video without pause/resume overhead
  await new Promise<void>((resolve) => {
    let settled = false;
    let pollTimer = 0;
    let rVfcId = 0;

    const cleanup = () => {
      clearTimeout(pollTimer);
      clearTimeout(fallbackTimer);
      video.removeEventListener('timeupdate', checkProgress);
      video.removeEventListener('ended', finish);
      const v = video as HTMLVideoElement & { cancelVideoFrameCallback?: (id: number) => void };
      if (rVfcId && typeof v.cancelVideoFrameCallback === 'function') {
        v.cancelVideoFrameCallback(rVfcId);
      }
    };

    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };

    const fallbackTimer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      if (!video.paused) video.pause();
      seekVideoPrecise(video, clamped, tol).then(resolve);
    }, 55);

    const checkProgress = () => {
      if (settled || signal.aborted) {
        finish();
        return;
      }
      if (video.currentTime >= clamped - tol || video.ended) {
        finish();
      } else {
        scheduleNext();
      }
    };

    const scheduleNext = () => {
      const v = video as HTMLVideoElement & { requestVideoFrameCallback?: (cb: () => void) => number };
      if (typeof v.requestVideoFrameCallback === 'function') {
        rVfcId = v.requestVideoFrameCallback(() => checkProgress());
      } else {
        pollTimer = window.setTimeout(checkProgress, 4);
      }
    };

    video.addEventListener('timeupdate', checkProgress);
    video.addEventListener('ended', finish, { once: true });

    try {
      video.playbackRate = Math.min(8, Math.max(2, Math.round(diff / Math.max(0.016, frameDurSec))));
    } catch {
      // ignore unsupported rate
    }
    if (video.paused) {
      video.play().catch(() => {
        if (settled) return;
        settled = true;
        cleanup();
        seekVideoPrecise(video, clamped, tol).then(resolve);
      });
    }
    scheduleNext();
  });
}

async function loadVideoForExport(url: string, host: HTMLElement): Promise<HTMLVideoElement> {
  const video = document.createElement('video');
  video.src = url;
  video.muted = true;
  video.crossOrigin = 'anonymous';
  video.playsInline = true;
  video.preload = 'auto';
  video.style.width = '2px';
  video.style.height = '2px';
  host.appendChild(video);
  await new Promise<void>((resolve, reject) => {
    if (video.readyState >= 2) {
      resolve();
      return;
    }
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
            if (segDur <= 0.02 || decoded.duration <= 0.05) continue;
            let remaining = segDur;
            let timelineCursor = seg.start;
            let offsetInSource = seg.sourceStart % decoded.duration;
            while (remaining > 0.02) {
              const chunk = Math.min(remaining, decoded.duration - offsetInSource);
              if (chunk <= 0.01) break;
              const src = offline.createBufferSource();
              src.buffer = decoded;
              src.connect(gain);
              src.start(timelineCursor, offsetInSource, chunk);
              added++;
              timelineCursor += chunk;
              remaining -= chunk;
              offsetInSource = 0;
            }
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
  // Crisp bitrates with 'realtime' low-latency Baseline/Main H.264 for fast, universally playable MP4s
  const bitrate = width * height > 1_200_000 ? 9_000_000 : 5_000_000;
  const codecs = [
    'avc1.4d002a',
    'avc1.640028',
    'avc1.420028',
    'avc1.42002a',
    'avc1.42001f',
    'avc1.42E01E',
  ];
  const modes: (LatencyMode | undefined)[] = ['realtime', 'quality', undefined];
  for (const accel of ['prefer-hardware', 'no-preference'] as const) {
    for (const latencyMode of modes) {
      for (const codec of codecs) {
        try {
          const support = await VideoEncoder.isConfigSupported({
            codec,
            width,
            height,
            bitrate,
            framerate: fps,
            ...(latencyMode ? { latencyMode } : {}),
            hardwareAcceleration: accel,
          });
          if (support.supported && support.config) {
            return support.config;
          }
        } catch {
          // Try next H.264 profile
        }
      }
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
  hasPotentialAudio: boolean,
  fastReaders?: FastReadersPool | null,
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
  ctx.imageSmoothingQuality = 'medium';

  const compositor = new StudioCompositor();
  segmenter.resetTemporalHistory(true);

  let audioConfig: AudioEncoderConfig | null = null;
  let muxerAudioCodec: 'aac' | 'opus' = 'aac';
  if (hasPotentialAudio && typeof AudioEncoder !== 'undefined' && typeof AudioData !== 'undefined') {
    const audioCandidates: { webCodec: string; muxerCodec: 'aac' | 'opus'; bitrate: number }[] = [
      { webCodec: 'mp4a.40.2', muxerCodec: 'aac', bitrate: 160_000 },
      { webCodec: 'opus', muxerCodec: 'opus', bitrate: 128_000 },
    ];
    for (const cand of audioCandidates) {
      try {
        const sup = await AudioEncoder.isConfigSupported({
          codec: cand.webCodec,
          numberOfChannels: 2,
          sampleRate: 48000,
          bitrate: cand.bitrate,
        });
        if (sup.supported) {
          audioConfig = sup.config ?? {
            codec: cand.webCodec,
            numberOfChannels: 2,
            sampleRate: 48000,
            bitrate: cand.bitrate,
          };
          muxerAudioCodec = cand.muxerCodec;
          break;
        }
      } catch {
        // try next audio codec
      }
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
            codec: muxerAudioCodec,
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
    output: (chunk, meta) => {
      try {
        muxer.addVideoChunk(chunk, meta);
      } catch (err) {
        encoderError = err instanceof Error ? err : new Error(String(err));
      }
    },
    error: (err) => {
      encoderError = err instanceof Error ? err : new Error(String(err));
    },
  });
  videoEncoder.configure(videoConfig);

  const frameDurationUs = Math.round(1_000_000 / fps);
  const frameDurationSec = 1 / fps;
  let lastYieldMs = performance.now();

  const waitForEncoderQueue = async (maxSize: number) => {
    while (videoEncoder.encodeQueueSize > maxSize && !signal.aborted && !encoderError) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 10);
        const onDequeue = () => {
          clearTimeout(timer);
          resolve();
        };
        videoEncoder.addEventListener('dequeue', onDequeue, { once: true });
      });
    }
  };

  try {
    for (let i = 0; i < totalFrames; i++) {
      if (signal.aborted) {
        throw new Error('Export cancelled');
      }
      if (encoderError) {
        throw encoderError;
      }

      const t = i / fps;
      let screenFrame: DecodedCanvasFrame | null = null;
      let faceFrame: DecodedCanvasFrame | null = null;
      let bgFrame: DecodedCanvasFrame | null = null;

      if (fastReaders) {
        const [sf, ff, bf] = await Promise.all([
          fastReaders.screen ? fastReaders.screen.nextFrame(i) : Promise.resolve(null),
          fastReaders.face ? fastReaders.face.nextFrame(i) : Promise.resolve(null),
          fastReaders.bg ? fastReaders.bg.nextFrame(i) : Promise.resolve(null),
        ]);
        screenFrame = sf;
        faceFrame = ff;
        bgFrame = bf;
      } else {
        const stepJobs: Promise<void>[] = [];

        if (exportMedia.screenVideo) {
          const srcT = getSourceTimeForTimeline(state.screen.segments, t);
          if (srcT !== null) {
            const targetT = resolveLoopedSourceTime(srcT, exportMedia.screenVideo.duration || duration).targetSec;
            stepJobs.push(advanceVideoForExport(exportMedia.screenVideo, targetT, frameDurationSec, signal));
          }
        }
        if (exportMedia.facecamVideo) {
          const fcT = getSourceTimeForTimeline(state.facecam.segments, t);
          if (fcT !== null) {
            const targetT = resolveLoopedSourceTime(fcT, exportMedia.facecamVideo.duration || duration).targetSec;
            stepJobs.push(advanceVideoForExport(exportMedia.facecamVideo, targetT, frameDurationSec, signal));
          }
        }
        if (exportMedia.bgVideo) {
          const bgT = getSourceTimeForTimeline(state.background.segments, t);
          if (bgT !== null) {
            const bgDur = Math.max(0.1, exportMedia.bgVideo.duration || duration);
            stepJobs.push(advanceVideoForExport(exportMedia.bgVideo, bgT % bgDur, frameDurationSec, signal));
          }
        }

        if (stepJobs.length > 0) {
          await Promise.all(stepJobs);
        }
      }

      try {
        compositor.renderFrame(ctx, width, height, state, t, exportMedia, segmenter, {
          showSelectionOverlay: false,
          immediateLayout: true,
          fastExport: true,
          exportTimestampMs: Math.round(t * 1000),
          ...(screenFrame
            ? {
                screenFrameOverride: screenFrame.getSource(),
                screenOverrideW: screenFrame.width,
                screenOverrideH: screenFrame.height,
              }
            : {}),
          ...(faceFrame
            ? {
                faceFrameOverride: faceFrame.getSource(),
                faceOverrideW: faceFrame.width,
                faceOverrideH: faceFrame.height,
              }
            : {}),
          ...(bgFrame
            ? {
                bgFrameOverride: bgFrame.getSource(),
                bgOverrideW: bgFrame.width,
                bgOverrideH: bgFrame.height,
              }
            : {}),
        });
      } finally {
        screenFrame?.close();
        faceFrame?.close();
        bgFrame?.close();
      }

      const frame = new VideoFrame(exportCanvas, {
        timestamp: i * frameDurationUs,
        duration: frameDurationUs,
      });
      videoEncoder.encode(frame, { keyFrame: i % (fps * 2) === 0 });
      frame.close();

      if (i % 3 === 0 || i === totalFrames - 1) {
        onProgress(0.04 + Math.min(0.86, ((i + 1) / totalFrames) * 0.86));
      }

      if (videoEncoder.encodeQueueSize > 14) {
        await waitForEncoderQueue(6);
        lastYieldMs = performance.now();
      } else if (performance.now() - lastYieldMs > 40) {
        await yieldToMainThread();
        lastYieldMs = performance.now();
      }
    }
  } catch (err) {
    try {
      videoEncoder.close();
    } catch {
      // ignore
    }
    throw err;
  }

  onProgress(0.92);

  // Resolve background audio decode AFTER frames render so export starts instantaneously
  const mixedAudio = audioConfig ? await mixedAudioPromise : null;
  let audioEncoder: AudioEncoder | null = null;
  if (audioConfig && mixedAudio && !signal.aborted) {
    audioEncoder = new AudioEncoder({
      output: (chunk, meta) => {
        try {
          muxer.addAudioChunk(chunk, meta);
        } catch (err) {
          encoderError = err instanceof Error ? err : new Error(String(err));
        }
      },
      error: (err) => {
        encoderError = err instanceof Error ? err : new Error(String(err));
      },
    });
    audioEncoder.configure(audioConfig);

    const ch0 = mixedAudio.getChannelData(0);
    const ch1 = mixedAudio.numberOfChannels > 1 ? mixedAudio.getChannelData(1) : ch0;
    const chunkFrames = 4096;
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

  onProgress(0.97);
  await videoEncoder.flush();
  if (encoderError) {
    videoEncoder.close();
    throw encoderError;
  }
  videoEncoder.close();
  muxer.finalize();

  const blob = new Blob([target.buffer], { type: 'video/mp4' });
  const url = URL.createObjectURL(blob);
  onProgress(1);
  return { blob, url, extension: 'mp4' };
}

function pickRecorderMimeType(): { mimeType: string; extension: 'mp4' | 'webm' } {
  const candidates: { mimeType: string; extension: 'mp4' | 'webm' }[] = [
    { mimeType: 'video/webm;codecs=vp8,opus', extension: 'webm' },
    { mimeType: 'video/webm;codecs=vp8', extension: 'webm' },
    { mimeType: 'video/webm;codecs=vp9,opus', extension: 'webm' },
    { mimeType: 'video/webm;codecs=vp9', extension: 'webm' },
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
  const totalFrames = Math.max(1, Math.round(duration * fps));
  const h264Config = await pickWebCodecsH264Config(width, height, fps);

  const hasPotentialAudio =
    (state.screen.kind === 'video' &&
      state.screen.segments.length > 0 &&
      Boolean(state.screen.mediaUrl) &&
      !state.screen.muted &&
      state.screen.volume > 0) ||
    (state.facecam.kind === 'video' &&
      state.facecam.segments.length > 0 &&
      Boolean(state.facecam.mediaUrl) &&
      !state.facecam.muted &&
      state.facecam.volume > 0);

  const mixedAudioPromise =
    h264Config && hasPotentialAudio ? mixExportAudioBuffer(state, duration, 48000) : Promise.resolve(null);

  // Fast Path: Pure WebCodecs Mediabunny hardware decode (bypasses 60Hz <video> rVFC & seek stalls)
  if (h264Config) {
    const needsScreenVideo = state.screen.kind === 'video' && Boolean(state.screen.mediaUrl);
    const needsFaceVideo = state.facecam.kind === 'video' && Boolean(state.facecam.mediaUrl);
    const needsBgVideo = state.background.kind === 'video' && Boolean(state.background.mediaUrl);

    const screenTimestamps: (number | null)[] = needsScreenVideo ? new Array(totalFrames) : [];
    const faceTimestamps: (number | null)[] = needsFaceVideo ? new Array(totalFrames) : [];
    const bgTimestamps: (number | null)[] = needsBgVideo ? new Array(totalFrames) : [];

    for (let i = 0; i < totalFrames; i++) {
      const t = i / fps;
      if (needsScreenVideo) screenTimestamps[i] = getSourceTimeForTimeline(state.screen.segments, t);
      if (needsFaceVideo) faceTimestamps[i] = getSourceTimeForTimeline(state.facecam.segments, t);
      if (needsBgVideo) bgTimestamps[i] = getSourceTimeForTimeline(state.background.segments, t);
    }

    const screenLoops = doesTrackExceedSource(state.screen.segments, state.screen.duration);
    const faceLoops = doesTrackExceedSource(state.facecam.segments, state.facecam.duration);

    const [fastScreen, fastFace, fastBg] = await Promise.all([
      needsScreenVideo
        ? openFastVideoTrackReader(state.screen.mediaUrl!, screenTimestamps, screenLoops)
        : Promise.resolve(null),
      needsFaceVideo
        ? openFastVideoTrackReader(state.facecam.mediaUrl!, faceTimestamps, faceLoops)
        : Promise.resolve(null),
      needsBgVideo
        ? openFastVideoTrackReader(state.background.mediaUrl!, bgTimestamps, true)
        : Promise.resolve(null),
    ]);

    const allFastReady =
      (!needsScreenVideo || Boolean(fastScreen)) &&
      (!needsFaceVideo || Boolean(fastFace)) &&
      (!needsBgVideo || Boolean(fastBg));

    if (allFastReady) {
      try {
        onProgress(0.03);
        const imageOnlyPool: MediaElementsPool = {
          screenVideo: null,
          screenImage: sharedMedia.screenImage,
          facecamVideo: null,
          bgVideo: null,
          bgImage: sharedMedia.bgImage,
        };
        return await exportWithWebCodecsMp4(
          state,
          imageOnlyPool,
          segmenter,
          options,
          h264Config,
          mixedAudioPromise,
          hasPotentialAudio,
          { screen: fastScreen, face: fastFace, bg: fastBg },
        );
      } catch (err) {
        if (options.signal.aborted) throw err;
      } finally {
        await Promise.all([
          fastScreen?.close(),
          fastFace?.close(),
          fastBg?.close(),
        ]);
      }
    } else {
      await Promise.all([
        fastScreen?.close(),
        fastFace?.close(),
        fastBg?.close(),
      ]);
    }
  }

  // Fallback Path: DOM <video> element stepping / MediaRecorder
  const videoHost = document.createElement('div');
  videoHost.setAttribute('aria-hidden', 'true');
  videoHost.style.cssText =
    'position:fixed;left:0;top:0;width:2px;height:2px;opacity:0.001;pointer-events:none;overflow:hidden;z-index:-1;';
  document.body.appendChild(videoHost);

  let exportScreenVideo: HTMLVideoElement | null = null;
  let exportFaceVideo: HTMLVideoElement | null = null;
  let exportBgVideo: HTMLVideoElement | null = null;

  try {
    const [scr, fc, bg] = await Promise.all([
      state.screen.kind === 'video' && state.screen.mediaUrl
        ? loadVideoForExport(state.screen.mediaUrl, videoHost)
        : Promise.resolve(null),
      state.facecam.kind === 'video' && state.facecam.mediaUrl
        ? loadVideoForExport(state.facecam.mediaUrl, videoHost)
        : Promise.resolve(null),
      state.background.kind === 'video' && state.background.mediaUrl
        ? loadVideoForExport(state.background.mediaUrl, videoHost)
        : Promise.resolve(null),
    ]);
    exportScreenVideo = scr;
    exportFaceVideo = fc;
    exportBgVideo = bg;

    onProgress(0.03);

    const exportMedia: MediaElementsPool = {
      screenVideo: exportScreenVideo,
      screenImage: sharedMedia.screenImage,
      facecamVideo: exportFaceVideo,
      bgVideo: exportBgVideo,
      bgImage: sharedMedia.bgImage,
    };

    if (h264Config) {
      try {
        return await exportWithWebCodecsMp4(
          state,
          exportMedia,
          segmenter,
          options,
          h264Config,
          mixedAudioPromise,
          hasPotentialAudio,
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
    videoHost.remove();
  }
}
