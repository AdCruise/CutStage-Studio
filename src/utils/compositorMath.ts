export type AspectMode = '16:9' | '9:16' | '1:1';

export interface FacecamTransform {
  /** Normalized center X (0..1) on the composition canvas */
  x: number;
  /** Normalized center Y (0..1) on the composition canvas */
  y: number;
  /** Height as fraction of canvas height (0.18..1.00) */
  scale: number;
}

export interface FacecamKeyframe {
  id: string;
  time: number;
  transform: FacecamTransform;
  /** When true, always resolves dynamically to the user's Main facecam layout */
  returnsToMain?: boolean;
}

export interface ActiveShiftSection {
  shiftKf: FacecamKeyframe;
  returnKf: FacecamKeyframe | null;
}

export interface ShiftSectionSummary {
  id: string;
  startTime: number;
  endTime: number | null;
  returnId: string | null;
  transform: FacecamTransform;
}

export interface TimelineSegment {
  id: string;
  start: number;
  end: number;
  sourceStart: number;
}

export interface PixelRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ScreenLayoutResult extends PixelRect {
  borderRadius: number;
}

export type CornerPreset = 'bottom-left' | 'bottom-right' | 'top-left' | 'top-right';

export function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

export function smoothstep(edge0: number, edge1: number, x: number): number {
  if (edge0 === edge1) return x < edge0 ? 0 : 1;
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * clamp(t, 0, 1);
}

export function getAspectRatioValue(mode: AspectMode): number {
  switch (mode) {
    case '9:16':
      return 9 / 16;
    case '1:1':
      return 1;
    case '16:9':
    default:
      return 16 / 9;
  }
}

export function getCanvasDimensions(
  mode: AspectMode,
  target: 'preview' | '1080p' | '720p',
): { width: number; height: number } {
  if (mode === '9:16') {
    if (target === '1080p') return { width: 1080, height: 1920 };
    if (target === '720p') return { width: 720, height: 1280 };
    return { width: 540, height: 960 };
  }
  if (mode === '1:1') {
    if (target === '1080p') return { width: 1080, height: 1080 };
    if (target === '720p') return { width: 720, height: 720 };
    return { width: 720, height: 720 };
  }
  if (target === '1080p') return { width: 1920, height: 1080 };
  if (target === '720p') return { width: 1280, height: 720 };
  return { width: 960, height: 540 };
}

export function clampFacecamTransform(
  transform: FacecamTransform,
  canvasAspect = 16 / 9,
  faceAspect = 16 / 9,
): FacecamTransform {
  const scale = clamp(transform.scale, 0.2, 1.0);
  const normHalfH = scale * 0.5;
  const normHalfW = ((scale * faceAspect) / Math.max(0.2, canvasAspect)) * 0.5;

  const minX = clamp(Math.min(0.18, normHalfW * 0.35), 0.08, 0.28);
  const maxX = 1 - minX;
  const minY = clamp(Math.min(0.14, normHalfH * 0.35), 0.08, 0.22);
  const maxY = 1 - minY;

  return {
    x: clamp(transform.x, minX, maxX),
    y: clamp(transform.y, minY, maxY),
    scale,
  };
}

export function computeFacecamRect(
  canvasW: number,
  canvasH: number,
  transform: FacecamTransform,
  faceSourceAspect = 16 / 9,
): PixelRect & { centerX: number; centerY: number } {
  const height = canvasH * clamp(transform.scale, 0.2, 1.0);
  const width = height * faceSourceAspect;
  const centerX = transform.x * canvasW;
  const centerY = transform.y * canvasH;

  return {
    x: centerX - width / 2,
    y: centerY - height / 2,
    width,
    height,
    centerX,
    centerY,
  };
}

/**
 * Splits a track segment cleanly at `timeSec` if it falls inside an active segment
 * leaving both resulting halves >= `minDurationSec`.
 */
export function splitSegmentsAt(
  segments: TimelineSegment[],
  timeSec: number,
  minDurationSec = 0.35,
): TimelineSegment[] {
  const splitT = Math.round(timeSec * 10) / 10;
  const out: TimelineSegment[] = [];
  let changed = false;

  for (const seg of segments) {
    if (
      splitT > seg.start + minDurationSec &&
      splitT < seg.end - minDurationSec
    ) {
      changed = true;
      const offsetDelta = splitT - seg.start;
      out.push({
        id: `${seg.id}_a_${Math.round(splitT * 10)}`,
        start: seg.start,
        end: splitT,
        sourceStart: seg.sourceStart,
      });
      out.push({
        id: `${seg.id}_b_${Math.round(splitT * 10)}`,
        start: splitT,
        end: seg.end,
        sourceStart: seg.sourceStart + offsetDelta,
      });
    } else {
      out.push(seg);
    }
  }

  return changed ? out : segments;
}

