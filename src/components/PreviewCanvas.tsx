import React, { useRef, useState } from 'react';
import {
  Play,
  Pause,
  Undo2,
  Redo2,
  Maximize2,
  SquareDashedMousePointer,
  Diamond,
  Trash2,
} from 'lucide-react';
import {
  clampFacecamTransform,
  formatTimecode,
  getAspectRatioValue,
  getCanvasDimensions,
  type AspectMode,
  type FacecamTransform,
} from '../utils/compositorMath';

interface ScreenManualAdjust {
  manualScale: number;
  manualWidthScale: number;
  manualOffsetX: number;
  manualOffsetY: number;
}

interface PreviewCanvasProps {
  canvasRef: React.RefObject<HTMLCanvasElement | null>;
  aspectMode: AspectMode;
  hasActiveFacecam: boolean;
  hasActiveScreen: boolean;
  selectedCanvasLayer: 'facecam' | 'screen';
  activeFacecamTransform: FacecamTransform;
  faceAspect: number;
  screenManualAdjust: ScreenManualAdjust;
  showGuides: boolean;
  isPlaying: boolean;
  currentTime: number;
  duration: number;
  keyframeCount: number;
  hasKeyframeAtPlayhead: boolean;
  canUndo: boolean;
  canRedo: boolean;
  screenLayoutMetrics: { x: number; y: number; width: number; height: number };
  onTogglePlay: () => void;
  onOpenFullscreen: () => void;
  onToggleKeyframe: () => void;
  onDeleteKeyframeAtPlayhead: () => void;
  onUndo: () => void;
  onRedo: () => void;
  onToggleGuides: () => void;
  onSelectCanvasLayer: (layer: 'facecam' | 'screen') => void;
  onChangeFacecamTransform: (next: FacecamTransform, commitHistory?: boolean) => void;
  onChangeScreenManualAdjust: (
    next: {
      manualScale: number;
      manualWidthScale?: number;
      manualOffsetX: number;
      manualOffsetY: number;
    },
    commitHistory?: boolean,
  ) => void;
  onDraggingChange: (dragging: boolean) => void;
}

type DragMode = 'face-move' | 'face-resize' | 'screen-move' | 'screen-resize' | 'screen-resize-x' | null;

