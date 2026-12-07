import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeSmartScreenLayout,
  clampFacecamTransform,
  snapFacecamPreset,
  formatTimecode,
  upsertKeyframe,
  removeKeyframe,
  interpolateFacecamTransform,
  getCanvasDimensions,
  splitSegmentsAt,
  deleteSegmentById,
  findSegmentAtTime,
  rippleDeleteSegment,
  rippleDeleteRange,
  shiftKeyframesForRippleDelete,
  trimSegmentsToDuration,
  getSourceTimeForTimeline,
  trimSegmentEdge,
  moveSegmentInTrack,
  computeTimelineTicks,
  computeScreenSourceCrop,
  findActiveShiftSection,
  getShiftSections,
  updateMainTransformInKeyframes,
  updateShiftKeyframeById,
  createAutoReturnShiftSection,
  setShiftReturnTimeAtPlayhead,
  deleteShiftSection,
  clampScreenManualAdjust,
  doesTrackExceedSource,
  resolveLoopedSourceTime,
  computeCircularDrift,
  type FacecamKeyframe,
} from './compositorMath';

test('auto-adjust shifts screen right when facecam is dragged to the left', () => {
  const layoutLeftFace = computeSmartScreenLayout({
    canvasW: 1920,
    canvasH: 1080,
    screenAspect: 16 / 9,
    facecam: { x: 0.14, y: 0.5, scale: 0.44 },
    faceAspect: 16 / 9,
    autoAdjust: true,
  });

  const layoutCenterRef = computeSmartScreenLayout({
    canvasW: 1920,
    canvasH: 1080,
    screenAspect: 16 / 9,
    facecam: { x: 0.14, y: 0.5, scale: 0.44 },
    faceAspect: 16 / 9,
    autoAdjust: false,
  });

  const centerXLeftFace = layoutLeftFace.x + layoutLeftFace.width / 2;
  const centerXUnadjusted = layoutCenterRef.x + layoutCenterRef.width / 2;
  assert.ok(centerXLeftFace > centerXUnadjusted + 80, 'Screen should shift significantly right');
  assert.ok(layoutLeftFace.width < layoutCenterRef.width, 'Screen should scale to preserve margin');
});

test('auto-adjust shifts screen left when facecam is dragged to the right', () => {
  const layoutRightFace = computeSmartScreenLayout({
    canvasW: 1920,
    canvasH: 1080,
    screenAspect: 16 / 9,
    facecam: { x: 0.86, y: 0.5, scale: 0.44 },
    faceAspect: 16 / 9,
    autoAdjust: true,
  });

  const centerX = layoutRightFace.x + layoutRightFace.width / 2;
  assert.ok(centerX < 1920 / 2 - 80, 'Screen should shift left when facecam is on right');
});

test('auto-adjust shifts screen down when facecam is dragged to the top', () => {
  const layoutTopFace = computeSmartScreenLayout({
    canvasW: 1920,
    canvasH: 1080,
    screenAspect: 16 / 9,
    facecam: { x: 0.5, y: 0.18, scale: 0.42 },
    faceAspect: 16 / 9,
    autoAdjust: true,
  });

  const centerY = layoutTopFace.y + layoutTopFace.height / 2;
  assert.ok(centerY > 1080 / 2 + 50, 'Screen should shift down when facecam is at top');
});

test('auto-adjust in 9:16 portrait places screen cleanly above bottom facecam', () => {
  const portraitBottom = computeSmartScreenLayout({
    canvasW: 1080,
    canvasH: 1920,
    screenAspect: 16 / 9,
    facecam: snapFacecamPreset('bottom-left', 0.36, '9:16'),
    faceAspect: 16 / 9,
    autoAdjust: true,
  });

  const portraitTop = computeSmartScreenLayout({
    canvasW: 1080,
    canvasH: 1920,
    screenAspect: 16 / 9,
    facecam: snapFacecamPreset('top-left', 0.36, '9:16'),
    faceAspect: 16 / 9,
    autoAdjust: true,
  });

  assert.ok(portraitBottom.y + portraitBottom.height < 1920 * 0.56, 'Screen should stay cleanly above bottom facecam');
  assert.ok(portraitBottom.y >= 1920 * 0.08 && portraitBottom.y <= 1920 * 0.25, 'Screen should sit in balanced upper showcase band');
  const portraitCenterX = portraitBottom.x + portraitBottom.width / 2;
  assert.ok(Math.abs(portraitCenterX - 540) < 2, '9:16 screen should be symmetrically centered horizontally');
  assert.ok(portraitTop.y > portraitBottom.y + 300, 'Screen should shift down when facecam moves to top');
});