export function deleteSegmentById(
  segments: TimelineSegment[],
  segmentId: string,
): TimelineSegment[] {
  return segments.filter((seg) => seg.id !== segmentId);
}

export function rippleDeleteSegment(
  segments: TimelineSegment[],
  segmentId: string,
): {
  segments: TimelineSegment[];
  removedStart: number;
  removedEnd: number;
  removedDur: number;
} | null {
  const target = segments.find((s) => s.id === segmentId);
  if (!target) return null;

  const removedDur = Math.max(0, Math.round((target.end - target.start) * 100) / 100);
  const next: TimelineSegment[] = [];

  for (const seg of segments) {
    if (seg.id === segmentId) continue;
    if (seg.start >= target.end - 0.005) {
      next.push({
        ...seg,
        start: Math.max(0, Math.round((seg.start - removedDur) * 100) / 100),
        end: Math.max(0, Math.round((seg.end - removedDur) * 100) / 100),
      });
    } else {
      next.push(seg);
    }
  }

  return {
    segments: next,
    removedStart: target.start,
    removedEnd: target.end,
    removedDur,
  };
}

export function rippleDeleteRange(
  segments: TimelineSegment[],
  rangeStart: number,
  rangeEnd: number,
): TimelineSegment[] {
  const cutDur = Math.max(0, Math.round((rangeEnd - rangeStart) * 100) / 100);
  if (cutDur <= 0.001) return segments;

  const out: TimelineSegment[] = [];
  for (const seg of segments) {
    if (seg.end <= rangeStart + 0.005) {
      out.push(seg);
      continue;
    }
    if (seg.start >= rangeEnd - 0.005) {
      out.push({
        ...seg,
        start: Math.max(0, Math.round((seg.start - cutDur) * 100) / 100),
        end: Math.max(0, Math.round((seg.end - cutDur) * 100) / 100),
      });
      continue;
    }

    // Segment overlaps [rangeStart, rangeEnd]
    if (seg.start < rangeStart - 0.05) {
      out.push({
        id: `${seg.id}_L`,
        start: seg.start,
        end: rangeStart,
        sourceStart: seg.sourceStart,
      });
    }
    if (seg.end > rangeEnd + 0.05) {
      const rightOffset = rangeEnd - seg.start;
      out.push({
        id: `${seg.id}_R`,
        start: Math.max(0, Math.round((rangeEnd - cutDur) * 100) / 100),
        end: Math.max(0, Math.round((seg.end - cutDur) * 100) / 100),
        sourceStart: Math.round((seg.sourceStart + rightOffset) * 100) / 100,
      });
    }
  }

  return out;
}

export function shiftKeyframesForRippleDelete(
  keyframes: FacecamKeyframe[],
  rangeStart: number,
  rangeEnd: number,
): FacecamKeyframe[] {
  const cutDur = Math.max(0, Math.round((rangeEnd - rangeStart) * 100) / 100);
  if (cutDur <= 0.001 || keyframes.length === 0) return keyframes;

  const kept: FacecamKeyframe[] = [];
  for (const kf of keyframes) {
    if (kf.time <= rangeStart + 0.001) {
      kept.push(kf);
    } else if (kf.time >= rangeEnd - 0.001) {
      kept.push({
        ...kf,
        time: Math.max(0, Math.round((kf.time - cutDur) * 10) / 10),
      });
    }
  }

  if (kept.length === 0) {
    return [{ ...keyframes[0], time: 0 }];
  }

  const sorted = kept.sort((a, b) => a.time - b.time);
  // Drop consecutive return-to-main keyframes left behind if a shift start was cut away
  const normalized: FacecamKeyframe[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const kf = sorted[i];
    if (i > 0 && kf.returnsToMain && normalized[normalized.length - 1]?.returnsToMain) {
      continue;
    }
    normalized.push(kf);
  }
  return normalized;
}

export function trimSegmentsToDuration(
  segments: TimelineSegment[],
  maxDuration: number,
): TimelineSegment[] {
  const safeMax = Math.max(0.5, Math.round(maxDuration * 10) / 10);
  return segments
    .filter((s) => s.start < safeMax - 0.05)
    .map((s) => ({
      ...s,
      end: Math.min(s.end, safeMax),
    }));
}

export function computeMaxTimelineEnd(tracks: TimelineSegment[][], fallback = 1): number {
  let maxEnd = 0;
  for (const segs of tracks) {
    for (const s of segs) {
      if (s.end > maxEnd) maxEnd = s.end;
    }
  }
  return maxEnd > 0.1 ? Math.round(maxEnd * 10) / 10 : fallback;
}

