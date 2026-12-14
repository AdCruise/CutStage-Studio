import { FilesetResolver, ImageSegmenter } from '@mediapipe/tasks-vision';
import { quantizeMaskCacheBucket } from '../utils/exportPlanner';
import {
  createStabilizerWorkspace,
  stabilizeForegroundMask,
  type MaskStabilizeOptions,
  type StabilizerWorkspace,
} from '../utils/maskStabilizer';

export type SegmenterStatus = 'idle' | 'loading' | 'ready' | 'error';

const MAX_EXPORT_MASK_CACHE_ENTRIES = 1200;

type SegmenterCanvas = HTMLCanvasElement | OffscreenCanvas;
type SegmenterContext = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

function makeSegmenterCanvas(w: number, h: number): SegmenterCanvas {
  if (typeof OffscreenCanvas !== 'undefined') {
    return new OffscreenCanvas(w, h);
  }
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

export class FacecamSegmenterEngine {
  private segmenter: ImageSegmenter | null = null;
  private status: SegmenterStatus = 'idle';
  private initPromise: Promise<void> | null = null;
  private onStatusChange?: (status: SegmenterStatus) => void;

  // Offscreen processing buffers (reused every frame for zero GC jitter)
  private procCanvas: SegmenterCanvas;
  private procCtx: SegmenterContext;
  private maskCanvas: SegmenterCanvas;
  private maskCtx: SegmenterContext;
  private cutoutCanvas: SegmenterCanvas;
  private cutoutCtx: SegmenterContext;

  private workspace: StabilizerWorkspace;
  private maskImageData: ImageData;
  private maskRgba: Uint8ClampedArray;
  private monotonicTs = 0;
  private selfieChannelIndex = 0;
  private invertConfidence = false;

  // Reusable buffer avoids allocating a new Float32Array every frame during export
  private rawConfidenceBuf: Float32Array;

  // Frame & stabilized alpha-mask caches avoid redundant MediaPipe runs across loops & FPS upsampling
  private lastCacheKey = '';
  private hasCachedFrame = false;
  private hasValidMask = false;
  private fastMaskCounter = 0;
  private lastMaskTimestampMs = -1;
  private lastMaskSettingsKey = '';
  private exportMaskCache = new Map<string, Uint8Array>();
  private exportMaskSettingsKey = '';

  // 256x144 matches MediaPipe selfie_segmenter native scale while running ~38% faster than 320x180
  private readonly maskW = 256;
  private readonly maskH = 144;

  constructor(onStatusChange?: (status: SegmenterStatus) => void) {
    this.onStatusChange = onStatusChange;
    this.procCanvas = makeSegmenterCanvas(this.maskW, this.maskH);
    this.procCtx = this.procCanvas.getContext('2d', { willReadFrequently: true })!;

    this.maskCanvas = makeSegmenterCanvas(this.maskW, this.maskH);
    this.maskCtx = this.maskCanvas.getContext('2d')!;

    this.cutoutCanvas = makeSegmenterCanvas(960, 540);
    this.cutoutCtx = this.cutoutCanvas.getContext('2d')!;

    this.workspace = createStabilizerWorkspace(this.maskW, this.maskH);
    this.rawConfidenceBuf = new Float32Array(this.maskW * this.maskH);
    this.maskImageData = this.maskCtx.createImageData(this.maskW, this.maskH);
    this.maskRgba = this.maskImageData.data;

    // Pre-fill RGB=255 once so mask cache hits only copy the 36KB alpha channel
    for (let i = 0; i < this.maskRgba.length; i += 4) {
      this.maskRgba[i] = 255;
      this.maskRgba[i + 1] = 255;
      this.maskRgba[i + 2] = 255;
    }
  }

  public getStatus(): SegmenterStatus {
    return this.status;
  }

  public resetTemporalHistory(clearCachedFrame = false): void {
    this.workspace.hasPrev = false;
    this.lastMaskTimestampMs = -1;
    if (clearCachedFrame) {
      this.hasCachedFrame = false;
      this.lastCacheKey = '';
      this.hasValidMask = false;
      this.fastMaskCounter = 0;
      this.lastMaskSettingsKey = '';
      this.exportMaskCache.clear();
      this.exportMaskSettingsKey = '';
    }
  }

  public getLastCutoutCanvas(): SegmenterCanvas | null {
    return this.hasCachedFrame ? this.cutoutCanvas : null;
  }

  public async init(): Promise<void> {
    if (this.status === 'ready') return;
    if (this.initPromise) return this.initPromise;

    this.status = 'loading';
    this.onStatusChange?.('loading');

    this.initPromise = (async () => {
      try {
        const vision = await FilesetResolver.forVisionTasks('/mediapipe/wasm');
        const originalConsoleError = console.error;
        console.error = (...args: unknown[]) => {
          const first = typeof args[0] === 'string' ? args[0] : '';
          if (/^INFO:\s+Created TensorFlow Lite/i.test(first)) {
            console.info(...args);
            return;
          }
          originalConsoleError.apply(console, args);
        };

        let instance: ImageSegmenter;
        try {
          instance = await ImageSegmenter.createFromOptions(vision, {
            baseOptions: {
              modelAssetPath: '/mediapipe/selfie_segmenter.tflite',
              delegate: 'CPU',
            },
            runningMode: 'VIDEO',
            outputCategoryMask: false,
            outputConfidenceMasks: true,
          });
        } finally {
          console.error = originalConsoleError;
        }

        const labels = instance.getLabels();
        const selfieIdx = labels.findIndex((l) => /selfie|person|foreground/i.test(l));
        if (selfieIdx >= 0) {
          this.selfieChannelIndex = selfieIdx;
          this.invertConfidence = false;
        } else if (labels.length === 1 && /background/i.test(labels[0])) {
          this.selfieChannelIndex = 0;
          this.invertConfidence = true;
        } else {
          this.selfieChannelIndex = 0;
          this.invertConfidence = false;
        }

        this.segmenter = instance;
        this.resetTemporalHistory(true);
        this.status = 'ready';
        this.onStatusChange?.('ready');
      } catch (err) {
        console.warn('MediaPipe segmenter init fallback:', err);
        this.status = 'error';
        this.onStatusChange?.('error');
      }
    })();

    return this.initPromise;
  }

  /**
   * Segments `source`, passes CPU-friendly ImageData (avoiding WebGL ReadPixels stalls),
   * caches compact 36KB stabilized alpha masks across looped clips, and returns a crisp cutout canvas.
   */
  public renderCutout(
    source: CanvasImageSource,
    sourceWidth: number,
    sourceHeight: number,
    options: {
      cutoutEnabled: boolean;
      cutoutMode: 'ai' | 'chroma';
      chromaColor: string;
      chromaTolerance: number;
      maskOptions: MaskStabilizeOptions;
      mirror: boolean;
      frameKey?: string;
      fastMode?: boolean;
      isPlaying?: boolean;
      maskTimestampMs?: number;
      maxOutWidth?: number;
    maxOutHeight?: number;
    },
  ): SegmenterCanvas {
    const maxOutW = options.maxOutWidth ?? (options.fastMode ? 640 : 960);
    const maxOutH = options.maxOutHeight ?? (options.fastMode ? 360 : 540);
    const outW = Math.min(maxOutW, Math.max(320, sourceWidth));
    const outH = Math.min(maxOutH, Math.max(180, sourceHeight));

    const settingsKey = `${options.cutoutEnabled ? 1 : 0}|${options.cutoutMode}|${options.mirror ? 1 : 0}|${options.chromaColor}|${options.chromaTolerance.toFixed(2)}|${options.maskOptions.threshold.toFixed(2)}|${options.maskOptions.featherPx}|${options.maskOptions.expandPx}|${options.maskOptions.edgeTrimPx ?? 0}|${options.maskOptions.temporalStability.toFixed(2)}|${this.status}`;
    const cacheKey = options.frameKey ? `${outW}x${outH}|${options.frameKey}|${settingsKey}` : '';

    if (
      cacheKey &&
      this.hasCachedFrame &&
      cacheKey === this.lastCacheKey &&
      this.cutoutCanvas.width === outW &&
      this.cutoutCanvas.height === outH
    ) {
      return this.cutoutCanvas;
    }

    if (this.cutoutCanvas.width !== outW || this.cutoutCanvas.height !== outH) {
      this.cutoutCanvas.width = outW;
      this.cutoutCanvas.height = outH;
    }

    const ctx = this.cutoutCtx;
    ctx.clearRect(0, 0, outW, outH);

    // Draw source frame (optionally mirrored)
    ctx.save();
    if (options.mirror) {
      ctx.translate(outW, 0);
      ctx.scale(-1, 1);
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = options.fastMode ? 'low' : 'medium';
    ctx.drawImage(source, 0, 0, outW, outH);
    ctx.restore();

    if (!options.cutoutEnabled) {
      this.lastCacheKey = cacheKey;
      this.hasCachedFrame = Boolean(cacheKey);
      return this.cutoutCanvas;
    }

    if (this.exportMaskSettingsKey !== settingsKey) {
      this.exportMaskSettingsKey = settingsKey;
      this.exportMaskCache.clear();
    }

    const hasMaskTs = typeof options.maskTimestampMs === 'number';
    const maskBucketKey =
      options.fastMode && hasMaskTs
        ? String(quantizeMaskCacheBucket(options.maskTimestampMs as number, 34))
        : '';

    const cachedAlpha = maskBucketKey ? this.exportMaskCache.get(maskBucketKey) : undefined;
    if (cachedAlpha) {
      const rgba = this.maskRgba;
      const len = cachedAlpha.length;
      for (let i = 0; i < len; i++) {
        rgba[i * 4 + 3] = cachedAlpha[i];
      }
      this.maskCtx.putImageData(this.maskImageData, 0, 0);
      this.hasValidMask = true;
      if (hasMaskTs) this.lastMaskTimestampMs = options.maskTimestampMs as number;
    } else {
      const settingsMatch = this.lastMaskSettingsKey === settingsKey;
      const reuseIntervalMs = options.fastMode ? 75 : options.isPlaying ? 42 : 0;
      const deltaMs = hasMaskTs
        ? (options.maskTimestampMs as number) - this.lastMaskTimestampMs
        : 0;
      // Only reuse temporally forward frames within reuseIntervalMs (never across a loop wrap!)
      const canReuseMask =
        this.hasValidMask &&
        settingsMatch &&
        reuseIntervalMs > 0 &&
        (hasMaskTs
          ? this.lastMaskTimestampMs >= 0 && deltaMs >= 0 && deltaMs < reuseIntervalMs
          : Boolean(options.fastMode) && this.fastMaskCounter++ % 2 === 1);

      if (!canReuseMask) {
        if (hasMaskTs && this.lastMaskTimestampMs >= 0 && deltaMs < -120) {
          // Reset temporal history across backward loop seams or scrubs so stale masks don't ghost
          this.workspace.hasPrev = false;
        }
        this.lastMaskSettingsKey = settingsKey;
        if (hasMaskTs) {
          this.lastMaskTimestampMs = options.maskTimestampMs as number;
        }

        // Draw compact inference frame & read ImageData once (avoids MediaPipe WebGL ReadPixels stall)
        this.procCtx.clearRect(0, 0, this.maskW, this.maskH);
        this.procCtx.save();
        if (options.mirror) {
          this.procCtx.translate(this.maskW, 0);
          this.procCtx.scale(-1, 1);
        }
        this.procCtx.drawImage(source, 0, 0, this.maskW, this.maskH);
        this.procCtx.restore();

        const imgData = this.procCtx.getImageData(0, 0, this.maskW, this.maskH);
        let rawConfidence: Float32Array | null = null;

        if (options.cutoutMode === 'chroma') {
          rawConfidence = this.computeChromaConfidence(
            imgData.data,
            options.chromaColor,
            options.chromaTolerance,
          );
        } else if (this.segmenter && this.status === 'ready') {
          this.monotonicTs = Math.max(this.monotonicTs + 1, Math.round(performance.now()));
          const result = this.segmenter.segmentForVideo(imgData, this.monotonicTs);
          try {
            const masks = result.confidenceMasks;
            if (masks && masks.length > 0) {
              const idx = Math.min(this.selfieChannelIndex, masks.length - 1);
              const raw = masks[idx].getAsFloat32Array();
              const buf = this.rawConfidenceBuf;
              const copyLen = Math.min(buf.length, raw.length);
              if (this.invertConfidence) {
                for (let i = 0; i < copyLen; i++) buf[i] = 1 - raw[i];
              } else {
                buf.set(raw.subarray(0, copyLen));
              }
              rawConfidence = buf;
            }
          } finally {
            result.close();
          }
        }

        if (!rawConfidence) {
          ctx.save();
          ctx.globalCompositeOperation = 'destination-in';
          const grad = ctx.createRadialGradient(
            outW * 0.5,
            outH * 0.54,
            outH * 0.22,
            outW * 0.5,
            outH * 0.52,
            outH * 0.46,
          );
          grad.addColorStop(0, 'rgba(255,255,255,1)');
          grad.addColorStop(0.75, 'rgba(255,255,255,0.85)');
          grad.addColorStop(1, 'rgba(255,255,255,0)');
          ctx.fillStyle = grad;
          ctx.fillRect(0, 0, outW, outH);
          ctx.restore();
          this.hasCachedFrame = false;
          this.hasValidMask = false;
          return this.cutoutCanvas;
        }

        stabilizeForegroundMask(rawConfidence, this.workspace, options.maskOptions, this.maskRgba);
        this.maskCtx.putImageData(this.maskImageData, 0, 0);
        this.hasValidMask = true;
      }

      if (maskBucketKey && this.hasValidMask) {
        if (this.exportMaskCache.size >= MAX_EXPORT_MASK_CACHE_ENTRIES) {
          const oldest = this.exportMaskCache.keys().next().value;
          if (oldest !== undefined) this.exportMaskCache.delete(oldest);
        }
        const pixelCount = this.maskW * this.maskH;
        const alphaCopy = new Uint8Array(pixelCount);
        const rgba = this.maskRgba;
        for (let i = 0; i < pixelCount; i++) {
          alphaCopy[i] = rgba[i * 4 + 3];
        }
        this.exportMaskCache.set(maskBucketKey, alphaCopy);
      }
    }

    ctx.save();
    ctx.globalCompositeOperation = 'destination-in';
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = options.fastMode ? 'low' : 'high';
    ctx.drawImage(this.maskCanvas, 0, 0, outW, outH);
    ctx.restore();

    this.lastCacheKey = cacheKey;
    this.hasCachedFrame = Boolean(cacheKey);
    return this.cutoutCanvas;
  }

  private computeChromaConfidence(
    img: Uint8ClampedArray,
    hexColor: string,
    tolerance: number,
  ): Float32Array {
    const len = this.maskW * this.maskH;
    const out = this.rawConfidenceBuf;

    const parsed = parseHexColor(hexColor);
    const maxDist = Math.max(18, tolerance * 220);

    for (let i = 0; i < len; i++) {
      const p = i * 4;
      const dr = img[p] - parsed.r;
      const dg = img[p + 1] - parsed.g;
      const db = img[p + 2] - parsed.b;
      const dist = Math.sqrt(dr * dr + dg * dg + db * db);
      out[i] = Math.min(1, Math.max(0, (dist - maxDist * 0.55) / (maxDist * 0.65)));
    }
    return out;
  }

  public dispose(): void {
    this.exportMaskCache.clear();
    this.segmenter?.close();
    this.segmenter = null;
  }
}

function parseHexColor(hex: string): { r: number; g: number; b: number } {
  const clean = hex.replace('#', '');
  if (clean.length === 6) {
    return {
      r: parseInt(clean.slice(0, 2), 16) || 0,
      g: parseInt(clean.slice(2, 4), 16) || 255,
      b: parseInt(clean.slice(4, 6), 16) || 0,
    };
  }
  return { r: 0, g: 200, b: 83 };
}
