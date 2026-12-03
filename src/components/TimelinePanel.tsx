import React, { useRef } from 'react';
import { Diamond, Link2, Scissors, Trash2, Volume2, VolumeX } from 'lucide-react';
import type { EditorProjectState } from '../types/editor';
import {
  findSegmentAtTime,
  formatTimecode,
  type FacecamKeyframe,
  type TimelineSegment,
} from '../utils/compositorMath';

export interface SelectedTimelineTarget {
  track: 'facecam' | 'screen' | 'background';
  segmentId: string;
}

interface TimelinePanelProps {
  state: EditorProjectState;
  currentTime: number;
  screenThumbs: string[];
  facecamThumbs: string[];
  keyframes: FacecamKeyframe[];
  selectedTarget: SelectedTimelineTarget | null;
  syncTracks: boolean;
  hasKeyframeAtPlayhead: boolean;
  onSelectTarget: (target: SelectedTimelineTarget | null) => void;
  onToggleSyncTracks: () => void;
  onSeek: (time: number) => void;
  onSelectKeyframe: (time: number) => void;
  onSplitAtPlayhead: () => void;
  onCutAndContinue: () => void;
  onDeleteSelectedSegment: () => void;
  onDeleteKeyframeAtPlayhead: () => void;
  onToggleKeyframeAtPlayhead: () => void;
  onToggleFacecamMute: () => void;
  onToggleScreenMute: () => void;
}