export function findSegmentAtTime(
  segments: TimelineSegment[],
  timeSec: number,
): TimelineSegment | null {
  for (const seg of segments) {
    if (timeSec >= seg.start - 0.001 && timeSec <= seg.end + 0.001) {
      return seg;
    }
  }
  return null;
}

export function getSourceTimeForTimeline(
  segments: TimelineSegment[],
  timeSec: number,
): number | null {
  const seg = findSegmentAtTime(segments, timeSec);
  if (!seg) return null;
  return Math.max(0, seg.sourceStart + Math.max(0, timeSec - seg.start));
}

/**
 * Returns true if any segment in a track extends beyond the underlying video file's duration
 * (e.g. when the user drags a short facecam clip longer on the timeline to cover a longer screen video).
 */
export function doesTrackExceedSource(
  segments: TimelineSegment[],
  mediaDurationSec: number,
): boolean {
  if (!Number.isFinite(mediaDurationSec) || mediaDurationSec <= 0.1) return false;
  return segments.some((seg) => seg.sourceStart + (seg.end - seg.start) > mediaDurationSec + 0.08);
}

/**
 * Maps a raw timeline source timestamp into a valid video playback timestamp.
 * When a clip is stretched past its source video's duration, wraps seamlessly via modulo
 * instead of clamping at EOF (which caused HTMLVideoElement play()/seek() bounce glitches).
 */
export function resolveLoopedSourceTime(
  rawSourceSec: number,
  mediaDurationSec: number,
): { targetSec: number; looped: boolean; cycleDur: number } {
  const safeRaw = Math.max(0, rawSourceSec);
  if (!Number.isFinite(mediaDurationSec) || mediaDurationSec <= 0.1) {
    return { targetSec: safeRaw, looped: false, cycleDur: Math.max(0.1, mediaDurationSec || 1) };
  }
  const cycleDur = mediaDurationSec;
  const maxSeekable = Math.max(0.05, cycleDur - 0.04);
  if (safeRaw <= maxSeekable) {
    return { targetSec: safeRaw, looped: false, cycleDur };
  }
  const wrapped = safeRaw % cycleDur;
  return {
    targetSec: Math.min(maxSeekable, Math.max(0, wrapped)),
    looped: true,
    cycleDur,
  };
}

/**
 * Computes signed playback drift, accounting for wrap-around across a loop seam
 * so crossing from EOF -> 0.0s never triggers a false hard seek.
 */
export function computeCircularDrift(
  targetSec: number,
  actualSec: number,
  cycleDur: number,
  isLooping: boolean,
): number {
  let drift = targetSec - actualSec;
  if (isLooping && Number.isFinite(cycleDur) && cycleDur > 0.2) {
    const half = cycleDur * 0.5;
    if (drift > half) drift -= cycleDur;
    else if (drift < -half) drift += cycleDur;
  }
  return drift;
}

/**
 * Inserts or updates a keyframe at `time` (snapped to 0.1s).
 */
export function upsertKeyframe(
  keyframes: FacecamKeyframe[],
  time: number,
  transform: FacecamTransform,
  toleranceSec = 0.25,
): FacecamKeyframe[] {
  const snappedTime = Math.max(0, Math.round(time * 10) / 10);
  const sorted = [...keyframes].sort((a, b) => a.time - b.time);

  let nearestIdx = -1;
  let nearestDist = Infinity;
  for (let i = 0; i < sorted.length; i++) {
    const dist = Math.abs(sorted[i].time - snappedTime);
    if (dist <= toleranceSec && dist < nearestDist) {
      nearestDist = dist;
      nearestIdx = i;
    }
  }

  if (nearestIdx >= 0) {
    sorted[nearestIdx] = {
      ...sorted[nearestIdx],
      transform: { ...transform },
    };
    return sorted;
  }

  const next: FacecamKeyframe = {
    id: `kf_${Math.round(snappedTime * 10)}_${Math.random().toString(36).slice(2, 6)}`,
    time: snappedTime,
    transform: { ...transform },
  };
  return [...sorted, next].sort((a, b) => a.time - b.time);
}

export function removeKeyframe(keyframes: FacecamKeyframe[], id: string): FacecamKeyframe[] {
  if (keyframes.length <= 1) return keyframes;
  const filtered = keyframes.filter((k) => k.id !== id);
  return filtered.length > 0 ? filtered : keyframes;
}

function resolveKeyframeTransform(
  kf: FacecamKeyframe,
  mainTransform: FacecamTransform,
): FacecamTransform {
  return kf.returnsToMain ? mainTransform : kf.transform;
}

