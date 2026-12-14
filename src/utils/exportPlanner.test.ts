import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildAudioMixSpans,
  buildTrackSourceRuns,
  clampStereoMixBuffers,
  mixAudioSampleIntoStereo,
  quantizeMaskCacheBucket,
} from './exportPlanner';

test('buildTrackSourceRuns groups continuous frames into single run and splits on loops or gaps', () => {
  const segs = [
    { id: 's1', start: 0, end: 2.5, sourceStart: 0 },
    { id: 's2', start: 3.5, end: 5.0, sourceStart: 6.5 },
  ];
  const runs = buildTrackSourceRuns(segs, 50, 10, 10, false);
  assert.equal(runs.length, 2);
  assert.equal(runs[0].frames[0].timelineIdx, 0);
  assert.equal(runs[0].frames[runs[0].frames.length - 1].timelineIdx, 25);
  assert.equal(runs[1].frames[0].timelineIdx, 35);
  assert.ok(runs[1].minSourceSec >= 6.49);
});

test('buildTrackSourceRuns handles short looped clips cleanly across cycles', () => {
  const segs = [{ id: 'fc', start: 0, end: 6, sourceStart: 0 }];
  const runs = buildTrackSourceRuns(segs, 60, 10, 2.5, true);
  assert.ok(runs.length >= 2);
  assert.equal(runs[0].frames[0].sourceSec, 0);
  assert.ok(runs[1].minSourceSec < 0.25);
});

test('buildAudioMixSpans unrolls looped segments and respects export duration', () => {
  const spans = buildAudioMixSpans(
    [{ id: 'fc', start: 0, end: 7, sourceStart: 1.0 }],
    6.5,
    3.0,
  );
  assert.equal(spans.length, 3);
  assert.deepEqual(spans[0], { timelineStartSec: 0, sourceStartSec: 1.0, durationSec: 2.0 });
  assert.deepEqual(spans[1], { timelineStartSec: 2.0, sourceStartSec: 0, durationSec: 3.0 });
  assert.deepEqual(spans[2], { timelineStartSec: 5.0, sourceStartSec: 0, durationSec: 1.5 });
});

test('mixAudioSampleIntoStereo upmixes mono, resamples 24kHz->48kHz, applies volume, and clamps', () => {
  const srcRate = 24000;
  const dstRate = 48000;
  const srcMono = new Float32Array(240);
  srcMono.fill(0.8);
  const dstL = new Float32Array(480);
  const dstR = new Float32Array(480);

  mixAudioSampleIntoStereo(
    [srcMono],
    srcRate,
    0,
    240,
    { timelineStartSec: 0, sourceStartSec: 0, durationSec: 0.01 },
    0.75,
    dstL,
    dstR,
    dstRate,
  );

  // Add second track pushing amplitude > 1.0 to verify clampStereoMixBuffers
  mixAudioSampleIntoStereo(
    [srcMono],
    srcRate,
    0,
    240,
    { timelineStartSec: 0, sourceStartSec: 0, durationSec: 0.01 },
    0.8,
    dstL,
    dstR,
    dstRate,
  );
  assert.ok(dstL[100] > 1.0);
  assert.ok(Math.abs(dstL[100] - dstR[100]) < 1e-5);

  clampStereoMixBuffers(dstL, dstR);
  assert.equal(dstL[100], 1);
  assert.equal(dstR[100], 1);
});

test('quantizeMaskCacheBucket maps close source timestamps into the same bucket', () => {
  const b1 = quantizeMaskCacheBucket(1020, 34);
  const b2 = quantizeMaskCacheBucket(1026, 34);
  const b3 = quantizeMaskCacheBucket(1088, 34);
  assert.equal(b1, b2);
  assert.notEqual(b1, b3);
});
