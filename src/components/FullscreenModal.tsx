import React, { useEffect } from 'react';
import { Minimize2, Play, Pause, Download } from 'lucide-react';
import { formatTimecode, getCanvasDimensions, type AspectMode } from '../utils/compositorMath';

interface FullscreenModalProps {
  open: boolean;
  aspectMode: AspectMode;
  fullscreenCanvasRef: React.RefObject<HTMLCanvasElement | null>;
  isPlaying: boolean;
  currentTime: number;
  duration: number;
  onTogglePlay: () => void;
  onSeek: (time: number) => void;
  onClose: () => void;
  onOpenExport: () => void;
}

export const FullscreenModal: React.FC<FullscreenModalProps> = ({
  open,
  aspectMode,
  fullscreenCanvasRef,
  isPlaying,
  currentTime,
  duration,
  onTogglePlay,
  onSeek,
  onClose,
  onOpenExport,
}) => {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const safeDur = Math.max(0.1, duration);
  const dims = getCanvasDimensions(aspectMode, '720p');

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Fullscreen video preview"
      className="fixed inset-0 z-50 bg-black flex flex-col justify-between select-none"
    >
      {/* Top minimal overlay bar */}
      <div className="h-14 px-4 sm:px-6 flex items-center justify-between bg-black/80 border-b border-white/[0.08] shrink-0">
        <button
          type="button"
          onClick={onClose}
          aria-label="Exit fullscreen preview"
          className="min-h-[40px] px-3 py-1.5 rounded-lg bg-[#161616] hover:bg-[#222222] border border-white/[0.1] text-xs font-medium text-white flex items-center gap-2 transition-colors whitespace-nowrap"
        >
          <Minimize2 className="w-4 h-4" aria-hidden="true" />
          <span>Back to Editor</span>
        </button>

        <button
          type="button"
          onClick={() => {
            onClose();
            onOpenExport();
          }}
          className="min-h-[40px] px-4 py-1.5 rounded-lg bg-[#00E5D6] hover:bg-[#28F2E4] text-black text-xs font-semibold flex items-center gap-1.5 transition-colors whitespace-nowrap"
        >
          <Download className="w-3.5 h-3.5" aria-hidden="true" />
          <span>Export Video</span>
        </button>
      </div>

      {/* Fullscreen Video Stage */}
      <div className="flex-1 min-h-0 flex items-center justify-center p-2 sm:p-6 bg-black">
        <canvas
          ref={fullscreenCanvasRef}
          width={dims.width}
          height={dims.height}
          data-testid="fullscreen-canvas"
          onClick={onTogglePlay}
          className="max-w-full max-h-full object-contain cursor-pointer"
        />
      </div>

      {/* Bottom Playback Bar */}
      <div className="px-4 sm:px-6 py-3 bg-black/90 border-t border-white/[0.08] flex items-center gap-4 shrink-0">
        <button
          type="button"
          onClick={onTogglePlay}
          aria-label={isPlaying ? 'Pause fullscreen preview' : 'Play fullscreen preview'}
          className="w-10 h-10 rounded-full bg-white text-black hover:bg-neutral-200 flex items-center justify-center shrink-0 transition-colors"
        >
          {isPlaying ? (
            <Pause className="w-4 h-4 fill-current" />
          ) : (
            <Play className="w-4 h-4 fill-current ml-0.5" />
          )}
        </button>

        <input
          type="range"
          aria-label="Seek video timeline"
          min={0}
          max={safeDur}
          step={0.05}
          value={Math.min(safeDur, currentTime)}
          onChange={(e) => onSeek(parseFloat(e.target.value))}
          className="studio-slider flex-1"
        />

        <div className="text-xs font-mono tabular-nums text-neutral-300 whitespace-nowrap shrink-0">
          <span className="text-white">{formatTimecode(currentTime)}</span>
          <span className="text-neutral-500 mx-1">/</span>
          <span>{formatTimecode(duration)}</span>
        </div>
      </div>
    </div>
  );
};