/**
 * Evaluates the facecam transform at `timeSec`.
 * Any keyframe marked `returnsToMain` dynamically tracks `mainTransform` so Main layout
 * enlargements/adjustments always apply seamlessly outside shift sections.
 */
export function interpolateFacecamTransform(
  keyframes: FacecamKeyframe[],
  mainTransform: FacecamTransform,
  timeSec: number,
): FacecamTransform {
  if (!keyframes || keyframes.length === 0) return mainTransform;
  if (keyframes.length === 1) return resolveKeyframeTransform(keyframes[0], mainTransform);

  const sorted = [...keyframes].sort((a, b) => a.time - b.time);
  if (timeSec <= sorted[0].time) return resolveKeyframeTransform(sorted[0], mainTransform);
  const last = sorted[sorted.length - 1];
  if (timeSec >= last.time) return resolveKeyframeTransform(last, mainTransform);

  for (let i = 0; i < sorted.length - 1; i++) {
    const prev = sorted[i];
    const next = sorted[i + 1];
    if (timeSec >= prev.time && timeSec <= next.time) {
      const prevTf = resolveKeyframeTransform(prev, mainTransform);
      const nextTf = resolveKeyframeTransform(next, mainTransform);
      const span = next.time - prev.time;
      if (span <= 0.001) return nextTf;

      const glideDur = span <= 0.85 ? span : Math.min(0.6, span * 0.55);
      const glideStart = next.time - glideDur;
      if (timeSec <= glideStart) {
        return prevTf;
      }

      const progress = smoothstep(glideStart, next.time, timeSec);
      return {
        x: lerp(prevTf.x, nextTf.x, progress),
        y: lerp(prevTf.y, nextTf.y, progress),
        scale: lerp(prevTf.scale, nextTf.scale, progress),
      };
    }
  }

  return resolveKeyframeTransform(last, mainTransform);
}

/**
 * Returns the active temporary shift section if `timeSec` sits inside a shift zone,
 * or `null` when the playhead is in Main Layout mode.
 */
export function findActiveShiftSection(
  keyframes: FacecamKeyframe[],
  timeSec: number,
): ActiveShiftSection | null {
  if (!keyframes || keyframes.length <= 1) return null;
  const sorted = [...keyframes].sort((a, b) => a.time - b.time);
  for (let i = 0; i < sorted.length; i++) {
    const kf = sorted[i];
    if (kf.returnsToMain || (i === 0 && kf.time <= 0.05)) continue;
    const next = sorted[i + 1];
    const returnKf = next && next.returnsToMain ? next : null;
    const endBound = next ? next.time : Infinity;
    const insideStart = timeSec >= kf.time - 0.25;
    const insideEnd = next ? timeSec < endBound - 0.05 : true;
    if (insideStart && insideEnd) {
      return { shiftKf: kf, returnKf };
    }
  }
  return null;
}

export function getShiftSections(keyframes: FacecamKeyframe[]): ShiftSectionSummary[] {
  if (!keyframes || keyframes.length <= 1) return [];
  const sorted = [...keyframes].sort((a, b) => a.time - b.time);
  const sections: ShiftSectionSummary[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const kf = sorted[i];
    if (kf.returnsToMain || (i === 0 && kf.time <= 0.05)) continue;
    const next = sorted[i + 1];
    const returnKf = next && next.returnsToMain ? next : null;
    sections.push({
      id: kf.id,
      startTime: kf.time,
      endTime: returnKf ? returnKf.time : null,
      returnId: returnKf ? returnKf.id : null,
      transform: kf.transform,
    });
  }
  return sections;
}

export function updateMainTransformInKeyframes(
  keyframes: FacecamKeyframe[],
  mainTransform: FacecamTransform,
): FacecamKeyframe[] {
  if (!keyframes || keyframes.length === 0) {
    return [{ id: 'kf_0', time: 0, transform: { ...mainTransform }, returnsToMain: true }];
  }
  return keyframes.map((kf, idx) =>
    kf.returnsToMain || (idx === 0 && kf.time <= 0.05)
      ? {
          ...kf,
          returnsToMain: true,
          transform: { ...mainTransform },
        }
      : kf,
  );
}

export function updateShiftKeyframeById(
  keyframes: FacecamKeyframe[],
  shiftId: string,
  nextTransform: FacecamTransform,
): FacecamKeyframe[] {
  return keyframes.map((kf) =>
    kf.id === shiftId ? { ...kf, transform: { ...nextTransform } } : kf,
  );
}

