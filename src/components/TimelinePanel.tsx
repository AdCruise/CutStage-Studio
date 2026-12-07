import React, { useEffect, useRef, useState } from 'react';
import {
  Diamond,
  Link2,
  Scissors,
  Trash2,
  Volume2,
  VolumeX,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type { EditorProjectState } from '../types/editor';
import {
  clamp,
  computeTimelineTicks,
  findSegmentAtTime,
  formatTimecode,
  getShiftSections,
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
  onTrimSegment?: (
    track: 'facecam' | 'screen' | 'background',
    segmentId: string,
    edge: 'start' | 'end',
    newTimeSec: number,
    commitHistory: boolean,
  ) => void;
  onMoveSegment?: (
    track: 'facecam' | 'screen' | 'background',
    segmentId: string,
    newStartSec: number,
    commitHistory: boolean,
  ) => void;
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
  onTrimSegment,
  onMoveSegment,
}) => {
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const trackAreaRef = useRef<HTMLDivElement>(null);
  const [timelineZoom, setTimelineZoom] = useState(1);

  const scrubStateRef = useRef<{
    active: boolean;
    startX: number;
    captured: boolean;
    pointerId: number;
  } | null>(null);

  const segDragRef = useRef<{
    mode: 'trim-start' | 'trim-end' | 'move';
    track: 'facecam' | 'screen' | 'background';
    segmentId: string;
    startClientX: number;
    origStart: number;
    origEnd: number;
    moved: boolean;
  } | null>(null);

  const duration = Math.max(0.5, state.duration);
  const playheadPct = Math.min(99.6, Math.max(0, (currentTime / duration) * 100));

  // Auto-keep playhead visible inside scrolled viewport when zoomed in
  useEffect(() => {
    const scroller = scrollContainerRef.current;
    if (!scroller || timelineZoom <= 1.05) return;
    const totalW = scroller.scrollWidth;
    const viewW = scroller.clientWidth;
    const headX = (currentTime / duration) * totalW;
    if (headX < scroller.scrollLeft + 24 || headX > scroller.scrollLeft + viewW - 24) {
      scroller.scrollLeft = Math.max(0, headX - viewW * 0.45);
    }
  }, [currentTime, duration, timelineZoom]);

  const applyZoom = (nextZoom: number) => {
    const clamped = Math.round(clamp(nextZoom, 1, 12) * 10) / 10;
    setTimelineZoom(clamped);
    requestAnimationFrame(() => {
      const scroller = scrollContainerRef.current;
      if (!scroller) return;
      if (clamped <= 1.02) {
        scroller.scrollLeft = 0;
        return;
      }
      const headX = (currentTime / duration) * scroller.scrollWidth;
      scroller.scrollLeft = Math.max(0, headX - scroller.clientWidth * 0.4);
    });
  };

  const clientXToTime = (clientX: number): number => {
    const el = trackAreaRef.current;
    if (!el) return 0;
    const rect = el.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / Math.max(1, rect.width)));
    return ratio * duration;
  };

  const handleRulerPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    scrubStateRef.current = {
      active: true,
      startX: e.clientX,
      captured: true,
      pointerId: e.pointerId,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
    onSeek(clientXToTime(e.clientX));
  };

  const handleTrackAreaPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement | null)?.closest('button,[data-seg-handle]')) return;
    scrubStateRef.current = {
      active: true,
      startX: e.clientX,
      captured: false,
      pointerId: e.pointerId,
    };
  };

  const handleTrackAreaPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const sd = segDragRef.current;
    if (sd && trackAreaRef.current) {
      const dx = e.clientX - sd.startClientX;
      if (!sd.moved && Math.abs(dx) < 3) return;
      sd.moved = true;
      const trackW = Math.max(1, trackAreaRef.current.getBoundingClientRect().width);
      const dt = (dx / trackW) * duration;
      if (sd.mode === 'trim-start') {
        onTrimSegment?.(sd.track, sd.segmentId, 'start', sd.origStart + dt, false);
      } else if (sd.mode === 'trim-end') {
        onTrimSegment?.(sd.track, sd.segmentId, 'end', sd.origEnd + dt, false);
      } else if (sd.mode === 'move') {
        onMoveSegment?.(sd.track, sd.segmentId, sd.origStart + dt, false);
      }
      return;
    }

    const d = scrubStateRef.current;
    if (!d?.active) return;
    if (!d.captured && Math.abs(e.clientX - d.startX) > 4) {
      d.captured = true;
      e.currentTarget.setPointerCapture(e.pointerId);
    }
    if (d.captured) {
      onSeek(clientXToTime(e.clientX));
    }
  };

  const handleTrackAreaPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const sd = segDragRef.current;
    if (sd) {
      segDragRef.current = null;
      if (sd.moved && trackAreaRef.current) {
        const trackW = Math.max(1, trackAreaRef.current.getBoundingClientRect().width);
        const dt = ((e.clientX - sd.startClientX) / trackW) * duration;
        if (sd.mode === 'trim-start') {
          onTrimSegment?.(sd.track, sd.segmentId, 'start', sd.origStart + dt, true);
        } else if (sd.mode === 'trim-end') {
          onTrimSegment?.(sd.track, sd.segmentId, 'end', sd.origEnd + dt, true);
        } else if (sd.mode === 'move') {
          onMoveSegment?.(sd.track, sd.segmentId, sd.origStart + dt, true);
        }
      }
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      return;
    }

    const d = scrubStateRef.current;
    if (!d?.active) return;
    if (!d.captured) {
      const target = e.target as HTMLElement | null;
      if (!target?.closest('button,[data-seg-handle]')) {
        onSeek(clientXToTime(e.clientX));
      }
    } else if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    scrubStateRef.current = null;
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

  const rulerTicks = computeTimelineTicks(duration, timelineZoom);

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
          <span className="text-[10px] text-neutral-500 truncate sticky left-2.5">
            {track === 'background'
              ? 'Backdrop deleted — Clear/Black'
              : isNone
                ? `No ${track === 'facecam' ? 'face video' : 'screen recording'} — Upload to add`
                : 'Cut — Undo or restore'}
          </span>
        </div>
      );
    }

    const repeatCount = Math.max(1, Math.min(4, Math.ceil(timelineZoom / 2.5)));
    const tiledThumbs =
      thumbs.length > 0 && repeatCount > 1
        ? Array.from({ length: repeatCount }).flatMap(() => thumbs)
        : thumbs;

    return (
      <div className="relative rounded bg-[#070709] overflow-hidden">
        {segments.map((seg) => {
          const leftPct = (seg.start / duration) * 100;
          const widthPct = Math.max(1.2, ((seg.end - seg.start) / duration) * 100);
          const isSelected =
            selectedTarget?.track === track && selectedTarget.segmentId === seg.id;
          const isFace = track === 'facecam';
          const isBg = track === 'background';
          const trackTitle = isBg ? 'Backdrop' : isFace ? 'Facecam' : 'Screen';

          return (
            <div
              key={seg.id}
              style={{
                left: `${leftPct}%`,
                width: `${widthPct}%`,
              }}
              className={`absolute top-0 bottom-0 rounded overflow-hidden transition-shadow ${
                isSelected ? 'ring-2 ring-white z-10' : ''
              }`}
            >
              <button
                type="button"
                onClick={() => onSelectTarget({ track, segmentId: seg.id })}
                onPointerDown={(e) => {
                  if (!isSelected || !onMoveSegment) return;
                  if ((e.target as HTMLElement | null)?.closest('[data-seg-handle]')) return;
                  e.stopPropagation();
                  segDragRef.current = {
                    mode: 'move',
                    track,
                    segmentId: seg.id,
                    startClientX: e.clientX,
                    origStart: seg.start,
                    origEnd: seg.end,
                    moved: false,
                  };
                  trackAreaRef.current?.setPointerCapture(e.pointerId);
                }}
                aria-label={`Select ${trackTitle} clip ${formatTimecode(seg.start)} to ${formatTimecode(seg.end)}`}
                aria-pressed={isSelected}
                style={
                  isBg
                    ? {
                        background: state.background.mediaUrl
                          ? `url("${state.background.mediaUrl}") center / cover no-repeat`
                          : state.background.gradient
                            ? `linear-gradient(90deg, ${state.background.gradient[0]}, ${state.background.gradient[1]})`
                            : state.background.color || '#EA4C89',
                      }
                    : undefined
                }
                className={`w-full h-full text-left relative ${
                  isSelected
                    ? ''
                    : isFace
                      ? 'border border-[#00E5D6]/50 hover:border-[#00E5D6]'
                      : isBg
                        ? 'border border-white/20 hover:border-white/50'
                        : 'border border-white/20 hover:border-white/45'
                } ${isFace ? 'bg-[#0F1F1F]' : isBg ? '' : 'bg-[#141418]'}`}
              >
                {!isBg && tiledThumbs.length > 0 && (
                  <div className="absolute inset-0 flex pointer-events-none">
                    {tiledThumbs.map((src, idx) => (
                      <img
                        key={idx}
                        src={src}
                        alt=""
                        draggable={false}
                        className="h-full flex-1 min-w-0 object-cover opacity-85"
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
                  className={`relative z-10 h-full pr-2.5 flex items-center pointer-events-none ${
                    isFace && seg.start < 0.5 ? 'pl-6' : 'pl-2.5'
                  }`}
                >
                  <span className="text-[10px] font-medium text-white drop-shadow truncate">
                    {labelText}
                  </span>
                </div>
              </button>

              {isSelected && onTrimSegment && (
                <>
                  <div
                    data-seg-handle="start"
                    role="slider"
                    aria-label={`Trim ${trackTitle} clip start`}
                    aria-valuemin={0}
                    aria-valuemax={seg.end}
                    aria-valuenow={seg.start}
                    onPointerDown={(e) => {
                      e.stopPropagation();
                      segDragRef.current = {
                        mode: 'trim-start',
                        track,
                        segmentId: seg.id,
                        startClientX: e.clientX,
                        origStart: seg.start,
                        origEnd: seg.end,
                        moved: false,
                      };
                      trackAreaRef.current?.setPointerCapture(e.pointerId);
                    }}
                    className="absolute left-0 top-0 bottom-0 w-2.5 bg-white hover:bg-[#00E5D6] cursor-ew-resize z-20 flex items-center justify-center"
                  >
                    <span className="w-0.5 h-3 bg-black/70 rounded-full" />
                  </div>
                  <div
                    data-seg-handle="end"
                    role="slider"
                    aria-label={`Trim ${trackTitle} clip end`}
                    aria-valuemin={seg.start}
                    aria-valuemax={duration}
                    aria-valuenow={seg.end}
                    onPointerDown={(e) => {
                      e.stopPropagation();
                      segDragRef.current = {
                        mode: 'trim-end',
                        track,
                        segmentId: seg.id,
                        startClientX: e.clientX,
                        origStart: seg.start,
                        origEnd: seg.end,
                        moved: false,
                      };
                      trackAreaRef.current?.setPointerCapture(e.pointerId);
                    }}
                    className="absolute right-0 top-0 bottom-0 w-2.5 bg-white hover:bg-[#00E5D6] cursor-ew-resize z-20 flex items-center justify-center"
                  >
                    <span className="w-0.5 h-3 bg-black/70 rounded-full" />
                  </div>
                </>
              )}
            </div>
          );
        })}

        {/* Shift Section Highlight Bars + Diamonds overlaid on Facecam Track */}
        {track === 'facecam' &&
          getShiftSections(keyframes).map((sec) => {
            const startPct = Math.min(98.5, Math.max(0, (sec.startTime / duration) * 100));
            const endTime = sec.endTime ?? duration;
            const widthPct = Math.max(1.2, Math.min(100 - startPct, ((endTime - sec.startTime) / duration) * 100));
            return (
              <div
                key={`span_${sec.id}`}
                style={{ left: `${startPct}%`, width: `${widthPct}%` }}
                className="absolute top-1 bottom-1 bg-[#00E5D6]/20 border-y border-[#00E5D6]/50 pointer-events-none z-10 rounded-sm"
              />
            );
          })}

        {track === 'facecam' &&
          keyframes
            .filter((kf) => !(kf.returnsToMain && kf.time <= 0.05))
            .map((kf) => {
              const pct = Math.min(98.5, Math.max(1.5, (kf.time / duration) * 100));
              const isCurrent = Math.abs(kf.time - currentTime) < 0.25;
              const isReturn = Boolean(kf.returnsToMain);
              return (
                <button
                  key={kf.id}
                  type="button"
                  aria-label={
                    isReturn
                      ? `Jump to return-to-main at ${formatTimecode(kf.time)}`
                      : `Jump to shift at ${formatTimecode(kf.time)}`
                  }
                  onClick={(e) => {
                    e.stopPropagation();
                    onSelectKeyframe(kf.time);
                  }}
                  style={{ left: `${pct}%` }}
                  className="absolute top-1/2 -translate-x-1/2 -translate-y-1/2 z-20 p-1 group"
                >
                  <span
                    className={`block w-2.5 h-2.5 rotate-45 border transition-transform group-hover:scale-125 ${
                      isCurrent
                        ? 'bg-[#00E5D6] border-white'
                        : isReturn
                          ? 'bg-[#080808] border-[#00E5D6]'
                          : 'bg-white border-black/80'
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
      className="h-[156px] sm:h-[172px] lg:h-[208px] shrink-0 bg-[#050505] border-t border-white/[0.08] flex flex-col select-none"
    >
      {/* CapCut Clip Action Bar + Timeline Zoom */}
      <div className="h-9 shrink-0 px-2 sm:px-3.5 bg-[#0A0A0A] border-b border-white/[0.07] flex items-center justify-between gap-1.5 overflow-x-auto no-scrollbar">
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={onToggleSyncTracks}
            aria-pressed={syncTracks}
            aria-label="Sync edits across all tracks"
            title="Single edits only the selected track; Sync All splits and cuts Facecam, Screen, and Backdrop together"
            className={`h-7 px-2 rounded-md border text-[11px] font-medium flex items-center gap-1 transition-colors whitespace-nowrap ${
              syncTracks
                ? 'bg-[#00E5D6]/15 border-[#00E5D6]/60 text-[#00E5D6]'
                : 'bg-[#161616] border-white/[0.08] text-neutral-300 hover:text-white'
            }`}
          >
            <Link2 className="w-3 h-3" aria-hidden="true" />
            <span>{syncTracks ? 'Sync All' : 'Single'}</span>
          </button>

          <span className="text-[11px] font-semibold text-white hidden md:inline whitespace-nowrap">
            {syncTracks
              ? 'All Tracks'
              : activeTrack === 'background'
                ? 'Backdrop'
                : activeTrack === 'screen'
                  ? 'Screen'
                  : 'Facecam'}
          </span>

          {/* Timeline Horizontal Zoom Controls */}
          <div
            role="group"
            aria-label="Timeline zoom"
            className="flex items-center bg-[#141414] border border-white/[0.08] rounded-md h-7 px-0.5 gap-0.5 shrink-0"
          >
            <button
              type="button"
              onClick={() => applyZoom(timelineZoom / 1.5)}
              disabled={timelineZoom <= 1}
              aria-label="Zoom out timeline"
              title="Zoom out timeline to see more of your video at once"
              className="w-6 h-6 rounded flex items-center justify-center text-neutral-300 hover:text-white disabled:opacity-30"
            >
              <ZoomOut className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={() => applyZoom(timelineZoom > 1 ? 1 : 3)}
              aria-label="Toggle timeline zoom fit"
              title="Toggle between full-video view and zoomed-in precision editing"
              className="px-1.5 text-[10px] font-mono tabular-nums text-neutral-300 hover:text-[#00E5D6] whitespace-nowrap"
            >
              {timelineZoom.toFixed(1)}x
            </button>
            <button
              type="button"
              onClick={() => applyZoom(timelineZoom * 1.5)}
              disabled={timelineZoom >= 12}
              aria-label="Zoom in timeline"
              title="Zoom into timeline to inspect and cut exact moments"
              className="w-6 h-6 rounded flex items-center justify-center text-neutral-300 hover:text-white disabled:opacity-30"
            >
              <ZoomIn className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          </div>
        </div>

        <div className="flex items-center gap-1 sm:gap-1.5 shrink-0">
          <button
            type="button"
            onClick={onSplitAtPlayhead}
            disabled={!canSplit}
            aria-label="Split clip at playhead"
            title="Split the selected clip into two pieces right at the white playhead line"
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
            title="Remove this mistake area and slide the rest of the video together with no empty gap"
            className="h-7 px-2 sm:px-2.5 rounded-md bg-[#161616] hover:bg-[#00E5D6]/15 hover:border-[#00E5D6]/50 disabled:opacity-35 disabled:pointer-events-none border border-white/[0.08] text-[11px] font-medium text-neutral-100 hover:text-[#00E5D6] flex items-center gap-1 transition-colors whitespace-nowrap"
          >
            <Scissors className="w-3.5 h-3.5 text-[#00E5D6]" aria-hidden="true" />
            <span className="sm:hidden">Cut</span>
            <span className="hidden sm:inline">Cut & Continue</span>
          </button>

          <button
            type="button"
            onClick={onDeleteSelectedSegment}
            disabled={!canDeleteArea}
            aria-label="Delete selected area"
            title="Delete this clip piece and leave an empty gap in its place"
            className="h-7 px-2 sm:px-2.5 rounded-md bg-[#161616] hover:bg-red-500/20 hover:border-red-500/40 disabled:opacity-35 disabled:pointer-events-none border border-white/[0.08] text-[11px] font-medium text-neutral-100 hover:text-red-200 flex items-center gap-1 transition-colors whitespace-nowrap"
          >
            <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
            <span className="hidden sm:inline">Delete</span>
          </button>

          <button
            type="button"
            onClick={canDeleteShift ? onDeleteKeyframeAtPlayhead : onToggleKeyframeAtPlayhead}
            aria-label={canDeleteShift ? 'Delete shift at playhead' : 'Add shift keyframe at playhead'}
            title={
              canDeleteShift
                ? 'Delete this temporary facecam shift so it stays at your Main size'
                : 'Temporarily move or resize your facecam here—it auto-returns to your Main size afterward'
            }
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

      {/* Tracks + Scrollable Zoomable Ruler Row */}
      <div className="flex-1 min-h-0 flex">
        {/* Track Labels */}
        <div className="w-[74px] sm:w-[126px] shrink-0 border-r border-white/[0.08] bg-[#090909] flex flex-col">
          <div className="h-5 lg:h-6 border-b border-white/[0.06] px-2 sm:px-3 flex items-center text-[10px] font-mono tabular-nums text-neutral-500">
            Tracks
          </div>
          <div className="flex-1 grid grid-rows-3 divide-y divide-white/[0.05]">
            <div className="px-2 sm:px-3 flex items-center justify-between gap-1 text-[11px] sm:text-xs text-neutral-200">
              <span className={`truncate ${activeTrack === 'facecam' ? 'text-white font-semibold' : ''}`}>
                <span className="sm:hidden">Face</span>
                <span className="hidden sm:inline">Facecam</span>
              </span>
              <button
                type="button"
                onClick={onToggleFacecamMute}
                aria-label={state.facecam.muted ? 'Unmute facecam track' : 'Mute facecam track'}
                title={state.facecam.muted ? 'Unmute your facecam microphone audio' : 'Mute your facecam microphone audio'}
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
                title={state.screen.muted ? 'Unmute screen recording audio' : 'Mute screen recording audio'}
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
                <span className="sm:hidden">BG</span>
                <span className="hidden sm:inline">Backdrop</span>
              </span>
            </div>
          </div>
        </div>

        {/* Scrollable Zoomable Filmstrip Track Area */}
        <div
          ref={scrollContainerRef}
          onWheel={(e) => {
            if (e.ctrlKey || e.metaKey) {
              e.preventDefault();
              const factor = e.deltaY < 0 ? 1.25 : 0.8;
              applyZoom(timelineZoom * factor);
            }
          }}
          className="flex-1 min-w-0 overflow-x-auto overflow-y-hidden bg-black relative"
        >
          <div
            ref={trackAreaRef}
            data-testid="timeline-track-canvas"
            data-zoom={timelineZoom.toFixed(1)}
            style={{ width: `${timelineZoom * 100}%`, minWidth: '100%' }}
            onPointerDown={handleTrackAreaPointerDown}
            onPointerMove={handleTrackAreaPointerMove}
            onPointerUp={handleTrackAreaPointerUp}
            onPointerCancel={handleTrackAreaPointerUp}
            className="h-full relative bg-black cursor-ew-resize flex flex-col touch-pan-x"
          >
            {/* Time Ruler (always scrubs on drag) */}
            <div
              onPointerDown={handleRulerPointerDown}
              className="h-5 lg:h-6 shrink-0 border-b border-white/[0.06] relative bg-[#080808] cursor-ew-resize touch-none"
            >
              {rulerTicks.map((tickTime, idx) => {
                const ratio = tickTime / duration;
                const isLast = idx === rulerTicks.length - 1;
                const isFirst = idx === 0;
                return (
                  <div
                    key={`${tickTime}_${idx}`}
                    style={{ left: `${ratio * 100}%` }}
                    className={`absolute top-0 bottom-0 flex items-center text-[10px] font-mono tabular-nums text-neutral-500 whitespace-nowrap ${
                      isLast ? '-translate-x-full pr-2' : isFirst ? 'pl-2' : '-translate-x-1/2'
                    }`}
                  >
                    {formatTimecode(tickTime)}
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
              <div className="w-2.5 h-2 bg-white -translate-x-[4px] rounded-b-sm" />
            </div>
          </div>
        </div>
      </div>
    </section>
  );
};
