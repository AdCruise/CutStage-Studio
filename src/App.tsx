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
  computeMaxTimelineEnd,
  deleteSegmentById,
  findSegmentAtTime,
  getAspectRatioValue,
  getCanvasDimensions,
  getSourceTimeForTimeline,
  interpolateFacecamTransform,
  removeKeyframe,
  rippleDeleteRange,
  rippleDeleteSegment,
  shiftKeyframesForRippleDelete,
  snapFacecamPreset,
  splitSegmentsAt,
  trimSegmentsToDuration,
  upsertKeyframe,
  type AspectMode,
  type FacecamTransform,
} from './utils/compositorMath';
import { FacecamSegmenterEngine } from './engine/segmenter';
import { StudioCompositor, type MediaElementsPool } from './engine/compositor';
import { exportComposition, type ExportResult } from './engine/exporter';
import { extractVideoFilmstrip } from './engine/filmstrip';
import { EditorDock, type DockTab } from './components/EditorDock';
import { PreviewCanvas } from './components/PreviewCanvas';
import { TimelinePanel, type SelectedTimelineTarget } from './components/TimelinePanel';
import { FullscreenModal } from './components/FullscreenModal';
import { ExportModal } from './components/ExportModal';

function cloneProjectState(state: EditorProjectState): EditorProjectState {
  if (typeof structuredClone === 'function') {
    return structuredClone(state);
  }
  return JSON.parse(JSON.stringify(state)) as EditorProjectState;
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
      keyframes: [{ id: 'kf_0', time: 0, transform: initialTransform }],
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
  const [undoStack, setUndoStack] = useState<EditorProjectState[]>([]);
  const [redoStack, setRedoStack] = useState<EditorProjectState[]>([]);
  const [selectedTarget, setSelectedTarget] = useState<SelectedTimelineTarget | null>(null);
  const [syncTracks, setSyncTracks] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [showGuides, setShowGuides] = useState(true);
  const [isDraggingFace, setIsDraggingFace] = useState(false);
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

  const fullscreenOpenRef = useRef(fullscreenOpen);
  fullscreenOpenRef.current = fullscreenOpen;

  const isExportingRef = useRef(isExporting);
  isExportingRef.current = isExporting;

  const currentTimeRef = useRef(currentTime);

  const segmenterRef = useRef<FacecamSegmenterEngine | null>(null);
  const compositorRef = useRef<StudioCompositor | null>(null);
  const mediaPoolRef = useRef<MediaElementsPool>({
    screenVideo: null,
    screenImage: null,
    facecamVideo: null,
    bgVideo: null,
    bgImage: null,
    demoPresenterImg: null,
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
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.src = bg.mediaUrl;
      mediaPoolRef.current.bgImage = img;
      mediaPoolRef.current.bgVideo = null;
    } else if (bg.kind === 'video' && bg.mediaUrl) {
      const vid = document.createElement('video');
      vid.src = bg.mediaUrl;
      vid.loop = true;
      vid.muted = true;
      vid.playsInline = true;
      vid.preload = 'auto';
      vid.play().catch(() => {});
      mediaPoolRef.current.bgVideo = vid;
      mediaPoolRef.current.bgImage = null;
    } else {
      mediaPoolRef.current.bgImage = null;
      mediaPoolRef.current.bgVideo = null;
    }
  }, [project.background.kind, project.background.mediaUrl]);

  // Sync screen media pool + thumbnails with state (supports delete & undo/redo cleanly without duplicate work)
  useEffect(() => {
    const scr = project.screen;
    if (scr.kind === 'none' || scr.kind === 'demo') {
      screenFilmstripAbortRef.current?.abort();
      screenThumbsUrlRef.current = undefined;
      mediaPoolRef.current.screenVideo = null;
      mediaPoolRef.current.screenImage = null;
      setScreenThumbs([]);
    } else if (scr.kind === 'image' && scr.mediaUrl) {
      screenFilmstripAbortRef.current?.abort();
      screenThumbsUrlRef.current = scr.mediaUrl;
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
        const vid = document.createElement('video');
        vid.src = scr.mediaUrl;
        vid.playsInline = true;
        vid.preload = 'metadata';
        vid.muted = scr.muted;
        vid.volume = scr.volume;
        vid.onloadedmetadata = () => {
          vid.onloadedmetadata = null;
          vid.preload = 'auto';
          mediaPoolRef.current.screenVideo = vid;
          mediaPoolRef.current.screenImage = null;
          vid.currentTime = Math.min(vid.duration || 0, currentTimeRef.current);
          if (isPlayingRef.current) vid.play().catch(() => {});
        };
        vid.load();
      }
      if (screenThumbsUrlRef.current !== scr.mediaUrl) {
        screenThumbsUrlRef.current = scr.mediaUrl;
        screenFilmstripAbortRef.current?.abort();
        const controller = new AbortController();
        screenFilmstripAbortRef.current = controller;
        extractVideoFilmstrip(scr.mediaUrl, scr.duration || 18, 6, controller.signal, (partial) => {
          if (!controller.signal.aborted && partial.length > 0) setScreenThumbs(partial);
        }).catch(() => {});
      }
    }
  }, [project.screen.kind, project.screen.mediaUrl, project.screen.duration]);

  // Sync facecam media pool + thumbnails with state (supports delete & undo/redo cleanly without duplicate work)
  useEffect(() => {
    const fc = project.facecam;
    if (fc.kind === 'none' || fc.kind === 'demo') {
      facecamFilmstripAbortRef.current?.abort();
      facecamThumbsUrlRef.current = undefined;
      mediaPoolRef.current.facecamVideo = null;
      setFacecamThumbs([]);
    } else if (fc.kind === 'video' && fc.mediaUrl) {
      if (mediaPoolRef.current.facecamVideo?.src !== fc.mediaUrl) {
        const vid = document.createElement('video');
        vid.src = fc.mediaUrl;
        vid.playsInline = true;
        vid.preload = 'metadata';
        vid.muted = fc.muted;
        vid.volume = fc.volume;
        vid.onloadedmetadata = () => {
          vid.onloadedmetadata = null;
          vid.preload = 'auto';
          segmenterRef.current?.resetTemporalHistory();
          mediaPoolRef.current.facecamVideo = vid;
          vid.currentTime = Math.min(vid.duration || 0, currentTimeRef.current);
          if (isPlayingRef.current) vid.play().catch(() => {});
        };
        vid.load();
      }
      if (facecamThumbsUrlRef.current !== fc.mediaUrl) {
        facecamThumbsUrlRef.current = fc.mediaUrl;
        facecamFilmstripAbortRef.current?.abort();
        const controller = new AbortController();
        facecamFilmstripAbortRef.current = controller;
        extractVideoFilmstrip(fc.mediaUrl, fc.duration || 18, 6, controller.signal, (partial) => {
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

  // Main 60fps canvas render loop
  useEffect(() => {
    let rafId = 0;
    let lastFrameTime = performance.now();
    let lastUiSyncTime = 0;

    const tick = (now: number) => {
      const dt = Math.min(0.1, (now - lastFrameTime) / 1000);
      lastFrameTime = now;

      const state = projectRef.current;
      if (isPlayingRef.current) {
        let nextTime = currentTimeRef.current + dt;
        if (nextTime >= state.duration) {
          nextTime = 0;
          const sv = mediaPoolRef.current.screenVideo;
          const fv = mediaPoolRef.current.facecamVideo;
          if (sv) sv.currentTime = getSourceTimeForTimeline(state.screen.segments, 0) ?? 0;
          if (fv) fv.currentTime = getSourceTimeForTimeline(state.facecam.segments, 0) ?? 0;
        }
        currentTimeRef.current = nextTime;

        // Keep HTML5 <video> elements synced across split/ripple-cut jumps
        const sv = mediaPoolRef.current.screenVideo;
        if (sv && state.screen.kind === 'video') {
          const scrSrc = getSourceTimeForTimeline(state.screen.segments, nextTime);
          if (scrSrc === null) {
            if (!sv.paused) sv.pause();
          } else {
            if (sv.paused) sv.play().catch(() => {});
            const targetT = Math.min(Math.max(0, (sv.duration || scrSrc) - 0.03), scrSrc);
            if (!sv.seeking && Math.abs(sv.currentTime - targetT) > 0.24) {
              sv.currentTime = targetT;
            }
          }
        }

        const fv = mediaPoolRef.current.facecamVideo;
        if (fv && state.facecam.kind === 'video') {
          const fcSrc = getSourceTimeForTimeline(state.facecam.segments, nextTime);
          if (fcSrc === null) {
            if (!fv.paused) fv.pause();
          } else {
            if (fv.paused) fv.play().catch(() => {});
            const targetT = Math.min(Math.max(0, (fv.duration || fcSrc) - 0.03), fcSrc);
            if (!fv.seeking && Math.abs(fv.currentTime - targetT) > 0.24) {
              fv.currentTime = targetT;
              segmenterRef.current?.resetTemporalHistory();
            }
          }
        }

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
        const ctx = targetCanvas.getContext('2d');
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
              isDraggingFace: fullscreenOpenRef.current ? false : isDraggingRef.current,
            },
          );
          if (canvasRef.current) {
            canvasRef.current.dataset.screenX = String(Math.round(compositor.lastScreenLayout.x));
            canvasRef.current.dataset.screenY = String(Math.round(compositor.lastScreenLayout.y));
            canvasRef.current.dataset.screenW = String(Math.round(compositor.lastScreenLayout.width));
          }
        }
      }

      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, []);

  const syncVideoPlayState = useCallback((playing: boolean, seekTime?: number) => {
    const state = projectRef.current;
    const timelineT = typeof seekTime === 'number' ? seekTime : currentTimeRef.current;
    const sv = mediaPoolRef.current.screenVideo;
    const fv = mediaPoolRef.current.facecamVideo;
    const bv = mediaPoolRef.current.bgVideo;

    if (sv) {
      const scrSrc = getSourceTimeForTimeline(state.screen.segments, timelineT);
      if (typeof seekTime === 'number' && scrSrc !== null && Number.isFinite(sv.duration) && sv.duration > 0) {
        sv.currentTime = Math.min(sv.duration - 0.05, Math.max(0, scrSrc));
      }
      if (playing && scrSrc !== null) sv.play().catch(() => {});
      else sv.pause();
    }

    if (fv) {
      const fcSrc = getSourceTimeForTimeline(state.facecam.segments, timelineT);
      if (typeof seekTime === 'number' && fcSrc !== null && Number.isFinite(fv.duration) && fv.duration > 0) {
        fv.currentTime = Math.min(fv.duration - 0.05, Math.max(0, fcSrc));
      }
      if (playing && fcSrc !== null) fv.play().catch(() => {});
      else fv.pause();
    }

    if (bv) {
      const bgSrc = getSourceTimeForTimeline(state.background.segments, timelineT);
      if (playing && bgSrc !== null) bv.play().catch(() => {});
      else bv.pause();
    }
  }, []);

  const handleTogglePlay = useCallback(() => {
    setIsPlaying((prev) => {
      const next = !prev;
      syncVideoPlayState(next, currentTimeRef.current);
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

  const activeFacecamTransform = isDraggingFace
    ? project.facecam.transform
    : interpolateFacecamTransform(project.facecam.keyframes, project.facecam.transform, currentTime);

  const hasActiveFacecam =
    project.facecam.kind !== 'none' && Boolean(findSegmentAtTime(project.facecam.segments, currentTime));

  const nearestKeyframeAtPlayhead = project.facecam.keyframes.find(
    (kf) => Math.abs(kf.time - currentTime) < 0.25,
  );

  const handleFacecamTransformChange = useCallback(
    (next: FacecamTransform, commitHistory = false) => {
      const applyTransform = (prev: EditorProjectState): EditorProjectState => {
        const hasKeyframedMotion = prev.facecam.keyframes.length > 1;
        const t = currentTimeRef.current;
        const nearExisting = prev.facecam.keyframes.some((kf) => Math.abs(kf.time - t) < 0.25);

        let nextKeyframes = prev.facecam.keyframes;
        if (commitHistory) {
          if (hasKeyframedMotion || nearExisting || prev.facecam.keyframes.length === 1) {
            const targetTime = prev.facecam.keyframes.length === 1 && t < 0.25 ? 0 : t;
            nextKeyframes = upsertKeyframe(prev.facecam.keyframes, targetTime, next, 0.25);
          }
        }

        return {
          ...prev,
          facecam: {
            ...prev.facecam,
            transform: next,
            keyframes: nextKeyframes,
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
    applyProjectEdit((prev) => {
      const existing = prev.facecam.keyframes.find((kf) => Math.abs(kf.time - t) < 0.25);
      if (existing && prev.facecam.keyframes.length > 1) {
        return {
          ...prev,
          facecam: {
            ...prev.facecam,
            keyframes: removeKeyframe(prev.facecam.keyframes, existing.id),
          },
        };
      }
      const currentEval = interpolateFacecamTransform(
        prev.facecam.keyframes,
        prev.facecam.transform,
        t,
      );
      return {
        ...prev,
        facecam: {
          ...prev.facecam,
          transform: currentEval,
          keyframes: upsertKeyframe(prev.facecam.keyframes, t, currentEval, 0.25),
        },
      };
    }, 'instant');
  }, [applyProjectEdit]);

  const handleDeleteKeyframeAtPlayhead = useCallback(() => {
    const t = currentTimeRef.current;
    applyProjectEdit((prev) => {
      const existing = prev.facecam.keyframes.find((kf) => Math.abs(kf.time - t) < 0.25);
      if (!existing || prev.facecam.keyframes.length <= 1) return prev;
      return {
        ...prev,
        facecam: {
          ...prev.facecam,
          keyframes: removeKeyframe(prev.facecam.keyframes, existing.id),
        },
      };
    }, 'instant');
  }, [applyProjectEdit]);

  const handleAddOrUpdateKeyframeHere = useCallback(() => {
    const t = Math.round(currentTimeRef.current * 10) / 10;
    applyProjectEdit((prev) => {
      const currentEval = interpolateFacecamTransform(
        prev.facecam.keyframes,
        prev.facecam.transform,
        t,
      );
      return {
        ...prev,
        facecam: {
          ...prev.facecam,
          transform: currentEval,
          keyframes: upsertKeyframe(prev.facecam.keyframes, t, currentEval, 0.25),
        },
      };
    }, 'instant');
  }, [applyProjectEdit]);

  const handleReturnToStartKeyframe = useCallback(() => {
    const t = Math.round(currentTimeRef.current * 10) / 10;
    applyProjectEdit((prev) => {
      const startTransform = prev.facecam.keyframes[0]?.transform ?? prev.facecam.transform;
      return {
        ...prev,
        facecam: {
          ...prev.facecam,
          transform: startTransform,
          keyframes: upsertKeyframe(prev.facecam.keyframes, t, startTransform, 0.25),
        },
      };
    }, 'instant');
  }, [applyProjectEdit]);

  const handleDeleteKeyframe = useCallback(
    (id: string) => {
      applyProjectEdit((prev) => ({
        ...prev,
        facecam: {
          ...prev.facecam,
          keyframes: removeKeyframe(prev.facecam.keyframes, id),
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
          const scaled =
            mode === '9:16'
              ? {
                  x: clamp(tf.x, 0.3, 0.7),
                  y: tf.y,
                  scale: Math.min(tf.scale, 0.36),
                }
              : tf;
          return clampFacecamTransform(scaled, canvasAspect, faceAspect);
        };

        const nextTransform = adaptTransform(prev.facecam.transform);
        const nextKeyframes =
          prev.facecam.keyframes.length <= 1
            ? [
                {
                  id: 'kf_0',
                  time: 0,
                  transform: snapFacecamPreset(
                    'bottom-left',
                    mode === '9:16' ? 0.36 : mode === '1:1' ? 0.38 : 0.44,
                    mode,
                  ),
                },
              ]
            : prev.facecam.keyframes.map((kf) => ({
                ...kf,
                transform: adaptTransform(kf.transform),
              }));

        return {
          ...prev,
          aspectMode: mode,
          facecam: {
            ...prev.facecam,
            transform: prev.facecam.keyframes.length <= 1 ? nextKeyframes[0].transform : nextTransform,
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
      const gen = ++screenUploadGenRef.current;

      if (file.type.startsWith('image/')) {
        const img = new Image();
        img.onload = () => {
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
        img.src = url;
        return;
      }

      const vid = document.createElement('video');
      vid.src = url;
      vid.playsInline = true;
      vid.preload = 'metadata';
      vid.muted = projectRef.current.screen.muted;
      vid.volume = projectRef.current.screen.volume;
      vid.onloadedmetadata = () => {
        vid.onloadedmetadata = null;
        if (screenUploadGenRef.current !== gen) return;
        vid.preload = 'auto';
        mediaPoolRef.current.screenVideo = vid;
        mediaPoolRef.current.screenImage = null;

        const dur = Number.isFinite(vid.duration) && vid.duration > 0 ? vid.duration : 18;
        vid.currentTime = Math.min(dur, currentTimeRef.current);
        if (isPlayingRef.current) vid.play().catch(() => {});

        screenThumbsUrlRef.current = url;
        screenFilmstripAbortRef.current?.abort();
        const controller = new AbortController();
        screenFilmstripAbortRef.current = controller;
        setScreenThumbs([]);
        extractVideoFilmstrip(url, dur, 6, controller.signal, (partial) => {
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
              aspect: (vid.videoWidth || 16) / Math.max(1, vid.videoHeight || 9),
            },
          };
        }, 'instant');
      };
      vid.load();
    },
    [applyProjectEdit],
  );

  const handleUploadFacecam = useCallback(
    (file: File) => {
      const url = URL.createObjectURL(file);
      const gen = ++facecamUploadGenRef.current;

      const vid = document.createElement('video');
      vid.src = url;
      vid.playsInline = true;
      vid.preload = 'metadata';
      vid.muted = projectRef.current.facecam.muted;
      vid.volume = projectRef.current.facecam.volume;
      vid.onloadedmetadata = () => {
        vid.onloadedmetadata = null;
        if (facecamUploadGenRef.current !== gen) return;
        vid.preload = 'auto';
        segmenterRef.current?.resetTemporalHistory();
        mediaPoolRef.current.facecamVideo = vid;

        const dur = Number.isFinite(vid.duration) && vid.duration > 0 ? vid.duration : 18;
        vid.currentTime = Math.min(dur, currentTimeRef.current);
        if (isPlayingRef.current) vid.play().catch(() => {});

        facecamThumbsUrlRef.current = url;
        facecamFilmstripAbortRef.current?.abort();
        const controller = new AbortController();
        facecamFilmstripAbortRef.current = controller;
        setFacecamThumbs([]);
        extractVideoFilmstrip(url, dur, 6, controller.signal, (partial) => {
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
              aspect: (vid.videoWidth || 16) / Math.max(1, vid.videoHeight || 9),
            },
          };
        }, 'instant');
      };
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
    segmenterRef.current?.resetTemporalHistory();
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
    setFullscreenOpen(true);
    setIsPlaying(true);
    syncVideoPlayState(true, currentTimeRef.current);
  }, [syncVideoPlayState]);

  const handleCloseFullscreen = useCallback(() => {
    setFullscreenOpen(false);
    setIsPlaying(false);
    syncVideoPlayState(false, currentTimeRef.current);
  }, [syncVideoPlayState]);

  const handleStartExport = useCallback(async () => {
    if (!segmenterRef.current) return;
    setIsPlaying(false);
    syncVideoPlayState(false, 0);
    setExportError(null);
    if (lastExportUrlRef.current) {
      URL.revokeObjectURL(lastExportUrlRef.current);
      lastExportUrlRef.current = null;
    }
    setExportResult(null);
    setExportProgress(0);
    setIsExporting(true);

    const controller = new AbortController();
    exportAbortRef.current = controller;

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
          onProgress: setExportProgress,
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

  const screenMetrics = compositorRef.current?.lastScreenLayout ?? {
    x: 160,
    y: 45,
    width: 720,
    height: 405,
  };

  return (
    <div className="h-[100dvh] w-screen overflow-hidden bg-black text-white flex flex-col">
      {/* CapCut-style Pure Black Top Bar */}
      <header className="h-12 shrink-0 px-2.5 sm:px-4 border-b border-white/[0.08] bg-black flex items-center justify-between gap-1.5">
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setDockOpen((open) => !open)}
            aria-label={dockOpen ? 'Hide editor dock' : 'Show editor dock'}
            aria-pressed={!dockOpen}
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
        </div>

        <div className="flex items-center gap-1 sm:gap-1.5 shrink-0">
          {/* Device View Icon Switcher (Laptop 16:9 / Phone 9:16 / Square 1:1) */}
          <div
            role="group"
            aria-label="Canvas aspect format"
            className="flex items-center bg-[#141414] border border-white/[0.08] rounded-md p-0.5 shrink-0"
          >
            {[
              { id: '16:9' as AspectMode, label: '16:9', title: 'Laptop 16:9 Wide', icon: <Monitor className="w-3 h-3 sm:w-3.5 sm:h-3.5" /> },
              { id: '9:16' as AspectMode, label: '9:16', title: 'Phone 9:16', icon: <Smartphone className="w-3 h-3 sm:w-3.5 sm:h-3.5" /> },
              { id: '1:1' as AspectMode, label: '1:1', title: 'Square 1:1', icon: <Square className="w-3 h-3 sm:w-3.5 sm:h-3.5" /> },
            ].map((item) => {
              const active = project.aspectMode === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => handleChangeAspectMode(item.id)}
                  aria-label={item.title}
                  aria-pressed={active}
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
            className="min-h-[32px] px-2 sm:px-2.5 py-1 rounded-md bg-[#181818] hover:bg-[#222222] border border-white/[0.08] text-[11px] sm:text-xs font-mono tabular-nums text-neutral-200 transition-colors whitespace-nowrap shrink-0"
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
            className="min-h-[32px] px-2 sm:px-2.5 py-1 rounded-md bg-[#181818] hover:bg-[#222222] border border-white/[0.08] text-[11px] sm:text-xs font-mono tabular-nums text-neutral-200 transition-colors whitespace-nowrap shrink-0"
          >
            {project.exportFps}fps
          </button>

          <button
            type="button"
            onClick={() => {
              setExportResult(null);
              setExportError(null);
              setExportProgress(0);
              setExportOpen(true);
            }}
            className="min-h-[32px] px-2.5 sm:px-3.5 py-1 rounded-md bg-[#00E5D6] hover:bg-[#28F2E4] text-black text-xs font-semibold transition-colors whitespace-nowrap shrink-0"
          >
            Export
          </button>
        </div>
      </header>

      {/* Responsive CapCut Workspace: Desktop side-by-side (with optional No Dock collapse), Mobile stacked with bottom dock */}
      <main className="flex-1 min-h-0 flex flex-col-reverse lg:flex-row overflow-hidden">
        <div className={dockOpen ? 'flex-1 lg:flex-none flex min-h-0 overflow-hidden' : 'flex-1 lg:hidden flex min-h-0 overflow-hidden'}>
          <EditorDock
            activeTab={activeTab}
            onChangeTab={setActiveTab}
            state={project}
            currentTime={currentTime}
            segmenterReady={segmenterReady}
            pasteNotice={pasteNotice}
            hasKeyframeAtPlayhead={Boolean(nearestKeyframeAtPlayhead)}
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
        <div className="shrink-0 lg:flex-1 lg:min-w-0 lg:min-h-0 flex flex-col bg-black overflow-hidden">
          <PreviewCanvas
            canvasRef={canvasRef}
            aspectMode={project.aspectMode}
            hasActiveFacecam={hasActiveFacecam}
            activeFacecamTransform={activeFacecamTransform}
            faceAspect={project.facecam.aspect}
            showGuides={showGuides}
            isPlaying={isPlaying}
            currentTime={currentTime}
            duration={project.duration}
            keyframeCount={project.facecam.keyframes.length}
            hasKeyframeAtPlayhead={Boolean(nearestKeyframeAtPlayhead)}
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
            onChangeFacecamTransform={handleFacecamTransformChange}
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
            hasKeyframeAtPlayhead={Boolean(nearestKeyframeAtPlayhead)}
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
        onOpenExport={() => {
          setExportResult(null);
          setExportError(null);
          setExportProgress(0);
          setExportOpen(true);
        }}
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
    </div>
  );
}