export function createAutoReturnShiftSection(
  keyframes: FacecamKeyframe[],
  startTimeSec: number,
  durationSec: number,
  mainTransform: FacecamTransform,
  defaultSpanSec = 3.0,
): { keyframes: FacecamKeyframe[]; shiftStart: number } {
  const safeDur = Math.max(1, durationSec);
  const baseSorted: FacecamKeyframe[] =
    keyframes.length > 0
      ? [...keyframes]
          .sort((a, b) => a.time - b.time)
          .map((kf, idx) =>
            idx === 0 && kf.time <= 0.05 ? { ...kf, returnsToMain: true, transform: { ...mainTransform } } : kf,
          )
      : [{ id: 'kf_0', time: 0, transform: { ...mainTransform }, returnsToMain: true }];

  const minShiftStart = Math.min(0.3, Math.max(0.1, safeDur - 0.5));
  const maxShiftStart = Math.max(minShiftStart, Math.round((safeDur - 0.5) * 10) / 10);
  const t = Math.round(clamp(startTimeSec, minShiftStart, maxShiftStart) * 10) / 10;

  // If a shift keyframe already sits right at `t`, keep it rather than duplicating
  const existingNear = baseSorted.find(
    (kf) => !kf.returnsToMain && kf.time > 0.05 && Math.abs(kf.time - t) <= 0.35,
  );
  if (existingNear) {
    return { keyframes: baseSorted, shiftStart: existingNear.time };
  }

  // If `t` is inside an earlier shift section, tighten that earlier return just before `t`
  const working = baseSorted.map((kf) => ({ ...kf }));
  for (let i = 0; i < working.length; i++) {
    const kf = working[i];
    if (kf.returnsToMain || (i === 0 && kf.time <= 0.05)) continue;
    const next = working[i + 1];
    if (t > kf.time + 0.35 && next && next.returnsToMain && t < next.time + 0.1) {
      next.time = Math.round(Math.max(kf.time + 0.4, t - 0.1) * 10) / 10;
    }
  }

  const nextShiftAfterT = working.find((kf) => !kf.returnsToMain && kf.time > t + 0.25);
  const maxReturn = nextShiftAfterT
    ? Math.round((nextShiftAfterT.time - 0.2) * 10) / 10
    : Math.round(safeDur * 10) / 10;

  const currentEval = interpolateFacecamTransform(working, mainTransform, t);
  const uid = Math.random().toString(36).slice(2, 6);
  const shiftKf: FacecamKeyframe = {
    id: `kf_${Math.round(t * 10)}_${uid}`,
    time: t,
    transform: { ...currentEval },
    returnsToMain: false,
  };

  const out = [...working, shiftKf];
  if (maxReturn >= t + 0.4) {
    const returnTime = Math.round(Math.min(maxReturn, t + defaultSpanSec) * 10) / 10;
    out.push({
      id: `kf_ret_${Math.round(returnTime * 10)}_${uid}`,
      time: returnTime,
      transform: { ...mainTransform },
      returnsToMain: true,
    });
  }

  return {
    keyframes: out.sort((a, b) => a.time - b.time),
    shiftStart: t,
  };
}

export function setShiftReturnTimeAtPlayhead(
  keyframes: FacecamKeyframe[],
  playheadSec: number,
  mainTransform: FacecamTransform,
  durationSec: number,
): FacecamKeyframe[] {
  const safeDur = Math.max(0.8, durationSec);
  const sorted = [...keyframes].sort((a, b) => a.time - b.time);
  const t = Math.round(clamp(playheadSec, 0.4, safeDur) * 10) / 10;

  // Prefer active shift containing playhead, else most recent shift before playhead
  let targetShiftIdx = -1;
  const active = findActiveShiftSection(sorted, t);
  if (active) {
    targetShiftIdx = sorted.findIndex((kf) => kf.id === active.shiftKf.id);
  } else {
    for (let i = sorted.length - 1; i >= 0; i--) {
      const kf = sorted[i];
      if (!kf.returnsToMain && kf.time > 0.05 && kf.time <= t - 0.35) {
        targetShiftIdx = i;
        break;
      }
    }
  }

  if (targetShiftIdx < 0) return keyframes;

  const shiftKf = sorted[targetShiftIdx];
  const nextKf = sorted[targetShiftIdx + 1];
  const nextShiftAfter = sorted.find(
    (kf, idx) => idx > targetShiftIdx && !kf.returnsToMain,
  );
  const minAllowed = Math.round((shiftKf.time + 0.4) * 10) / 10;
  const maxAllowed = nextShiftAfter
    ? Math.max(minAllowed, Math.round((nextShiftAfter.time - 0.2) * 10) / 10)
    : safeDur;
  const returnTime = Math.round(clamp(t, minAllowed, Math.max(minAllowed, maxAllowed)) * 10) / 10;

  const updated = sorted.map((kf) => ({ ...kf }));
  if (nextKf && nextKf.returnsToMain) {
    updated[targetShiftIdx + 1] = {
      ...nextKf,
      time: returnTime,
      transform: { ...mainTransform },
      returnsToMain: true,
    };
  } else {
    updated.push({
      id: `kf_ret_${Math.round(returnTime * 10)}_${Math.random().toString(36).slice(2, 6)}`,
      time: returnTime,
      transform: { ...mainTransform },
      returnsToMain: true,
    });
  }

  return updated.sort((a, b) => a.time - b.time);
}