test('auto-adjust preserves screen aspect ratio accurately', () => {
  const targetAspect = 16 / 10;
  const layout = computeSmartScreenLayout({
    canvasW: 1920,
    canvasH: 1080,
    screenAspect: targetAspect,
    facecam: snapFacecamPreset('bottom-left'),
    faceAspect: 16 / 9,
    autoAdjust: true,
  });

  const actualAspect = layout.width / layout.height;
  assert.ok(Math.abs(actualAspect - targetAspect) < 0.01, `Expected aspect ~${targetAspect}, got ${actualAspect}`);
});

test('clampFacecamTransform allows full 1.0 enlargement and bounds coordinates', () => {
  const clamped = clampFacecamTransform({ x: -0.5, y: 2.0, scale: 1.4 });
  assert.equal(clamped.scale, 1.0);
  assert.ok(clamped.x > 0 && clamped.x < 1);
  assert.ok(clamped.y > 0 && clamped.y < 1);
});

test('keyframes hold, smoothly transition to shifted corner, and return smoothly back', () => {
  const left = snapFacecamPreset('bottom-left', 0.44);
  const right = snapFacecamPreset('bottom-right', 0.44);

  let kfs = [{ id: 'k0', time: 0, transform: left }];
  kfs = upsertKeyframe(kfs, 5, right);
  kfs = upsertKeyframe(kfs, 10, left);

  assert.equal(kfs.length, 3);
  assert.ok(Math.abs(interpolateFacecamTransform(kfs, left, 1.5).x - left.x) < 0.001);
  assert.ok(Math.abs(interpolateFacecamTransform(kfs, left, 5.0).x - right.x) < 0.001);
  const midReturn = interpolateFacecamTransform(kfs, left, 9.7);
  assert.ok(midReturn.x < right.x && midReturn.x > left.x);
  assert.ok(Math.abs(interpolateFacecamTransform(kfs, left, 12).x - left.x) < 0.001);

  kfs = removeKeyframe(kfs, kfs[1].id);
  assert.equal(kfs.length, 2);
});

test('splitSegmentsAt and deleteSegmentById cleanly cut out mistake areas', () => {
  let segs = [{ id: 's0', start: 0, end: 18, sourceStart: 0 }];
  segs = splitSegmentsAt(segs, 5);
  assert.equal(segs.length, 2);
  segs = splitSegmentsAt(segs, 9);
  assert.equal(segs.length, 3);

  const mid = findSegmentAtTime(segs, 7);
  assert.ok(mid);
  segs = deleteSegmentById(segs, mid.id);
  assert.equal(segs.length, 2);
  assert.equal(findSegmentAtTime(segs, 7), null);
  assert.ok(findSegmentAtTime(segs, 2));
  assert.ok(findSegmentAtTime(segs, 12));
});

test('rippleDeleteSegment and rippleDeleteRange close gaps and map sourceStart seamlessly', () => {
  let segs = [{ id: 's0', start: 0, end: 18, sourceStart: 0 }];
  segs = splitSegmentsAt(segs, 4);
  segs = splitSegmentsAt(segs, 7);
  const mid = findSegmentAtTime(segs, 5.5)!;
  const res = rippleDeleteSegment(segs, mid.id)!;
  assert.equal(res.segments.length, 2);
  assert.equal(res.segments[0].end, 4);
  assert.equal(res.segments[1].start, 4);
  assert.equal(res.segments[1].end, 15);
  assert.equal(res.segments[1].sourceStart, 7);
  // Playback at timeline 5.5s should map to source time 8.5s (skipping 4..7s mistake!)
  assert.equal(getSourceTimeForTimeline(res.segments, 5.5), 8.5);

  // Synced range cut across an unsplit 0..24s screen/backdrop track
  const longTrack = [{ id: 'bg_0', start: 0, end: 24, sourceStart: 0 }];
  const cutLong = rippleDeleteRange(longTrack, 4, 7);
  assert.equal(cutLong.length, 2);
  assert.equal(cutLong[1].start, 4);
  assert.equal(cutLong[1].end, 21);
  assert.equal(cutLong[1].sourceStart, 7);

  // Keyframe shifting across ripple cut
  const shiftedKfs = shiftKeyframesForRippleDelete(
    [
      { id: 'k0', time: 0, transform: snapFacecamPreset('bottom-left') },
      { id: 'k1', time: 5, transform: snapFacecamPreset('bottom-right') },
      { id: 'k2', time: 11, transform: snapFacecamPreset('bottom-right') },
    ],
    4,
    7,
  );
  assert.equal(shiftedKfs.length, 2);
  assert.equal(shiftedKfs[1].time, 8);

  // Trim trailing backdrop cleanly when video ends at 7.6s
  const trimmed = trimSegmentsToDuration(longTrack, 7.6);
  assert.equal(trimmed[0].end, 7.6);
});

