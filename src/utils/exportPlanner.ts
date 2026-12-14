import {
  getSourceTimeForTimeline,
  resolveLoopedSourceTime,
  type TimelineSegment,
} from './compositorMath';

export interface TrackFrameMapping {
  timelineIdx: number;
  sourceSec: number;
}

export interface TrackSourceRun {
  minSourceSec: number;
  maxSourceSec: number;
  frames: TrackFrameMapping[];
}

export interface AudioMixSpan {
  timelineStartSec: number;
  sourceStartSec: number;
  durationSec: number;
}

export function clampSourceTimeForExport(
  rawSourceSec: number,
  sourceDurationSec: number,
  loopModulo: boolean,
): number {
  const safeDur = Math.max(0.05, sourceDurationSec);
  if (loopModulo) {
    return resolveLoopedSourceTime(rawSourceSec, safeDur).targetSec;
  }
  const maxSampleTime = Math.max(0.005, safeDur - 0.015);
  return Math.min(maxSampleTime, Math.max(0, rawSourceSec));
}

/**
 * Groups timeline frames into contiguous monotonic source intervals so video decoding
 * streams forward via `VideoSampleSink.samples(start, end)` without random packet searches.
 */
export function buildTrackSourceRuns(
  segments: TimelineSegment[],
  totalFrames: number,
  fps: number,
  sourceDurationSec: number,
  loopModulo: boolean,
): TrackSourceRun[] {
  const runs: TrackSourceRun[] = [];
  if (segments.length === 0 || totalFrames <= 0 || fps <= 0) return runs;

  let currentRun: TrackSourceRun | null = null;
  let prevSourceSec = -1;

  for (let i = 0; i < totalFrames; i++) {
    const timelineSec = i / fps;
    const raw = getSourceTimeForTimeline(segments, timelineSec);
    if (raw === null) {
      if (currentRun) {
        runs.push(currentRun);
        currentRun = null;
        prevSourceSec = -1;
      }
      continue;
    }

    const clamped = clampSourceTimeForExport(raw, sourceDurationSec, loopModulo);
    const jumpedBackward = currentRun !== null && clamped + 0.0005 < prevSourceSec;
    const jumpedFarForward = currentRun !== null && clamped - prevSourceSec > 2.5;

    if (!currentRun || jumpedBackward || jumpedFarForward) {
      if (currentRun) runs.push(currentRun);
      currentRun = {
        minSourceSec: clamped,
        maxSourceSec: clamped,
        frames: [{ timelineIdx: i, sourceSec: clamped }],
      };
    } else {
      currentRun.frames.push({ timelineIdx: i, sourceSec: clamped });
      if (clamped > currentRun.maxSourceSec) currentRun.maxSourceSec = clamped;
    }
    prevSourceSec = clamped;
  }

  if (currentRun) {
    runs.push(currentRun);
  }

  return runs;
}

/**
 * Expands timeline segments (including looped clips that exceed source duration)
 * into clean source intervals for fast AudioSampleSink extraction.
 */
export function buildAudioMixSpans(
  segments: TimelineSegment[],
  exportDurationSec: number,
  sourceDurationSec: number,
): AudioMixSpan[] {
  const spans: AudioMixSpan[] = [];
  const safeExportDur = Math.max(0, exportDurationSec);
  const safeSourceDur = Math.max(0, sourceDurationSec);
  if (safeExportDur <= 0.02 || safeSourceDur <= 0.05) return spans;

  for (const seg of segments) {
    const segStart = Math.max(0, seg.start);
    const segEnd = Math.min(safeExportDur, seg.end);
    let remaining = segEnd - segStart;
    if (remaining <= 0.02) continue;

    let timelineCursor = segStart;
    let offsetInSource = ((seg.sourceStart % safeSourceDur) + safeSourceDur) % safeSourceDur;

    while (remaining > 0.02) {
      const chunk = Math.min(remaining, safeSourceDur - offsetInSource);
      if (chunk <= 0.01) break;
      spans.push({
        timelineStartSec: timelineCursor,
        sourceStartSec: offsetInSource,
        durationSec: chunk,
      });
      timelineCursor += chunk;
      remaining -= chunk;
      offsetInSource = 0;
    }
  }

  return spans;
}

