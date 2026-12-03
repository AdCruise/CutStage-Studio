import { FilesetResolver, ImageSegmenter } from '@mediapipe/tasks-vision';
import {
  createStabilizerWorkspace,
  stabilizeForegroundMask,
  type MaskStabilizeOptions,
  type StabilizerWorkspace,
} from '../utils/maskStabilizer';

export type SegmenterStatus = 'idle' | 'loading' | 'ready' | 'error';

export class FacecamSegmenterEngine {
  private segmenter: ImageSegmenter | null = null;
  private status: SegmenterStatus = 'idle';
  private initPromise: Promise<void> | null = null;
  private onStatusChange?: (status: SegmenterStatus) => void;

  // Offscreen processing buffers (reused every frame for zero GC jitter)
  private procCanvas: HTMLCanvasElement;
  private procCtx: CanvasRenderingContext2D;
  private maskCanvas: HTMLCanvasElement;
  private maskCtx: CanvasRenderingContext2D;
  private cutoutCanvas: HTMLCanvasElement;
  private cutoutCtx: CanvasRenderingContext2D;

  private workspace: StabilizerWorkspace;
  private maskImageData: ImageData;
  private maskRgba: Uint8ClampedArray;
  private monotonicTs = 0;
  private selfieChannelIndex = 0;
  private invertConfidence = false;

  // Frame cache avoids re-running MediaPipe when paused or exporting 60fps from 24/30fps video
  private lastCacheKey = '';
  private hasCachedFrame = false;

  // 320x180 exceeds selfie_segmenter native input (256x256) while running >2.2x faster than 480x270
  private readonly maskW = 320;
  private readonly maskH = 180;

  constructor(onStatusChange?: (status: SegmenterStatus) => void) {
    this.onStatusChange = onStatusChange;
    this.procCanvas = document.createElement('canvas');
    this.procCanvas.width = this.maskW;
    this.procCanvas.height = this.maskH;
    this.procCtx = this.procCanvas.getContext('2d', { willReadFrequently: true })!;

    this.maskCanvas = document.createElement('canvas');
    this.maskCanvas.width = this.maskW;
    this.maskCanvas.height = this.maskH;
    this.maskCtx = this.maskCanvas.getContext('2d')!;

    this.cutoutCanvas = document.createElement('canvas');
    this.cutoutCanvas.width = 960;
    this.cutoutCanvas.height = 540;
    this.cutoutCtx = this.cutoutCanvas.getContext('2d')!;

    this.workspace = createStabilizerWorkspace(this.maskW, this.maskH);
    this.maskImageData = this.maskCtx.createImageData(this.maskW, this.maskH);
    this.maskRgba = this.maskImageData.data;
  }

  public getStatus(): SegmenterStatus {
    return this.status;
  }

  public resetTemporalHistory(): void {
    this.workspace.hasPrev = false;
    this.hasCachedFrame = false;
    this.lastCacheKey = '';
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
        this.resetTemporalHistory();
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
   * Segments `source` (HTMLVideoElement | HTMLCanvasElement | HTMLImageElement),
   * applies O(W*H) temporal + morphological stabilization so fast hands don't glitch
   * and dark wall shadows are removed, returning a crisp transparent cutout canvas.
   */
  public renderCutout(
    source: HTMLVideoElement | HTMLCanvasElement | HTMLImageElement,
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
    },
  ): HTMLCanvasElement {
    const outW = Math.min(960, Math.max(320, sourceWidth));
    const outH = Math.min(540, Math.max(180, sourceHeight));

    const cacheKey = options.frameKey
      ? `${outW}x${outH}|${options.frameKey}|${options.cutoutEnabled ? 1 : 0}|${options.cutoutMode}|${options.mirror ? 1 : 0}|${options.chromaColor}|${options.chromaTolerance.toFixed(2)}|${options.maskOptions.threshold.toFixed(2)}|${options.maskOptions.featherPx}|${options.maskOptions.expandPx}|${options.maskOptions.temporalStability.toFixed(2)}|${this.status}`
      : '';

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

    // Draw full-res source (optionally mirrored)
    ctx.save();
    if (options.mirror) {
      ctx.translate(outW, 0);
      ctx.scale(-1, 1);
    }
    ctx.drawImage(source, 0, 0, outW, outH);
    ctx.restore();

    if (!options.cutoutEnabled) {
      this.lastCacheKey = cacheKey;
      this.hasCachedFrame = Boolean(cacheKey);
      return this.cutoutCanvas;
    }

    // Draw compact inference frame
    this.procCtx.clearRect(0, 0, this.maskW, this.maskH);
    this.procCtx.save();
    if (options.mirror) {
      this.procCtx.translate(this.maskW, 0);
      this.procCtx.scale(-1, 1);
    }
    this.procCtx.drawImage(source, 0, 0, this.maskW, this.maskH);
    this.procCtx.restore();

    let rawConfidence: Float32Array | null = null;

    if (options.cutoutMode === 'chroma') {
      rawConfidence = this.computeChromaConfidence(options.chromaColor, options.chromaTolerance);
    } else if (this.segmenter && this.status === 'ready') {
      this.monotonicTs = Math.max(this.monotonicTs + 1, Math.round(performance.now()));
      const result = this.segmenter.segmentForVideo(this.procCanvas, this.monotonicTs);
      try {
        const masks = result.confidenceMasks;
        if (masks && masks.length > 0) {
          const idx = Math.min(this.selfieChannelIndex, masks.length - 1);
          const raw = masks[idx].getAsFloat32Array();
          if (this.invertConfidence) {
            const flipped = new Float32Array(raw.length);
            for (let i = 0; i < raw.length; i++) flipped[i] = 1 - raw[i];
            rawConfidence = flipped;
          } else {
            // Copy slice before result.close() frees WASM memory
            rawConfidence = new Float32Array(raw);
          }
        }
      } finally {
        result.close();
      }
    }

    if (!rawConfidence) {
      // Soft feathered portrait vignette while AI model initializes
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
      return this.cutoutCanvas;
    }

    // Run O(W*H) temporal + morphological stabilization pipeline
    stabilizeForegroundMask(rawConfidence, this.workspace, options.maskOptions, this.maskRgba);

    // Upload stabilized alpha mask and composite onto cutout canvas
    this.maskCtx.putImageData(this.maskImageData, 0, 0);

    ctx.save();
    ctx.globalCompositeOperation = 'destination-in';
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(this.maskCanvas, 0, 0, outW, outH);
    ctx.restore();

    this.lastCacheKey = cacheKey;
    this.hasCachedFrame = Boolean(cacheKey);
    return this.cutoutCanvas;
  }

  private computeChromaConfidence(hexColor: string, tolerance: number): Float32Array {
    const img = this.procCtx.getImageData(0, 0, this.maskW, this.maskH).data;
    const len = this.maskW * this.maskH;
    const out = new Float32Array(len);

    const parsed = parseHexColor(hexColor);
    const maxDist = Math.max(18, tolerance * 220);

    for (let i = 0; i < len; i++) {
      const p = i * 4;
      const dr = img[p] - parsed.r;
      const dg = img[p + 1] - parsed.g;
      const db = img[p + 2] - parsed.b;
      const dist = Math.sqrt(dr * dr + dg * dg + db * db);
      // 0 = matches background color (transparent), 1 = foreground subject
      out[i] = Math.min(1, Math.max(0, (dist - maxDist * 0.55) / (maxDist * 0.65)));
    }
    return out;
  }

  public dispose(): void {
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
