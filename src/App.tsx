import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Monitor,
  Smartphone,
  Square,
  PanelLeftClose,
  PanelLeftOpen,
} from 'lucide-react';
import {
  BACKGROUND_PRESETS,
  type BackgroundSource,
  type EditorProjectState,
} from './types/editor';
import { DEFAULT_MASK_OPTIONS } from './utils/maskStabilizer';
import {
  clamp,
  clampFacecamTransform,
  clampScreenManualAdjust,
  computeCircularDrift,
  computeMaxTimelineEnd,
  createAutoReturnShiftSection,
  deleteSegmentById,
  deleteShiftSection,
  doesTrackExceedSource,
  findActiveShiftSection,
  findSegmentAtTime,
  getAspectRatioValue,
  getCanvasDimensions,
  getShiftSections,
  getSourceTimeForTimeline,
  interpolateFacecamTransform,
  moveSegmentInTrack,
  resolveLoopedSourceTime,
  rippleDeleteRange,
  rippleDeleteSegment,
  setShiftReturnTimeAtPlayhead,
  shiftKeyframesForRippleDelete,
  snapFacecamPreset,
  splitSegmentsAt,
  trimSegmentEdge,
  trimSegmentsToDuration,
  updateMainTransformInKeyframes,
  updateShiftKeyframeById,
  type AspectMode,
  type FacecamTransform,
} from './utils/compositorMath';
import { FacecamSegmenterEngine } from './engine/segmenter';
import { StudioCompositor, type MediaElementsPool } from './engine/compositor';
import { exportComposition, type ExportResult } from './engine/exporter';
import { extractVideoFilmstrip } from './engine/filmstrip';
import {
  probeVideoMetadataFast,
  registerMediaFile,
  setMediaHasAudio,
} from './utils/mediaCache';
import { EditorDock, type DockTab } from './components/EditorDock';
import { PreviewCanvas } from './components/PreviewCanvas';
import { TimelinePanel, type SelectedTimelineTarget } from './components/TimelinePanel';
import { FullscreenModal } from './components/FullscreenModal';
import { ExportModal } from './components/ExportModal';
import { PWAInstallButton } from './components/PWAInstallButton';
import { OfflineIndicator } from './components/OfflineIndicator';
import { QuickGuideButton } from './components/QuickGuideButton';

function cloneProjectState(state: EditorProjectState): EditorProjectState {
  if (typeof structuredClone === 'function') {
    return structuredClone(state);
  }
  return JSON.parse(JSON.stringify(state)) as EditorProjectState;
}

const pendingSeekTargets = new WeakMap<HTMLVideoElement, number>();

function coalescedSeekVideo(vid: HTMLVideoElement, targetSec: number): void {
  const safeDur = Number.isFinite(vid.duration) && vid.duration > 0 ? Math.max(0.05, vid.duration - 0.03) : targetSec;
  const clamped = Math.min(safeDur, Math.max(0, targetSec));
  if (Math.abs(vid.currentTime - clamped) < 0.03 && !vid.seeking) return;

  if (vid.seeking) {
    pendingSeekTargets.set(vid, clamped);
    return;
  }

  const onSeeked = () => {
    vid.removeEventListener('seeked', onSeeked);
    const queued = pendingSeekTargets.get(vid);
    if (typeof queued === 'number') {
      pendingSeekTargets.delete(vid);
      if (Math.abs(vid.currentTime - queued) >= 0.03) {
        coalescedSeekVideo(vid, queued);
      }
    }
  };
  vid.addEventListener('seeked', onSeeked, { once: true });
  try {
    vid.currentTime = clamped;
  } catch {
    vid.removeEventListener('seeked', onSeeked);
  }
}

function createInitialState(): EditorProjectState {
  const initialTransform = snapFacecamPreset('bottom-left', 0.44, '16:9');
  return {
    aspectMode: '16:9',
    exportFps: 30,
    background: {
      ...BACKGROUND_PRESETS[0],
      segments: BACKGROUND_PRESETS[0].segments.map((s) => ({ ...s })),
    },
    screen: {
      kind: 'none',
      fileName: 'No screen recording',
      duration: 18,
      aspect: 16 / 9,
      volume: 0.7,
      muted: false,
      trimStart: 0,
      trimEnd: 18,
      segments: [],
      cornerRadius: 20,
      shadow: true,
      manualScale: 1,
      manualWidthScale: 1,
      manualOffsetX: 0,
      manualOffsetY: 0,
    },
    facecam: {
      kind: 'none',
      fileName: 'No face video',
      duration: 18,
      aspect: 16 / 9,
      volume: 1,
      muted: false,
      trimStart: 0,
      trimEnd: 18,
      segments: [],
      cutoutEnabled: true,
      cutoutMode: 'ai',
      chromaColor: '#00c853',
      chromaTolerance: 0.35,
      transform: initialTransform,
      keyframes: [{ id: 'kf_0', time: 0, transform: initialTransform, returnsToMain: true }],
      maskOptions: { ...DEFAULT_MASK_OPTIONS },
      mirror: false,
      shadow: false,
    },
    autoAdjustScreen: true,
    duration: 18,
  };
}

