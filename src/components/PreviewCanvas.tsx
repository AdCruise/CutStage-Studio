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

interface PreviewCanvasProps {
  canvasRef: React.RefObject<HTMLCanvasElement | null>;
  aspectMode: AspectMode;
  hasActiveFacecam: boolean;
  activeFacecamTransform: FacecamTransform;
  faceAspect: number;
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
  onChangeFacecamTransform: (next: FacecamTransform, commitHistory?: boolean) => void;
  onDraggingChange: (dragging: boolean) => void;
}

type DragMode = 'move' | 'resize' | null;

export const PreviewCanvas: React.FC<PreviewCanvasProps> = ({
  canvasRef,
  aspectMode,
  hasActiveFacecam,
  activeFacecamTransform,
  faceAspect,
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
  onChangeFacecamTransform,
  onDraggingChange,
}) => {
  const dragModeRef = useRef<DragMode>(null);
  const dragStartRef = useRef<{
    clientX: number;
    clientY: number;
    startTransform: FacecamTransform;
    rect: DOMRect;
  } | null>(null);
  const latestTransformRef = useRef<FacecamTransform>(activeFacecamTransform);
  const [cursorStyle, setCursorStyle] = useState<'grab' | 'grabbing' | 'nwse-resize' | 'default'>('grab');

  const canvasAspect = getAspectRatioValue(aspectMode);
  const canvasDims = getCanvasDimensions(aspectMode, 'preview');

  const getNormalizedCoords = (clientX: number, clientY: number, rect: DOMRect) => ({
    nx: (clientX - rect.left) / Math.max(1, rect.width),
    ny: (clientY - rect.top) / Math.max(1, rect.height),
  });

  const isNearCornerHandle = (nx: number, ny: number): boolean => {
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

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!hasActiveFacecam) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const { nx, ny } = getNormalizedCoords(e.clientX, e.clientY, rect);

    if (isNearCornerHandle(nx, ny)) {
      dragModeRef.current = 'resize';
      setCursorStyle('nwse-resize');
    } else if (isInsideFaceBox(nx, ny)) {
      dragModeRef.current = 'move';
      setCursorStyle('grabbing');
    } else {
      dragModeRef.current = 'move';
      setCursorStyle('grabbing');
      const clicked = clampFacecamTransform(
        { ...activeFacecamTransform, x: nx, y: ny },
        canvasAspect,
        faceAspect,
      );
      latestTransformRef.current = clicked;
      onChangeFacecamTransform(clicked, false);
    }

    dragStartRef.current = {
      clientX: e.clientX,
      clientY: e.clientY,
      startTransform:
        latestTransformRef.current === activeFacecamTransform
          ? activeFacecamTransform
          : latestTransformRef.current,
      rect,
    };
    if (dragModeRef.current === 'resize' || isInsideFaceBox(nx, ny)) {
      dragStartRef.current.startTransform = activeFacecamTransform;
      latestTransformRef.current = activeFacecamTransform;
    }

    onDraggingChange(true);
    canvas.setPointerCapture(e.pointerId);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!hasActiveFacecam) {
      setCursorStyle('default');
      return;
    }
    const canvas = canvasRef.current;
    if (!canvas) return;

    if (!dragModeRef.current || !dragStartRef.current) {
      const rect = canvas.getBoundingClientRect();
      const { nx, ny } = getNormalizedCoords(e.clientX, e.clientY, rect);
      if (isNearCornerHandle(nx, ny)) setCursorStyle('nwse-resize');
      else setCursorStyle('grab');
      return;
    }

    const { clientX: startX, clientY: startY, startTransform, rect } = dragStartRef.current;
    const dx = (e.clientX - startX) / Math.max(1, rect.width);
    const dy = (e.clientY - startY) / Math.max(1, rect.height);

    let next: FacecamTransform;
    if (dragModeRef.current === 'resize') {
      const { nx, ny } = getNormalizedCoords(e.clientX, e.clientY, rect);
      const dist = Math.hypot((nx - startTransform.x) * canvasAspect, ny - startTransform.y);
      const startDist = Math.hypot(
        ((startX - rect.left) / Math.max(1, rect.width) - startTransform.x) * canvasAspect,
        (startY - rect.top) / Math.max(1, rect.height) - startTransform.y,
      );
      const ratio = startDist > 0.02 ? dist / startDist : 1;
      next = clampFacecamTransform(
        { ...startTransform, scale: startTransform.scale * ratio },
        canvasAspect,
        faceAspect,
      );
    } else {
      next = clampFacecamTransform(
        {
          ...startTransform,
          x: startTransform.x + dx,
          y: startTransform.y + dy,
        },
        canvasAspect,
        faceAspect,
      );
    }

    latestTransformRef.current = next;
    onChangeFacecamTransform(next, false);
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!dragModeRef.current) return;
    dragModeRef.current = null;
    dragStartRef.current = null;
    setCursorStyle(hasActiveFacecam ? 'grab' : 'default');
    onDraggingChange(false);
    onChangeFacecamTransform(latestTransformRef.current, true);
    if (canvasRef.current?.hasPointerCapture(e.pointerId)) {
      canvasRef.current.releasePointerCapture(e.pointerId);
    }
  };

  const stageFrameClass =
    aspectMode === '9:16'
      ? 'h-[224px] sm:h-[290px] lg:h-full max-w-full aspect-[9/16]'
      : aspectMode === '1:1'
        ? 'h-[212px] sm:h-[270px] lg:h-full max-w-full aspect-square'
        : 'w-full max-w-[920px] aspect-video lg:max-h-full';

  return (
    <div className="w-full lg:flex-1 min-w-0 lg:min-h-0 flex flex-col bg-black overflow-hidden">
      {/* Center Canvas Stage */}
      <div className="lg:flex-1 min-h-0 px-2.5 pt-2 pb-1 sm:px-5 sm:pt-4 sm:pb-2 flex items-center justify-center">
        <div
          className={`${stageFrameClass} rounded-md overflow-hidden ring-1 ring-white/[0.12] bg-black flex items-center justify-center`}
        >
          <canvas
            ref={canvasRef}
            width={canvasDims.width}
            height={canvasDims.height}
            data-testid="studio-canvas"
            data-aspect={aspectMode}
            data-face-x={activeFacecamTransform.x.toFixed(3)}
            data-face-y={activeFacecamTransform.y.toFixed(3)}
            data-face-scale={activeFacecamTransform.scale.toFixed(3)}
            data-screen-x={Math.round(screenLayoutMetrics.x)}
            data-screen-y={Math.round(screenLayoutMetrics.y)}
            data-screen-w={Math.round(screenLayoutMetrics.width)}
            style={{ cursor: hasActiveFacecam ? cursorStyle : 'default' }}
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
            className="min-w-[38px] min-h-[38px] px-2 rounded-lg text-neutral-300 hover:text-white hover:bg-white/[0.08] flex items-center gap-1.5 transition-colors text-xs font-medium whitespace-nowrap"
          >
            <Maximize2 className="w-4 h-4" aria-hidden="true" />
            <span className="hidden md:inline">Fullscreen</span>
          </button>
          <span className="text-[11px] font-mono tabular-nums text-neutral-400 whitespace-nowrap">
            <span className="text-white">{formatTimecode(currentTime)}</span>
            <span className="text-neutral-600 mx-1">/</span>
            <span>{formatTimecode(duration)}</span>
          </span>
        </div>

        {/* Center: Play / Pause */}
        <button
          type="button"
          onClick={onTogglePlay}
          aria-label={isPlaying ? 'Pause preview' : 'Play preview'}
          className="w-9 h-9 sm:w-10 sm:h-10 rounded-full bg-white text-black hover:bg-neutral-200 flex items-center justify-center transition-colors shrink-0"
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
            className={`min-h-[38px] px-2 rounded-lg flex items-center gap-1 text-xs font-medium transition-colors whitespace-nowrap ${
              hasKeyframeAtPlayhead
                ? 'bg-[#00E5D6]/15 text-[#00E5D6]'
                : 'text-neutral-300 hover:text-white hover:bg-white/[0.08]'
            }`}
          >
            <Diamond className={`w-3.5 h-3.5 ${hasKeyframeAtPlayhead ? 'fill-current' : ''}`} />
            <span className="hidden sm:inline">Keyframe</span>
            {keyframeCount > 1 && (
              <span className="text-[10px] font-mono tabular-nums opacity-80">{keyframeCount}</span>
            )}
          </button>

          {hasKeyframeAtPlayhead && keyframeCount > 1 && (
            <button
              type="button"
              onClick={onDeleteKeyframeAtPlayhead}
              aria-label="Delete keyframe at playhead"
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
            className="min-w-[36px] min-h-[38px] rounded-lg text-neutral-300 hover:text-white hover:bg-white/[0.08] disabled:opacity-30 disabled:pointer-events-none flex items-center justify-center transition-colors"
          >
            <Undo2 className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={onRedo}
            disabled={!canRedo}
            aria-label="Redo"
            className="min-w-[36px] min-h-[38px] rounded-lg text-neutral-300 hover:text-white hover:bg-white/[0.08] disabled:opacity-30 disabled:pointer-events-none flex items-center justify-center transition-colors"
          >
            <Redo2 className="w-4 h-4" />
          </button>
        </div>
      </div>
    </div>
  );
};
