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
  const minY = clamp(Math.min(0.16, normHalfH * 0.45), 0.1, 0.25);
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
  return kept.sort((a, b) => a.time - b.time);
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

/**
 * Evaluates the facecam transform at `timeSec`.
 */
export function interpolateFacecamTransform(
  keyframes: FacecamKeyframe[],
  fallbackTransform: FacecamTransform,
  timeSec: number,
): FacecamTransform {
  if (!keyframes || keyframes.length === 0) return fallbackTransform;
  if (keyframes.length === 1) return keyframes[0].transform;

  const sorted = [...keyframes].sort((a, b) => a.time - b.time);
  if (timeSec <= sorted[0].time) return sorted[0].transform;
  const last = sorted[sorted.length - 1];
  if (timeSec >= last.time) return last.transform;

  for (let i = 0; i < sorted.length - 1; i++) {
    const prev = sorted[i];
    const next = sorted[i + 1];
    if (timeSec >= prev.time && timeSec <= next.time) {
      const span = next.time - prev.time;
      if (span <= 0.001) return next.transform;

      const glideDur = span <= 0.85 ? span : Math.min(0.6, span * 0.55);
      const glideStart = next.time - glideDur;
      if (timeSec <= glideStart) {
        return prev.transform;
      }

      const progress = smoothstep(glideStart, next.time, timeSec);
      return {
        x: lerp(prev.transform.x, next.transform.x, progress),
        y: lerp(prev.transform.y, next.transform.y, progress),
        scale: lerp(prev.transform.scale, next.transform.scale, progress),
      };
    }
  }

  return last.transform;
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
  manualOffsetX?: number;
  manualOffsetY?: number;
  cornerRadiusRatio?: number;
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
    manualOffsetX = 0,
    manualOffsetY = 0,
    cornerRadiusRatio = 0.018,
  } = params;

  const safeAspect = screenAspect > 0.1 ? screenAspect : 16 / 9;
  const canvasAspect = canvasW / Math.max(1, canvasH);
  const isPortrait = canvasAspect < 0.92;
  const basePadX = canvasW * (isPortrait ? 0.045 : paddingRatio);
  const basePadY = canvasH * (isPortrait ? 0.045 : paddingRatio);

  let leftMargin = basePadX;
  let rightMargin = basePadX;
  let topMargin = basePadY;
  let bottomMargin = basePadY;

  if (autoAdjust) {
    const faceRect = computeFacecamRect(canvasW, canvasH, facecam, faceAspect);
    const nx = clamp(facecam.x, 0, 1);
    const ny = clamp(facecam.y, 0, 1);

    if (isPortrait) {
      const bottomWeight = smoothstep(0.38, 0.72, ny);
      const topWeight = smoothstep(0.62, 0.28, ny);
      const faceClearTop = clamp(faceRect.centerY + faceRect.height * 0.36, basePadY, canvasH * 0.56);
      const faceClearBottom = clamp(canvasH - (faceRect.centerY - faceRect.height * 0.38), basePadY, canvasH * 0.56);

      topMargin = lerp(basePadY * 1.4, faceClearTop, topWeight);
      bottomMargin = lerp(basePadY, faceClearBottom, bottomWeight);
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

  width *= clamp(manualScale, 0.55, 1.15);
  height *= clamp(manualScale, 0.55, 1.15);

  const centerX = leftMargin + availW / 2 + manualOffsetX * canvasW;
  const centerY = topMargin + availH / 2 + manualOffsetY * canvasH;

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
    const portraitScale = clamp(scale, 0.26, 0.44);
    switch (preset) {
      case 'bottom-left':
        return { x: 0.32, y: 0.78, scale: portraitScale };
      case 'bottom-right':
        return { x: 0.68, y: 0.78, scale: portraitScale };
      case 'top-left':
        return { x: 0.32, y: 0.22, scale: portraitScale };
      case 'top-right':
        return { x: 0.68, y: 0.22, scale: portraitScale };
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