export const TimelinePanel: React.FC<TimelinePanelProps> = ({
  state,
  currentTime,
  screenThumbs,
  facecamThumbs,
  keyframes,
  selectedTarget,
  syncTracks,
  hasKeyframeAtPlayhead,
  onSelectTarget,
  onToggleSyncTracks,
  onSeek,
  onSelectKeyframe,
  onSplitAtPlayhead,
  onCutAndContinue,
  onDeleteSelectedSegment,
  onDeleteKeyframeAtPlayhead,
  onToggleKeyframeAtPlayhead,
  onToggleFacecamMute,
  onToggleScreenMute,
}) => {
  const trackAreaRef = useRef<HTMLDivElement>(null);
  const dragStateRef = useRef<{
    active: boolean;
    startX: number;
    captured: boolean;
    pointerId: number;
  } | null>(null);

  const duration = Math.max(0.5, state.duration);
  const playheadPct = Math.min(100, Math.max(0, (currentTime / duration) * 100));

  const seekFromClientX = (clientX: number) => {
    const el = trackAreaRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / Math.max(1, rect.width)));
    onSeek(ratio * duration);
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    dragStateRef.current = {
      active: true,
      startX: e.clientX,
      captured: false,
      pointerId: e.pointerId,
    };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragStateRef.current;
    if (!d?.active) return;
    if (!d.captured && Math.abs(e.clientX - d.startX) > 4) {
      d.captured = true;
      e.currentTarget.setPointerCapture(e.pointerId);
    }
    if (d.captured) {
      seekFromClientX(e.clientX);
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragStateRef.current;
    if (!d?.active) return;
    if (!d.captured) {
      const target = e.target as HTMLElement | null;
      if (!target?.closest('button')) {
        seekFromClientX(e.clientX);
      }
    } else if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    dragStateRef.current = null;
  };

  const activeTrack: 'facecam' | 'screen' | 'background' = selectedTarget?.track ?? 'facecam';
  const activeSegments =
    activeTrack === 'background'
      ? state.background.segments
      : activeTrack === 'screen'
        ? state.screen.kind === 'none'
          ? []
          : state.screen.segments
        : state.facecam.kind === 'none'
          ? []
          : state.facecam.segments;

  const canSplitTrack = (segs: TimelineSegment[]) => {
    const seg = findSegmentAtTime(segs, currentTime);
    return Boolean(seg && currentTime > seg.start + 0.35 && currentTime < seg.end - 0.35);
  };

  const canSplit = syncTracks
    ? canSplitTrack(state.facecam.kind === 'none' ? [] : state.facecam.segments) ||
      canSplitTrack(state.screen.kind === 'none' ? [] : state.screen.segments) ||
      canSplitTrack(state.background.segments)
    : canSplitTrack(activeSegments);

  const hasAnyUnderPlayhead = Boolean(
    findSegmentAtTime(activeSegments, currentTime) ||
      (syncTracks &&
        (findSegmentAtTime(state.facecam.segments, currentTime) ||
          findSegmentAtTime(state.screen.segments, currentTime) ||
          findSegmentAtTime(state.background.segments, currentTime))),
  );

  const canDeleteArea = Boolean(selectedTarget || hasAnyUnderPlayhead);
  const canDeleteShift = hasKeyframeAtPlayhead && keyframes.length > 1;

  const ticks = [0, 0.25, 0.5, 0.75, 1];

  const renderTrackSegments = (
    track: 'facecam' | 'screen' | 'background',
    segments: TimelineSegment[],
    thumbs: string[],
    labelText: string,
    isNone: boolean,
  ) => {
    if (isNone || segments.length === 0) {
      return (
        <div className="relative rounded border border-dashed border-white/[0.14] bg-[#080808] flex items-center px-2.5">
          <span className="text-[10px] text-neutral-500 truncate">
            {track === 'background'
              ? 'Backdrop deleted — Clear/Black'
              : isNone
                ? `No ${track === 'facecam' ? 'face video' : 'screen recording'} — Upload to add`
                : 'Cut — Undo or restore'}
          </span>
        </div>
      );
    }

    return (
      <div className="relative rounded bg-[#070709] overflow-hidden">
        {segments.map((seg) => {
          const leftPct = (seg.start / duration) * 100;
          const widthPct = Math.max(2, ((seg.end - seg.start) / duration) * 100);
          const isSelected =
            selectedTarget?.track === track && selectedTarget.segmentId === seg.id;
          const isFace = track === 'facecam';
          const isBg = track === 'background';
          const trackTitle = isBg ? 'Backdrop' : isFace ? 'Facecam' : 'Screen';

          return (
            <button
              key={seg.id}
              type="button"
              onClick={() => onSelectTarget({ track, segmentId: seg.id })}
              aria-label={`Select ${trackTitle} clip ${formatTimecode(seg.start)} to ${formatTimecode(seg.end)}`}
              aria-pressed={isSelected}
              style={{
                left: `${leftPct}%`,
                width: `${widthPct}%`,
                ...(isBg
                  ? {
                      background: state.background.mediaUrl
                        ? `url("${state.background.mediaUrl}") center / cover no-repeat`
                        : state.background.gradient
                          ? `linear-gradient(90deg, ${state.background.gradient[0]}, ${state.background.gradient[1]})`
                          : state.background.color || '#EA4C89',
                    }
                  : {}),
              }}
              className={`absolute top-0 bottom-0 rounded overflow-hidden text-left transition-shadow ${
                isSelected
                  ? 'ring-2 ring-white z-10'
                  : isFace
                    ? 'border border-[#00E5D6]/50 hover:border-[#00E5D6]'
                    : isBg
                      ? 'border border-white/20 hover:border-white/50'
                      : 'border border-white/20 hover:border-white/45'
              } ${isFace ? 'bg-[#0F1F1F]' : isBg ? '' : 'bg-[#141418]'}`}
            >
              {!isBg && thumbs.length > 0 && (
                <div className="absolute inset-0 flex pointer-events-none">
                  {thumbs.map((src, idx) => (
                    <img
                      key={idx}
                      src={src}
                      alt=""
                      draggable={false}
                      className="h-full flex-1 min-w-0 object-cover opacity-80"
                    />
                  ))}
                </div>
              )}
              <div
                className={`absolute inset-0 pointer-events-none ${
                  isBg
                    ? 'bg-black/35'
                    : 'bg-gradient-to-r from-black/70 via-transparent to-black/25'
                }`}
              />
              <div
                className={`relative z-10 h-full pr-2 flex items-center pointer-events-none ${
                  isFace && seg.start < 0.5 ? 'pl-6' : 'pl-2'
                }`}
              >
                <span className="text-[10px] font-medium text-white drop-shadow truncate">
                  {labelText}
                </span>
              </div>
            </button>
          );
        })}

        {/* Keyframe Diamonds overlaid on Facecam Track */}
        {track === 'facecam' &&
          keyframes.map((kf) => {
            const pct = Math.min(98.5, Math.max(1.5, (kf.time / duration) * 100));
            const isCurrent = Math.abs(kf.time - currentTime) < 0.25;
            return (
              <button
                key={kf.id}
                type="button"
                aria-label={`Jump to keyframe at ${formatTimecode(kf.time)}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onSelectKeyframe(kf.time);
                }}
                style={{ left: `${pct}%` }}
                className="absolute top-1/2 -translate-x-1/2 -translate-y-1/2 z-20 p-1 group"
              >
                <span
                  className={`block w-2.5 h-2.5 rotate-45 border transition-transform group-hover:scale-125 ${
                    isCurrent ? 'bg-[#00E5D6] border-white' : 'bg-white border-black/80'
                  }`}
                />
              </button>
            );
          })}
      </div>
    );
  };

  return (
    <section
      aria-label="Multi-track timeline"
      className="h-[164px] lg:h-[204px] shrink-0 bg-[#050505] border-t border-white/[0.08] flex flex-col select-none"
    >
      {/* CapCut Clip Action Bar: Sync Toggle, Split, Cut & Continue (Ripple), Delete, Add/Delete Shift */}
      <div className="h-9 shrink-0 px-2 sm:px-3.5 bg-[#0A0A0A] border-b border-white/[0.07] flex items-center justify-between gap-1.5 overflow-x-auto no-scrollbar">
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={onToggleSyncTracks}
            aria-pressed={syncTracks}
            aria-label="Sync edits across all tracks"
            className={`h-7 px-2 rounded-md border text-[11px] font-medium flex items-center gap-1 transition-colors whitespace-nowrap ${
              syncTracks
                ? 'bg-[#00E5D6]/15 border-[#00E5D6]/60 text-[#00E5D6]'
                : 'bg-[#161616] border-white/[0.08] text-neutral-300 hover:text-white'
            }`}
          >
            <Link2 className="w-3 h-3" aria-hidden="true" />
            <span>{syncTracks ? 'Sync All' : 'Single'}</span>
          </button>

          <span className="text-[11px] font-semibold text-white hidden sm:inline whitespace-nowrap">
            {syncTracks
              ? 'All Tracks'
              : activeTrack === 'background'
                ? 'Backdrop'
                : activeTrack === 'screen'
                  ? 'Screen'
                  : 'Facecam'}
          </span>
        </div>

        <div className="flex items-center gap-1 sm:gap-1.5 shrink-0">
          <button
            type="button"
            onClick={onSplitAtPlayhead}
            disabled={!canSplit}
            aria-label="Split clip at playhead"
            className="h-7 px-2 sm:px-2.5 rounded-md bg-[#161616] hover:bg-[#222222] disabled:opacity-35 disabled:pointer-events-none border border-white/[0.08] text-[11px] font-medium text-neutral-100 flex items-center gap-1 transition-colors whitespace-nowrap"
          >
            <Scissors className="w-3.5 h-3.5 text-[#00E5D6]" aria-hidden="true" />
            <span>Split</span>
          </button>

          <button
            type="button"
            onClick={onCutAndContinue}
            disabled={!canDeleteArea}
            aria-label="Cut area and continue"
            className="h-7 px-2 sm:px-2.5 rounded-md bg-[#161616] hover:bg-[#00E5D6]/15 hover:border-[#00E5D6]/50 disabled:opacity-35 disabled:pointer-events-none border border-white/[0.08] text-[11px] font-medium text-neutral-100 hover:text-[#00E5D6] flex items-center gap-1 transition-colors whitespace-nowrap"
          >
            <Scissors className="w-3.5 h-3.5 text-[#00E5D6]" aria-hidden="true" />
            <span className="sm:hidden">Cut & Next</span>
            <span className="hidden sm:inline">Cut & Continue</span>
          </button>

          <button
            type="button"
            onClick={onDeleteSelectedSegment}
            disabled={!canDeleteArea}
            aria-label="Delete selected area"
            className="h-7 px-2 sm:px-2.5 rounded-md bg-[#161616] hover:bg-red-500/20 hover:border-red-500/40 disabled:opacity-35 disabled:pointer-events-none border border-white/[0.08] text-[11px] font-medium text-neutral-100 hover:text-red-200 flex items-center gap-1 transition-colors whitespace-nowrap"
          >
            <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Delete</span>
          </button>

          <button
            type="button"
            onClick={canDeleteShift ? onDeleteKeyframeAtPlayhead : onToggleKeyframeAtPlayhead}
            aria-label={canDeleteShift ? 'Delete shift at playhead' : 'Add shift keyframe at playhead'}
            className={`h-7 px-2 sm:px-2.5 rounded-md border text-[11px] font-medium flex items-center gap-1 transition-colors whitespace-nowrap ${
              canDeleteShift
                ? 'bg-red-500/15 border-red-500/40 text-red-200 hover:bg-red-500/25'
                : 'bg-[#161616] border-white/[0.08] text-neutral-100 hover:bg-[#222222]'
            }`}
          >
            {canDeleteShift ? (
              <>
                <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                <span className="hidden sm:inline">Del Shift</span>
              </>
            ) : (
              <>
                <Diamond className="w-3.5 h-3.5 text-[#00E5D6]" aria-hidden="true" />
                <span className="hidden sm:inline">Add Shift</span>
              </>
            )}
          </button>
        </div>
      </div>

      {/* Tracks + Ruler Row */}
      <div className="flex-1 min-h-0 flex">
        {/* Track Labels */}
        <div className="w-[88px] sm:w-[136px] shrink-0 border-r border-white/[0.08] bg-[#090909] flex flex-col">
          <div className="h-5 lg:h-6 border-b border-white/[0.06] px-2 sm:px-3 flex items-center text-[10px] font-mono tabular-nums text-neutral-500">
            Tracks
          </div>
          <div className="flex-1 grid grid-rows-3 divide-y divide-white/[0.05]">
            <div className="px-2 sm:px-3 flex items-center justify-between gap-1 text-[11px] sm:text-xs text-neutral-200">
              <span className={`truncate ${activeTrack === 'facecam' ? 'text-white font-semibold' : ''}`}>
                Facecam
              </span>
              <button
                type="button"
                onClick={onToggleFacecamMute}
                aria-label={state.facecam.muted ? 'Unmute facecam track' : 'Mute facecam track'}
                className="p-1 text-neutral-400 hover:text-white shrink-0"
              >
                {state.facecam.muted ? (
                  <VolumeX className="w-3.5 h-3.5" />
                ) : (
                  <Volume2 className="w-3.5 h-3.5" />
                )}
              </button>
            </div>
            <div className="px-2 sm:px-3 flex items-center justify-between gap-1 text-[11px] sm:text-xs text-neutral-200">
              <span className={`truncate ${activeTrack === 'screen' ? 'text-white font-semibold' : ''}`}>
                Screen
              </span>
              <button
                type="button"
                onClick={onToggleScreenMute}
                aria-label={state.screen.muted ? 'Unmute screen track' : 'Mute screen track'}
                className="p-1 text-neutral-400 hover:text-white shrink-0"
              >
                {state.screen.muted ? (
                  <VolumeX className="w-3.5 h-3.5" />
                ) : (
                  <Volume2 className="w-3.5 h-3.5" />
                )}
              </button>
            </div>
            <div className="px-2 sm:px-3 flex items-center text-[11px] sm:text-xs text-neutral-300">
              <span className={`truncate ${activeTrack === 'background' ? 'text-white font-semibold' : ''}`}>
                Backdrop
              </span>
            </div>
          </div>
        </div>

        {/* Scrubbable Filmstrip Track Area */}
        <div
          ref={trackAreaRef}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          className="flex-1 relative bg-black cursor-ew-resize overflow-hidden flex flex-col touch-none"
        >
          {/* Time Ruler */}
          <div className="h-5 lg:h-6 border-b border-white/[0.06] relative bg-[#080808]">
            {ticks.map((ratio) => {
              const hideOnMobile = ratio === 0.25 || ratio === 0.75;
              return (
                <div
                  key={ratio}
                  style={{ left: `${ratio * 100}%` }}
                  className={`absolute top-0 bottom-0 items-center text-[10px] font-mono tabular-nums text-neutral-500 whitespace-nowrap ${
                    hideOnMobile ? 'hidden sm:flex' : 'flex'
                  } ${
                    ratio === 1 ? '-translate-x-full pr-2' : ratio === 0 ? 'pl-2' : '-translate-x-1/2'
                  }`}
                >
                  {formatTimecode(duration * ratio)}
                </div>
              );
            })}
          </div>

          {/* 3 Interactive Segmented Track Rows */}
          <div className="flex-1 grid grid-rows-3 gap-1 p-1.5 relative">
            {renderTrackSegments(
              'facecam',
              state.facecam.segments,
              facecamThumbs,
              state.facecam.fileName,
              state.facecam.kind === 'none',
            )}
            {renderTrackSegments(
              'screen',
              state.screen.segments,
              screenThumbs,
              state.screen.fileName,
              state.screen.kind === 'none',
            )}
            {renderTrackSegments(
              'background',
              state.background.segments,
              [],
              state.background.fileName || state.background.label,
              state.background.segments.length === 0,
            )}
          </div>

          {/* White Playhead */}
          <div
            style={{ left: `${playheadPct}%` }}
            className="absolute top-0 bottom-0 w-0.5 bg-white pointer-events-none z-30"
          >
            <div className="w-2 h-1.5 bg-white -translate-x-[3px] rounded-b-sm" />
          </div>
        </div>
      </div>
    </section>
  );
};