test('getCanvasDimensions returns exact sizes for 16:9, 9:16, and 1:1', () => {
  assert.deepEqual(getCanvasDimensions('16:9', '1080p'), { width: 1920, height: 1080 });
  assert.deepEqual(getCanvasDimensions('9:16', '1080p'), { width: 1080, height: 1920 });
  assert.deepEqual(getCanvasDimensions('1:1', '720p'), { width: 720, height: 720 });
});

test('formatTimecode renders MM:SS.d tabular strings', () => {
  assert.equal(formatTimecode(0), '00:00.0');
  assert.equal(formatTimecode(65.4), '01:05.4');
});

test('trimSegmentEdge trims start and end without overlapping neighbors and updates sourceStart', () => {
  const segs = [
    { id: 's1', start: 0, end: 5, sourceStart: 0 },
    { id: 's2', start: 6, end: 14, sourceStart: 6 },
  ];
  const trimmedStart = trimSegmentEdge(segs, 's2', 'start', 7.5, 18);
  assert.equal(trimmedStart[1].start, 7.5);
  assert.equal(trimmedStart[1].sourceStart, 7.5);

  const trimmedEnd = trimSegmentEdge(trimmedStart, 's2', 'end', 12, 18);
  assert.equal(trimmedEnd[1].end, 12);

  // Moving s2 into free space between 5 and 18 works smoothly
  const moved = moveSegmentInTrack(trimmedEnd, 's2', 5.5, 18);
  assert.equal(moved[1].start, 5.5);
  assert.equal(moved[1].end, 10);
});

test('computeTimelineTicks refines tick density when zoomed in and computeScreenSourceCrop crops centered', () => {
  const ticks1x = computeTimelineTicks(60, 1);
  const ticks8x = computeTimelineTicks(60, 8);
  assert.ok(ticks8x.length > ticks1x.length * 2, 'Zoomed timeline should produce finer time ruler ticks');

  const crop = computeScreenSourceCrop(1920, 1080, 2, 0, 0);
  assert.deepEqual(crop, { sx: 480, sy: 270, sw: 960, sh: 540 });
});

test('Main facecam size edits apply across the whole timeline without shrinking back', () => {
  let main = snapFacecamPreset('bottom-left', 0.44);
  let kfs: FacecamKeyframe[] = [{ id: 'kf_0', time: 0, transform: main, returnsToMain: true }];

  // User scrubs to t=8s and enlarges facecam; since no shift section exists, only Main updates
  assert.equal(findActiveShiftSection(kfs, 8.0), null);
  main = { ...main, scale: 0.85 };
  kfs = updateMainTransformInKeyframes(kfs, main);

  assert.equal(kfs.length, 1);
  assert.equal(interpolateFacecamTransform(kfs, main, 0).scale, 0.85);
  assert.equal(interpolateFacecamTransform(kfs, main, 8).scale, 0.85);
  assert.equal(interpolateFacecamTransform(kfs, main, 17).scale, 0.85);
});

