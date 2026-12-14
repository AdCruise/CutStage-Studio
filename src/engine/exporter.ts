import { Muxer, ArrayBufferTarget } from 'mp4-muxer';
import {
  ALL_FORMATS,
  AudioSampleSink,
  BlobSource,
  Input,
  VideoSampleSink,
  type AudioSample,
  type VideoSample,
} from 'mediabunny';
import type { EditorProjectState } from '../types/editor';
import {
  doesTrackExceedSource,
  getSourceTimeForTimeline,
  resolveLoopedSourceTime,
  type TimelineSegment,
} from '../utils/compositorMath';
import {
  buildAudioMixSpans,
  buildTrackSourceRuns,
  clampStereoMixBuffers,
  mixAudioSampleIntoStereo,
  type TrackSourceRun,
} from '../utils/exportPlanner';
import { getMediaFile, getMediaHasAudio, setMediaHasAudio } from '../utils/mediaCache';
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
  sourceTimestampSec: number;
  close: () => void;
}

interface FastVideoTrackReader {
  duration: number;
  hasAudio: boolean;
  nextFrame: (timelineIdx: number) => Promise<DecodedCanvasFrame | null>;
  close: () => Promise<void>;
}

interface FastReadersPool {
  screen: FastVideoTrackReader | null;
  face: FastVideoTrackReader | null;
  bg: FastVideoTrackReader | null;
}

const h264ConfigCache = new Map<string, VideoEncoderConfig | null>();
let cachedAudioEncoderSelection: {
  audioConfig: AudioEncoderConfig | null;
  muxerAudioCodec: 'aac' | 'opus';
} | null = null;

async function getSourceBlobFast(url: string): Promise<Blob | null> {
  const cached = getMediaFile(url);
  if (cached) return cached;
  const res = await fetch(url);
  if (!res.ok) return null;
  return res.blob();
}