export const PreviewCanvas: React.FC<PreviewCanvasProps> = ({
  canvasRef,
  aspectMode,
  hasActiveFacecam,
  hasActiveScreen,
  selectedCanvasLayer,
  activeFacecamTransform,
  faceAspect,
  screenManualAdjust,
  showGuides,
  isPlaying,
  currentTime,
  duration,
  keyframeCount,
  hasKeyframeAtPlayhead,
  canUndo,
  canRedo,
  screenLayoutMetrics,
  onTogglePlay,
  onOpenFullscreen,
  onToggleKeyframe,
  onDeleteKeyframeAtPlayhead,
  onUndo,
  onRedo,
  onToggleGuides,
  onSelectCanvasLayer,
  onChangeFacecamTransform,
  onChangeScreenManualAdjust,
  onDraggingChange,
}) => {
  const dragModeRef = useRef<DragMode>(null);
  const dragStartRef = useRef<{
    clientX: number;
    clientY: number;
    startFaceTransform: FacecamTransform;
    startScreenAdjust: ScreenManualAdjust;
    screenCenterNorm: { cx: number; cy: number };
    screenEdgeSide: -1 | 1;
    rect: DOMRect;
  } | null>(null);
  const latestFaceTransformRef = useRef<FacecamTransform>(activeFacecamTransform);
  const latestScreenAdjustRef = useRef<ScreenManualAdjust>(screenManualAdjust);
  const [cursorStyle, setCursorStyle] = useState<
    'grab' | 'grabbing' | 'nwse-resize' | 'ew-resize' | 'default'
  >('grab');

  const canvasAspect = getAspectRatioValue(aspectMode);
  const canvasDims = getCanvasDimensions(aspectMode, 'preview');

  const getNormalizedCoords = (clientX: number, clientY: number, rect: DOMRect) => ({
    nx: (clientX - rect.left) / Math.max(1, rect.width),
    ny: (clientY - rect.top) / Math.max(1, rect.height),
  });

  const getScreenNormalizedBox = () => {
    const ds = canvasRef.current?.dataset;
    const rawW = ds?.screenW !== undefined && Number.isFinite(Number(ds.screenW)) ? Number(ds.screenW) : screenLayoutMetrics.width;
    const rawH = ds?.screenH !== undefined && Number.isFinite(Number(ds.screenH)) ? Number(ds.screenH) : screenLayoutMetrics.height;
    const rawX = ds?.screenX !== undefined && Number.isFinite(Number(ds.screenX)) ? Number(ds.screenX) : screenLayoutMetrics.x;
    const rawY = ds?.screenY !== undefined && Number.isFinite(Number(ds.screenY)) ? Number(ds.screenY) : screenLayoutMetrics.y;
    const wNorm = Math.max(0.05, rawW / Math.max(1, canvasDims.width));
    const hNorm = Math.max(0.05, rawH / Math.max(1, canvasDims.height));
    const xNorm = rawX / Math.max(1, canvasDims.width);
    const yNorm = rawY / Math.max(1, canvasDims.height);
    const bx = Math.max(6 / Math.max(1, canvasDims.width), xNorm);
    const by = Math.max(6 / Math.max(1, canvasDims.height), yNorm);
    const br = Math.min(1 - 6 / Math.max(1, canvasDims.width), xNorm + wNorm);
    const bb = Math.min(1 - 6 / Math.max(1, canvasDims.height), yNorm + hNorm);
    return {
      x: bx,
      y: by,
      r: br,
      b: bb,
      cx: xNorm + wNorm * 0.5,
      cy: yNorm + hNorm * 0.5,
    };
  };

  const isNearFaceCornerHandle = (nx: number, ny: number): boolean => {
    const halfH = activeFacecamTransform.scale * 0.5;
    const halfW = ((activeFacecamTransform.scale * faceAspect) / canvasAspect) * 0.5;
    const bx = Math.max(0.01, activeFacecamTransform.x - halfW * 0.72);
    const by = Math.max(0.01, activeFacecamTransform.y - halfH * 0.9);
    const br = Math.min(0.99, activeFacecamTransform.x + halfW * 0.72);
    const bb = Math.min(0.99, activeFacecamTransform.y + halfH * 0.9);

    const corners = [
      [bx, by],
      [br, by],
      [bx, bb],
      [br, bb],
    ];
    return corners.some(([cx, cy]) => Math.hypot(nx - cx, ny - cy) < 0.045);
  };

  const isInsideFaceBox = (nx: number, ny: number): boolean => {
    const halfH = activeFacecamTransform.scale * 0.5;
    const halfW = ((activeFacecamTransform.scale * faceAspect) / canvasAspect) * 0.5;
    return (
      Math.abs(nx - activeFacecamTransform.x) <= halfW * 0.92 &&
      Math.abs(ny - activeFacecamTransform.y) <= halfH * 0.96
    );
  };

  const getScreenHandleHit = (
    nx: number,
    ny: number,
  ): { mode: 'screen-resize' | 'screen-resize-x' | 'screen-move'; side: -1 | 1 } | null => {
    if (!hasActiveScreen) return null;
    const box = getScreenNormalizedBox();
    const corners = [
      [box.x, box.y],
      [box.r, box.y],
      [box.x, box.b],
      [box.r, box.b],
    ];
    const cornerRadius = aspectMode === '9:16' ? 0.055 : 0.05;
    if (corners.some(([cx, cy]) => Math.hypot((nx - cx) * canvasAspect, ny - cy) < cornerRadius)) {
      return { mode: 'screen-resize', side: 1 };
    }
    const midY = (box.y + box.b) * 0.5;
    const edgeTolX = aspectMode === '9:16' ? 0.065 : 0.04;
    if (Math.abs(ny - midY) < 0.1) {
      if (Math.abs(nx - box.x) < edgeTolX) return { mode: 'screen-resize-x', side: -1 };
      if (Math.abs(nx - box.r) < edgeTolX) return { mode: 'screen-resize-x', side: 1 };
    }
    if (nx >= box.x && nx <= box.r && ny >= box.y && ny <= box.b) {
      return { mode: 'screen-move', side: 1 };
    }
    return null;
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!hasActiveFacecam && !hasActiveScreen) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const { nx, ny } = getNormalizedCoords(e.clientX, e.clientY, rect);
    const screenBox = getScreenNormalizedBox();
    const screenHit = getScreenHandleHit(nx, ny);

    let nextMode: DragMode = null;
    let edgeSide: -1 | 1 = 1;
    let nextFace = activeFacecamTransform;
    const nextScreen = screenManualAdjust;

    if (
      selectedCanvasLayer === 'screen' &&
      screenHit &&
      (screenHit.mode === 'screen-resize' || screenHit.mode === 'screen-resize-x')
    ) {
      nextMode = screenHit.mode;
      edgeSide = screenHit.side;
      setCursorStyle(nextMode === 'screen-resize-x' ? 'ew-resize' : 'nwse-resize');
    } else if (hasActiveFacecam && isNearFaceCornerHandle(nx, ny)) {
      onSelectCanvasLayer('facecam');
      nextMode = 'face-resize';
      setCursorStyle('nwse-resize');
    } else if (hasActiveFacecam && isInsideFaceBox(nx, ny)) {
      onSelectCanvasLayer('facecam');
      nextMode = 'face-move';
      setCursorStyle('grabbing');
    } else if (screenHit) {
      onSelectCanvasLayer('screen');
      nextMode = screenHit.mode;
      edgeSide = screenHit.side;
      setCursorStyle(
        nextMode === 'screen-resize-x'
          ? 'ew-resize'
          : nextMode === 'screen-resize'
            ? 'nwse-resize'
            : 'grabbing',
      );
    } else if (hasActiveFacecam) {
      onSelectCanvasLayer('facecam');
      nextMode = 'face-move';
      setCursorStyle('grabbing');
      nextFace = clampFacecamTransform(
        { ...activeFacecamTransform, x: nx, y: ny },
        canvasAspect,
        faceAspect,
      );
      onChangeFacecamTransform(nextFace, false);
    } else {
      return;
    }

    dragModeRef.current = nextMode;
    latestFaceTransformRef.current = nextFace;
    latestScreenAdjustRef.current = nextScreen;

    dragStartRef.current = {
      clientX: e.clientX,
      clientY: e.clientY,
      startFaceTransform: nextFace,
      startScreenAdjust: nextScreen,
      screenCenterNorm: { cx: screenBox.cx, cy: screenBox.cy },
      screenEdgeSide: edgeSide,
      rect,
    };

    onDraggingChange(true);
    canvas.setPointerCapture(e.pointerId);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!hasActiveFacecam && !hasActiveScreen) {
      setCursorStyle('default');
      return;
    }
    const canvas = canvasRef.current;
    if (!canvas) return;

    if (!dragModeRef.current || !dragStartRef.current) {
      const rect = canvas.getBoundingClientRect();
      const { nx, ny } = getNormalizedCoords(e.clientX, e.clientY, rect);
      const screenHit = getScreenHandleHit(nx, ny);
      if (
        selectedCanvasLayer === 'screen' &&
        screenHit &&
        (screenHit.mode === 'screen-resize' || screenHit.mode === 'screen-resize-x')
      ) {
        setCursorStyle(screenHit.mode === 'screen-resize-x' ? 'ew-resize' : 'nwse-resize');
      } else if (hasActiveFacecam && isNearFaceCornerHandle(nx, ny)) {
        setCursorStyle('nwse-resize');
      } else if (hasActiveFacecam && isInsideFaceBox(nx, ny)) {
        setCursorStyle('grab');
      } else if (screenHit) {
        setCursorStyle(
          screenHit.mode === 'screen-resize-x'
            ? 'ew-resize'
            : screenHit.mode === 'screen-resize'
              ? 'nwse-resize'
              : 'grab',
        );
      } else {
        setCursorStyle(hasActiveFacecam ? 'grab' : 'default');
      }
      return;
    }

    const {
      clientX: startX,
      clientY: startY,
      startFaceTransform,
      startScreenAdjust,
      screenCenterNorm,
      screenEdgeSide,
      rect,
    } = dragStartRef.current;
    const dx = (e.clientX - startX) / Math.max(1, rect.width);
    const dy = (e.clientY - startY) / Math.max(1, rect.height);

    if (dragModeRef.current === 'face-resize') {
      const { nx, ny } = getNormalizedCoords(e.clientX, e.clientY, rect);
      const dist = Math.hypot((nx - startFaceTransform.x) * canvasAspect, ny - startFaceTransform.y);
      const startDist = Math.hypot(
        ((startX - rect.left) / Math.max(1, rect.width) - startFaceTransform.x) * canvasAspect,
        (startY - rect.top) / Math.max(1, rect.height) - startFaceTransform.y,
      );
      const ratio = startDist > 0.02 ? dist / startDist : 1;
      const next = clampFacecamTransform(
        { ...startFaceTransform, scale: startFaceTransform.scale * ratio },
        canvasAspect,
        faceAspect,
      );
      latestFaceTransformRef.current = next;
      onChangeFacecamTransform(next, false);
      return;
    }

    if (dragModeRef.current === 'face-move') {
      const next = clampFacecamTransform(
        {
          ...startFaceTransform,
          x: startFaceTransform.x + dx,
          y: startFaceTransform.y + dy,
        },
        canvasAspect,
        faceAspect,
      );
      latestFaceTransformRef.current = next;
      onChangeFacecamTransform(next, false);
      return;
    }

    if (dragModeRef.current === 'screen-move') {
      const next = {
        ...startScreenAdjust,
        manualOffsetX: Math.max(-0.45, Math.min(0.45, startScreenAdjust.manualOffsetX + dx)),
        manualOffsetY: Math.max(-0.45, Math.min(0.45, startScreenAdjust.manualOffsetY + dy)),
      };
      latestScreenAdjustRef.current = next;
      onChangeScreenManualAdjust(next, false);
      return;
    }

    if (dragModeRef.current === 'screen-resize') {
      const { nx, ny } = getNormalizedCoords(e.clientX, e.clientY, rect);
      const dist = Math.hypot((nx - screenCenterNorm.cx) * canvasAspect, ny - screenCenterNorm.cy);
      const startDist = Math.hypot(
        ((startX - rect.left) / Math.max(1, rect.width) - screenCenterNorm.cx) * canvasAspect,
        (startY - rect.top) / Math.max(1, rect.height) - screenCenterNorm.cy,
      );
      const ratio = startDist > 0.03 ? dist / startDist : 1;
      const next = {
        ...startScreenAdjust,
        manualScale: Math.max(0.4, Math.min(2.2, startScreenAdjust.manualScale * ratio)),
      };
      latestScreenAdjustRef.current = next;
      onChangeScreenManualAdjust(next, false);
      return;
    }

    if (dragModeRef.current === 'screen-resize-x') {
      const { nx } = getNormalizedCoords(e.clientX, e.clientY, rect);
      const startNx = (startX - rect.left) / Math.max(1, rect.width);
      const halfStart = Math.max(0.08, Math.abs(startNx - screenCenterNorm.cx));
      const halfNow = Math.max(0.05, (nx - screenCenterNorm.cx) * screenEdgeSide);
      const ratio = halfNow / halfStart;
      const next = {
        ...startScreenAdjust,
        manualWidthScale: Math.max(
          0.7,
          Math.min(1.6, startScreenAdjust.manualWidthScale * ratio),
        ),
      };
      latestScreenAdjustRef.current = next;
      onChangeScreenManualAdjust(next, false);
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const mode = dragModeRef.current;
    if (!mode) return;
    dragModeRef.current = null;
    dragStartRef.current = null;
    setCursorStyle(hasActiveFacecam || hasActiveScreen ? 'grab' : 'default');
    onDraggingChange(false);
    if (mode === 'face-move' || mode === 'face-resize') {
      onChangeFacecamTransform(latestFaceTransformRef.current, true);
    } else {
      onChangeScreenManualAdjust(latestScreenAdjustRef.current, true);
    }
    if (canvasRef.current?.hasPointerCapture(e.pointerId)) {
      canvasRef.current.releasePointerCapture(e.pointerId);
    }
  };

  const stageFrameClass =
    aspectMode === '9:16'
      ? 'h-full max-h-[240px] sm:max-h-[300px] lg:max-h-full max-w-full aspect-[9/16]'
      : aspectMode === '1:1'
        ? 'h-full max-h-[220px] sm:max-h-[280px] lg:max-h-full max-w-full aspect-square'
        : 'w-full max-w-[920px] max-h-full aspect-video';

  return (
    <div className="w-full flex-1 min-w-0 min-h-0 flex flex-col bg-black overflow-hidden">
      {/* Center Canvas Stage */}
      <div className="flex-1 min-h-[148px] px-2.5 pt-2 pb-1 sm:px-5 sm:pt-3 sm:pb-2 flex items-center justify-center overflow-hidden">
        <div
          className={`${stageFrameClass} rounded-md overflow-hidden ring-1 ring-white/[0.12] bg-black flex items-center justify-center`}
        >
          <canvas
            ref={canvasRef}
            width={canvasDims.width}
            height={canvasDims.height}
            data-testid="studio-canvas"
            data-aspect={aspectMode}
            data-active-layer={selectedCanvasLayer}
            data-face-x={activeFacecamTransform.x.toFixed(3)}
            data-face-y={activeFacecamTransform.y.toFixed(3)}
            data-face-scale={activeFacecamTransform.scale.toFixed(3)}
            data-screen-x={Math.round(screenLayoutMetrics.x)}
            data-screen-y={Math.round(screenLayoutMetrics.y)}
            data-screen-w={Math.round(screenLayoutMetrics.width)}
            data-screen-h={Math.round(screenLayoutMetrics.height)}
            data-screen-manual-scale={screenManualAdjust.manualScale.toFixed(2)}
            data-screen-width-scale={screenManualAdjust.manualWidthScale.toFixed(2)}
            style={{ cursor: hasActiveFacecam || hasActiveScreen ? cursorStyle : 'default' }}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
            className="w-full h-full object-contain block touch-none select-none"
          />
        </div>
      </div>

      {/* CapCut Transport Bar */}
      <div className="h-12 shrink-0 px-2.5 sm:px-5 bg-black flex items-center justify-between gap-1.5 border-t border-white/[0.06]">
        {/* Left: Fullscreen Expand + Timecode */}
        <div className="flex items-center gap-1 min-w-0">
          <button
            type="button"
            onClick={onOpenFullscreen}
            aria-label="Fullscreen preview"
            title="Watch your video full screen with no editing borders"
            className="min-w-[38px] min-h-[38px] px-2 rounded-lg text-neutral-300 hover:text-white hover:bg-white/[0.08] flex items-center gap-1.5 transition-colors text-xs font-medium whitespace-nowrap"
          >
            <Maximize2 className="w-4 h-4" aria-hidden="true" />
            <span className="hidden md:inline">Fullscreen</span>
          </button>
          <span className="text-[11px] font-mono tabular-nums text-neutral-400 whitespace-nowrap">
            <span className="text-white">{formatTimecode(currentTime)}</span>
            <span className="hidden sm:inline text-neutral-600 mx-1">/</span>
            <span className="hidden sm:inline">{formatTimecode(duration)}</span>
          </span>
        </div>

        {/* Center: Play / Pause */}
        <button
          type="button"
          onClick={onTogglePlay}
          aria-label={isPlaying ? 'Pause preview' : 'Play preview'}
          title={isPlaying ? 'Pause video preview (Space)' : 'Play video preview (Space)'}
          className="w-8 h-8 sm:w-10 sm:h-10 rounded-full bg-white text-black hover:bg-neutral-200 flex items-center justify-center transition-colors shrink-0"
        >
          {isPlaying ? (
            <Pause className="w-4 h-4 fill-current" />
          ) : (
            <Play className="w-4 h-4 fill-current ml-0.5" />
          )}
        </button>

        {/* Right: Keyframe + Delete Shift + Guides + Undo / Redo */}
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            onClick={onToggleKeyframe}
            aria-pressed={hasKeyframeAtPlayhead}
            aria-label={hasKeyframeAtPlayhead ? 'Remove facecam keyframe' : 'Add facecam keyframe'}
            title="Add or remove a temporary facecam move/resize section here—it auto-returns to your Main size afterward"
            className={`min-h-[38px] px-2 rounded-lg flex items-center gap-1 text-xs font-medium transition-colors whitespace-nowrap ${
              hasKeyframeAtPlayhead
                ? 'bg-[#00E5D6]/15 text-[#00E5D6]'
                : 'text-neutral-300 hover:text-white hover:bg-white/[0.08]'
            }`}
          >
            <Diamond className={`w-3.5 h-3.5 ${hasKeyframeAtPlayhead ? 'fill-current' : ''}`} />
            <span className="hidden sm:inline">Shift</span>
            {keyframeCount > 0 && (
              <span className="text-[10px] font-mono tabular-nums opacity-80">{keyframeCount}</span>
            )}
          </button>

          {hasKeyframeAtPlayhead && keyframeCount > 0 && (
            <button
              type="button"
              onClick={onDeleteKeyframeAtPlayhead}
              aria-label="Delete keyframe at playhead"
              title="Delete this temporary facecam shift section"
              className="min-w-[36px] min-h-[38px] px-1.5 rounded-lg text-red-300 hover:text-red-200 hover:bg-red-500/20 flex items-center justify-center transition-colors"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          )}

          <button
            type="button"
            onClick={onToggleGuides}
            aria-pressed={showGuides}
            aria-label="Toggle selection frame"
            title="Show or hide the drag-and-resize corner boxes on the preview canvas"
            className={`min-w-[36px] min-h-[38px] rounded-lg flex items-center justify-center transition-colors ${
              showGuides ? 'text-[#00E5D6]' : 'text-neutral-500 hover:text-white'
            }`}
          >
            <SquareDashedMousePointer className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={onUndo}
            disabled={!canUndo}
            aria-label="Undo"
            title="Undo your last edit (Ctrl/Cmd + Z)"
            className="min-w-[36px] min-h-[38px] rounded-lg text-neutral-300 hover:text-white hover:bg-white/[0.08] disabled:opacity-30 disabled:pointer-events-none flex items-center justify-center transition-colors"
          >
            <Undo2 className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={onRedo}
            disabled={!canRedo}
            aria-label="Redo"
            title="Redo the undone edit (Ctrl/Cmd + Shift + Z)"
            className="min-w-[36px] min-h-[38px] rounded-lg text-neutral-300 hover:text-white hover:bg-white/[0.08] disabled:opacity-30 disabled:pointer-events-none flex items-center justify-center transition-colors"
          >
            <Redo2 className="w-4 h-4" />
          </button>
        </div>
      </div>
    </div>
  );
};
