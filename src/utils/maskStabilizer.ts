export interface MaskStabilizeOptions {
  /** Confidence threshold center (0.1..0.85), lower keeps more of fast hands */
  threshold: number;
  /** Edge feathering radius in mask pixels (0..6) */
  featherPx: number;
  /** Outward foreground expansion in mask pixels (0..4) to protect moving fingers */
  expandPx: number;
  /** Temporal stability (0..0.95): higher prevents single-frame glitches/flicker */
  temporalStability: number;
  /** Morphological closing radius (0..3) to seal pinholes inside hands/body */
  closingRadius: number;
  /** Optional inward edge cleanup in pixels (0..2) to strip background fringe */
  edgeTrimPx?: number;
}

export const DEFAULT_MASK_OPTIONS: MaskStabilizeOptions = {
  threshold: 0.58,
  featherPx: 1,
  expandPx: 0,
  temporalStability: 0.72,
  closingRadius: 2,
  edgeTrimPx: 0,
};

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function smoothstepRamp(edge0: number, edge1: number, x: number): number {
  if (edge1 <= edge0) return x >= edge0 ? 1 : 0;
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

/**
 * O(W * H) separable 1D monotonic-deque max/min filter for fast morphological dilate/erode.
 */
function morphPass(
  src: Float32Array,
  dst: Float32Array,
  width: number,
  height: number,
  radius: number,
  isDilate: boolean,
  tmp: Float32Array,
  deque: Int32Array,
): void {
  if (radius <= 0) {
    dst.set(src);
    return;
  }

  // Horizontal pass: src -> tmp
  for (let y = 0; y < height; y++) {
    const rowOffset = y * width;
    let head = 0;
    let tail = 0;
    const limit = width + radius;

    for (let p = 0; p < limit; p++) {
      if (p < width) {
        const val = src[rowOffset + p];
        if (isDilate) {
          while (tail > head && val >= src[rowOffset + deque[tail - 1]]) tail--;
        } else {
          while (tail > head && val <= src[rowOffset + deque[tail - 1]]) tail--;
        }
        deque[tail++] = p;
      }

      const outX = p - radius;
      if (outX >= 0) {
        const minValid = outX - radius;
        while (head < tail && deque[head] < minValid) head++;
        tmp[rowOffset + outX] = src[rowOffset + deque[head]];
      }
    }
  }

  // Vertical pass: tmp -> dst
  for (let x = 0; x < width; x++) {
    let head = 0;
    let tail = 0;
    const limit = height + radius;

    for (let p = 0; p < limit; p++) {
      if (p < height) {
        const val = tmp[p * width + x];
        if (isDilate) {
          while (tail > head && val >= tmp[deque[tail - 1] * width + x]) tail--;
        } else {
          while (tail > head && val <= tmp[deque[tail - 1] * width + x]) tail--;
        }
        deque[tail++] = p;
      }

      const outY = p - radius;
      if (outY >= 0) {
        const minValid = outY - radius;
        while (head < tail && deque[head] < minValid) head++;
        dst[outY * width + x] = tmp[deque[head] * width + x];
      }
    }
  }
}

/**
 * O(W * H) separable sliding-window box blur for smooth edge feathering.
 */
function boxBlur(
  src: Float32Array,
  dst: Float32Array,
  width: number,
  height: number,
  radius: number,
  tmp: Float32Array,
): void {
  if (radius <= 0) {
    dst.set(src);
    return;
  }

  const initSpanX = Math.min(radius, width - 1);
  for (let y = 0; y < height; y++) {
    const rowOffset = y * width;
    let sum = 0;
    for (let k = 0; k <= initSpanX; k++) {
      sum += src[rowOffset + k];
    }
    for (let x = 0; x < width; x++) {
      const lo = x - radius;
      const hi = x + radius;
      if (x > 0) {
        if (hi < width) sum += src[rowOffset + hi];
        if (lo - 1 >= 0) sum -= src[rowOffset + lo - 1];
      }
      const count = Math.min(width - 1, hi) - Math.max(0, lo) + 1;
      tmp[rowOffset + x] = sum / count;
    }
  }

  const initSpanY = Math.min(radius, height - 1);
  for (let x = 0; x < width; x++) {
    let sum = 0;
    for (let k = 0; k <= initSpanY; k++) {
      sum += tmp[k * width + x];
    }
    for (let y = 0; y < height; y++) {
      const lo = y - radius;
      const hi = y + radius;
      if (y > 0) {
        if (hi < height) sum += tmp[hi * width + x];
        if (lo - 1 >= 0) sum -= tmp[(lo - 1) * width + x];
      }
      const count = Math.min(height - 1, hi) - Math.max(0, lo) + 1;
      dst[y * width + x] = sum / count;
    }
  }
}

export interface StabilizerWorkspace {
  width: number;
  height: number;
  prevStabilized: Float32Array;
  bufA: Float32Array;
  bufB: Float32Array;
  coreMask: Float32Array;
  tmp: Float32Array;
  deque: Int32Array;
  hasPrev: boolean;
}

export function createStabilizerWorkspace(width: number, height: number): StabilizerWorkspace {
  const len = width * height;
  return {
    width,
    height,
    prevStabilized: new Float32Array(len),
    bufA: new Float32Array(len),
    bufB: new Float32Array(len),
    coreMask: new Float32Array(len),
    tmp: new Float32Array(len),
    deque: new Int32Array(Math.max(width, height)),
    hasPrev: false,
  };
}

/**
 * Runs a fast O(W*H), hand-protecting, shadow-free mask stabilization pass:
 * 1. Tight spatial hysteresis hand gate: protects connected fingers/hands while stripping
 *    room clutter, chair edges, and wall shadows behind the speaker.
 * 2. Detached speck suppression outside the speaker core.
 * 3. Morphological closing seals interior pinholes inside outstretched hands/torso.
 * 4. Asymmetric temporal stabilization responds immediately to new hand motion
 *    while rejecting single-frame drop-outs/background flicker.
 * 5. Optional edge trim / expansion + smooth feathering + high alpha floor to wipe edge halos.
 */
export function stabilizeForegroundMask(
  rawConfidence: Float32Array,
  workspace: StabilizerWorkspace,
  options: MaskStabilizeOptions,
  outRgba?: Uint8ClampedArray,
): Float32Array {
  const { width, height, prevStabilized, bufA, bufB, coreMask, tmp, deque } = workspace;
  const len = width * height;

  const thresh = clamp01(options.threshold);
  const seedLow = Math.max(0.22, thresh);
  const seedHigh = Math.min(0.95, thresh + 0.16);

  // Tight hand-reach gate: identify strong core foreground (>= 0.78) and dilate 2..3px
  // so outstretched fingers stay crisp without pulling in room walls around head/shoulders.
  const handReachRadius = Math.max(2, Math.min(3, Math.round(Math.min(width, height) * 0.018)));
  for (let i = 0; i < len; i++) {
    bufB[i] = rawConfidence[i] >= 0.78 ? 1 : 0;
  }
  morphPass(bufB, coreMask, width, height, handReachRadius, true, tmp, deque);

  const handLow = Math.max(0.24, thresh - 0.21);
  const handHigh = Math.min(0.86, thresh - 0.04);

  for (let i = 0; i < len; i++) {
    const raw = rawConfidence[i];
    if (coreMask[i] > 0.5) {
      bufA[i] = smoothstepRamp(handLow, handHigh, raw);
    } else {
      bufA[i] = smoothstepRamp(seedLow, seedHigh, raw);
    }
  }

  // Step 1b: Suppress isolated detached background specks outside speaker core
  for (let y = 1; y < height - 1; y++) {
    const row = y * width;
    for (let x = 1; x < width - 1; x++) {
      const i = row + x;
      if (bufA[i] > 0.05 && coreMask[i] <= 0.5) {
        let support = 0;
        if (bufA[i - 1] > 0.45) support++;
        if (bufA[i + 1] > 0.45) support++;
        if (bufA[i - width] > 0.45) support++;
        if (bufA[i + width] > 0.45) support++;
        if (support <= 1) bufA[i] = 0;
      }
    }
  }

  // Step 2: Morphological closing (dilate -> erode) to fill interior hand/arm holes
  const closeR = Math.max(0, Math.round(options.closingRadius));
  if (closeR > 0) {
    morphPass(bufA, bufB, width, height, closeR, true, tmp, deque);
    morphPass(bufB, bufA, width, height, closeR, false, tmp, deque);
  }

  // Step 3: Asymmetric temporal stabilization
  const stability = clamp01(options.temporalStability);
  if (workspace.hasPrev && stability > 0) {
    const fastAttack = 1 - stability * 0.12;
    const slowDecay = 1 - stability * 0.72;

    for (let y = 0; y < height; y++) {
      const row = y * width;
      for (let x = 0; x < width; x++) {
        const i = row + x;
        const curr = bufA[i];
        const prev = prevStabilized[i];
        if (curr >= prev) {
          const jump = curr - prev;
          const blend = jump > 0.25 ? 0.98 : fastAttack;
          bufB[i] = prev + (curr - prev) * blend;
        } else {
          let solidNeighbors = 0;
          if (x > 0 && bufA[i - 1] > 0.6) solidNeighbors++;
          if (x < width - 1 && bufA[i + 1] > 0.6) solidNeighbors++;
          if (y > 0 && bufA[i - width] > 0.6) solidNeighbors++;
          if (y < height - 1 && bufA[i + width] > 0.6) solidNeighbors++;

          const decayFactor = solidNeighbors >= 3 ? slowDecay * 0.3 : slowDecay;
          bufB[i] = prev + (curr - prev) * decayFactor;
        }
      }
    }
    prevStabilized.set(bufB);
  } else {
    bufB.set(bufA);
    prevStabilized.set(bufA);
    workspace.hasPrev = true;
  }

  // Step 4: Optional inward edge trim (de-fringe) or outward hand expansion
  const trimR = Math.max(0, Math.min(2, Math.round(options.edgeTrimPx ?? 0)));
  const expandR = Math.max(0, Math.round(options.expandPx));
  if (trimR > 0) {
    morphPass(bufB, bufA, width, height, trimR, false, tmp, deque);
  } else if (expandR > 0) {
    morphPass(bufB, bufA, width, height, expandR, true, tmp, deque);
  } else {
    bufA.set(bufB);
  }

  // Step 5: Smooth O(W*H) separable feathering
  const featherR = Math.max(0, Math.round(options.featherPx));
  if (featherR > 0) {
    boxBlur(bufA, bufB, width, height, featherR, tmp);
  } else {
    bufB.set(bufA);
  }

  if (outRgba) {
    for (let i = 0; i < len; i++) {
      // Wipe faint <22% alpha wall/shadow haze cleanly to 0 for crisp background replacement
      const clean = bufB[i] < 0.22 ? 0 : smoothstepRamp(0.22, 0.84, bufB[i]);
      const a = Math.round(clean * 255);
      const p = i * 4;
      outRgba[p] = 255;
      outRgba[p + 1] = 255;
      outRgba[p + 2] = 255;
      outRgba[p + 3] = a;
    }
  }

  return bufB;
}