export function deleteShiftSection(keyframes: FacecamKeyframe[], id: string): FacecamKeyframe[] {
  if (keyframes.length <= 1) return keyframes;
  const sorted = [...keyframes].sort((a, b) => a.time - b.time);
  const idx = sorted.findIndex((kf) => kf.id === id);
  if (idx < 0) return keyframes;

  const toRemove = new Set<string>();
  const clicked = sorted[idx];
  if (idx === 0 && clicked.time <= 0.05) {
    return keyframes;
  }

  if (clicked.returnsToMain) {
    toRemove.add(clicked.id);
    const prev = sorted[idx - 1];
    if (prev && !prev.returnsToMain && prev.time > 0.05) {
      toRemove.add(prev.id);
    }
  } else {
    toRemove.add(clicked.id);
    const next = sorted[idx + 1];
    if (next && next.returnsToMain) {
      toRemove.add(next.id);
    }
  }

  const remaining = sorted.filter((kf) => !toRemove.has(kf.id));
  return remaining.length > 0 ? remaining : sorted.slice(0, 1);
}

export interface SmartScreenLayoutParams {
  canvasW: number;
  canvasH: number;
  screenAspect: number;
  facecam: FacecamTransform;
  faceAspect: number;
  autoAdjust: boolean;
  paddingRatio?: number;
  manualScale?: number;
  manualWidthScale?: number;
  manualOffsetX?: number;
  manualOffsetY?: number;
  cornerRadiusRatio?: number;
}

export function clampScreenManualAdjust(next: {
  manualScale: number;
  manualWidthScale?: number;
  manualOffsetX: number;
  manualOffsetY: number;
}): {
  manualScale: number;
  manualWidthScale: number;
  manualOffsetX: number;
  manualOffsetY: number;
} {
  return {
    manualScale: clamp(next.manualScale, 0.4, 2.2),
    manualWidthScale: clamp(next.manualWidthScale ?? 1, 0.7, 1.6),
    manualOffsetX: clamp(next.manualOffsetX, -0.45, 0.45),
    manualOffsetY: clamp(next.manualOffsetY, -0.45, 0.45),
  };
}