export default function App() {
  const [project, setProject] = useState<EditorProjectState>(createInitialState);
  const [activeTab, setActiveTab] = useState<DockTab>('media');
  const [dockOpen, setDockOpen] = useState(true);
  const [mobileSheetOpen, setMobileSheetOpen] = useState(true);
  const [screenUploading, setScreenUploading] = useState(false);
  const [faceUploading, setFaceUploading] = useState(false);
  const [undoStack, setUndoStack] = useState<EditorProjectState[]>([]);
  const [redoStack, setRedoStack] = useState<EditorProjectState[]>([]);
  const [selectedTarget, setSelectedTarget] = useState<SelectedTimelineTarget | null>(null);
  const [syncTracks, setSyncTracks] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [showGuides, setShowGuides] = useState(true);
  const [isDraggingFace, setIsDraggingFace] = useState(false);
  const [selectedCanvasLayer, setSelectedCanvasLayer] = useState<'facecam' | 'screen'>('facecam');
  const [segmenterReady, setSegmenterReady] = useState(false);
  const [pasteNotice, setPasteNotice] = useState<string | null>(null);
  const [fullscreenOpen, setFullscreenOpen] = useState(false);

  // Timeline filmstrip thumbnails & non-blocking extraction refs
  const [screenThumbs, setScreenThumbs] = useState<string[]>([]);
  const [facecamThumbs, setFacecamThumbs] = useState<string[]>([]);
  const screenThumbsUrlRef = useRef<string | undefined>(undefined);
  const facecamThumbsUrlRef = useRef<string | undefined>(undefined);
  const screenFilmstripAbortRef = useRef<AbortController | null>(null);
  const facecamFilmstripAbortRef = useRef<AbortController | null>(null);
  const screenUploadGenRef = useRef(0);
  const facecamUploadGenRef = useRef(0);

  // Export modal state
  const [exportOpen, setExportOpen] = useState(false);
  const [exportResolution, setExportResolution] = useState<'1080p' | '720p'>('1080p');
  const [isExporting, setIsExporting] = useState(false);
  const [exportProgress, setExportProgress] = useState(0);
  const [exportResult, setExportResult] = useState<ExportResult | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const exportAbortRef = useRef<AbortController | null>(null);
  const lastExportUrlRef = useRef<string | null>(null);

  // Refs for 60fps render loop & synchronous history commits
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const fullscreenCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const projectRef = useRef<EditorProjectState>(project);
  projectRef.current = project;

  const dragPreSnapshotRef = useRef<EditorProjectState | null>(null);
  const lastCoalesceRef = useRef<number>(0);

  const isPlayingRef = useRef(isPlaying);
  isPlayingRef.current = isPlaying;

  const showGuidesRef = useRef(showGuides);
  showGuidesRef.current = showGuides;

  const isDraggingRef = useRef(isDraggingFace);
  isDraggingRef.current = isDraggingFace;

  const selectedCanvasLayerRef = useRef(selectedCanvasLayer);
  selectedCanvasLayerRef.current = selectedCanvasLayer;

  const fullscreenOpenRef = useRef(fullscreenOpen);
  fullscreenOpenRef.current = fullscreenOpen;

  const isExportingRef = useRef(isExporting);
  isExportingRef.current = isExporting;

  const currentTimeRef = useRef(currentTime);

  const segmenterRef = useRef<FacecamSegmenterEngine | null>(null);
  const compositorRef = useRef<StudioCompositor | null>(null);
  const mediaHostRef = useRef<HTMLDivElement | null>(null);
  const mediaPoolRef = useRef<MediaElementsPool>({
    screenVideo: null,
    screenImage: null,
    facecamVideo: null,
    bgVideo: null,
    bgImage: null,
  });

  const applyProjectEdit = useCallback(
    (
      updater: (prev: EditorProjectState) => EditorProjectState,
      mode: 'instant' | 'coalesce' | 'drag-live' | 'drag-commit' = 'instant',
    ) => {
      const prev = projectRef.current;
      const next = updater(prev);
      if (next === prev && mode !== 'drag-commit') return;

      if (mode === 'drag-live') {
        if (!dragPreSnapshotRef.current) {
          dragPreSnapshotRef.current = cloneProjectState(prev);
        }
        projectRef.current = next;
        setProject(next);
        return;
      }

      if (mode === 'drag-commit') {
        const startSnap = dragPreSnapshotRef.current;
        dragPreSnapshotRef.current = null;
        projectRef.current = next;
        setProject(next);
        if (startSnap) {
          setUndoStack((s) => [...s.slice(-39), startSnap]);
          setRedoStack([]);
        }
        return;
      }

      if (mode === 'coalesce') {
        const now = performance.now();
        if (now - lastCoalesceRef.current > 450) {
          setUndoStack((s) => [...s.slice(-39), cloneProjectState(prev)]);
          setRedoStack([]);
        }
        lastCoalesceRef.current = now;
        projectRef.current = next;
        setProject(next);
        return;
      }

      // 'instant' edit
      setUndoStack((s) => [...s.slice(-39), cloneProjectState(prev)]);
      setRedoStack([]);
      projectRef.current = next;
      setProject(next);
    },
    [],
  );

  useEffect(() => {
    const segmenter = new FacecamSegmenterEngine((status) => {
      if (status === 'ready') setSegmenterReady(true);
    });
    segmenterRef.current = segmenter;
    segmenter.init();

    const compositor = new StudioCompositor();
    compositorRef.current = compositor;

    return () => {
      segmenter.dispose();
    };
  }, []);

  // Sync background media pool with state (supports upload, clear, presets, AND undo/redo)
  useEffect(() => {
    const bg = project.background;
    if ((bg.kind === 'image' || bg.kind === 'preset-pink') && bg.mediaUrl) {
      const oldBg = mediaPoolRef.current.bgVideo;
      if (oldBg) {
        oldBg.pause();
        oldBg.remove();
      }
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.src = bg.mediaUrl;
      mediaPoolRef.current.bgImage = img;
      mediaPoolRef.current.bgVideo = null;
    } else if (bg.kind === 'video' && bg.mediaUrl) {
      if (mediaPoolRef.current.bgVideo?.src !== bg.mediaUrl) {
        const oldBg = mediaPoolRef.current.bgVideo;
        if (oldBg) {
          oldBg.pause();
          oldBg.remove();
        }
        const vid = document.createElement('video');
        vid.src = bg.mediaUrl;
        vid.loop = true;
        vid.muted = true;
        vid.playsInline = true;
        vid.preload = 'auto';
        vid.style.width = '2px';
        vid.style.height = '2px';
        mediaHostRef.current?.appendChild(vid);
        vid.play().catch(() => {});
        mediaPoolRef.current.bgVideo = vid;
      }
      mediaPoolRef.current.bgImage = null;
    } else {
      const oldBg = mediaPoolRef.current.bgVideo;
      if (oldBg) {
        oldBg.pause();
        oldBg.remove();
      }
      mediaPoolRef.current.bgImage = null;
      mediaPoolRef.current.bgVideo = null;
    }
  }, [project.background.kind, project.background.mediaUrl]);

  // Sync screen media pool + thumbnails with state (supports delete & undo/redo cleanly without duplicate work)
  useEffect(() => {
    const scr = project.screen;
    if (scr.kind === 'none') {
      screenFilmstripAbortRef.current?.abort();
      screenThumbsUrlRef.current = undefined;
      const oldSv = mediaPoolRef.current.screenVideo;
      if (oldSv) {
        oldSv.pause();
        oldSv.remove();
      }
      mediaPoolRef.current.screenVideo = null;
      mediaPoolRef.current.screenImage = null;
      setScreenThumbs([]);
    } else if (scr.kind === 'image' && scr.mediaUrl) {
      screenFilmstripAbortRef.current?.abort();
      screenThumbsUrlRef.current = scr.mediaUrl;
      const oldSv = mediaPoolRef.current.screenVideo;
      if (oldSv) {
        oldSv.pause();
        oldSv.remove();
      }
      if (mediaPoolRef.current.screenImage?.src !== scr.mediaUrl) {
        const img = new Image();
        img.onload = () => {
          mediaPoolRef.current.screenImage = img;
          mediaPoolRef.current.screenVideo = null;
        };
        img.src = scr.mediaUrl;
      }
      setScreenThumbs(Array(6).fill(scr.mediaUrl));
    } else if (scr.kind === 'video' && scr.mediaUrl) {
      if (mediaPoolRef.current.screenVideo?.src !== scr.mediaUrl) {
        const oldSv = mediaPoolRef.current.screenVideo;
        if (oldSv) {
          oldSv.pause();
          oldSv.remove();
        }
        const vid = document.createElement('video');
        vid.src = scr.mediaUrl;
        vid.playsInline = true;
        vid.preload = isPlayingRef.current ? 'auto' : 'metadata';
        vid.muted = scr.muted;
        vid.volume = scr.volume;
        vid.style.width = '2px';
        vid.style.height = '2px';
        mediaHostRef.current?.appendChild(vid);
        mediaPoolRef.current.screenVideo = vid;
        mediaPoolRef.current.screenImage = null;
        vid.onloadedmetadata = () => {
          vid.onloadedmetadata = null;
          vid.currentTime = Math.min(vid.duration || 0, Math.max(0.001, currentTimeRef.current));
          if (isPlayingRef.current) {
            vid.preload = 'auto';
            vid.play().catch(() => {});
          }
        };
        vid.load();
      }
      if (screenThumbsUrlRef.current !== scr.mediaUrl) {
        screenThumbsUrlRef.current = scr.mediaUrl;
        screenFilmstripAbortRef.current?.abort();
        const controller = new AbortController();
        screenFilmstripAbortRef.current = controller;
        const thumbCount = Math.max(6, Math.min(8, Math.round((scr.duration || 18) / 5)));
        extractVideoFilmstrip(scr.mediaUrl, scr.duration || 18, thumbCount, controller.signal, (partial) => {
          if (!controller.signal.aborted && partial.length > 0) setScreenThumbs(partial);
        }).catch(() => {});
      }
    }
  }, [project.screen.kind, project.screen.mediaUrl, project.screen.duration]);

  // Sync facecam media pool + thumbnails with state (supports delete & undo/redo cleanly without duplicate work)
  useEffect(() => {
    const fc = project.facecam;
    if (fc.kind === 'none') {
      facecamFilmstripAbortRef.current?.abort();
      facecamThumbsUrlRef.current = undefined;
      const oldFv = mediaPoolRef.current.facecamVideo;
      if (oldFv) {
        oldFv.pause();
        oldFv.remove();
      }
      mediaPoolRef.current.facecamVideo = null;
      setFacecamThumbs([]);
    } else if (fc.kind === 'video' && fc.mediaUrl) {
      if (mediaPoolRef.current.facecamVideo?.src !== fc.mediaUrl) {
        const oldFv = mediaPoolRef.current.facecamVideo;
        if (oldFv) {
          oldFv.pause();
          oldFv.remove();
        }
        const vid = document.createElement('video');
        vid.src = fc.mediaUrl;
        vid.playsInline = true;
        vid.preload = isPlayingRef.current ? 'auto' : 'metadata';
        vid.muted = fc.muted;
        vid.volume = fc.volume;
        vid.style.width = '2px';
        vid.style.height = '2px';
        mediaHostRef.current?.appendChild(vid);
        mediaPoolRef.current.facecamVideo = vid;
        vid.onloadedmetadata = () => {
          vid.onloadedmetadata = null;
          segmenterRef.current?.resetTemporalHistory();
          vid.currentTime = Math.min(vid.duration || 0, Math.max(0.001, currentTimeRef.current));
          if (isPlayingRef.current) {
            vid.preload = 'auto';
            vid.play().catch(() => {});
          }
        };
        vid.load();
      }
      if (facecamThumbsUrlRef.current !== fc.mediaUrl) {
        facecamThumbsUrlRef.current = fc.mediaUrl;
        facecamFilmstripAbortRef.current?.abort();
        const controller = new AbortController();
        facecamFilmstripAbortRef.current = controller;
        const thumbCount = Math.max(6, Math.min(8, Math.round((fc.duration || 18) / 5)));
        extractVideoFilmstrip(fc.mediaUrl, fc.duration || 18, thumbCount, controller.signal, (partial) => {
          if (!controller.signal.aborted && partial.length > 0) setFacecamThumbs(partial);
        }).catch(() => {});
      }
    }
  }, [project.facecam.kind, project.facecam.mediaUrl, project.facecam.duration]);

  useEffect(() => {
    const sv = mediaPoolRef.current.screenVideo;
    if (sv) {
      sv.volume = project.screen.volume;
      sv.muted = project.screen.muted;
    }
    const fv = mediaPoolRef.current.facecamVideo;
    if (fv) {
      fv.volume = project.facecam.volume;
      fv.muted = project.facecam.muted;
    }
  }, [project.screen.volume, project.screen.muted, project.facecam.volume, project.facecam.muted]);

  // Main 60fps canvas render loop (paused completely while exporting for maximum encode speed)
  useEffect(() => {
    if (isExporting) return;
    let rafId = 0;
    let lastFrameTime = performance.now();
    let lastUiSyncTime = 0;

    const tick = (now: number) => {
      if (isExportingRef.current) return;
      const dt = Math.min(0.05, Math.max(0, (now - lastFrameTime) / 1000));
      lastFrameTime = now;

      const state = projectRef.current;
      if (isPlayingRef.current) {
        // Strictly monotonic clock eliminates micro-backwards time jumps and layout/decoder shaking
        let nextTime = currentTimeRef.current + dt;

        const sv = mediaPoolRef.current.screenVideo;
        const fv = mediaPoolRef.current.facecamVideo;

        if (nextTime >= state.duration) {
          nextTime = 0;
          if (sv) {
            try { sv.playbackRate = 1; } catch { /* ignore */ }
            coalescedSeekVideo(sv, getSourceTimeForTimeline(state.screen.segments, 0) ?? 0);
          }
          if (fv) {
            try { fv.playbackRate = 1; } catch { /* ignore */ }
            coalescedSeekVideo(fv, getSourceTimeForTimeline(state.facecam.segments, 0) ?? 0);
          }
        }
        currentTimeRef.current = nextTime;

        const syncTrackVideo = (vid: HTMLVideoElement | null, kind: string, segments: EditorProjectState['screen']['segments']) => {
          if (!vid || kind !== 'video') return;
          const rawSrcT = getSourceTimeForTimeline(segments, nextTime);
          if (rawSrcT === null) {
            if (!vid.paused) vid.pause();
            return;
          }
          const mediaDur = Number.isFinite(vid.duration) && vid.duration > 0.1 ? vid.duration : 0;
          const shouldLoop = mediaDur > 0 && doesTrackExceedSource(segments, mediaDur);
          if (vid.loop !== shouldLoop) vid.loop = shouldLoop;

          const { targetSec, looped, cycleDur } = resolveLoopedSourceTime(rawSrcT, mediaDur);
          const isLoopActive = shouldLoop || looped;
          const atNonLoopEnd = !isLoopActive && mediaDur > 0 && targetSec >= mediaDur - 0.08;

          if (atNonLoopEnd && vid.ended) {
            if (!vid.paused) vid.pause();
            return;
          }

          if (vid.seeking) return;

          const drift = computeCircularDrift(targetSec, vid.currentTime, cycleDur, isLoopActive);
          if (vid.paused) {
            if (Math.abs(drift) > 0.35) {
              coalescedSeekVideo(vid, targetSec);
            }
            vid.play().catch(() => {});
            return;
          }

          if (Math.abs(drift) > 0.95) {
            try { vid.playbackRate = 1; } catch { /* ignore */ }
            coalescedSeekVideo(vid, targetSec);
          } else if (Math.abs(drift) > 0.15) {
            try {
              vid.playbackRate = Math.min(1.08, Math.max(0.92, 1 + drift * 0.4));
            } catch { /* ignore */ }
          } else if (Math.abs(vid.playbackRate - 1) > 0.01) {
            try { vid.playbackRate = 1; } catch { /* ignore */ }
          }
        };

        syncTrackVideo(sv, state.screen.kind, state.screen.segments);
        syncTrackVideo(fv, state.facecam.kind, state.facecam.segments);

        const bv = mediaPoolRef.current.bgVideo;
        if (bv && state.background.kind === 'video') {
          const bgSrc = getSourceTimeForTimeline(state.background.segments, nextTime);
          if (bgSrc === null) {
            if (!bv.paused) bv.pause();
          } else if (bv.paused) {
            bv.play().catch(() => {});
          }
        }

        if (now - lastUiSyncTime > 65) {
          lastUiSyncTime = now;
          setCurrentTime(nextTime);
        }
      }

      const compositor = compositorRef.current;
      const segmenter = segmenterRef.current;
      const targetCanvas =
        fullscreenOpenRef.current && fullscreenCanvasRef.current
          ? fullscreenCanvasRef.current
          : canvasRef.current;

      if (!isExportingRef.current && targetCanvas && compositor && segmenter) {
        const ctx = targetCanvas.getContext('2d', { alpha: false });
        if (ctx) {
          compositor.renderFrame(
            ctx,
            targetCanvas.width,
            targetCanvas.height,
            state,
            currentTimeRef.current,
            mediaPoolRef.current,
            segmenter,
            {
              showSelectionOverlay: fullscreenOpenRef.current ? false : showGuidesRef.current,
              selectedLayer: fullscreenOpenRef.current ? undefined : selectedCanvasLayerRef.current,
              isDraggingFace: fullscreenOpenRef.current ? false : isDraggingRef.current,
              isPlaying: isPlayingRef.current,
            },
          );
          if (canvasRef.current) {
            canvasRef.current.dataset.screenX = String(Math.round(compositor.lastScreenLayout.x));
            canvasRef.current.dataset.screenY = String(Math.round(compositor.lastScreenLayout.y));
            canvasRef.current.dataset.screenW = String(Math.round(compositor.lastScreenLayout.width));
            canvasRef.current.dataset.screenH = String(Math.round(compositor.lastScreenLayout.height));
          }
        }
      }

      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [isExporting]);

  const syncVideoPlayState = useCallback((playing: boolean, seekTime?: number) => {
    const state = projectRef.current;
    const timelineT = typeof seekTime === 'number' ? seekTime : currentTimeRef.current;
    const sv = mediaPoolRef.current.screenVideo;
    const fv = mediaPoolRef.current.facecamVideo;
    const bv = mediaPoolRef.current.bgVideo;

    const syncSingle = (
      vid: HTMLVideoElement | null,
      segments: EditorProjectState['screen']['segments'],
    ) => {
      if (!vid) return;
      try { vid.playbackRate = 1; } catch { /* ignore */ }
      const rawSrc = getSourceTimeForTimeline(segments, timelineT);
      const mediaDur = Number.isFinite(vid.duration) && vid.duration > 0.1 ? vid.duration : 0;
      const shouldLoop = mediaDur > 0 && doesTrackExceedSource(segments, mediaDur);
      if (vid.loop !== shouldLoop) vid.loop = shouldLoop;

      if (rawSrc === null) {
        vid.pause();
        return;
      }

      const { targetSec, looped, cycleDur } = resolveLoopedSourceTime(rawSrc, mediaDur);
      const isLoopActive = shouldLoop || looped;
      const drift = computeCircularDrift(targetSec, vid.currentTime, cycleDur, isLoopActive);

      if (typeof seekTime === 'number' || (playing && Math.abs(drift) > 0.35)) {
        if (Math.abs(drift) > 0.12) {
          coalescedSeekVideo(vid, targetSec);
        }
      }

      const atNonLoopEnd = !isLoopActive && mediaDur > 0 && targetSec >= mediaDur - 0.08 && vid.ended;
      if (playing && !atNonLoopEnd) {
        if (vid.preload !== 'auto') vid.preload = 'auto';
        vid.play().catch(() => {});
      } else {
        vid.pause();
      }
    };

    syncSingle(sv, state.screen.segments);
    syncSingle(fv, state.facecam.segments);

    if (bv) {
      const bgSrc = getSourceTimeForTimeline(state.background.segments, timelineT);
      if (playing && bgSrc !== null) {
        if (bv.preload !== 'auto') bv.preload = 'auto';
        bv.play().catch(() => {});
      } else {
        bv.pause();
      }
    }
  }, []);

  const handleTogglePlay = useCallback(() => {
    setIsPlaying((prev) => {
      const next = !prev;
      syncVideoPlayState(next);
      return next;
    });
  }, [syncVideoPlayState]);

  const handleSeek = useCallback(
    (time: number) => {
      const clamped = Math.min(projectRef.current.duration, Math.max(0, time));
      currentTimeRef.current = clamped;
      setCurrentTime(clamped);
      syncVideoPlayState(isPlayingRef.current, clamped);

      setSelectedTarget((sel) => {
        if (!sel) return null;
        const state = projectRef.current;
        const list =
          sel.track === 'background'
            ? state.background.segments
            : sel.track === 'screen'
              ? state.screen.kind === 'none'
                ? []
                : state.screen.segments
              : state.facecam.kind === 'none'
                ? []
                : state.facecam.segments;
        const curSeg = list.find((s) => s.id === sel.segmentId);
        if (curSeg && clamped >= curSeg.start - 0.02 && clamped <= curSeg.end + 0.02) {
          return sel;
        }
        const hit = findSegmentAtTime(list, clamped);
        return hit ? { track: sel.track, segmentId: hit.id } : null;
      });
    },
    [syncVideoPlayState],
  );

  const handleUndo = useCallback(() => {
    setUndoStack((prevUndo) => {
      if (prevUndo.length === 0) return prevUndo;
      const previous = prevUndo[prevUndo.length - 1];
      setRedoStack((r) => [...r, cloneProjectState(projectRef.current)]);
      compositorRef.current?.snapLayoutImmediate();
      segmenterRef.current?.resetTemporalHistory();
      projectRef.current = previous;
      setProject(previous);
      setSelectedTarget((sel) => {
        if (!sel) return null;
        const list =
          sel.track === 'background'
            ? previous.background.segments
            : sel.track === 'screen'
              ? previous.screen.kind === 'none'
                ? []
                : previous.screen.segments
              : previous.facecam.kind === 'none'
                ? []
                : previous.facecam.segments;
        return list.some((s) => s.id === sel.segmentId) ? sel : null;
      });
      return prevUndo.slice(0, -1);
    });
  }, []);

  const handleRedo = useCallback(() => {
    setRedoStack((prevRedo) => {
      if (prevRedo.length === 0) return prevRedo;
      const next = prevRedo[prevRedo.length - 1];
      setUndoStack((u) => [...u, cloneProjectState(projectRef.current)]);
      compositorRef.current?.snapLayoutImmediate();
      segmenterRef.current?.resetTemporalHistory();
      projectRef.current = next;
      setProject(next);
      setSelectedTarget((sel) => {
        if (!sel) return null;
        const list =
          sel.track === 'background'
            ? next.background.segments
            : sel.track === 'screen'
              ? next.screen.kind === 'none'
                ? []
                : next.screen.segments
              : next.facecam.kind === 'none'
                ? []
                : next.facecam.segments;
        return list.some((s) => s.id === sel.segmentId) ? sel : null;
      });
      return prevRedo.slice(0, -1);
    });
  }, []);

  const finalizeTimelineBounds = useCallback((nextState: EditorProjectState): EditorProjectState => {
    const scrSegs = nextState.screen.kind === 'none' ? [] : nextState.screen.segments;
    const fcSegs = nextState.facecam.kind === 'none' ? [] : nextState.facecam.segments;
    const mediaMaxEnd = computeMaxTimelineEnd([scrSegs, fcSegs], 0);
    const bgMaxEnd = computeMaxTimelineEnd([nextState.background.segments], 0);

    if (mediaMaxEnd > 0) {
      return {
        ...nextState,
        duration: mediaMaxEnd,
        background: {
          ...nextState.background,
          segments: trimSegmentsToDuration(nextState.background.segments, mediaMaxEnd),
        },
      };
    }

    return {
      ...nextState,
      duration: Math.max(1, bgMaxEnd),
    };
  }, []);

  const handleSplitAtPlayhead = useCallback(() => {
    const t = currentTimeRef.current;
    const targetTrack = selectedTarget?.track ?? 'facecam';
    let newlyCreated: SelectedTimelineTarget | null = null;

    applyProjectEdit((prev) => {
      if (syncTracks) {
        const nextScr =
          prev.screen.kind !== 'none' ? splitSegmentsAt(prev.screen.segments, t, 0.35) : prev.screen.segments;
        const nextFc =
          prev.facecam.kind !== 'none' ? splitSegmentsAt(prev.facecam.segments, t, 0.35) : prev.facecam.segments;
        const nextBg = splitSegmentsAt(prev.background.segments, t, 0.35);

        if (
          nextScr === prev.screen.segments &&
          nextFc === prev.facecam.segments &&
          nextBg === prev.background.segments
        ) {
          return prev;
        }

        const preferList =
          targetTrack === 'screen' ? nextScr : targetTrack === 'background' ? nextBg : nextFc;
        const rightSeg = preferList.find((s) => t >= s.start - 0.05 && t < s.end);
        if (rightSeg) newlyCreated = { track: targetTrack, segmentId: rightSeg.id };

        return {
          ...prev,
          screen: { ...prev.screen, segments: nextScr },
          facecam: { ...prev.facecam, segments: nextFc },
          background: { ...prev.background, segments: nextBg },
        };
      }

      if (targetTrack === 'background') {
        const nextBg = splitSegmentsAt(prev.background.segments, t, 0.35);
        if (nextBg === prev.background.segments) return prev;
        const rightSeg = nextBg.find((s) => t >= s.start - 0.05 && t < s.end);
        if (rightSeg) newlyCreated = { track: 'background', segmentId: rightSeg.id };
        return { ...prev, background: { ...prev.background, segments: nextBg } };
      }

      if (targetTrack === 'screen') {
        if (prev.screen.kind === 'none') return prev;
        const nextSegs = splitSegmentsAt(prev.screen.segments, t, 0.35);
        if (nextSegs === prev.screen.segments) return prev;
        const rightSeg = nextSegs.find((s) => t >= s.start - 0.05 && t < s.end);
        if (rightSeg) newlyCreated = { track: 'screen', segmentId: rightSeg.id };
        return { ...prev, screen: { ...prev.screen, segments: nextSegs } };
      }

      if (prev.facecam.kind === 'none') return prev;
      const nextSegs = splitSegmentsAt(prev.facecam.segments, t, 0.35);
      if (nextSegs === prev.facecam.segments) return prev;
      const rightSeg = nextSegs.find((s) => t >= s.start - 0.05 && t < s.end);
      if (rightSeg) newlyCreated = { track: 'facecam', segmentId: rightSeg.id };
      return { ...prev, facecam: { ...prev.facecam, segments: nextSegs } };
    }, 'instant');

    if (newlyCreated) {
      setSelectedTarget(newlyCreated);
    }
  }, [applyProjectEdit, selectedTarget, syncTracks]);

  const handleCutAndContinue = useCallback(() => {
    const t = currentTimeRef.current;
    let jumpToTime: number | null = null;

    applyProjectEdit((prev) => {
      const targetTrack = selectedTarget?.track ?? 'facecam';
      const trackSegs =
        targetTrack === 'background'
          ? prev.background.segments
          : targetTrack === 'screen'
            ? prev.screen.kind === 'none'
              ? []
              : prev.screen.segments
            : prev.facecam.kind === 'none'
              ? []
              : prev.facecam.segments;

      const targetSeg =
        (selectedTarget ? trackSegs.find((s) => s.id === selectedTarget.segmentId) : null) ??
        findSegmentAtTime(trackSegs, t) ??
        findSegmentAtTime(prev.facecam.kind !== 'none' ? prev.facecam.segments : [], t) ??
        findSegmentAtTime(prev.screen.kind !== 'none' ? prev.screen.segments : [], t) ??
        findSegmentAtTime(prev.background.segments, t);

      if (!targetSeg) return prev;

      if (syncTracks) {
        const nextScr =
          prev.screen.kind !== 'none'
            ? rippleDeleteRange(prev.screen.segments, targetSeg.start, targetSeg.end)
            : prev.screen.segments;
        const nextFc =
          prev.facecam.kind !== 'none'
            ? rippleDeleteRange(prev.facecam.segments, targetSeg.start, targetSeg.end)
            : prev.facecam.segments;
        const nextBg = rippleDeleteRange(prev.background.segments, targetSeg.start, targetSeg.end);
        const nextKfs = shiftKeyframesForRippleDelete(
          prev.facecam.keyframes,
          targetSeg.start,
          targetSeg.end,
        );

        jumpToTime = targetSeg.start;
        return finalizeTimelineBounds({
          ...prev,
          screen: { ...prev.screen, segments: nextScr },
          facecam: { ...prev.facecam, segments: nextFc, keyframes: nextKfs },
          background: { ...prev.background, segments: nextBg },
        });
      }

      if (targetTrack === 'background') {
        const res = rippleDeleteSegment(prev.background.segments, targetSeg.id);
        if (!res) return prev;
        jumpToTime = res.removedStart;
        return finalizeTimelineBounds({
          ...prev,
          background: { ...prev.background, segments: res.segments },
        });
      }

      if (targetTrack === 'screen') {
        const res = rippleDeleteSegment(prev.screen.segments, targetSeg.id);
        if (!res) return prev;
        jumpToTime = res.removedStart;
        return finalizeTimelineBounds({
          ...prev,
          screen: { ...prev.screen, segments: res.segments },
        });
      }

      const res = rippleDeleteSegment(prev.facecam.segments, targetSeg.id);
      if (!res) return prev;
      jumpToTime = res.removedStart;
      const nextKfs = shiftKeyframesForRippleDelete(
        prev.facecam.keyframes,
        res.removedStart,
        res.removedEnd,
      );
      return finalizeTimelineBounds({
        ...prev,
        facecam: { ...prev.facecam, segments: res.segments, keyframes: nextKfs },
      });
    }, 'instant');

    if (jumpToTime !== null) {
      setSelectedTarget(null);
      segmenterRef.current?.resetTemporalHistory();
      const clampedT = Math.min(projectRef.current.duration, Math.max(0, jumpToTime));
      currentTimeRef.current = clampedT;
      setCurrentTime(clampedT);
      syncVideoPlayState(isPlayingRef.current, clampedT);
    }
  }, [applyProjectEdit, finalizeTimelineBounds, selectedTarget, syncTracks, syncVideoPlayState]);

  const handleDeleteSelectedSegment = useCallback(() => {
    const t = currentTimeRef.current;
    let didDelete = false;
    applyProjectEdit((prev) => {
      if (selectedTarget) {
        if (selectedTarget.track === 'background') {
          const nextBg = deleteSegmentById(prev.background.segments, selectedTarget.segmentId);
          if (nextBg.length !== prev.background.segments.length) {
            didDelete = true;
            return finalizeTimelineBounds({
              ...prev,
              background: { ...prev.background, segments: nextBg },
            });
          }
        } else if (selectedTarget.track === 'facecam') {
          const nextSegs = deleteSegmentById(prev.facecam.segments, selectedTarget.segmentId);
          if (nextSegs.length !== prev.facecam.segments.length) {
            didDelete = true;
            return finalizeTimelineBounds({
              ...prev,
              facecam: { ...prev.facecam, segments: nextSegs },
            });
          }
        } else {
          const nextSegs = deleteSegmentById(prev.screen.segments, selectedTarget.segmentId);
          if (nextSegs.length !== prev.screen.segments.length) {
            didDelete = true;
            return finalizeTimelineBounds({
              ...prev,
              screen: { ...prev.screen, segments: nextSegs },
            });
          }
        }
      }

      if (syncTracks) {
        const fcSeg = prev.facecam.kind !== 'none' ? findSegmentAtTime(prev.facecam.segments, t) : null;
        const scrSeg = prev.screen.kind !== 'none' ? findSegmentAtTime(prev.screen.segments, t) : null;
        const bgSeg = findSegmentAtTime(prev.background.segments, t);
        if (fcSeg || scrSeg || bgSeg) {
          didDelete = true;
          return finalizeTimelineBounds({
            ...prev,
            facecam: fcSeg
              ? { ...prev.facecam, segments: deleteSegmentById(prev.facecam.segments, fcSeg.id) }
              : prev.facecam,
            screen: scrSeg
              ? { ...prev.screen, segments: deleteSegmentById(prev.screen.segments, scrSeg.id) }
              : prev.screen,
            background: bgSeg
              ? { ...prev.background, segments: deleteSegmentById(prev.background.segments, bgSeg.id) }
              : prev.background,
          });
        }
      }

      const faceSeg = prev.facecam.kind !== 'none' ? findSegmentAtTime(prev.facecam.segments, t) : null;
      if (faceSeg) {
        didDelete = true;
        return finalizeTimelineBounds({
          ...prev,
          facecam: {
            ...prev.facecam,
            segments: deleteSegmentById(prev.facecam.segments, faceSeg.id),
          },
        });
      }

      const scrSeg = prev.screen.kind !== 'none' ? findSegmentAtTime(prev.screen.segments, t) : null;
      if (scrSeg) {
        didDelete = true;
        return finalizeTimelineBounds({
          ...prev,
          screen: {
            ...prev.screen,
            segments: deleteSegmentById(prev.screen.segments, scrSeg.id),
          },
        });
      }

      const bgSeg = findSegmentAtTime(prev.background.segments, t);
      if (bgSeg) {
        didDelete = true;
        return finalizeTimelineBounds({
          ...prev,
          background: {
            ...prev.background,
            segments: deleteSegmentById(prev.background.segments, bgSeg.id),
          },
        });
      }
      return prev;
    }, 'instant');

    if (didDelete) {
      setSelectedTarget(null);
      if (currentTimeRef.current > projectRef.current.duration) {
        const clamped = projectRef.current.duration;
        currentTimeRef.current = clamped;
        setCurrentTime(clamped);
      }
    }
  }, [applyProjectEdit, finalizeTimelineBounds, selectedTarget, syncTracks]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) handleRedo();
        else handleUndo();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        handleRedo();
        return;
      }
      if (e.code === 'Space' && tag !== 'BUTTON') {
        e.preventDefault();
        handleTogglePlay();
        return;
      }
      if ((e.key === 'Delete' || e.key === 'Backspace') && selectedTarget && tag !== 'BUTTON') {
        e.preventDefault();
        handleDeleteSelectedSegment();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleDeleteSelectedSegment, handleRedo, handleTogglePlay, handleUndo, selectedTarget]);

  const activeFacecamTransform = interpolateFacecamTransform(
    project.facecam.keyframes,
    project.facecam.transform,
    currentTime,
  );

  const hasActiveFacecam =
    project.facecam.kind !== 'none' && Boolean(findSegmentAtTime(project.facecam.segments, currentTime));
  const hasActiveScreen =
    project.screen.kind !== 'none' && Boolean(findSegmentAtTime(project.screen.segments, currentTime));

  const activeShiftSection = findActiveShiftSection(project.facecam.keyframes, currentTime);
  const shiftSections = getShiftSections(project.facecam.keyframes);
  const nearestKeyframeAtPlayhead = project.facecam.keyframes.find(
    (kf) => Math.abs(kf.time - currentTime) < 0.25,
  );

  const handleScreenManualAdjust = useCallback(
    (
      next: {
        manualScale: number;
        manualWidthScale?: number;
        manualOffsetX: number;
        manualOffsetY: number;
      },
      commitHistory = false,
    ) => {
      const clamped = clampScreenManualAdjust(next);
      const applyScreen = (prev: EditorProjectState): EditorProjectState => ({
        ...prev,
        screen: {
          ...prev.screen,
          manualScale: clamped.manualScale,
          manualWidthScale: clamped.manualWidthScale,
          manualOffsetX: clamped.manualOffsetX,
          manualOffsetY: clamped.manualOffsetY,
        },
      });
      if (commitHistory) {
        if (dragPreSnapshotRef.current) {
          applyProjectEdit(applyScreen, 'drag-commit');
        } else {
          applyProjectEdit(applyScreen, 'coalesce');
        }
      } else {
        applyProjectEdit(applyScreen, 'drag-live');
      }
    },
    [applyProjectEdit],
  );

  const handleFacecamTransformChange = useCallback(
    (next: FacecamTransform, commitHistory = false) => {
      const t = currentTimeRef.current;
      const applyTransform = (prev: EditorProjectState): EditorProjectState => {
        const activeShift = findActiveShiftSection(prev.facecam.keyframes, t);
        if (activeShift) {
          return {
            ...prev,
            facecam: {
              ...prev.facecam,
              keyframes: updateShiftKeyframeById(prev.facecam.keyframes, activeShift.shiftKf.id, next),
            },
          };
        }

        return {
          ...prev,
          facecam: {
            ...prev.facecam,
            transform: next,
            keyframes: updateMainTransformInKeyframes(prev.facecam.keyframes, next),
          },
        };
      };

      if (commitHistory) {
        if (dragPreSnapshotRef.current) {
          applyProjectEdit(applyTransform, 'drag-commit');
        } else {
          applyProjectEdit(applyTransform, 'coalesce');
        }
      } else {
        applyProjectEdit(applyTransform, 'drag-live');
      }
    },
    [applyProjectEdit],
  );

  const handleToggleKeyframe = useCallback(() => {
    const t = Math.round(currentTimeRef.current * 10) / 10;
    let jumpToShiftStart: number | null = null;
    applyProjectEdit((prev) => {
      const existingShift = prev.facecam.keyframes.find(
        (kf) => !kf.returnsToMain && kf.time > 0.05 && Math.abs(kf.time - t) < 0.25,
      );
      if (existingShift) {
        return {
          ...prev,
          facecam: {
            ...prev.facecam,
            keyframes: deleteShiftSection(prev.facecam.keyframes, existingShift.id),
          },
        };
      }
      const created = createAutoReturnShiftSection(
        prev.facecam.keyframes,
        t,
        prev.duration,
        prev.facecam.transform,
        3.0,
      );
      if (Math.abs(created.shiftStart - currentTimeRef.current) > 0.01) {
        jumpToShiftStart = created.shiftStart;
      }
      return {
        ...prev,
        facecam: {
          ...prev.facecam,
          keyframes: created.keyframes,
        },
      };
    }, 'instant');

    if (jumpToShiftStart !== null) {
      handleSeek(jumpToShiftStart);
    }
  }, [applyProjectEdit, handleSeek]);

  const handleDeleteKeyframeAtPlayhead = useCallback(() => {
    const t = currentTimeRef.current;
    applyProjectEdit((prev) => {
      const existing = prev.facecam.keyframes.find((kf) => Math.abs(kf.time - t) < 0.25);
      const activeShift = findActiveShiftSection(prev.facecam.keyframes, t);
      const targetId =
        existing && !(existing.returnsToMain && existing.time <= 0.05)
          ? existing.id
          : activeShift?.shiftKf.id;
      if (!targetId) return prev;
      return {
        ...prev,
        facecam: {
          ...prev.facecam,
          keyframes: deleteShiftSection(prev.facecam.keyframes, targetId),
        },
      };
    }, 'instant');
  }, [applyProjectEdit]);

  const handleAddOrUpdateKeyframeHere = useCallback(() => {
    const t = Math.round(currentTimeRef.current * 10) / 10;
    let jumpToShiftStart: number | null = null;
    applyProjectEdit((prev) => {
      const created = createAutoReturnShiftSection(
        prev.facecam.keyframes,
        t,
        prev.duration,
        prev.facecam.transform,
        3.0,
      );
      if (Math.abs(created.shiftStart - currentTimeRef.current) > 0.01) {
        jumpToShiftStart = created.shiftStart;
      }
      return {
        ...prev,
        facecam: {
          ...prev.facecam,
          keyframes: created.keyframes,
        },
      };
    }, 'instant');

    if (jumpToShiftStart !== null) {
      handleSeek(jumpToShiftStart);
    }
  }, [applyProjectEdit, handleSeek]);

  const handleReturnToStartKeyframe = useCallback(() => {
    const t = Math.round(currentTimeRef.current * 10) / 10;
    applyProjectEdit((prev) => ({
      ...prev,
      facecam: {
        ...prev.facecam,
        keyframes: setShiftReturnTimeAtPlayhead(
          prev.facecam.keyframes,
          t,
          prev.facecam.transform,
          prev.duration,
        ),
      },
    }), 'instant');
  }, [applyProjectEdit]);

  const handleDeleteKeyframe = useCallback(
    (id: string) => {
      applyProjectEdit((prev) => ({
        ...prev,
        facecam: {
          ...prev.facecam,
          keyframes: deleteShiftSection(prev.facecam.keyframes, id),
        },
      }), 'instant');
    },
    [applyProjectEdit],
  );

  const handleChangeAspectMode = useCallback(
    (mode: AspectMode) => {
      compositorRef.current?.snapLayoutImmediate();
      applyProjectEdit((prev) => {
        if (prev.aspectMode === mode) return prev;
        const canvasAspect = getAspectRatioValue(mode);
        const faceAspect = prev.facecam.aspect || 16 / 9;
        const adaptTransform = (tf: FacecamTransform): FacecamTransform => {
          if (mode === '9:16') {
            const nextScale = clamp(tf.scale, 0.34, 0.44);
            const isTop = tf.y < 0.42;
            const anchoredY = isTop
              ? clamp(nextScale * 0.48, 0.16, 0.26)
              : clamp(1 - nextScale * 0.48, 0.74, 0.85);
            return clampFacecamTransform(
              {
                x: 0.5,
                y: anchoredY,
                scale: nextScale,
              },
              canvasAspect,
              faceAspect,
            );
          }
          if (prev.aspectMode === '9:16' && mode === '16:9') {
            const nextScale = clamp(tf.scale, 0.36, 0.52);
            return clampFacecamTransform(
              snapFacecamPreset(tf.y < 0.42 ? 'top-left' : 'bottom-left', nextScale, '16:9'),
              canvasAspect,
              faceAspect,
            );
          }
          return clampFacecamTransform(tf, canvasAspect, faceAspect);
        };

        const nextMainTransform = adaptTransform(prev.facecam.transform);
        const nextKeyframes = prev.facecam.keyframes.map((kf, idx) =>
          kf.returnsToMain || (idx === 0 && kf.time <= 0.05)
            ? {
                ...kf,
                returnsToMain: true,
                transform: nextMainTransform,
              }
            : {
                ...kf,
                transform: adaptTransform(kf.transform),
              },
        );

        return {
          ...prev,
          aspectMode: mode,
          screen: {
            ...prev.screen,
            manualScale: 1,
            manualWidthScale: 1,
            manualOffsetX: 0,
            manualOffsetY: 0,
          },
          facecam: {
            ...prev.facecam,
            transform: nextMainTransform,
            keyframes: nextKeyframes,
          },
        };
      }, 'instant');
    },
    [applyProjectEdit],
  );

  const handleUploadScreen = useCallback(
    (file: File) => {
      const url = URL.createObjectURL(file);
      registerMediaFile(url, file);
      const gen = ++screenUploadGenRef.current;
      setScreenUploading(true);

      if (file.type.startsWith('image/')) {
        const img = new Image();
        img.onload = () => {
          setScreenUploading(false);
          if (screenUploadGenRef.current !== gen) return;
          mediaPoolRef.current.screenImage = img;
          mediaPoolRef.current.screenVideo = null;
          applyProjectEdit((prev) => ({
            ...prev,
            screen: {
              ...prev.screen,
              kind: 'image',
              fileName: file.name,
              mediaUrl: url,
              segments: [{ id: `scr_${Date.now()}`, start: 0, end: prev.duration, sourceStart: 0 }],
              aspect: img.naturalWidth / Math.max(1, img.naturalHeight),
            },
          }), 'instant');
        };
        img.onerror = () => setScreenUploading(false);
        img.src = url;
        return;
      }

      const oldSv = mediaPoolRef.current.screenVideo;
      if (oldSv) {
        oldSv.pause();
        oldSv.remove();
      }

      const vid = document.createElement('video');
      vid.src = url;
      vid.playsInline = true;
      vid.preload = isPlayingRef.current ? 'auto' : 'metadata';
      vid.muted = projectRef.current.screen.muted;
      vid.volume = projectRef.current.screen.volume;
      vid.style.width = '2px';
      vid.style.height = '2px';
      mediaHostRef.current?.appendChild(vid);
      mediaPoolRef.current.screenVideo = vid;
      mediaPoolRef.current.screenImage = null;

      let committed = false;
      const commitLoadedScreen = (durHint?: number, wHint?: number, hHint?: number) => {
        if (committed) return;
        committed = true;
        setScreenUploading(false);
        if (screenUploadGenRef.current !== gen) {
          vid.pause();
          vid.remove();
          return;
        }

        const vidDur = Number.isFinite(vid.duration) && vid.duration > 0 ? vid.duration : null;
        const dur = durHint && durHint > 0 ? durHint : vidDur ?? 18;
        const vw = wHint && wHint > 0 ? wHint : vid.videoWidth || 16;
        const vh = hHint && hHint > 0 ? hHint : vid.videoHeight || 9;

        screenThumbsUrlRef.current = url;
        screenFilmstripAbortRef.current?.abort();
        const controller = new AbortController();
        screenFilmstripAbortRef.current = controller;
        setScreenThumbs([]);
        const thumbCount = Math.max(6, Math.min(8, Math.round(dur / 5)));
        extractVideoFilmstrip(url, dur, thumbCount, controller.signal, (partial) => {
          if (!controller.signal.aborted && screenUploadGenRef.current === gen && partial.length > 0) {
            setScreenThumbs(partial);
          }
        }).catch(() => {});

        applyProjectEdit((prev) => {
          const nextDur =
            prev.facecam.kind === 'video' ? Math.max(dur, prev.facecam.duration) : dur;
          return {
            ...prev,
            duration: nextDur,
            background: {
              ...prev.background,
              segments:
                prev.background.segments.length <= 1
                  ? [{ id: 'bg_0', start: 0, end: nextDur, sourceStart: 0 }]
                  : prev.background.segments,
            },
            screen: {
              ...prev.screen,
              kind: 'video',
              fileName: file.name,
              mediaUrl: url,
              duration: dur,
              trimStart: 0,
              trimEnd: dur,
              segments: [{ id: `scr_${Date.now()}`, start: 0, end: dur, sourceStart: 0 }],
              aspect: vw / Math.max(1, vh),
            },
          };
        }, 'instant');
      };

      // Instant ~5-15ms container metadata probe via BlobSource slice reads
      probeVideoMetadataFast(file).then((probe) => {
        if (screenUploadGenRef.current !== gen) return;
        if (probe) {
          setMediaHasAudio(url, probe.hasAudio);
          if (probe.duration && probe.width > 0 && probe.height > 0) {
            commitLoadedScreen(probe.duration, probe.width, probe.height);
          }
        }
      });

      vid.onloadedmetadata = () => {
        vid.onloadedmetadata = null;
        if (screenUploadGenRef.current !== gen) return;
        const vidDur = Number.isFinite(vid.duration) && vid.duration > 0 ? vid.duration : 18;
        // Paint frame 0 cleanly while paused without eager whole-file preload
        try {
          vid.currentTime = Math.min(vidDur, Math.max(0.001, currentTimeRef.current));
        } catch {
          // ignore
        }
        if (isPlayingRef.current) {
          vid.preload = 'auto';
          vid.play().catch(() => {});
        }

        if (committed) return;
        if (!Number.isFinite(vid.duration) || vid.duration <= 0) {
          const onDurFix = () => {
            vid.removeEventListener('durationchange', onDurFix);
            vid.currentTime = 0;
            commitLoadedScreen();
          };
          vid.addEventListener('durationchange', onDurFix);
          try {
            vid.currentTime = 1e6;
          } catch {
            vid.removeEventListener('durationchange', onDurFix);
            commitLoadedScreen();
          }
          setTimeout(() => {
            vid.removeEventListener('durationchange', onDurFix);
            if (!committed && screenUploadGenRef.current === gen) {
              commitLoadedScreen();
            }
          }, 260);
          return;
        }
        commitLoadedScreen();
      };
      vid.onerror = () => setScreenUploading(false);
      vid.load();
    },
    [applyProjectEdit],
  );

  const handleUploadFacecam = useCallback(
    (file: File) => {
      const url = URL.createObjectURL(file);
      registerMediaFile(url, file);
      const gen = ++facecamUploadGenRef.current;
      setFaceUploading(true);

      const oldFv = mediaPoolRef.current.facecamVideo;
      if (oldFv) {
        oldFv.pause();
        oldFv.remove();
      }

      const vid = document.createElement('video');
      vid.src = url;
      vid.playsInline = true;
      vid.preload = isPlayingRef.current ? 'auto' : 'metadata';
      vid.muted = projectRef.current.facecam.muted;
      vid.volume = projectRef.current.facecam.volume;
      vid.style.width = '2px';
      vid.style.height = '2px';
      mediaHostRef.current?.appendChild(vid);
      mediaPoolRef.current.facecamVideo = vid;
      segmenterRef.current?.resetTemporalHistory(true);

      let committed = false;
      const commitLoadedFace = (durHint?: number, wHint?: number, hHint?: number) => {
        if (committed) return;
        committed = true;
        setFaceUploading(false);
        if (facecamUploadGenRef.current !== gen) {
          vid.pause();
          vid.remove();
          return;
        }

        const vidDur = Number.isFinite(vid.duration) && vid.duration > 0 ? vid.duration : null;
        const dur = durHint && durHint > 0 ? durHint : vidDur ?? 18;
        const vw = wHint && wHint > 0 ? wHint : vid.videoWidth || 16;
        const vh = hHint && hHint > 0 ? hHint : vid.videoHeight || 9;

        facecamThumbsUrlRef.current = url;
        facecamFilmstripAbortRef.current?.abort();
        const controller = new AbortController();
        facecamFilmstripAbortRef.current = controller;
        setFacecamThumbs([]);
        const thumbCount = Math.max(6, Math.min(8, Math.round(dur / 5)));
        extractVideoFilmstrip(url, dur, thumbCount, controller.signal, (partial) => {
          if (!controller.signal.aborted && facecamUploadGenRef.current === gen && partial.length > 0) {
            setFacecamThumbs(partial);
          }
        }).catch(() => {});

        applyProjectEdit((prev) => {
          const nextDur =
            prev.screen.kind === 'video' ? Math.max(dur, prev.screen.duration) : dur;
          return {
            ...prev,
            duration: nextDur,
            background: {
              ...prev.background,
              segments:
                prev.background.segments.length <= 1
                  ? [{ id: 'bg_0', start: 0, end: nextDur, sourceStart: 0 }]
                  : prev.background.segments,
            },
            facecam: {
              ...prev.facecam,
              kind: 'video',
              fileName: file.name,
              mediaUrl: url,
              duration: dur,
              trimStart: 0,
              trimEnd: dur,
              segments: [{ id: `fc_${Date.now()}`, start: 0, end: dur, sourceStart: 0 }],
              aspect: vw / Math.max(1, vh),
            },
          };
        }, 'instant');
      };

      // Instant ~5-15ms container metadata probe via BlobSource slice reads
      probeVideoMetadataFast(file).then((probe) => {
        if (facecamUploadGenRef.current !== gen) return;
        if (probe) {
          setMediaHasAudio(url, probe.hasAudio);
          if (probe.duration && probe.width > 0 && probe.height > 0) {
            commitLoadedFace(probe.duration, probe.width, probe.height);
          }
        }
      });

      vid.onloadedmetadata = () => {
        vid.onloadedmetadata = null;
        if (facecamUploadGenRef.current !== gen) return;
        const vidDur = Number.isFinite(vid.duration) && vid.duration > 0 ? vid.duration : 18;
        try {
          vid.currentTime = Math.min(vidDur, Math.max(0.001, currentTimeRef.current));
        } catch {
          // ignore
        }
        if (isPlayingRef.current) {
          vid.preload = 'auto';
          vid.play().catch(() => {});
        }

        if (committed) return;
        if (!Number.isFinite(vid.duration) || vid.duration <= 0) {
          const onDurFix = () => {
            vid.removeEventListener('durationchange', onDurFix);
            vid.currentTime = 0;
            commitLoadedFace();
          };
          vid.addEventListener('durationchange', onDurFix);
          try {
            vid.currentTime = 1e6;
          } catch {
            vid.removeEventListener('durationchange', onDurFix);
            commitLoadedFace();
          }
          setTimeout(() => {
            vid.removeEventListener('durationchange', onDurFix);
            if (!committed && facecamUploadGenRef.current === gen) {
              commitLoadedFace();
            }
          }, 260);
          return;
        }
        commitLoadedFace();
      };
      vid.onerror = () => setFaceUploading(false);
      vid.load();
    },
    [applyProjectEdit],
  );

  const handleDeleteScreen = useCallback(() => {
    setSelectedTarget((s) => (s?.track === 'screen' ? null : s));
    applyProjectEdit(
      (prev) =>
        finalizeTimelineBounds({
          ...prev,
          screen: {
            ...prev.screen,
            kind: 'none',
            fileName: 'No screen recording',
            mediaUrl: undefined,
            segments: [],
          },
        }),
      'instant',
    );
  }, [applyProjectEdit, finalizeTimelineBounds]);

  const handleDeleteFacecam = useCallback(() => {
    setSelectedTarget((s) => (s?.track === 'facecam' ? null : s));
    segmenterRef.current?.resetTemporalHistory(true);
    applyProjectEdit(
      (prev) =>
        finalizeTimelineBounds({
          ...prev,
          facecam: {
            ...prev.facecam,
            kind: 'none',
            fileName: 'No face video',
            mediaUrl: undefined,
            segments: [],
          },
        }),
      'instant',
    );
  }, [applyProjectEdit, finalizeTimelineBounds]);

  const handleDeleteBackground = useCallback(() => {
    setSelectedTarget((s) => (s?.track === 'background' ? null : s));
    applyProjectEdit(
      (prev) => ({
        ...prev,
        background: {
          kind: 'color',
          label: 'Cleared (Black)',
          color: '#000000',
          segments: [],
          blur: 0,
          dim: 0,
        },
      }),
      'instant',
    );
  }, [applyProjectEdit]);

  const applyBackgroundImageFile = useCallback(
    (file: File, labelPrefix?: string) => {
      const url = URL.createObjectURL(file);
      registerMediaFile(url, file);
      if (file.type.startsWith('video/')) {
        applyProjectEdit(
          (prev) => ({
            ...prev,
            background: {
              kind: 'video',
              label: file.name,
              fileName: file.name,
              color: '#000000',
              mediaUrl: url,
              segments:
                prev.background.segments.length > 0
                  ? prev.background.segments
                  : [{ id: 'bg_0', start: 0, end: prev.duration, sourceStart: 0 }],
              blur: prev.background.blur,
              dim: prev.background.dim,
            },
          }),
          'instant',
        );
      } else {
        applyProjectEdit(
          (prev) => ({
            ...prev,
            background: {
              kind: 'image',
              label: labelPrefix || file.name,
              fileName: labelPrefix || file.name,
              color: '#000000',
              mediaUrl: url,
              segments:
                prev.background.segments.length > 0
                  ? prev.background.segments
                  : [{ id: 'bg_0', start: 0, end: prev.duration, sourceStart: 0 }],
              blur: prev.background.blur,
              dim: prev.background.dim,
            },
          }),
          'instant',
        );
      }
    },
    [applyProjectEdit],
  );

  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      for (const item of items) {
        if (item.type.startsWith('image/')) {
          const file = item.getAsFile();
          if (file) {
            applyBackgroundImageFile(file, 'Pasted Background');
            setPasteNotice('Background pasted');
            setTimeout(() => setPasteNotice(null), 2600);
            break;
          }
        }
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [applyBackgroundImageFile]);

  const handlePasteButton = useCallback(async () => {
    try {
      if (!navigator.clipboard?.read) {
        setPasteNotice('Press Ctrl+V / Cmd+V to paste a background image');
        return;
      }
      const items = await navigator.clipboard.read();
      for (const item of items) {
        const imgType = item.types.find((t) => t.startsWith('image/'));
        if (imgType) {
          const blob = await item.getType(imgType);
          const file = new File([blob], 'pasted-background.png', { type: imgType });
          applyBackgroundImageFile(file, 'Pasted Background');
          setPasteNotice('Background pasted');
          setTimeout(() => setPasteNotice(null), 2600);
          return;
        }
      }
      setPasteNotice('Copy an image first, then tap Paste BG');
    } catch {
      setPasteNotice('Press Ctrl+V / Cmd+V to paste an image');
    }
  }, [applyBackgroundImageFile]);

  const handleOpenFullscreen = useCallback(() => {
    compositorRef.current?.snapLayoutImmediate();
    setFullscreenOpen(true);
    setIsPlaying(true);
    syncVideoPlayState(true);
  }, [syncVideoPlayState]);

  const handleCloseFullscreen = useCallback(() => {
    compositorRef.current?.snapLayoutImmediate();
    setFullscreenOpen(false);
    setIsPlaying(false);
    syncVideoPlayState(false);
  }, [syncVideoPlayState]);

  const handleStartExport = useCallback(async () => {
    if (!segmenterRef.current) return;
    screenFilmstripAbortRef.current?.abort();
    facecamFilmstripAbortRef.current?.abort();
    setIsPlaying(false);
    syncVideoPlayState(false, 0);
    setExportError(null);
    if (lastExportUrlRef.current) {
      URL.revokeObjectURL(lastExportUrlRef.current);
      lastExportUrlRef.current = null;
    }
    setExportResult(null);
    setExportProgress(0);
    isExportingRef.current = true;
    setIsExporting(true);

    const controller = new AbortController();
    exportAbortRef.current = controller;
    let lastProgMs = 0;
    let lastProgRatio = 0;

    try {
      const dims = getCanvasDimensions(projectRef.current.aspectMode, exportResolution);
      const result = await exportComposition(
        projectRef.current,
        mediaPoolRef.current,
        segmenterRef.current,
        {
          width: dims.width,
          height: dims.height,
          fps: projectRef.current.exportFps,
          onProgress: (ratio) => {
            const now = performance.now();
            if (
              ratio >= 0.99 ||
              ratio <= 0.03 ||
              ratio - lastProgRatio >= 0.04 ||
              now - lastProgMs >= 120
            ) {
              lastProgMs = now;
              lastProgRatio = ratio;
              setExportProgress(ratio);
            }
          },
          signal: controller.signal,
        },
      );
      lastExportUrlRef.current = result.url;
      setExportResult(result);
    } catch (err) {
      if (!controller.signal.aborted) {
        setExportError(err instanceof Error ? err.message : 'Export failed');
      }
    } finally {
      isExportingRef.current = false;
      setIsExporting(false);
      exportAbortRef.current = null;
    }
  }, [exportResolution, syncVideoPlayState]);

  const handleCloseExport = useCallback(() => {
    if (exportAbortRef.current) {
      exportAbortRef.current.abort();
    }
    setExportOpen(false);
    setIsExporting(false);
  }, []);

  const handleTrimSegment = useCallback(
    (
      track: 'facecam' | 'screen' | 'background',
      segmentId: string,
      edge: 'start' | 'end',
      newTimeSec: number,
      commitHistory: boolean,
    ) => {
      applyProjectEdit(
        (prev) => {
          if (track === 'background') {
            return finalizeTimelineBounds({
              ...prev,
              background: {
                ...prev.background,
                segments: trimSegmentEdge(prev.background.segments, segmentId, edge, newTimeSec, prev.duration),
              },
            });
          }
          if (track === 'screen') {
            return finalizeTimelineBounds({
              ...prev,
              screen: {
                ...prev.screen,
                segments: trimSegmentEdge(prev.screen.segments, segmentId, edge, newTimeSec, prev.duration),
              },
            });
          }
          return finalizeTimelineBounds({
            ...prev,
            facecam: {
              ...prev.facecam,
              segments: trimSegmentEdge(prev.facecam.segments, segmentId, edge, newTimeSec, prev.duration),
            },
          });
        },
        commitHistory ? 'drag-commit' : 'drag-live',
      );
    },
    [applyProjectEdit, finalizeTimelineBounds],
  );

  const handleMoveSegment = useCallback(
    (
      track: 'facecam' | 'screen' | 'background',
      segmentId: string,
      newStartSec: number,
      commitHistory: boolean,
    ) => {
      applyProjectEdit(
        (prev) => {
          if (track === 'background') {
            return finalizeTimelineBounds({
              ...prev,
              background: {
                ...prev.background,
                segments: moveSegmentInTrack(prev.background.segments, segmentId, newStartSec, prev.duration),
              },
            });
          }
          if (track === 'screen') {
            return finalizeTimelineBounds({
              ...prev,
              screen: {
                ...prev.screen,
                segments: moveSegmentInTrack(prev.screen.segments, segmentId, newStartSec, prev.duration),
              },
            });
          }
          return finalizeTimelineBounds({
            ...prev,
            facecam: {
              ...prev.facecam,
              segments: moveSegmentInTrack(prev.facecam.segments, segmentId, newStartSec, prev.duration),
            },
          });
        },
        commitHistory ? 'drag-commit' : 'drag-live',
      );
    },
    [applyProjectEdit, finalizeTimelineBounds],
  );

  const handleOpenAndStartExport = useCallback(() => {
    setExportOpen(true);
    handleStartExport();
  }, [handleStartExport]);

  const screenMetrics = compositorRef.current?.lastScreenLayout ?? {
    x: 160,
    y: 45,
    width: 720,
    height: 405,
  };

  return (
    <div className="h-[100dvh] w-screen overflow-hidden bg-black text-white flex flex-col">
      {/* CapCut-style Pure Black Top Bar */}
      <header className="h-11 sm:h-12 shrink-0 px-2 sm:px-4 border-b border-white/[0.08] bg-black flex items-center justify-between gap-1">
        <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setDockOpen((open) => !open)}
            aria-label={dockOpen ? 'Hide editor dock' : 'Show editor dock'}
            aria-pressed={!dockOpen}
            title={
              dockOpen
                ? 'Hide the left settings panel for a larger video preview'
                : 'Show the left settings panel (Media, Cutout, Layout, Audio)'
            }
            className="hidden lg:inline-flex h-8 px-2.5 rounded-md bg-[#161616] hover:bg-[#222222] border border-white/[0.08] text-xs font-medium text-neutral-200 items-center gap-1.5 transition-colors whitespace-nowrap"
          >
            {dockOpen ? (
              <>
                <PanelLeftClose className="w-3.5 h-3.5 text-[#00E5D6]" aria-hidden="true" />
                <span>No Dock</span>
              </>
            ) : (
              <>
                <PanelLeftOpen className="w-3.5 h-3.5 text-[#00E5D6]" aria-hidden="true" />
                <span>Dock</span>
              </>
            )}
          </button>

          <span className="text-sm sm:text-base font-display font-bold tracking-tight text-white whitespace-nowrap shrink-0">
            CutStage
          </span>

          <QuickGuideButton />
        </div>

        <div className="flex items-center gap-1 sm:gap-1.5 shrink-0">
          {/* Device View Icon Switcher (Laptop 16:9 / Phone 9:16 / Square 1:1) */}
          <div
            role="group"
            aria-label="Canvas aspect format"
            className="flex items-center bg-[#141414] border border-white/[0.08] rounded-md p-0.5 shrink-0"
          >
            {[
              { id: '16:9' as AspectMode, label: '16:9', title: 'Laptop 16:9 Wide (YouTube & Desktop)', icon: <Monitor className="w-3 h-3 sm:w-3.5 sm:h-3.5" /> },
              { id: '9:16' as AspectMode, label: '9:16', title: 'Phone 9:16 Vertical (Reels, TikTok & Shorts)', icon: <Smartphone className="w-3 h-3 sm:w-3.5 sm:h-3.5" /> },
              { id: '1:1' as AspectMode, label: '1:1', title: 'Square 1:1 (Feeds & Posts)', icon: <Square className="w-3 h-3 sm:w-3.5 sm:h-3.5" /> },
            ].map((item) => {
              const active = project.aspectMode === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => handleChangeAspectMode(item.id)}
                  aria-label={item.title}
                  aria-pressed={active}
                  title={item.title}
                  className={`h-7 px-1.5 sm:px-2 rounded text-[10px] sm:text-xs font-mono tabular-nums flex items-center gap-1 transition-colors whitespace-nowrap ${
                    active
                      ? 'bg-[#262626] text-[#00E5D6] font-semibold'
                      : 'text-neutral-400 hover:text-white'
                  }`}
                >
                  <span>{item.icon}</span>
                  <span className="hidden sm:inline">{item.label}</span>
                </button>
              );
            })}
          </div>

          <button
            type="button"
            onClick={() =>
              setExportResolution((prev) => (prev === '1080p' ? '720p' : '1080p'))
            }
            aria-label="Toggle export resolution"
            title="Switch export video quality between Full HD (1080p) and fast HD (720p)"
            className="min-h-[30px] sm:min-h-[32px] px-1.5 sm:px-2.5 py-1 rounded-md bg-[#181818] hover:bg-[#222222] border border-white/[0.08] text-[11px] sm:text-xs font-mono tabular-nums text-neutral-200 transition-colors whitespace-nowrap shrink-0"
          >
            {exportResolution}
          </button>

          <button
            type="button"
            onClick={() =>
              applyProjectEdit(
                (prev) => ({
                  ...prev,
                  exportFps: prev.exportFps === 60 ? 30 : 60,
                }),
                'instant',
              )
            }
            aria-label="Toggle export frame rate"
            title="Switch export smoothness between 30fps (standard) and 60fps (extra smooth)"
            className="min-h-[30px] sm:min-h-[32px] px-1.5 sm:px-2.5 py-1 rounded-md bg-[#181818] hover:bg-[#222222] border border-white/[0.08] text-[11px] sm:text-xs font-mono tabular-nums text-neutral-200 transition-colors whitespace-nowrap shrink-0"
          >
            {project.exportFps}fps
          </button>

          <PWAInstallButton />

          <button
            type="button"
            onClick={handleOpenAndStartExport}
            title="Render and download your finished MP4 video"
            className="min-h-[30px] sm:min-h-[32px] px-2 sm:px-3.5 py-1 rounded-md bg-[#00E5D6] hover:bg-[#28F2E4] text-black text-xs font-semibold transition-colors whitespace-nowrap shrink-0"
          >
            Export
          </button>
        </div>
      </header>

      {/* Responsive CapCut Workspace: Desktop side-by-side (with optional No Dock collapse), Mobile stacked with collapsible bottom tool sheet */}
      <main className="flex-1 min-h-0 flex flex-col-reverse lg:flex-row overflow-hidden">
        <div className={dockOpen ? 'shrink-0 lg:h-full flex min-h-0 overflow-hidden' : 'shrink-0 lg:hidden flex min-h-0 overflow-hidden'}>
          <EditorDock
            activeTab={activeTab}
            onChangeTab={setActiveTab}
            mobileSheetOpen={mobileSheetOpen}
            onToggleMobileSheet={setMobileSheetOpen}
            screenUploading={screenUploading}
            faceUploading={faceUploading}
            state={project}
            currentTime={currentTime}
            activeFacecamTransform={activeFacecamTransform}
            activeShiftSection={activeShiftSection}
            shiftSections={shiftSections}
            segmenterReady={segmenterReady}
            pasteNotice={pasteNotice}
            hasKeyframeAtPlayhead={Boolean(nearestKeyframeAtPlayhead || activeShiftSection)}
            onUpdateState={(updater, coalesce) =>
              applyProjectEdit(updater, coalesce ? 'coalesce' : 'instant')
            }
            onChangeAspectMode={handleChangeAspectMode}
            onChangeFacecamTransform={handleFacecamTransformChange}
            onAddKeyframeHere={handleAddOrUpdateKeyframeHere}
            onReturnToStartKeyframe={handleReturnToStartKeyframe}
            onSelectKeyframe={handleSeek}
            onDeleteKeyframe={handleDeleteKeyframe}
            onDeleteKeyframeAtPlayhead={handleDeleteKeyframeAtPlayhead}
            onUploadScreen={handleUploadScreen}
            onDeleteScreen={handleDeleteScreen}
            onUploadFacecam={handleUploadFacecam}
            onDeleteFacecam={handleDeleteFacecam}
            onUploadBackground={(file) => applyBackgroundImageFile(file)}
            onDeleteBackground={handleDeleteBackground}
            onSelectBackgroundPreset={(preset: BackgroundSource) =>
              applyProjectEdit(
                (prev) => ({
                  ...prev,
                  background: {
                    ...preset,
                    segments:
                      prev.background.segments.length > 0
                        ? prev.background.segments
                        : [{ id: 'bg_0', start: 0, end: prev.duration, sourceStart: 0 }],
                  },
                }),
                'instant',
              )
            }
            onPickBackgroundColor={(color) =>
              applyProjectEdit(
                (prev) => ({
                  ...prev,
                  background: {
                    kind: 'color',
                    label: 'Custom Color',
                    color,
                    segments:
                      prev.background.segments.length > 0
                        ? prev.background.segments
                        : [{ id: 'bg_0', start: 0, end: prev.duration, sourceStart: 0 }],
                    blur: prev.background.blur,
                    dim: prev.background.dim,
                  },
                }),
                'coalesce',
              )
            }
            onPasteBackground={handlePasteButton}
            onTrimToPlayhead={() => {
              const nextDur = Math.max(2, Math.round(currentTimeRef.current * 10) / 10);
              applyProjectEdit((prev) => ({
                ...prev,
                duration: nextDur,
                background: {
                  ...prev.background,
                  segments: trimSegmentsToDuration(prev.background.segments, nextDur),
                },
                screen: {
                  ...prev.screen,
                  trimEnd: nextDur,
                  segments: trimSegmentsToDuration(prev.screen.segments, nextDur),
                },
                facecam: {
                  ...prev.facecam,
                  trimEnd: nextDur,
                  segments: trimSegmentsToDuration(prev.facecam.segments, nextDur),
                },
              }), 'instant');
            }}
            onResetTrim={() => {
              const fullDur = Math.max(
                projectRef.current.screen.kind === 'video' ? projectRef.current.screen.duration : 18,
                projectRef.current.facecam.kind === 'video' ? projectRef.current.facecam.duration : 18,
              );
              applyProjectEdit((prev) => ({
                ...prev,
                duration: fullDur,
                background: {
                  ...prev.background,
                  segments: [{ id: `bg_${Date.now()}`, start: 0, end: fullDur, sourceStart: 0 }],
                },
                screen: {
                  ...prev.screen,
                  trimStart: 0,
                  trimEnd: fullDur,
                  segments:
                    prev.screen.kind === 'none'
                      ? []
                      : [
                          {
                            id: `scr_${Date.now()}`,
                            start: 0,
                            end: prev.screen.kind === 'video' ? prev.screen.duration : fullDur,
                            sourceStart: 0,
                          },
                        ],
                },
                facecam: {
                  ...prev.facecam,
                  trimStart: 0,
                  trimEnd: fullDur,
                  segments:
                    prev.facecam.kind === 'none'
                      ? []
                      : [
                          {
                            id: `fc_${Date.now()}`,
                            start: 0,
                            end: prev.facecam.kind === 'video' ? prev.facecam.duration : fullDur,
                            sourceStart: 0,
                          },
                        ],
                },
              }), 'instant');
            }}
          />
        </div>

        {/* Right/Top Stage: Preview + Transport + Timeline */}
        <div className="flex-1 min-w-0 min-h-0 flex flex-col bg-black overflow-hidden">
          <PreviewCanvas
            canvasRef={canvasRef}
            aspectMode={project.aspectMode}
            hasActiveFacecam={hasActiveFacecam}
            hasActiveScreen={hasActiveScreen}
            selectedCanvasLayer={selectedCanvasLayer}
            activeFacecamTransform={activeFacecamTransform}
            faceAspect={project.facecam.aspect}
            screenManualAdjust={{
              manualScale: project.screen.manualScale,
              manualWidthScale: project.screen.manualWidthScale ?? 1,
              manualOffsetX: project.screen.manualOffsetX,
              manualOffsetY: project.screen.manualOffsetY,
            }}
            showGuides={showGuides}
            isPlaying={isPlaying}
            currentTime={currentTime}
            duration={project.duration}
            keyframeCount={shiftSections.length}
            hasKeyframeAtPlayhead={Boolean(
              (nearestKeyframeAtPlayhead && !nearestKeyframeAtPlayhead.returnsToMain) || activeShiftSection,
            )}
            canUndo={undoStack.length > 0}
            canRedo={redoStack.length > 0}
            screenLayoutMetrics={screenMetrics}
            onTogglePlay={handleTogglePlay}
            onOpenFullscreen={handleOpenFullscreen}
            onToggleKeyframe={handleToggleKeyframe}
            onDeleteKeyframeAtPlayhead={handleDeleteKeyframeAtPlayhead}
            onUndo={handleUndo}
            onRedo={handleRedo}
            onToggleGuides={() => setShowGuides((g) => !g)}
            onSelectCanvasLayer={setSelectedCanvasLayer}
            onChangeFacecamTransform={handleFacecamTransformChange}
            onChangeScreenManualAdjust={handleScreenManualAdjust}
            onDraggingChange={setIsDraggingFace}
          />

          <TimelinePanel
            state={project}
            currentTime={currentTime}
            screenThumbs={screenThumbs}
            facecamThumbs={facecamThumbs}
            keyframes={project.facecam.keyframes}
            selectedTarget={selectedTarget}
            syncTracks={syncTracks}
            hasKeyframeAtPlayhead={Boolean(
              (nearestKeyframeAtPlayhead && nearestKeyframeAtPlayhead.time > 0.05) || activeShiftSection,
            )}
            onSelectTarget={setSelectedTarget}
            onToggleSyncTracks={() => setSyncTracks((v) => !v)}
            onSeek={handleSeek}
            onSelectKeyframe={handleSeek}
            onSplitAtPlayhead={handleSplitAtPlayhead}
            onCutAndContinue={handleCutAndContinue}
            onDeleteSelectedSegment={handleDeleteSelectedSegment}
            onDeleteKeyframeAtPlayhead={handleDeleteKeyframeAtPlayhead}
            onToggleKeyframeAtPlayhead={handleToggleKeyframe}
            onToggleFacecamMute={() =>
              applyProjectEdit((prev) => ({
                ...prev,
                facecam: { ...prev.facecam, muted: !prev.facecam.muted },
              }), 'instant')
            }
            onToggleScreenMute={() =>
              applyProjectEdit((prev) => ({
                ...prev,
                screen: { ...prev.screen, muted: !prev.screen.muted },
              }), 'instant')
            }
            onTrimSegment={handleTrimSegment}
            onMoveSegment={handleMoveSegment}
          />
        </div>
      </main>

      <FullscreenModal
        open={fullscreenOpen}
        aspectMode={project.aspectMode}
        fullscreenCanvasRef={fullscreenCanvasRef}
        isPlaying={isPlaying}
        currentTime={currentTime}
        duration={project.duration}
        onTogglePlay={handleTogglePlay}
        onSeek={handleSeek}
        onClose={handleCloseFullscreen}
        onOpenExport={handleOpenAndStartExport}
      />

      <ExportModal
        open={exportOpen}
        aspectMode={project.aspectMode}
        resolution={exportResolution}
        fps={project.exportFps}
        isExporting={isExporting}
        progress={exportProgress}
        result={exportResult}
        error={exportError}
        durationSec={project.duration}
        onChangeResolution={setExportResolution}
        onChangeFps={(nextFps) =>
          applyProjectEdit((prev) => ({ ...prev, exportFps: nextFps }), 'instant')
        }
        onStartExport={handleStartExport}
        onCancelOrClose={handleCloseExport}
      />

      <OfflineIndicator />

      <div
        ref={mediaHostRef}
        aria-hidden="true"
        className="fixed left-0 top-0 w-0.5 h-0.5 opacity-0 pointer-events-none overflow-hidden -z-10"
      />
    </div>
  );
}
