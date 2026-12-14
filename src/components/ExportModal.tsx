import React, { useEffect, useRef } from 'react';
import { Download, X, CheckCircle2, Loader2 } from 'lucide-react';
import type { ExportResult } from '../engine/exporter';
import { getCanvasDimensions, type AspectMode } from '../utils/compositorMath';

interface ExportModalProps {
  open: boolean;
  aspectMode: AspectMode;
  resolution: '1080p' | '720p';
  fps: 30 | 60;
  isExporting: boolean;
  progress: number;
  result: ExportResult | null;
  error: string | null;
  durationSec: number;
  onChangeResolution: (res: '1080p' | '720p') => void;
  onChangeFps: (fps: 30 | 60) => void;
  onStartExport: () => void;
  onCancelOrClose: () => void;
}

export const ExportModal: React.FC<ExportModalProps> = ({
  open,
  aspectMode,
  resolution,
  fps,
  isExporting,
  progress,
  result,
  error,
  durationSec,
  onChangeResolution,
  onChangeFps,
  onStartExport,
  onCancelOrClose,
}) => {
  const autoDownloadedUrlRef = useRef<string | null>(null);

  useEffect(() => {
    if (!open || !result) return;
    if (autoDownloadedUrlRef.current === result.url) return;
    autoDownloadedUrlRef.current = result.url;
    const link = document.createElement('a');
    link.href = result.url;
    link.download = `cutstage-export.${result.extension}`;
    document.body.appendChild(link);
    link.click();
    link.remove();
  }, [open, result]);

  if (!open) return null;

  const pct = Math.round(progress * 100);
  const dims1080 = getCanvasDimensions(aspectMode, '1080p');
  const dims720 = getCanvasDimensions(aspectMode, '720p');

  const fileSizeLabel = result
    ? result.blob.size >= 1024 * 1024
      ? `${(result.blob.size / (1024 * 1024)).toFixed(1)} MB`
      : `${Math.max(1, Math.round(result.blob.size / 1024))} KB`
    : null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="export-dialog-title"
      className="fixed inset-0 z-50 bg-black/85 flex items-center justify-center p-4"
    >
      <div className="w-full max-w-md bg-[#111111] border border-white/[0.12] rounded-xl shadow-2xl overflow-hidden">
        <div className="px-5 py-4 border-b border-white/[0.08] flex items-center justify-between">
          <h2 id="export-dialog-title" className="text-base font-semibold text-white">
            Export Video
          </h2>
          <button
            type="button"
            onClick={onCancelOrClose}
            aria-label="Close export dialog"
            className="p-2 rounded-md text-neutral-400 hover:text-white hover:bg-white/[0.08] transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 flex flex-col gap-4">
          {!isExporting && !result && (
            <>
              <div className="flex flex-col gap-2">
                <span className="text-xs font-medium text-neutral-300">
                  Resolution ({aspectMode})
                </span>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => onChangeResolution('1080p')}
                    className={`p-3 rounded-lg border text-left transition-colors ${
                      resolution === '1080p'
                        ? 'bg-[#1A1A1A] border-[#00E5D6] text-white'
                        : 'bg-[#0A0A0A] border-white/[0.08] text-neutral-300 hover:bg-[#161616]'
                    }`}
                  >
                    <div className="text-xs font-semibold">1080p Full HD</div>
                    <div className="text-[11px] font-mono tabular-nums text-neutral-400 mt-0.5">
                      {dims1080.width} x {dims1080.height} · {fps} fps
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={() => onChangeResolution('720p')}
                    className={`p-3 rounded-lg border text-left transition-colors ${
                      resolution === '720p'
                        ? 'bg-[#1A1A1A] border-[#00E5D6] text-white'
                        : 'bg-[#0A0A0A] border-white/[0.08] text-neutral-300 hover:bg-[#161616]'
                    }`}
                  >
                    <div className="text-xs font-semibold">720p Fast</div>
                    <div className="text-[11px] font-mono tabular-nums text-neutral-400 mt-0.5">
                      {dims720.width} x {dims720.height} · {fps} fps
                    </div>
                  </button>
                </div>
              </div>

              <div className="flex flex-col gap-2">
                <span className="text-xs font-medium text-neutral-300">Frame Rate</span>
                <div className="grid grid-cols-2 gap-2">
                  {([30, 60] as const).map((rate) => (
                    <button
                      key={rate}
                      type="button"
                      onClick={() => onChangeFps(rate)}
                      className={`min-h-[38px] px-3 py-2 rounded-lg border text-xs font-medium transition-colors ${
                        fps === rate
                          ? 'bg-[#1A1A1A] border-[#00E5D6] text-white'
                          : 'bg-[#0A0A0A] border-white/[0.08] text-neutral-300 hover:bg-[#161616]'
                      }`}
                    >
                      {rate} fps {rate === 60 ? 'Smooth' : 'Standard'}
                    </button>
                  ))}
                </div>
              </div>

              <div className="text-xs text-neutral-400 flex items-center justify-between py-2 border-y border-white/[0.07]">
                <span>Duration</span>
                <span className="font-mono tabular-nums text-white">{durationSec.toFixed(1)}s</span>
              </div>

              {error && (
                <div className="p-3 rounded-lg bg-red-500/10 border border-red-500/30 text-xs text-red-200">
                  {error}
                </div>
              )}

              <button
                type="button"
                onClick={onStartExport}
                className="w-full min-h-[44px] py-2.5 px-4 rounded-lg bg-[#00E5D6] hover:bg-[#28F2E4] text-black text-sm font-semibold transition-colors"
              >
                Export & Download
              </button>
            </>
          )}

          {isExporting && (
            <div className="py-4 flex flex-col gap-3">
              <div className="flex items-center justify-between text-xs">
                <span className="flex items-center gap-2 text-neutral-200 font-medium">
                  <Loader2 className="w-4 h-4 text-[#00E5D6] animate-spin" aria-hidden="true" />
                  <span>Rendering {resolution} · {fps}fps...</span>
                </span>
                <span className="font-mono tabular-nums text-[#00E5D6]">{pct}%</span>
              </div>
              <div className="w-full h-2 rounded-full bg-white/[0.1] overflow-hidden">
                <div
                  style={{ width: `${pct}%` }}
                  className="h-full bg-[#00E5D6] transition-all duration-150"
                />
              </div>
              <button
                type="button"
                onClick={onCancelOrClose}
                className="mt-2 min-h-[40px] py-2 px-4 rounded-lg bg-[#1A1A1A] hover:bg-[#242424] text-xs font-medium text-neutral-200 transition-colors"
              >
                Cancel
              </button>
            </div>
          )}

          {!isExporting && result && (
            <div className="py-1 flex flex-col gap-3.5">
              <div className="flex items-center gap-2.5">
                <CheckCircle2 className="w-5 h-5 text-[#00E5D6] shrink-0" aria-hidden="true" />
                <div>
                  <div className="text-sm font-semibold text-white">Export Saved</div>
                  <div className="text-xs text-neutral-400 font-mono tabular-nums mt-0.5">
                    {resolution} · {fps}fps · {result.extension.toUpperCase()} · {fileSizeLabel}
                  </div>
                </div>
              </div>

              <div className="rounded-lg overflow-hidden bg-black border border-white/[0.1]">
                <video
                  src={result.url}
                  controls
                  playsInline
                  preload="metadata"
                  className="w-full max-h-[210px] object-contain block"
                />
              </div>

              <div className="flex items-center gap-2">
                <a
                  href={result.url}
                  download={`cutstage-export.${result.extension}`}
                  className="flex-1 min-h-[44px] py-2.5 px-4 rounded-lg bg-[#00E5D6] hover:bg-[#28F2E4] text-black text-sm font-semibold flex items-center justify-center gap-2 transition-colors"
                >
                  <Download className="w-4 h-4" aria-hidden="true" />
                  <span>Download Again</span>
                </a>
                <button
                  type="button"
                  onClick={onStartExport}
                  className="min-h-[44px] px-3.5 rounded-lg bg-[#1A1A1A] hover:bg-[#242424] border border-white/[0.1] text-xs font-medium text-neutral-200 transition-colors whitespace-nowrap"
                >
                  Re-export
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
