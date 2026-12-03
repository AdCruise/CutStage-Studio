import type { EditorProjectState } from '../types/editor';
import {
  computeFacecamRect,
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

export class StudioCompositor {
  private bgCacheCanvas: HTMLCanvasElement;
  private bgCacheCtx: CanvasRenderingContext2D;
  private bgCacheKey = '';
  private screenShadowCanvas: HTMLCanvasElement;
  private screenShadowCtx: CanvasRenderingContext2D;
  private screenShadowKey = '';
  private lastRenderTimeSec = -1;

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
    this.bgCacheCanvas = document.createElement('canvas');
    this.bgCacheCanvas.width = 640;
    this.bgCacheCanvas.height = 360;
    this.bgCacheCtx = this.bgCacheCanvas.getContext('2d')!;

    this.screenShadowCanvas = document.createElement('canvas');
    this.screenShadowCanvas.width = 640;
    this.screenShadowCanvas.height = 360;
    this.screenShadowCtx = this.screenShadowCanvas.getContext('2d')!;
  }

  public snapLayoutImmediate(): void {
    this.smoothedScreenLayout = null;
  }

  public renderFrame(
    ctx: CanvasRenderingContext2D,
    canvasW: number,
    canvasH: number,
    state: EditorProjectState,
    timeSec: number,
    media: MediaElementsPool,
    segmenter: FacecamSegmenterEngine,
    options?: { showSelectionOverlay?: boolean; isDraggingFace?: boolean; immediateLayout?: boolean },
  ): void {
    // Reset temporal mask history if user scrubbed or looped to prevent ghost artifacts
    if (this.lastRenderTimeSec >= 0 && Math.abs(timeSec - this.lastRenderTimeSec) > 0.35) {
      segmenter.resetTemporalHistory();
    }
    this.lastRenderTimeSec = timeSec;

    const activeBgSeg = findSegmentAtTime(state.background.segments, timeSec);
    const activeScreenSeg =
      state.screen.kind !== 'none' ? findSegmentAtTime(state.screen.segments, timeSec) : null;
    const activeFaceSeg =
      state.facecam.kind !== 'none' ? findSegmentAtTime(state.facecam.segments, timeSec) : null;
    const hasActiveFacecam = Boolean(activeFaceSeg);

    // 1. LAYER 1: BACKGROUND (cached for static/blurred backgrounds, #000000 when deleted)
    if (activeBgSeg) {
      this.drawBackground(ctx, canvasW, canvasH, state, media);
    } else {
      ctx.fillStyle = '#000000';
      ctx.fillRect(0, 0, canvasW, canvasH);
    }

    // Evaluate timed facecam transform (interpolates smoothly between keyframes)
    const activeFaceTransform = options?.isDraggingFace
      ? state.facecam.transform
      : interpolateFacecamTransform(state.facecam.keyframes, state.facecam.transform, timeSec);

    // 2. COMPUTE SMART SCREEN LAYOUT (auto-expands if facecam is deleted/cut in this area)
    const targetScreenLayout = computeSmartScreenLayout({
      canvasW,
      canvasH,
      screenAspect: state.screen.aspect || 16 / 9,
      facecam: activeFaceTransform,
      faceAspect: state.facecam.aspect || 16 / 9,
      autoAdjust: state.autoAdjustScreen && hasActiveFacecam,
      manualScale: state.screen.manualScale,
      manualOffsetX: state.screen.manualOffsetX,
      manualOffsetY: state.screen.manualOffsetY,
    });

    if (options?.immediateLayout || !this.smoothedScreenLayout) {
      this.smoothedScreenLayout = targetScreenLayout;
    } else {
      this.smoothedScreenLayout = lerpScreenLayout(this.smoothedScreenLayout, targetScreenLayout, 0.24);
    }

    const screenLayout = this.smoothedScreenLayout;
    const refBasis = Math.max(canvasW, canvasH);
    screenLayout.borderRadius = state.screen.cornerRadius * (refBasis / 1920);
    this.lastScreenLayout = { ...screenLayout };

    // 3. LAYER 2: SCREEN RECORDING (only when screen clip is active in this segment)
    if (activeScreenSeg) {
      this.drawScreenLayer(ctx, canvasW, canvasH, state, media, screenLayout);
    }

    // 4. LAYER 3: FACECAM CUTOUT (shadow-free, crisp blending over screen & backdrop)
    if (activeFaceSeg) {
      const faceRect = computeFacecamRect(canvasW, canvasH, activeFaceTransform, state.facecam.aspect || 16 / 9);
      this.lastFaceRect = {
        x: faceRect.x,
        y: faceRect.y,
        width: faceRect.width,
        height: faceRect.height,
      };

      if (state.facecam.kind === 'video' && media.facecamVideo && media.facecamVideo.readyState >= 2) {
        const faceSource = media.facecamVideo;
        const faceSrcW = media.facecamVideo.videoWidth || 960;
        const faceSrcH = media.facecamVideo.videoHeight || 540;
        const frameKey = `vid:${state.facecam.mediaUrl || ''}:${Math.round(media.facecamVideo.currentTime * 1000)}`;

        const cutoutCanvas = segmenter.renderCutout(faceSource, faceSrcW, faceSrcH, {
          cutoutEnabled: state.facecam.cutoutEnabled,
          cutoutMode: state.facecam.cutoutMode,
          chromaColor: state.facecam.chromaColor,
          chromaTolerance: state.facecam.chromaTolerance,
          maskOptions: state.facecam.maskOptions,
          mirror: state.facecam.mirror,
          frameKey,
        });

        ctx.save();
        if (!state.facecam.cutoutEnabled) {
          ctx.beginPath();
          ctx.roundRect(faceRect.x, faceRect.y, faceRect.width, faceRect.height, 14 * (refBasis / 1920));
          ctx.clip();
        }
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(cutoutCanvas, faceRect.x, faceRect.y, faceRect.width, faceRect.height);
        ctx.restore();
      }

      // 5. INTERACTIVE CAPCUT-STYLE SELECTION OVERLAY (never rendered in final export!)
      if (options?.showSelectionOverlay) {
        this.drawSelectionOverlay(ctx, faceRect, options.isDraggingFace ?? false);
      }
    }
  }

  private drawBackground(
    ctx: CanvasRenderingContext2D,
    canvasW: number,
    canvasH: number,
    state: EditorProjectState,
    media: MediaElementsPool,
  ): void {
    const bg = state.background;
    const isVideoBg = bg.kind === 'video' && media.bgVideo && media.bgVideo.readyState >= 2;

    if (!isVideoBg) {
      const imgReady =
        bg.kind === 'image' &&
        media.bgImage &&
        media.bgImage.complete &&
        media.bgImage.naturalWidth > 0;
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

    this.paintBackgroundSurface(ctx, canvasW, canvasH, state, media.bgVideo);
  }

  private paintBackgroundSurface(
    ctx: CanvasRenderingContext2D,
    canvasW: number,
    canvasH: number,
    state: EditorProjectState,
    mediaEl: HTMLVideoElement | HTMLImageElement | null,
  ): void {
    const bg = state.background;
    ctx.save();

    let drawnMedia = false;
    if (mediaEl) {
      const srcW = mediaEl instanceof HTMLVideoElement ? mediaEl.videoWidth : mediaEl.naturalWidth;
      const srcH = mediaEl instanceof HTMLVideoElement ? mediaEl.videoHeight : mediaEl.naturalHeight;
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
    ctx: CanvasRenderingContext2D,
    canvasW: number,
    canvasH: number,
    state: EditorProjectState,
    media: MediaElementsPool,
    layout: ScreenLayoutResult,
  ): void {
    const { x, y, width, height, borderRadius } = layout;
    const hasScreenMedia =
      (state.screen.kind === 'video' && media.screenVideo && media.screenVideo.readyState >= 2) ||
      (state.screen.kind === 'image' &&
        media.screenImage &&
        media.screenImage.complete &&
        media.screenImage.naturalWidth > 0);
    if (!hasScreenMedia) return;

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
    ctx.imageSmoothingQuality = 'high';

    if (state.screen.kind === 'video' && media.screenVideo && media.screenVideo.readyState >= 2) {
      ctx.drawImage(media.screenVideo, x, y, width, height);
    } else if (
      state.screen.kind === 'image' &&
      media.screenImage &&
      media.screenImage.complete &&
      media.screenImage.naturalWidth > 0
    ) {
      ctx.drawImage(media.screenImage, x, y, width, height);
    }

    // Crisp subtle inner bezel stroke
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
    ctx.lineWidth = Math.max(1, width * 0.0015);
    ctx.stroke();
    ctx.restore();
  }

  private drawSelectionOverlay(
    ctx: CanvasRenderingContext2D,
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
}