export function computeSmartScreenLayout(params: SmartScreenLayoutParams): ScreenLayoutResult {
  const {
    canvasW,
    canvasH,
    screenAspect,
    facecam,
    faceAspect,
    autoAdjust,
    paddingRatio = 0.065,
    manualScale = 1,
    manualWidthScale = 1,
    manualOffsetX = 0,
    manualOffsetY = 0,
    cornerRadiusRatio = 0.018,
  } = params;

  const safeAspect = screenAspect > 0.1 ? screenAspect : 16 / 9;
  const canvasAspect = canvasW / Math.max(1, canvasH);
  const isPortrait = canvasAspect < 0.92;
  const basePadX = canvasW * (isPortrait ? 0.032 : paddingRatio);
  const basePadY = canvasH * (isPortrait ? 0.065 : paddingRatio);

  let leftMargin = basePadX;
  let rightMargin = basePadX;
  let topMargin = basePadY;
  let bottomMargin = basePadY;
  let portraitVerticalBias = 0.5;

  if (autoAdjust) {
    const faceRect = computeFacecamRect(canvasW, canvasH, facecam, faceAspect);
    const nx = clamp(facecam.x, 0, 1);
    const ny = clamp(facecam.y, 0, 1);

    if (isPortrait) {
      const bottomWeight = smoothstep(0.42, 0.65, ny);
      const topWeight = smoothstep(0.58, 0.35, ny);
      const faceHeadY = faceRect.centerY - faceRect.height * 0.44;
      const faceChinBottomY = faceRect.centerY + faceRect.height * 0.44;
      const faceClearTop = clamp(faceChinBottomY + canvasH * 0.022, basePadY, canvasH * 0.54);
      const faceClearBottom = clamp(canvasH - (faceHeadY - canvasH * 0.025), basePadY, canvasH * 0.56);

      topMargin = lerp(canvasH * 0.085, faceClearTop, topWeight);
      bottomMargin = lerp(canvasH * 0.085, faceClearBottom, bottomWeight);
      // Anchor screen neatly in the upper showcase band when facecam sits below (and lower band if facecam is above)
      portraitVerticalBias = lerp(lerp(0.5, 0.28, bottomWeight), 0.72, topWeight);
    } else {
      const distFromCenterX = Math.abs(nx - 0.5) * 2;
      const distFromCenterY = Math.abs(ny - 0.5) * 2;

      const leftWeight = smoothstep(0.54, 0.14, nx);
      const rightWeight = smoothstep(0.46, 0.86, nx);
      const topWeight = smoothstep(0.5, 0.16, ny);
      const bottomWeight = smoothstep(0.5, 0.84, ny);

      const personHalfW = faceRect.width * 0.34;
      const personHalfH = faceRect.height * 0.42;

      const faceRightClearance = clamp((faceRect.centerX + personHalfW) * 0.72, basePadX, canvasW * 0.42);
      const faceLeftClearance = clamp((canvasW - (faceRect.centerX - personHalfW)) * 0.72, basePadX, canvasW * 0.42);
      const faceTopClearance = clamp((faceRect.centerY + personHalfH) * 0.74, basePadY, canvasH * 0.42);
      const faceBottomClearance = clamp((canvasH - (faceRect.centerY - personHalfH)) * 0.58, basePadY, canvasH * 0.42);

      const horizontalDominance = clamp(0.45 + (distFromCenterX - distFromCenterY * 0.35), 0.35, 1);
      const verticalDominance = clamp(1 - distFromCenterX * 0.55, 0.32, 1);

      leftMargin = lerp(basePadX, faceRightClearance, leftWeight * horizontalDominance);
      rightMargin = lerp(basePadX, faceLeftClearance, rightWeight * horizontalDominance);
      topMargin = lerp(basePadY, faceTopClearance, topWeight * verticalDominance);
      bottomMargin = lerp(basePadY, faceBottomClearance, bottomWeight * verticalDominance);
    }
  }

  const availW = Math.max(canvasW * 0.32, canvasW - leftMargin - rightMargin);
  const availH = Math.max(canvasH * 0.25, canvasH - topMargin - bottomMargin);

  let width = availW;
  let height = width / safeAspect;
  if (height > availH) {
    height = availH;
    width = height * safeAspect;
  }

  const clampedScale = clamp(manualScale, 0.4, 2.2);
  const clampedWidthScale = clamp(manualWidthScale, 0.7, 1.6);
  width *= clampedScale * clampedWidthScale;
  height *= clampedScale;

  const centerX = leftMargin + availW / 2 + manualOffsetX * canvasW;
  const slackH = Math.max(0, availH - height);
  const baseCenterY = isPortrait
    ? topMargin + height / 2 + slackH * portraitVerticalBias
    : topMargin + availH / 2;
  const centerY = baseCenterY + manualOffsetY * canvasH;

  return {
    x: centerX - width / 2,
    y: centerY - height / 2,
    width,
    height,
    borderRadius: Math.round(Math.min(width, height) * cornerRadiusRatio),
  };
}

export function lerpScreenLayout(
  current: ScreenLayoutResult,
  target: ScreenLayoutResult,
  alpha: number,
): ScreenLayoutResult {
  return {
    x: lerp(current.x, target.x, alpha),
    y: lerp(current.y, target.y, alpha),
    width: lerp(current.width, target.width, alpha),
    height: lerp(current.height, target.height, alpha),
    borderRadius: lerp(current.borderRadius, target.borderRadius, alpha),
  };
}

export function snapFacecamPreset(
  preset: CornerPreset,
  scale = 0.44,
  aspectMode: AspectMode = '16:9',
): FacecamTransform {
  if (aspectMode === '9:16') {
    const portraitScale = clamp(scale, 0.28, 0.48);
    const bottomY = clamp(1 - portraitScale * 0.48, 0.74, 0.85);
    const topY = clamp(portraitScale * 0.48, 0.16, 0.26);
    switch (preset) {
      case 'bottom-left':
        return { x: 0.34, y: bottomY, scale: portraitScale };
      case 'bottom-right':
        return { x: 0.66, y: bottomY, scale: portraitScale };
      case 'top-left':
        return { x: 0.34, y: topY, scale: portraitScale };
      case 'top-right':
        return { x: 0.66, y: topY, scale: portraitScale };
    }
  }
  if (aspectMode === '1:1') {
    const sqScale = clamp(scale, 0.28, 0.46);
    switch (preset) {
      case 'bottom-left':
        return { x: 0.24, y: 0.76, scale: sqScale };
      case 'bottom-right':
        return { x: 0.76, y: 0.76, scale: sqScale };
      case 'top-left':
        return { x: 0.24, y: 0.24, scale: sqScale };
      case 'top-right':
        return { x: 0.76, y: 0.24, scale: sqScale };
    }
  }
  switch (preset) {
    case 'bottom-left':
      return { x: 0.175, y: 0.77, scale };
    case 'bottom-right':
      return { x: 0.825, y: 0.77, scale };
    case 'top-left':
      return { x: 0.175, y: 0.23, scale };
    case 'top-right':
      return { x: 0.825, y: 0.23, scale };
  }
}

