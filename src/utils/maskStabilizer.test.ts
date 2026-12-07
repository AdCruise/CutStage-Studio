import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createStabilizerWorkspace,
  stabilizeForegroundMask,
  DEFAULT_MASK_OPTIONS,
} from './maskStabilizer';

test('morphological closing fills interior pinholes inside a hand region', () => {
  const w = 11;
  const h = 11;
  const ws = createStabilizerWorkspace(w, h);
  const raw = new Float32Array(w * h);

  // Solid 7x7 hand block with a 1px pinhole in the middle (5,5)
  for (let y = 2; y <= 8; y++) {
    for (let x = 2; x <= 8; x++) {
      raw[y * w + x] = 0.95;
    }
  }
  raw[5 * w + 5] = 0.05;

  const out = stabilizeForegroundMask(raw, ws, {
    ...DEFAULT_MASK_OPTIONS,
    featherPx: 0,
    expandPx: 0,
    closingRadius: 1,
    temporalStability: 0,
  });

  assert.ok(out[5 * w + 5] > 0.9, 'Pinhole inside foreground block should be filled cleanly');
});

test('asymmetric temporal stabilizer reveals outstretched hand fast and resists drop-out glitch', () => {
  const w = 9;
  const h = 9;
  const ws = createStabilizerWorkspace(w, h);

  const frame1 = new Float32Array(w * h);
  for (let y = 2; y <= 6; y++) {
    for (let x = 2; x <= 6; x++) {
      frame1[y * w + x] = 0.95;
    }
  }
  stabilizeForegroundMask(frame1, ws, {
    ...DEFAULT_MASK_OPTIONS,
    featherPx: 0,
    expandPx: 0,
    closingRadius: 0,
    temporalStability: 0.8,
  });

  const frame2 = new Float32Array(frame1);
  frame2[4 * w + 1] = 0.95;
  frame2[4 * w + 4] = 0.1;

  const out2 = stabilizeForegroundMask(frame2, ws, {
    ...DEFAULT_MASK_OPTIONS,
    featherPx: 0,
    expandPx: 0,
    closingRadius: 0,
    temporalStability: 0.8,
  });

  assert.ok(out2[4 * w + 1] > 0.8, 'Newly outstretched hand pixel must appear immediately');
  assert.ok(out2[4 * w + 4] > 0.75, 'Single-frame drop-out inside hand must resist flashing background');
});

test('spatial hysteresis keeps outstretched fingers near body while rejecting detached room noise', () => {
  const w = 24;
  const h = 16;
  const ws = createStabilizerWorkspace(w, h);
  const raw = new Float32Array(w * h);

  // Core torso on left-center
  for (let y = 4; y <= 12; y++) {
    for (let x = 6; x <= 10; x++) {
      raw[y * w + x] = 0.92;
    }
  }
  // Outstretched hand/finger adjacent to torso with medium confidence (0.42)
  raw[8 * w + 11] = 0.48;
  raw[8 * w + 12] = 0.44;

  // Detached background bookshelf/clutter far to the right with similar low-medium confidence (0.42)
  raw[2 * w + 21] = 0.42;
  raw[3 * w + 22] = 0.42;

  const out = stabilizeForegroundMask(raw, ws, {
    ...DEFAULT_MASK_OPTIONS,
    threshold: 0.56,
    featherPx: 0,
    expandPx: 0,
    closingRadius: 0,
    temporalStability: 0,
  });

  assert.ok(out[8 * w + 12] > 0.5, 'Connected outstretched finger should stay visible');
  assert.ok(out[2 * w + 21] < 0.05, 'Detached room clutter far from body should stay hidden');
});

test('outRgba wipes faint room shadow halo to 0 while keeping foreground opaque', () => {
  const w = 16;
  const h = 16;
  const ws = createStabilizerWorkspace(w, h);
  const raw = new Float32Array(w * h);

  // Solid torso block
  for (let y = 4; y <= 11; y++) {
    for (let x = 5; x <= 10; x++) {
      raw[y * w + x] = 0.96;
    }
  }
  // Faint wall shadow haze next to speaker (0.28 confidence)
  raw[8 * w + 12] = 0.28;
  raw[8 * w + 13] = 0.22;

  const rgba = new Uint8ClampedArray(w * h * 4);
  stabilizeForegroundMask(raw, ws, DEFAULT_MASK_OPTIONS, rgba);

  const centerAlpha = rgba[(7 * w + 7) * 4 + 3];
  const farShadowAlpha = rgba[(8 * w + 14) * 4 + 3];

  assert.equal(centerAlpha, 255, 'Solid foreground center must stay 100% opaque');
  assert.equal(farShadowAlpha, 0, 'Faint outer shadow halo must be completely transparent');
});

test('edgeTrimPx trims outer background fringe cleanly without hollowing core', () => {
  const w = 14;
  const h = 14;
  const ws = createStabilizerWorkspace(w, h);
  const raw = new Float32Array(w * h);

  for (let y = 3; y <= 10; y++) {
    for (let x = 3; x <= 10; x++) {
      raw[y * w + x] = 0.94;
    }
  }
  // Single isolated room speck far away
  raw[1 * w + 1] = 0.72;

  const rgba = new Uint8ClampedArray(w * h * 4);
  const out = stabilizeForegroundMask(
    raw,
    ws,
    {
      ...DEFAULT_MASK_OPTIONS,
      featherPx: 0,
      closingRadius: 0,
      temporalStability: 0,
      edgeTrimPx: 1,
    },
    rgba,
  );

  assert.equal(out[1 * w + 1], 0, 'Isolated detached speck should be suppressed');
  assert.equal(rgba[(6 * w + 6) * 4 + 3], 255, 'Core speaker remains opaque');
  assert.equal(rgba[(3 * w + 3) * 4 + 3], 0, 'Outer 1px edge fringe should be trimmed');
});