async function openFastVideoTrackReader(
  url: string,
  segments: TimelineSegment[],
  totalFrames: number,
  fps: number,
  knownDurationSec: number,
  loopModulo = false,
): Promise<FastVideoTrackReader | null> {
  if (typeof VideoDecoder === 'undefined') return null;

  let input: Input | null = null;
  let iterator: AsyncGenerator<VideoSample, void, unknown> | null = null;
  let currSample: VideoSample | null = null;
  let nextSample: VideoSample | null = null;
  let started = false;

  try {
    const blob = await getSourceBlobFast(url);
    if (!blob) return null;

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

    const audioTrack = await input.getPrimaryAudioTrack();
    const hasAudio = Boolean(audioTrack);
    setMediaHasAudio(url, hasAudio);

    let rawDuration: number | null =
      Number.isFinite(knownDurationSec) && knownDurationSec > 0.05 ? knownDurationSec : null;
    if (rawDuration === null) {
      rawDuration = await videoTrack.getDurationFromMetadata();
    }
    if (rawDuration === null || !Number.isFinite(rawDuration) || rawDuration <= 0.05) {
      rawDuration = await videoTrack.computeDuration();
    }
    const duration = Math.max(0.05, rawDuration || 1);

    const runs: TrackSourceRun[] = buildTrackSourceRuns(
      segments,
      totalFrames,
      fps,
      duration,
      loopModulo,
    );

    const sink = new VideoSampleSink(videoTrack, {
      hardwareAcceleration: 'no-preference',
    });

    const scratchCanvas =
      typeof OffscreenCanvas !== 'undefined'
        ? new OffscreenCanvas(2, 2)
        : document.createElement('canvas');
    const scratchCtx = scratchCanvas.getContext('2d');
    const ownedInput = input;

    let runIdx = 0;
    let frameInRunIdx = 0;
    let currWrapped: DecodedCanvasFrame | null = null;
    let currTransformed = false;

    const closeIter = async () => {
      if (currSample) {
        try {
          currSample.close();
        } catch {
          // ignore
        }
        currSample = null;
      }
      if (nextSample) {
        try {
          nextSample.close();
        } catch {
          // ignore
        }
        nextSample = null;
      }
      currWrapped = null;
      currTransformed = false;
      if (iterator) {
        try {
          await iterator.return();
        } catch {
          // ignore
        }
        iterator = null;
      }
    };

    const startRun = async (run: TrackSourceRun) => {
      await closeIter();
      const startTs = Math.max(0, run.minSourceSec - 0.05);
      const endTs =
        run.maxSourceSec >= duration - 0.15 ? undefined : Math.min(duration, run.maxSourceSec + 0.25);
      iterator = sink.samples(startTs, endTs);

      const first = await iterator.next();
      if (!first.done && first.value) {
        currSample = first.value;
        const second = await iterator.next();
        if (!second.done && second.value) {
          nextSample = second.value;
        }
      }
    };

    const wrapCurrentSample = (): DecodedCanvasFrame | null => {
      if (currWrapped) return currWrapped;
      if (!currSample) return null;
      const sample = currSample;
      const dw = Math.max(2, sample.displayWidth || sample.squarePixelWidth || 2);
      const dh = Math.max(2, sample.displayHeight || sample.squarePixelHeight || 2);
      const tsSec = sample.timestamp;
      const needsTransform =
        sample.rotation !== 0 ||
        sample.flip ||
        sample.pixelAspectRatio.num !== sample.pixelAspectRatio.den;

      if (!needsTransform) {
        currWrapped = {
          getSource: () => sample.toCanvasImageSource(),
          width: dw,
          height: dh,
          sourceTimestampSec: tsSec,
          // Lifetime managed by StreamVideoTrackReader so consecutive duplicate frames stay zero-copy
          close: () => {},
        };
        return currWrapped;
      }

      if (scratchCanvas.width !== dw || scratchCanvas.height !== dh) {
        scratchCanvas.width = dw;
        scratchCanvas.height = dh;
      }
      if (scratchCtx) {
        sample.draw(scratchCtx, 0, 0, dw, dh);
      }
      currTransformed = true;
      currWrapped = {
        getSource: () => scratchCanvas,
        width: dw,
        height: dh,
        sourceTimestampSec: tsSec,
        close: () => {},
      };
      return currWrapped;
    };

    if (runs.length > 0) {
      await startRun(runs[0]);
    }

    started = true;
    return {
      duration,
      hasAudio,
      nextFrame: async (timelineIdx: number): Promise<DecodedCanvasFrame | null> => {
        if (runIdx >= runs.length) return null;

        let activeRun = runs[runIdx];
        // Advance past finished runs
        while (activeRun && frameInRunIdx >= activeRun.frames.length) {
          runIdx++;
          frameInRunIdx = 0;
          if (runIdx >= runs.length) {
            await closeIter();
            return null;
          }
          activeRun = runs[runIdx];
          await startRun(activeRun);
        }

        const expected = activeRun.frames[frameInRunIdx];
        if (!expected || expected.timelineIdx !== timelineIdx) {
          // Timeline frame is inside a gap (deleted segment)
          return null;
        }
        frameInRunIdx++;

        const targetSec = expected.sourceSec;

        while (nextSample && nextSample.timestamp <= targetSec + 0.002) {
          if (currSample && !currTransformed) {
            try {
              currSample.close();
            } catch {
              // ignore
            }
          }
          currSample = nextSample;
          currWrapped = null;
          currTransformed = false;
          nextSample = null;
          if (iterator) {
            const nxt = await iterator.next();
            if (!nxt.done && nxt.value) {
              nextSample = nxt.value;
            }
          }
        }

        const wrapped = wrapCurrentSample();
        if (currTransformed && currSample) {
          try {
            currSample.close();
          } catch {
            // ignore
          }
          currSample = null;
        }
        return wrapped;
      },
      close: async () => {
        await closeIter();
        try {
          ownedInput.dispose();
        } catch {
          // ignore
        }
      },
    };
  } catch {
    if (!started) {
      if (currSample) {
        try {
          (currSample as VideoSample).close();
        } catch {
          // ignore
        }
      }
      if (nextSample) {
        try {
          (nextSample as VideoSample).close();
        } catch {
          // ignore
        }
      }
      const iterToClose = iterator as AsyncGenerator<VideoSample, void, unknown> | null;
      try {
        await iterToClose?.return?.();
      } catch {
        // ignore
      }
      try {
        input?.dispose();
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

  if (diff < -0.14 || diff > 0.9 || video.readyState < 2) {
    if (!video.paused) video.pause();
    await seekVideoPrecise(video, clamped, tol);
    return;
  }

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

interface MixedStereoPcm {
  left: Float32Array;
  right: Float32Array;
  sampleRate: number;
  length: number;
}

/**
 * Fast audio mixer using Mediabunny AudioSampleSink reading ONLY audio track packets
 * directly from the cached Blob/File (never copies 500MB video bytes into JS RAM).
 * Falls back to OfflineAudioContext only if an exotic audio codec cannot be decoded via AudioSampleSink.
 */
async function mixExportAudioFast(
  state: EditorProjectState,
  durationSec: number,
  sampleRate = 48000,
  signal?: AbortSignal,
): Promise<MixedStereoPcm | null> {
  const sources: { url: string; volume: number; segments: TimelineSegment[]; durHint: number }[] = [];
  if (
    state.screen.kind === 'video' &&
    state.screen.segments.length > 0 &&
    state.screen.mediaUrl &&
    !state.screen.muted &&
    state.screen.volume > 0 &&
    getMediaHasAudio(state.screen.mediaUrl) !== false
  ) {
    sources.push({
      url: state.screen.mediaUrl,
      volume: state.screen.volume,
      segments: state.screen.segments,
      durHint: state.screen.duration,
    });
  }
  if (
    state.facecam.kind === 'video' &&
    state.facecam.segments.length > 0 &&
    state.facecam.mediaUrl &&
    !state.facecam.muted &&
    state.facecam.volume > 0 &&
    getMediaHasAudio(state.facecam.mediaUrl) !== false
  ) {
    sources.push({
      url: state.facecam.mediaUrl,
      volume: state.facecam.volume,
      segments: state.facecam.segments,
      durHint: state.facecam.duration,
    });
  }
  if (sources.length === 0) return null;

  const totalFrames = Math.max(1, Math.ceil(durationSec * sampleRate));
  const outL = new Float32Array(totalFrames);
  const outR = new Float32Array(totalFrames);
  const fallbackSources: typeof sources = [];
  let mixedAny = false;

  await Promise.all(
    sources.map(async (item) => {
      if (signal?.aborted) return;
      let input: Input | null = null;
      let iterator: AsyncGenerator<AudioSample, void, unknown> | null = null;
      try {
        const blob = await getSourceBlobFast(item.url);
        if (!blob) return;

        input = new Input({
          formats: ALL_FORMATS,
          source: new BlobSource(blob),
        });
        const audioTrack = await input.getPrimaryAudioTrack();
        if (!audioTrack) {
          setMediaHasAudio(item.url, false);
          return;
        }
        setMediaHasAudio(item.url, true);

        const canDecode = await audioTrack.canDecode();
        if (!canDecode) {
          fallbackSources.push(item);
          return;
        }

        let srcDur =
          Number.isFinite(item.durHint) && item.durHint > 0.05 ? item.durHint : null;
        if (srcDur === null) {
          srcDur = await audioTrack.getDurationFromMetadata();
        }
        if (srcDur === null || !Number.isFinite(srcDur) || srcDur <= 0.05) {
          srcDur = await audioTrack.computeDuration();
        }
        const safeSourceDur = Math.max(0.05, srcDur || durationSec);

        const spans = buildAudioMixSpans(item.segments, durationSec, safeSourceDur);
        if (spans.length === 0) return;

        let minSrc = Infinity;
        let maxSrc = 0;
        for (const sp of spans) {
          if (sp.sourceStartSec < minSrc) minSrc = sp.sourceStartSec;
          const end = sp.sourceStartSec + sp.durationSec;
          if (end > maxSrc) maxSrc = end;
        }

        const sink = new AudioSampleSink(audioTrack);
        const startQuery = Math.max(0, minSrc - 0.05);
        const endQuery = maxSrc >= safeSourceDur - 0.1 ? undefined : maxSrc + 0.05;
        iterator = sink.samples(startQuery, endQuery);

        let reusablePlanes: Float32Array[] = [];
        for await (const sample of iterator) {
          if (signal?.aborted) {
            sample.close();
            break;
          }
          try {
            const ch = Math.min(2, Math.max(1, sample.numberOfChannels || 1));
            const nFrames = sample.numberOfFrames;
            const sRate = sample.sampleRate || sampleRate;
            const sStart = sample.timestamp;
            const sEnd = sStart + nFrames / sRate;

            // Ensure reusable planar f32 scratch buffers fit current sample
            while (reusablePlanes.length < ch) {
              reusablePlanes.push(new Float32Array(Math.max(4096, nFrames)));
            }
            for (let c = 0; c < ch; c++) {
              if (reusablePlanes[c].length < nFrames) {
                reusablePlanes[c] = new Float32Array(nFrames);
              }
              sample.copyTo(reusablePlanes[c].subarray(0, nFrames), {
                planeIndex: c,
                format: 'f32-planar',
                frameCount: nFrames,
              });
            }

            const planesView = ch === 1 ? [reusablePlanes[0]] : [reusablePlanes[0], reusablePlanes[1]];
            for (const span of spans) {
              if (sEnd <= span.sourceStartSec || sStart >= span.sourceStartSec + span.durationSec) {
                continue;
              }
              mixAudioSampleIntoStereo(
                planesView,
                sRate,
                sStart,
                nFrames,
                span,
                item.volume,
                outL,
                outR,
                sampleRate,
              );
              mixedAny = true;
            }
          } finally {
            sample.close();
          }
        }
      } catch {
        fallbackSources.push(item);
      } finally {
        try {
          await iterator?.return?.();
        } catch {
          // ignore
        }
        try {
          input?.dispose();
        } catch {
          // ignore
        }
      }
    }),
  );

  // Exotic audio codec fallback via OfflineAudioContext (only for tracks that failed AudioSampleSink)
  if (fallbackSources.length > 0 && !signal?.aborted) {
    try {
      const offline = new OfflineAudioContext(2, totalFrames, sampleRate);
      let added = 0;
      await Promise.all(
        fallbackSources.map(async (item) => {
          try {
            const blob = await getSourceBlobFast(item.url);
            if (!blob) return;
            const buf = await blob.arrayBuffer();
            const decoded = await offline.decodeAudioData(buf);
            const gain = offline.createGain();
            gain.gain.value = item.volume;
            gain.connect(offline.destination);
            const spans = buildAudioMixSpans(item.segments, durationSec, decoded.duration);
            for (const sp of spans) {
              const src = offline.createBufferSource();
              src.buffer = decoded;
              src.connect(gain);
              src.start(sp.timelineStartSec, sp.sourceStartSec, sp.durationSec);
              added++;
            }
          } catch {
            // File has no audio track
          }
        }),
      );
      if (added > 0) {
        const rendered = await offline.startRendering();
        const rL = rendered.getChannelData(0);
        const rR = rendered.numberOfChannels > 1 ? rendered.getChannelData(1) : rL;
        const copyLen = Math.min(totalFrames, rendered.length);
        for (let i = 0; i < copyLen; i++) {
          outL[i] += rL[i];
          outR[i] += rR[i];
        }
        mixedAny = true;
      }
    } catch {
      // ignore audio failure
    }
  }

  if (!mixedAny) return null;
  clampStereoMixBuffers(outL, outR);
  return { left: outL, right: outR, sampleRate, length: totalFrames };
}

async function pickWebCodecsH264Config(
  width: number,
  height: number,
  fps: number,
): Promise<VideoEncoderConfig | null> {
  if (typeof VideoEncoder === 'undefined' || typeof VideoFrame === 'undefined') {
    return null;
  }
  const cacheKey = `${width}x${height}@${fps}`;
  if (h264ConfigCache.has(cacheKey)) {
    return h264ConfigCache.get(cacheKey) ?? null;
  }

  const isFullHd = width * height > 1_200_000;
  const hwCodecs = [
    'avc1.4d002a',
    'avc1.640028',
    'avc1.420028',
    'avc1.42002a',
    'avc1.42001f',
    'avc1.42E01E',
  ];
  const swCodecs = [
    'avc1.420028',
    'avc1.4d002a',
    'avc1.42002a',
    'avc1.42001f',
    'avc1.42E01E',
  ];
  const modes: (LatencyMode | undefined)[] = ['realtime', 'quality', undefined];

  // Probe hardware acceleration first in parallel, then software/no-preference in parallel
  for (const accel of ['prefer-hardware', 'no-preference'] as const) {
    const codecs = accel === 'prefer-hardware' ? hwCodecs : swCodecs;
    const bitrate =
      accel === 'prefer-hardware'
        ? isFullHd
          ? 8_000_000
          : 4_800_000
        : isFullHd
          ? 6_000_000
          : 3_800_000;
    for (const latencyMode of modes) {
      const checks = await Promise.all(
        codecs.map(async (codec) => {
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
            return support.supported && support.config ? support.config : null;
          } catch {
            return null;
          }
        }),
      );
      const hit = checks.find((c) => c !== null);
      if (hit) {
        h264ConfigCache.set(cacheKey, hit);
        return hit;
      }
    }
  }

  h264ConfigCache.set(cacheKey, null);
  return null;
}

async function pickWebCodecsAudioConfig(): Promise<{
  audioConfig: AudioEncoderConfig | null;
  muxerAudioCodec: 'aac' | 'opus';
}> {
  if (cachedAudioEncoderSelection) return cachedAudioEncoderSelection;
  if (typeof AudioEncoder === 'undefined' || typeof AudioData === 'undefined') {
    cachedAudioEncoderSelection = { audioConfig: null, muxerAudioCodec: 'aac' };
    return cachedAudioEncoderSelection;
  }

  const audioCandidates: { webCodec: string; muxerCodec: 'aac' | 'opus'; bitrate: number }[] = [
    { webCodec: 'mp4a.40.2', muxerCodec: 'aac', bitrate: 160_000 },
    { webCodec: 'opus', muxerCodec: 'opus', bitrate: 128_000 },
  ];

  const results = await Promise.all(
    audioCandidates.map(async (cand) => {
      try {
        const sup = await AudioEncoder.isConfigSupported({
          codec: cand.webCodec,
          numberOfChannels: 2,
          sampleRate: 48000,
          bitrate: cand.bitrate,
        });
        if (sup.supported) {
          return {
            audioConfig: sup.config ?? {
              codec: cand.webCodec,
              numberOfChannels: 2,
              sampleRate: 48000,
              bitrate: cand.bitrate,
            },
            muxerAudioCodec: cand.muxerCodec,
          };
        }
      } catch {
        // ignore
      }
      return null;
    }),
  );

  cachedAudioEncoderSelection = results.find((r) => r !== null) ?? {
    audioConfig: null,
    muxerAudioCodec: 'aac',
  };
  return cachedAudioEncoderSelection;
}

async function exportWithWebCodecsMp4(
  state: EditorProjectState,
  exportMedia: MediaElementsPool,
  segmenter: FacecamSegmenterEngine,
  options: ExportOptions,
  videoConfig: VideoEncoderConfig,
  hasPotentialAudio: boolean,
  fastReaders?: FastReadersPool | null,
): Promise<ExportResult> {
  const { width, height, fps, onProgress, signal } = options;
  const duration = Math.max(1, state.duration);
  const totalFrames = Math.max(1, Math.round(duration * fps));

  const exportCanvas =
    typeof OffscreenCanvas !== 'undefined'
      ? new OffscreenCanvas(width, height)
      : Object.assign(document.createElement('canvas'), { width, height });
  const ctx = exportCanvas.getContext('2d', { alpha: false }) as
    | CanvasRenderingContext2D
    | OffscreenCanvasRenderingContext2D
    | null;
  if (!ctx) throw new Error('Canvas 2D context unavailable');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'medium';

  const compositor = new StudioCompositor();
  segmenter.resetTemporalHistory(true);

  const { audioConfig, muxerAudioCodec } = hasPotentialAudio
    ? await pickWebCodecsAudioConfig()
    : { audioConfig: null, muxerAudioCodec: 'aac' as const };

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

  const readFastBatch = (frameIdx: number) =>
    Promise.all([
      fastReaders?.screen ? fastReaders.screen.nextFrame(frameIdx) : Promise.resolve(null),
      fastReaders?.face ? fastReaders.face.nextFrame(frameIdx) : Promise.resolve(null),
      fastReaders?.bg ? fastReaders.bg.nextFrame(frameIdx) : Promise.resolve(null),
    ]);

  let pendingFastBatch: Promise<[DecodedCanvasFrame | null, DecodedCanvasFrame | null, DecodedCanvasFrame | null]> | null =
    fastReaders && totalFrames > 0 ? readFastBatch(0) : null;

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

      if (fastReaders && pendingFastBatch) {
        const [sf, ff, bf] = await pendingFastBatch;
        screenFrame = sf;
        faceFrame = ff;
        bgFrame = bf;
        pendingFastBatch = null;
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
          ...(faceFrame
            ? { faceSourceTimestampMs: Math.round(faceFrame.sourceTimestampSec * 1000) }
            : {}),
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

      // Overlap decoding next VideoSample batch while VideoEncoder encodes frame `i`
      if (fastReaders && i + 1 < totalFrames) {
        pendingFastBatch = readFastBatch(i + 1);
      }

      if (i % 3 === 0 || i === totalFrames - 1) {
        onProgress(0.04 + Math.min(0.84, ((i + 1) / totalFrames) * 0.84));
      }

      if (videoEncoder.encodeQueueSize > 10) {
        await waitForEncoderQueue(5);
        lastYieldMs = performance.now();
      } else if (performance.now() - lastYieldMs > 50) {
        await yieldToMainThread();
        lastYieldMs = performance.now();
      }
    }
  } catch (err) {
    if (pendingFastBatch) {
      pendingFastBatch.catch(() => {});
    }
    try {
      videoEncoder.close();
    } catch {
      // ignore
    }
    throw err;
  }

  onProgress(0.9);

  // Flush video & decode ONLY audio track packets cleanly in parallel right at the tail
  const [mixedAudio] = await Promise.all([
    audioConfig && hasPotentialAudio
      ? mixExportAudioFast(state, duration, 48000, signal)
      : Promise.resolve(null),
    videoEncoder.flush(),
  ]);

  if (encoderError) {
    videoEncoder.close();
    throw encoderError;
  }
  videoEncoder.close();

  if (audioConfig && mixedAudio && !signal.aborted) {
    const audioEncoder = new AudioEncoder({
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

    const ch0 = mixedAudio.left;
    const ch1 = mixedAudio.right;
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

  if (encoderError) {
    throw encoderError;
  }

  onProgress(0.98);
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

  const needsScreenVideo = state.screen.kind === 'video' && Boolean(state.screen.mediaUrl);
  const needsFaceVideo = state.facecam.kind === 'video' && Boolean(state.facecam.mediaUrl);
  const needsBgVideo = state.background.kind === 'video' && Boolean(state.background.mediaUrl);

  const screenLoops = doesTrackExceedSource(state.screen.segments, state.screen.duration);
  const faceLoops = doesTrackExceedSource(state.facecam.segments, state.facecam.duration);

  // Open WebCodecs config & streaming Mediabunny readers in parallel right at t=0
  const [h264Config, fastScreen, fastFace, fastBg] = await Promise.all([
    pickWebCodecsH264Config(width, height, fps),
    needsScreenVideo
      ? openFastVideoTrackReader(
          state.screen.mediaUrl!,
          state.screen.segments,
          totalFrames,
          fps,
          state.screen.duration,
          screenLoops,
        )
      : Promise.resolve(null),
    needsFaceVideo
      ? openFastVideoTrackReader(
          state.facecam.mediaUrl!,
          state.facecam.segments,
          totalFrames,
          fps,
          state.facecam.duration,
          faceLoops,
        )
      : Promise.resolve(null),
    needsBgVideo
      ? openFastVideoTrackReader(
          state.background.mediaUrl!,
          state.background.segments,
          totalFrames,
          fps,
          0,
          true,
        )
      : Promise.resolve(null),
  ]);

  const screenWantsAudio =
    state.screen.kind === 'video' &&
    state.screen.segments.length > 0 &&
    Boolean(state.screen.mediaUrl) &&
    !state.screen.muted &&
    state.screen.volume > 0 &&
    (fastScreen ? fastScreen.hasAudio : getMediaHasAudio(state.screen.mediaUrl) !== false);

  const faceWantsAudio =
    state.facecam.kind === 'video' &&
    state.facecam.segments.length > 0 &&
    Boolean(state.facecam.mediaUrl) &&
    !state.facecam.muted &&
    state.facecam.volume > 0 &&
    (fastFace ? fastFace.hasAudio : getMediaHasAudio(state.facecam.mediaUrl) !== false);

  const hasPotentialAudio = screenWantsAudio || faceWantsAudio;

  const allFastReady =
    Boolean(h264Config) &&
    (!needsScreenVideo || Boolean(fastScreen)) &&
    (!needsFaceVideo || Boolean(fastFace)) &&
    (!needsBgVideo || Boolean(fastBg));

  if (h264Config && allFastReady) {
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
