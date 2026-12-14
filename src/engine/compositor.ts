import type { EditorProjectState } from '../types/editor';
import {
  computeFacecamRect,
  computeScreenSourceCrop,
  computeSmartScreenLayout,
  findSegmentAtTime,
  interpolateFacecamTransform,
  lerpScreenLayout,
  type ScreenLayoutResult,
} from '../utils/compositorMath';
import type { FacecamSegmenterEngine } from './segmenter';

export interface MediaElementsPool {
  screenVideo: HTMLVideoElement | null;
  screenImage: HTMLImageElement | null;
  facecamVideo: HTMLVideoElement | null;
  bgVideo: HTMLVideoElement | null;
  bgImage: HTMLImageElement | null;
}

export type AnyCanvas = HTMLCanvasElement | OffscreenCanvas;
export type AnyCanvas2DContext = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

function createScratchCanvas(w: number, h: number): AnyCanvas {
  if (typeof OffscreenCanvas !== 'undefined') {
    return new OffscreenCanvas(w, h);
  }
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

export class StudioCompositor {
  private bgCacheCanvas: AnyCanvas;
  private bgCacheCtx: AnyCanvas2DContext;
  private bgCacheKey = '';
  private screenShadowCanvas: AnyCanvas;
  private screenShadowCtx: AnyCanvas2DContext;
  private screenShadowKey = '';
  private lastScreenFrameCanvas: AnyCanvas;
  private lastScreenFrameCtx: AnyCanvas2DContext;
  private lastScreenFrameUrl = '';
  private hasLastScreenFrame = false;
  private lastFaceMediaUrl = '';
  private lastRenderTimeSec = -1;
  private lastCanvasDimsKey = '';

  private smoothedScreenLayout: ScreenLayoutResult | null = null;
  public lastScreenLayout: ScreenLayoutResult = {
    x: 100,
    y: 80,
    width: 1200,
    height: 675,
    borderRadius: 16,
  };
  public lastFaceRect: { x: number; y: number; width: number; height: number } = {
    x: 0,
    y: 0,
    width: 300,
    height: 200,
  };

  constructor() {
    this.bgCacheCanvas = createScratchCanvas(640, 360);
    this.bgCacheCtx = this.bgCacheCanvas.getContext('2d')!;

    this.screenShadowCanvas = createScratchCanvas(640, 360);
    this.screenShadowCtx = this.screenShadowCanvas.getContext('2d')!;

    this.lastScreenFrameCanvas = createScratchCanvas(960, 540);
    this.lastScreenFrameCtx = this.lastScreenFrameCanvas.getContext('2d')!;
  }

  public snapLayoutImmediate(): void {
    this.smoothedScreenLayout = null;
  }

  public renderFrame(
    ctx: AnyCanvas2DContext,
    canvasW: number,
    canvasH: number,
    state: EditorProjectState,
    timeSec: number,
    media: MediaElementsPool,
    segmenter: FacecamSegmenterEngine,
    options?: {
      showSelectionOverlay?: boolean;
      selectedLayer?: 'facecam' | 'screen';
      isDraggingFace?: boolean;
      isPlaying?: boolean;
      immediateLayout?: boolean;
      fastExport?: boolean;
      exportTimestampMs?: number;
      faceSourceTimestampMs?: number;
      screenFrameOverride?: CanvasImageSource | null;
      screenOverrideW?: number;
      screenOverrideH?: number;
      faceFrameOverride?: CanvasImageSource | null;
      faceOverrideW?: number;
      faceOverrideH?: number;
      bgFrameOverride?: CanvasImageSource | null;
      bgOverrideW?: number;
      bgOverrideH?: number;
    },
  ): void {
    // Reset temporal mask smoothing only on true scrubs/jumps while keeping cached frame fallback
    if (this.lastRenderTimeSec >= 0 && Math.abs(timeSec - this.lastRenderTimeSec) > 0.65) {
      segmenter.resetTemporalHistory(false);
    }
    this.lastRenderTimeSec = timeSec;

    const evalTime =
      state.duration > 0.02 && timeSec >= state.duration - 0.001
        ? state.duration - 0.001
        : timeSec;

    const activeBgSeg = findSegmentAtTime(state.background.segments, evalTime);
    const activeScreenSeg =
      state.screen.kind !== 'none' ? findSegmentAtTime(state.screen.segments, evalTime) : null;
    const activeFaceSeg =
      state.facecam.kind !== 'none' ? findSegmentAtTime(state.facecam.segments, evalTime) : null;
    const hasActiveFacecam = Boolean(activeFaceSeg);

    // 1. LAYER 1: BACKGROUND (solid/gradient painted directly so it never blanks on context reset, #000000 when deleted)
    if (activeBgSeg) {
      this.drawBackground(ctx, canvasW, canvasH, state, media, options?.bgFrameOverride, options?.bgOverrideW, options?.bgOverrideH);
    } else {
      ctx.fillStyle = '#000000';
      ctx.fillRect(0, 0, canvasW, canvasH);
    }

    // Evaluate timed facecam transform (dynamically resolves shift sections & live Main layout)
    const activeFaceTransform = interpolateFacecamTransform(
      state.facecam.keyframes,
      state.facecam.transform,
      timeSec,
    );

    // 2. COMPUTE SMART SCREEN LAYOUT (auto-expands if facecam is deleted/cut in this area)
    const targetScreenLayout = computeSmartScreenLayout({
      canvasW,
      canvasH,
      screenAspect: state.screen.aspect || 16 / 9,
      facecam: activeFaceTransform,
      faceAspect: state.facecam.aspect || 16 / 9,
      autoAdjust: state.autoAdjustScreen && hasActiveFacecam,
      manualScale: state.screen.manualScale,
      manualWidthScale: state.screen.manualWidthScale ?? 1,
      manualOffsetX: state.screen.manualOffsetX,
      manualOffsetY: state.screen.manualOffsetY,
    });

    const dimsKey = `${canvasW}x${canvasH}`;
    const canvasDimsChanged = this.lastCanvasDimsKey !== dimsKey;
    this.lastCanvasDimsKey = dimsKey;

    if (options?.immediateLayout || canvasDimsChanged || !this.smoothedScreenLayout) {
      this.smoothedScreenLayout = targetScreenLayout;
    } else {
      this.smoothedScreenLayout = lerpScreenLayout(this.smoothedScreenLayout, targetScreenLayout, 0.24);
    }

    const screenLayout = this.smoothedScreenLayout;
    const refBasis = Math.max(canvasW, canvasH);
    screenLayout.borderRadius = state.screen.cornerRadius * (refBasis / 1920);
    this.lastScreenLayout = { ...screenLayout };

    if ((state.screen.mediaUrl || '') !== this.lastScreenFrameUrl) {
      this.lastScreenFrameUrl = state.screen.mediaUrl || '';
      this.hasLastScreenFrame = false;
    }
    if ((state.facecam.mediaUrl || '') !== this.lastFaceMediaUrl) {
      this.lastFaceMediaUrl = state.facecam.mediaUrl || '';
    }

    // 3. LAYER 2: SCREEN RECORDING (only when screen clip is active in this segment)
    if (activeScreenSeg) {
      this.drawScreenLayer(
        ctx,
        canvasW,
        canvasH,
        state,
        media,
        screenLayout,
        Boolean(options?.fastExport),
        options?.screenFrameOverride,
        options?.screenOverrideW,
        options?.screenOverrideH,
      );
    }

    // 4. LAYER 3: FACECAM CUTOUT (shadow-free, crisp blending + hold last valid frame across seeks so it never flashes)
    if (activeFaceSeg) {
      const faceRect = computeFacecamRect(canvasW, canvasH, activeFaceTransform, state.facecam.aspect || 16 / 9);
      this.lastFaceRect = {
        x: faceRect.x,
        y: faceRect.y,
        width: faceRect.width,
        height: faceRect.height,
      };

      if (state.facecam.kind === 'video' && (options?.faceFrameOverride || media.facecamVideo)) {
        let cutoutToDraw: CanvasImageSource | null = null;
        const largeCutout = activeFaceTransform.scale > 0.55;
        if (options?.faceFrameOverride) {
          const faceSrcW = options.faceOverrideW || 960;
          const faceSrcH = options.faceOverrideH || 540;
          const faceSourceTs =
            options.faceSourceTimestampMs ?? options.exportTimestampMs ?? Math.round(timeSec * 1000);
          const frameKey = `exp:${state.facecam.mediaUrl || ''}:${faceSourceTs}`;

          cutoutToDraw = segmenter.renderCutout(options.faceFrameOverride, faceSrcW, faceSrcH, {
            cutoutEnabled: state.facecam.cutoutEnabled,
            cutoutMode: state.facecam.cutoutMode,
            chromaColor: state.facecam.chromaColor,
            chromaTolerance: state.facecam.chromaTolerance,
            maskOptions: state.facecam.maskOptions,
            mirror: state.facecam.mirror,
            frameKey,
            fastMode: Boolean(options?.fastExport),
            maskTimestampMs: faceSourceTs,
            maxOutWidth: largeCutout ? 960 : 640,
            maxOutHeight: largeCutout ? 540 : 360,
          });
        } else if (media.facecamVideo && media.facecamVideo.readyState >= 2) {
          const faceSource = media.facecamVideo;
          const faceSrcW = media.facecamVideo.videoWidth || 960;
          const faceSrcH = media.facecamVideo.videoHeight || 540;
          const videoTsMs = Math.round(media.facecamVideo.currentTime * 1000);
          const frameKey = `vid:${state.facecam.mediaUrl || ''}:${videoTsMs}`;

          cutoutToDraw = segmenter.renderCutout(faceSource, faceSrcW, faceSrcH, {
            cutoutEnabled: state.facecam.cutoutEnabled,
            cutoutMode: state.facecam.cutoutMode,
            chromaColor: state.facecam.chromaColor,
            chromaTolerance: state.facecam.chromaTolerance,
            maskOptions: state.facecam.maskOptions,
            mirror: state.facecam.mirror,
            frameKey,
            fastMode: Boolean(options?.fastExport),
            isPlaying: Boolean(options?.isPlaying),
            maskTimestampMs: videoTsMs,
          });
        } else {
          // Video is temporarily seeking — draw last decoded cutout instead of flashing invisible!
          cutoutToDraw = segmenter.getLastCutoutCanvas();
        }

        if (cutoutToDraw) {
          ctx.save();
          if (!state.facecam.cutoutEnabled) {
            ctx.beginPath();
            ctx.roundRect(faceRect.x, faceRect.y, faceRect.width, faceRect.height, 14 * (refBasis / 1920));
            ctx.clip();
          }
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = options?.fastExport ? 'medium' : 'high';
          ctx.drawImage(cutoutToDraw, faceRect.x, faceRect.y, faceRect.width, faceRect.height);
          ctx.restore();
        }
      }

      // 5. INTERACTIVE CAPCUT-STYLE SELECTION OVERLAY (never rendered in final export!)
      if (options?.showSelectionOverlay && options.selectedLayer !== 'screen') {
        this.drawSelectionOverlay(ctx, faceRect, options.isDraggingFace ?? false);
      }
    }

    if (options?.showSelectionOverlay && options.selectedLayer === 'screen' && activeScreenSeg) {
      this.drawScreenSelectionOverlay(ctx, screenLayout, options.isDraggingFace ?? false);
    }
  }

  private drawBackground(
    ctx: AnyCanvas2DContext,
    canvasW: number,
    canvasH: number,
    state: EditorProjectState,
    media: MediaElementsPool,
    bgFrameOverride?: CanvasImageSource | null,
    bgOverrideW?: number,
    bgOverrideH?: number,
  ): void {
    const bg = state.background;
    const isVideoBg =
      bg.kind === 'video' &&
      (Boolean(bgFrameOverride) || (Boolean(media.bgVideo) && media.bgVideo!.readyState >= 2));

    if (!isVideoBg) {
      const imgReady =
        bg.kind === 'image' &&
        media.bgImage &&
        media.bgImage.complete &&
        media.bgImage.naturalWidth > 0;

      // Paint solid/gradient presets directly on ctx (0.02ms, immune to offscreen canvas resets)
      if (!imgReady && bg.blur <= 0) {
        this.paintBackgroundSurface(ctx, canvasW, canvasH, state, null);
        return;
      }

      const cacheKey = `${canvasW}x${canvasH}|${bg.kind}|${bg.mediaUrl || ''}|${bg.color}|${bg.gradient?.join(',') || ''}|${bg.blur}|${bg.dim}|${imgReady ? 1 : 0}`;

      if (this.bgCacheKey !== cacheKey) {
        if (this.bgCacheCanvas.width !== canvasW || this.bgCacheCanvas.height !== canvasH) {
          this.bgCacheCanvas.width = canvasW;
          this.bgCacheCanvas.height = canvasH;
        }
        const bctx = this.bgCacheCtx;
        bctx.clearRect(0, 0, canvasW, canvasH);
        this.paintBackgroundSurface(
          bctx,
          canvasW,
          canvasH,
          state,
          imgReady ? media.bgImage : null,
        );
        this.bgCacheKey = cacheKey;
      }

      ctx.drawImage(this.bgCacheCanvas, 0, 0);
      return;
    }

    if (bgFrameOverride) {
      this.paintBackgroundSurface(ctx, canvasW, canvasH, state, bgFrameOverride, bgOverrideW, bgOverrideH);
    } else {
      this.paintBackgroundSurface(ctx, canvasW, canvasH, state, media.bgVideo);
    }
  }

  private paintBackgroundSurface(
    ctx: AnyCanvas2DContext,
    canvasW: number,
    canvasH: number,
    state: EditorProjectState,
    mediaEl: CanvasImageSource | null,
    explicitW?: number,
    explicitH?: number,
  ): void {
    const bg = state.background;
    ctx.save();

    let drawnMedia = false;
    if (mediaEl) {
      const srcW =
        explicitW ||
        (mediaEl instanceof HTMLVideoElement
          ? mediaEl.videoWidth
          : mediaEl instanceof HTMLImageElement
            ? mediaEl.naturalWidth
            : 0);
      const srcH =
        explicitH ||
        (mediaEl instanceof HTMLVideoElement
          ? mediaEl.videoHeight
          : mediaEl instanceof HTMLImageElement
            ? mediaEl.naturalHeight
            : 0);
      if (srcW > 0 && srcH > 0) {
        const scale = Math.max(canvasW / srcW, canvasH / srcH);
        const dw = srcW * scale;
        const dh = srcH * scale;
        const dx = (canvasW - dw) / 2;
        const dy = (canvasH - dh) / 2;
        if (bg.blur > 0) {
          ctx.filter = `blur(${Math.round(bg.blur * (canvasW / 1920))}px)`;
          ctx.drawImage(mediaEl, dx - 24, dy - 24, dw + 48, dh + 48);
          ctx.filter = 'none';
        } else {
          ctx.drawImage(mediaEl, dx, dy, dw, dh);
        }
        drawnMedia = true;
      }
    }

    if (!drawnMedia) {
      if (bg.gradient) {
        const grad = ctx.createLinearGradient(0, 0, canvasW, canvasH);
        grad.addColorStop(0, bg.gradient[0]);
        grad.addColorStop(1, bg.gradient[1]);
        ctx.fillStyle = grad;
      } else {
        ctx.fillStyle = bg.color || '#EA4C89';
      }
      ctx.fillRect(0, 0, canvasW, canvasH);
    }

    if (bg.dim > 0) {
      ctx.fillStyle = `rgba(0, 0, 0, ${Math.min(0.75, bg.dim)})`;
      ctx.fillRect(0, 0, canvasW, canvasH);
    }

    ctx.restore();
  }

  private drawScreenLayer(
    ctx: AnyCanvas2DContext,
    canvasW: number,
    canvasH: number,
    state: EditorProjectState,
    media: MediaElementsPool,
    layout: ScreenLayoutResult,
    fastExport = false,
    screenFrameOverride?: CanvasImageSource | null,
    screenOverrideW?: number,
    screenOverrideH?: number,
  ): void {
    const { x, y, width, height, borderRadius } = layout;
    const hasOverride = Boolean(state.screen.kind === 'video' && screenFrameOverride);
    const videoReady = Boolean(state.screen.kind === 'video' && media.screenVideo && media.screenVideo.readyState >= 2);
    const videoCachedFallback = Boolean(state.screen.kind === 'video' && media.screenVideo && this.hasLastScreenFrame);
    const imageReady = Boolean(
      state.screen.kind === 'image' &&
        media.screenImage &&
        media.screenImage.complete &&
        media.screenImage.naturalWidth > 0,
    );
    if (!hasOverride && !videoReady && !videoCachedFallback && !imageReady) return;

    if (state.screen.shadow) {
      const shadowKey = `${canvasW}x${canvasH}|${Math.round(x)},${Math.round(y)},${Math.round(width)},${Math.round(height)},${Math.round(borderRadius)}`;
      if (this.screenShadowKey !== shadowKey) {
        const sw = Math.max(1, Math.round(canvasW * 0.5));
        const sh = Math.max(1, Math.round(canvasH * 0.5));
        if (this.screenShadowCanvas.width !== sw || this.screenShadowCanvas.height !== sh) {
          this.screenShadowCanvas.width = sw;
          this.screenShadowCanvas.height = sh;
        }
        const sctx = this.screenShadowCtx;
        sctx.clearRect(0, 0, sw, sh);
        sctx.save();
        sctx.shadowColor = 'rgba(0, 0, 0, 0.42)';
        sctx.shadowBlur = Math.round(width * 0.016);
        sctx.shadowOffsetX = 0;
        sctx.shadowOffsetY = Math.round(height * 0.01);
        sctx.fillStyle = '#0D1017';
        sctx.beginPath();
        sctx.roundRect(x * 0.5, y * 0.5, width * 0.5, height * 0.5, borderRadius * 0.5);
        sctx.fill();
        sctx.restore();
        this.screenShadowKey = shadowKey;
      }
      ctx.drawImage(this.screenShadowCanvas, 0, 0, canvasW, canvasH);
    }

    ctx.save();
    ctx.beginPath();
    ctx.roundRect(x, y, width, height, borderRadius);
    ctx.clip();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = fastExport ? 'medium' : 'high';

    if (hasOverride && screenFrameOverride) {
      const crop = computeScreenSourceCrop(
        screenOverrideW || 1920,
        screenOverrideH || 1080,
        state.screen.contentZoom ?? 1,
        state.screen.contentPanX ?? 0,
        state.screen.contentPanY ?? 0,
      );
      ctx.drawImage(screenFrameOverride, crop.sx, crop.sy, crop.sw, crop.sh, x, y, width, height);
    } else if (videoReady && media.screenVideo) {
      const sv = media.screenVideo;
      if (!fastExport) {
        const cw = Math.min(1280, Math.max(320, sv.videoWidth || 960));
        const ch = Math.min(720, Math.max(180, sv.videoHeight || 540));
        if (this.lastScreenFrameCanvas.width !== cw || this.lastScreenFrameCanvas.height !== ch) {
          this.lastScreenFrameCanvas.width = cw;
          this.lastScreenFrameCanvas.height = ch;
        }
        this.lastScreenFrameCtx.drawImage(sv, 0, 0, cw, ch);
        this.hasLastScreenFrame = true;
      }
      const crop = computeScreenSourceCrop(
        sv.videoWidth || 1920,
        sv.videoHeight || 1080,
        state.screen.contentZoom ?? 1,
        state.screen.contentPanX ?? 0,
        state.screen.contentPanY ?? 0,
      );
      ctx.drawImage(sv, crop.sx, crop.sy, crop.sw, crop.sh, x, y, width, height);
    } else if (videoCachedFallback) {
      const cached = this.lastScreenFrameCanvas;
      const crop = computeScreenSourceCrop(
        cached.width,
        cached.height,
        state.screen.contentZoom ?? 1,
        state.screen.contentPanX ?? 0,
        state.screen.contentPanY ?? 0,
      );
      ctx.drawImage(cached, crop.sx, crop.sy, crop.sw, crop.sh, x, y, width, height);
    } else if (imageReady && media.screenImage) {
      const si = media.screenImage;
      const crop = computeScreenSourceCrop(
        si.naturalWidth,
        si.naturalHeight,
        state.screen.contentZoom ?? 1,
        state.screen.contentPanX ?? 0,
        state.screen.contentPanY ?? 0,
      );
      ctx.drawImage(si, crop.sx, crop.sy, crop.sw, crop.sh, x, y, width, height);
    }

    // Crisp subtle inner bezel stroke
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
    ctx.lineWidth = Math.max(1, width * 0.0015);
    ctx.stroke();
    ctx.restore();
  }

  private drawSelectionOverlay(
    ctx: AnyCanvas2DContext,
    faceRect: { x: number; y: number; width: number; height: number },
    isDragging: boolean,
  ): void {
    ctx.save();
    const cw = ctx.canvas.width;
    const ch = ctx.canvas.height;
    const padX = faceRect.width * 0.14;
    const padY = faceRect.height * 0.05;

    const rawLeft = faceRect.x + padX;
    const rawTop = faceRect.y + padY;
    const rawRight = faceRect.x + faceRect.width - padX;
    const rawBottom = faceRect.y + faceRect.height - padY;

    const bx = Math.max(8, rawLeft);
    const by = Math.max(8, rawTop);
    const br = Math.min(cw - 8, rawRight);
    const bb = Math.min(ch - 8, rawBottom);
    const bw = Math.max(24, br - bx);
    const bh = Math.max(24, bb - by);

    ctx.strokeStyle = isDragging ? '#00D4C8' : 'rgba(0, 212, 200, 0.7)';
    ctx.lineWidth = isDragging ? 2.5 : 1.5;
    ctx.setLineDash(isDragging ? [] : [6, 4]);
    ctx.strokeRect(bx, by, bw, bh);
    ctx.setLineDash([]);

    // Corner resize handles
    const handleSize = 9;
    const corners = [
      [bx, by],
      [bx + bw, by],
      [bx, by + bh],
      [bx + bw, by + bh],
    ];
    ctx.fillStyle = '#FFFFFF';
    ctx.strokeStyle = '#00D4C8';
    ctx.lineWidth = 2;
    for (const [cx, cy] of corners) {
      ctx.beginPath();
      ctx.arc(cx, cy, handleSize / 2, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
    ctx.restore();
  }

  private drawScreenSelectionOverlay(
    ctx: AnyCanvas2DContext,
    layout: ScreenLayoutResult,
    isDragging: boolean,
  ): void {
    ctx.save();
    const cw = ctx.canvas.width;
    const ch = ctx.canvas.height;
    const bx = Math.max(6, layout.x);
    const by = Math.max(6, layout.y);
    const br = Math.min(cw - 6, layout.x + layout.width);
    const bb = Math.min(ch - 6, layout.y + layout.height);
    const bw = Math.max(24, br - bx);
    const bh = Math.max(24, bb - by);

    ctx.strokeStyle = isDragging ? '#00E5D6' : 'rgba(0, 229, 214, 0.85)';
    ctx.lineWidth = isDragging ? 2.5 : 1.75;
    ctx.setLineDash(isDragging ? [] : [6, 4]);
    ctx.strokeRect(bx, by, bw, bh);
    ctx.setLineDash([]);

    // Corner resize handles (scale whole screen bolder/smaller)
    const corners = [
      [bx, by],
      [bx + bw, by],
      [bx, by + bh],
      [bx + bw, by + bh],
    ];
    ctx.fillStyle = '#FFFFFF';
    ctx.strokeStyle = '#00E5D6';
    ctx.lineWidth = 2.5;
    for (const [cx, cy] of corners) {
      ctx.beginPath();
      ctx.arc(cx, cy, 6, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }

    // Side width-adjust pills (make wider / narrower)
    const midY = by + bh / 2;
    for (const ex of [bx, bx + bw]) {
      ctx.beginPath();
      ctx.roundRect(ex - 3.5, midY - 13, 7, 26, 3.5);
      ctx.fill();
      ctx.stroke();
    }
    ctx.restore();
  }
}
