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

  assert.ok(portraitBottom.y + portraitBottom.height < 1920 * 0.62, 'Screen should stay in top portion');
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