test('Auto-return shift section temporarily shrinks/shifts facecam then returns dynamically to live Main', () => {
  let main = snapFacecamPreset('bottom-left', 0.82);
  let kfs: FacecamKeyframe[] = [{ id: 'kf_0', time: 0, transform: main, returnsToMain: true }];

  // Create shift section at t=4.0s on an 18s video -> defaults to 4.0s -> 7.0s
  const created = createAutoReturnShiftSection(kfs, 4.0, 18, main, 3.0);
  kfs = created.keyframes;
  assert.equal(kfs.length, 3);

  const sections = getShiftSections(kfs);
  assert.equal(sections.length, 1);
  assert.equal(sections[0].startTime, 4.0);
  assert.equal(sections[0].endTime, 7.0);

  // Inside shift section (t=5.0s), user shrinks facecam and moves to Bottom Right
  const active = findActiveShiftSection(kfs, 5.0);
  assert.ok(active);
  assert.equal(findActiveShiftSection(kfs, 2.0), null);
  assert.equal(findActiveShiftSection(kfs, 8.5), null);

  const shiftedPose = snapFacecamPreset('bottom-right', 0.34);
  kfs = updateShiftKeyframeById(kfs, active.shiftKf.id, shiftedPose);

  // Before shift: Main large size
  assert.ok(Math.abs(interpolateFacecamTransform(kfs, main, 1.5).scale - 0.82) < 0.001);
  // During shift: shifted smaller size on right
  const atMidShift = interpolateFacecamTransform(kfs, main, 5.0);
  assert.ok(Math.abs(atMidShift.scale - 0.34) < 0.001);
  assert.ok(Math.abs(atMidShift.x - shiftedPose.x) < 0.001);
  // After shift ends (t=8.5s): automatically returned to Main large size!
  assert.ok(Math.abs(interpolateFacecamTransform(kfs, main, 8.5).scale - 0.82) < 0.001);

  // If user later enlarges Main again to 0.94, both pre-shift and post-return automatically track 0.94!
  main = { ...main, scale: 0.94 };
  kfs = updateMainTransformInKeyframes(kfs, main);
  assert.ok(Math.abs(interpolateFacecamTransform(kfs, main, 1.0).scale - 0.94) < 0.001);
  assert.ok(Math.abs(interpolateFacecamTransform(kfs, main, 9.0).scale - 0.94) < 0.001);
  // Shift zone keeps its 0.34 size
  assert.ok(Math.abs(interpolateFacecamTransform(kfs, main, 5.0).scale - 0.34) < 0.001);

  // Extending return time to 10.5s with Return Here updates the section cleanly
  kfs = setShiftReturnTimeAtPlayhead(kfs, 10.5, main, 18);
  assert.equal(getShiftSections(kfs)[0].endTime, 10.5);
  assert.ok(Math.abs(interpolateFacecamTransform(kfs, main, 8.5).scale - 0.34) < 0.001);
  assert.ok(Math.abs(interpolateFacecamTransform(kfs, main, 12.0).scale - 0.94) < 0.001);

  // Deleting shift section removes both shift and auto-return keyframes, leaving Main only
  kfs = deleteShiftSection(kfs, active.shiftKf.id);
  assert.equal(kfs.length, 1);
  assert.equal(getShiftSections(kfs).length, 0);
});

test('manualWidthScale and manualScale adjust screen width and border margin cleanly', () => {
  const base = computeSmartScreenLayout({
    canvasW: 1920,
    canvasH: 1080,
    screenAspect: 16 / 9,
    facecam: snapFacecamPreset('bottom-left'),
    faceAspect: 16 / 9,
    autoAdjust: true,
    manualScale: 1,
    manualWidthScale: 1,
  });

  const wider = computeSmartScreenLayout({
    canvasW: 1920,
    canvasH: 1080,
    screenAspect: 16 / 9,
    facecam: snapFacecamPreset('bottom-left'),
    faceAspect: 16 / 9,
    autoAdjust: true,
    manualScale: 1,
    manualWidthScale: 1.25,
  });

  assert.ok(Math.abs(wider.height - base.height) < 1, 'Width scale preserves height');
  assert.ok(wider.width > base.width * 1.24, 'Width scale widens screen cleanly');

  const clamped = clampScreenManualAdjust({
    manualScale: 3.0,
    manualWidthScale: 0.2,
    manualOffsetX: 1.2,
    manualOffsetY: -1.5,
  });
  assert.equal(clamped.manualScale, 2.2);
  assert.equal(clamped.manualWidthScale, 0.7);
  assert.equal(clamped.manualOffsetX, 0.45);
  assert.equal(clamped.manualOffsetY, -0.45);
});

test('resolveLoopedSourceTime and computeCircularDrift prevent EOF bounce when short clip is expanded', () => {
  // 15s facecam expanded on timeline to 135s
  const expandedSegs = [{ id: 'fc_1', start: 0, end: 135, sourceStart: 0 }];
  assert.equal(doesTrackExceedSource(expandedSegs, 15), true);
  assert.equal(doesTrackExceedSource([{ id: 'fc_1', start: 0, end: 14, sourceStart: 0 }], 15), false);

  // At t=56s inside a 15s clip -> wraps smoothly to 11.0s
  const at56 = resolveLoopedSourceTime(56, 15);
  assert.equal(at56.looped, true);
  assert.ok(Math.abs(at56.targetSec - 11.0) < 0.001);

  // Crossing the 14.98s -> 0.02s loop seam yields tiny +0.04s drift instead of false -14.96s hard-seek trigger
  const seamDrift = computeCircularDrift(0.02, 14.98, 15, true);
  assert.ok(Math.abs(seamDrift - 0.04) < 0.001);
});