export function formatTimecode(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds >= 0 ? seconds : 0;
  const mins = Math.floor(safe / 60);
  const secs = Math.floor(safe % 60);
  const tenths = Math.floor((safe % 1) * 10);
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${tenths}`;
}

export function trimSegmentEdge(
  segments: TimelineSegment[],
  segmentId: string,
  edge: 'start' | 'end',
  newTimeSec: number,
  maxTimelineDuration: number,
  minLengthSec = 0.4,
): TimelineSegment[] {
  const idx = segments.findIndex((s) => s.id === segmentId);
  if (idx < 0) return segments;
  const seg = segments[idx];
  const snapped = Math.round(newTimeSec * 10) / 10;
  const prevEnd = idx > 0 ? segments[idx - 1].end : 0;
  const nextStart = idx < segments.length - 1 ? segments[idx + 1].start : maxTimelineDuration;

  const updated = [...segments];
  if (edge === 'start') {
    const minAllowed = Math.max(prevEnd, seg.start - seg.sourceStart);
    const maxAllowed = seg.end - minLengthSec;
    const clampedStart = clamp(snapped, minAllowed, Math.max(minAllowed, maxAllowed));
    const delta = clampedStart - seg.start;
    updated[idx] = {
      ...seg,
      start: Math.round(clampedStart * 10) / 10,
      sourceStart: Math.max(0, Math.round((seg.sourceStart + delta) * 100) / 100),
    };
  } else {
    const minAllowed = seg.start + minLengthSec;
    const maxAllowed = Math.max(minAllowed, nextStart);
    const clampedEnd = clamp(snapped, minAllowed, maxAllowed);
    updated[idx] = {
      ...seg,
      end: Math.round(clampedEnd * 10) / 10,
    };
  }
  return updated;
}

export function moveSegmentInTrack(
  segments: TimelineSegment[],
  segmentId: string,
  newStartSec: number,
  maxTimelineDuration: number,
): TimelineSegment[] {
  const idx = segments.findIndex((s) => s.id === segmentId);
  if (idx < 0) return segments;
  const seg = segments[idx];
  const len = seg.end - seg.start;
  const prevEnd = idx > 0 ? segments[idx - 1].end : 0;
  const nextStart = idx < segments.length - 1 ? segments[idx + 1].start : Math.max(maxTimelineDuration, seg.end);
  const maxStart = Math.max(prevEnd, nextStart - len);
  const clampedStart = Math.round(clamp(newStartSec, prevEnd, maxStart) * 10) / 10;

  const updated = [...segments];
  updated[idx] = {
    ...seg,
    start: clampedStart,
    end: Math.round((clampedStart + len) * 10) / 10,
  };
  return updated;
}

export function computeTimelineTicks(durationSec: number, zoom: number): number[] {
  const dur = Math.max(0.5, durationSec);
  const z = clamp(zoom, 1, 20);
  const targetStep = dur / (3.4 * z);
  const niceSteps = [0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300];
  const step = niceSteps.find((s) => s >= targetStep) ?? Math.ceil(targetStep / 60) * 60;

  const ticks: number[] = [0];
  const trailingGuard = Math.max(step * 0.48, dur * 0.16);
  for (let t = step; t < dur - trailingGuard; t += step) {
    ticks.push(Math.round(t * 10) / 10);
  }
  if (dur > 0.25) ticks.push(Math.round(dur * 10) / 10);
  return ticks;
}

export function computeScreenSourceCrop(
  srcW: number,
  srcH: number,
  zoom = 1,
  panX = 0,
  panY = 0,
): { sx: number; sy: number; sw: number; sh: number } {
  const safeW = Math.max(1, srcW);
  const safeH = Math.max(1, srcH);
  const z = clamp(zoom, 1, 3);
  if (z <= 1.001) {
    return { sx: 0, sy: 0, sw: safeW, sh: safeH };
  }
  const sw = safeW / z;
  const sh = safeH / z;
  const maxOffsetX = (safeW - sw) * 0.5;
  const maxOffsetY = (safeH - sh) * 0.5;
  const sx = clamp(maxOffsetX + clamp(panX, -1, 1) * maxOffsetX, 0, safeW - sw);
  const sy = clamp(maxOffsetY + clamp(panY, -1, 1) * maxOffsetY, 0, safeH - sh);
  return { sx, sy, sw, sh };
}