/**
 * Resamples & mixes a single planar Float32 audio sample chunk into the 48kHz stereo destination mix.
 */
export function mixAudioSampleIntoStereo(
  srcPlanes: Float32Array[],
  srcSampleRate: number,
  sampleStartSec: number,
  sampleFrameCount: number,
  span: AudioMixSpan,
  volume: number,
  dstL: Float32Array,
  dstR: Float32Array,
  dstSampleRate: number,
): void {
  if (
    srcPlanes.length === 0 ||
    srcSampleRate <= 0 ||
    sampleFrameCount <= 0 ||
    volume <= 0 ||
    span.durationSec <= 0
  ) {
    return;
  }

  const sampleDurSec = sampleFrameCount / srcSampleRate;
  const sampleEndSec = sampleStartSec + sampleDurSec;
  const spanSrcEnd = span.sourceStartSec + span.durationSec;

  const overlapStart = Math.max(sampleStartSec, span.sourceStartSec);
  const overlapEnd = Math.min(sampleEndSec, spanSrcEnd);
  if (overlapEnd <= overlapStart + 1e-6) return;

  const dstTotalFrames = Math.min(dstL.length, dstR.length);
  const timelineStart = span.timelineStartSec + (overlapStart - span.sourceStartSec);
  const timelineEnd = span.timelineStartSec + (overlapEnd - span.sourceStartSec);

  const dstStartIdx = Math.max(0, Math.floor(timelineStart * dstSampleRate));
  const dstEndIdx = Math.min(dstTotalFrames, Math.ceil(timelineEnd * dstSampleRate));
  if (dstEndIdx <= dstStartIdx) return;

  const srcL = srcPlanes[0];
  const srcR = srcPlanes.length > 1 ? srcPlanes[1] : srcL;
  const maxSrcIdx = Math.min(sampleFrameCount, srcL.length, srcR.length) - 1;
  if (maxSrcIdx < 0) return;

  const ratio = srcSampleRate / dstSampleRate;
  const baseOffsetTimeline = span.timelineStartSec - span.sourceStartSec;

  for (let dstIdx = dstStartIdx; dstIdx < dstEndIdx; dstIdx++) {
    const timelineSec = dstIdx / dstSampleRate;
    const sourceSec = timelineSec - baseOffsetTimeline;
    const srcPos = (sourceSec - sampleStartSec) * srcSampleRate;
    if (srcPos < -0.5 || srcPos > maxSrcIdx + 0.5) continue;

    const clampedPos = Math.min(maxSrcIdx, Math.max(0, srcPos));
    const i0 = Math.floor(clampedPos);
    const i1 = Math.min(maxSrcIdx, i0 + 1);
    const frac = ratio === 1 && Math.abs(clampedPos - i0) < 1e-4 ? 0 : clampedPos - i0;

    const lSample = srcL[i0] + (srcL[i1] - srcL[i0]) * frac;
    const rSample = srcR[i0] + (srcR[i1] - srcR[i0]) * frac;

    dstL[dstIdx] += lSample * volume;
    dstR[dstIdx] += rSample * volume;
  }
}

export function clampStereoMixBuffers(dstL: Float32Array, dstR: Float32Array): void {
  const len = Math.min(dstL.length, dstR.length);
  for (let i = 0; i < len; i++) {
    const l = dstL[i];
    const r = dstR[i];
    if (l > 1) dstL[i] = 1;
    else if (l < -1) dstL[i] = -1;
    if (r > 1) dstR[i] = 1;
    else if (r < -1) dstR[i] = -1;
  }
}

export function quantizeMaskCacheBucket(sourceTimeMs: number, stepMs = 34): number {
  const safe = Math.max(0, sourceTimeMs);
  return Math.round(safe / Math.max(16, stepMs));
}
