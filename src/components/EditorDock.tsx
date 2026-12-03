import React, { useRef } from 'react';
import {
  Layers,
  Scissors,
  LayoutGrid,
  Volume2,
  VolumeX,
  Upload,
  ClipboardPaste,
  Monitor,
  UserSquare2,
  Image as ImageIcon,
  RotateCcw,
  FlipHorizontal2,
  Diamond,
  X,
  Smartphone,
  Square,
  Trash2,
} from 'lucide-react';
import {
  BACKGROUND_PRESETS,
  type BackgroundSource,
  type EditorProjectState,
} from '../types/editor';
import {
  formatTimecode,
  snapFacecamPreset,
  type AspectMode,
  type CornerPreset,
  type FacecamTransform,
} from '../utils/compositorMath';

export type DockTab = 'media' | 'cutout' | 'layout' | 'audio';

interface EditorDockProps {
  activeTab: DockTab;
  onChangeTab: (tab: DockTab) => void;
  state: EditorProjectState;
  currentTime: number;
  segmenterReady: boolean;
  pasteNotice: string | null;
  hasKeyframeAtPlayhead: boolean;
  onUpdateState: (updater: (prev: EditorProjectState) => EditorProjectState, coalesce?: boolean) => void;
  onChangeAspectMode: (mode: AspectMode) => void;
  onChangeFacecamTransform: (next: FacecamTransform, commitHistory?: boolean) => void;
  onAddKeyframeHere: () => void;
  onReturnToStartKeyframe: () => void;
  onSelectKeyframe: (time: number) => void;
  onDeleteKeyframe: (id: string) => void;
  onDeleteKeyframeAtPlayhead: () => void;
  onUploadScreen: (file: File) => void;
  onDeleteScreen: () => void;
  onUploadFacecam: (file: File) => void;
  onDeleteFacecam: () => void;
  onUploadBackground: (file: File) => void;
  onDeleteBackground: () => void;
  onSelectBackgroundPreset: (preset: BackgroundSource) => void;
  onPickBackgroundColor: (color: string) => void;
  onPasteBackground: () => void;
  onTrimToPlayhead: () => void;
  onResetTrim: () => void;
}

export const EditorDock: React.FC<EditorDockProps> = ({
  activeTab,
  onChangeTab,
  state,
  currentTime,
  segmenterReady,
  pasteNotice,
  hasKeyframeAtPlayhead,
  onUpdateState,
  onChangeAspectMode,
  onChangeFacecamTransform,
  onAddKeyframeHere,
  onReturnToStartKeyframe,
  onSelectKeyframe,
  onDeleteKeyframe,
  onDeleteKeyframeAtPlayhead,
  onUploadScreen,
  onDeleteScreen,
  onUploadFacecam,
  onDeleteFacecam,
  onUploadBackground,
  onDeleteBackground,
  onSelectBackgroundPreset,
  onPickBackgroundColor,
  onPasteBackground,
  onTrimToPlayhead,
  onResetTrim,
}) => {
  const screenInputRef = useRef<HTMLInputElement>(null);
  const faceInputRef = useRef<HTMLInputElement>(null);
  const bgInputRef = useRef<HTMLInputElement>(null);

  const tabs: { id: DockTab; label: string; icon: React.ReactNode }[] = [
    { id: 'media', label: 'Media', icon: <Layers className="w-4 h-4" /> },
    { id: 'cutout', label: 'Cutout', icon: <Scissors className="w-4 h-4" /> },
    { id: 'layout', label: 'Layout', icon: <LayoutGrid className="w-4 h-4" /> },
    { id: 'audio', label: 'Audio', icon: <Volume2 className="w-4 h-4" /> },
  ];

  const presets: { id: CornerPreset; label: string }[] = [
    { id: 'bottom-left', label: 'Bottom Left' },
    { id: 'bottom-right', label: 'Bottom Right' },
    { id: 'top-left', label: 'Top Left' },
    { id: 'top-right', label: 'Top Right' },
  ];

  const { screen, facecam, background } = state;
  const bgIsCleared =
    background.segments.length === 0 ||
    (background.kind === 'color' && background.color.toLowerCase() === '#000000' && !background.mediaUrl);

  return (
    <aside
      aria-label="Editor tools"
      className="flex-1 lg:flex-none w-full lg:w-[336px] lg:shrink-0 bg-[#0A0A0A] border-t lg:border-t-0 lg:border-r border-white/[0.08] flex flex-col-reverse lg:flex-col min-h-0 overflow-hidden"
    >
      {/* CapCut-style Tab Bar: bottom bar on mobile, top segmented bar on desktop */}
      <nav
        aria-label="Tool categories"
        className="h-14 lg:h-12 shrink-0 bg-black lg:bg-[#0D0D0D] border-t lg:border-t-0 lg:border-b border-white/[0.08] grid grid-cols-4 px-1.5 lg:px-2 items-center"
      >
        {tabs.map((tab) => {
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => onChangeTab(tab.id)}
              aria-pressed={active}
              className={`h-11 lg:h-9 rounded-lg flex flex-col lg:flex-row items-center justify-center gap-0.5 lg:gap-1.5 text-[11px] lg:text-xs font-medium transition-colors whitespace-nowrap ${
                active
                  ? 'text-[#00E5D6] lg:bg-[#1A1A1A]'
                  : 'text-neutral-400 hover:text-white'
              }`}
            >
              {tab.icon}
              <span>{tab.label}</span>
            </button>
          );
        })}
      </nav>

      {/* Active Tool Sheet Content */}
      <div className="flex-1 min-h-0 overflow-y-auto p-3.5 lg:p-4 flex flex-col gap-4 bg-[#0A0A0A]">
        {activeTab === 'media' && (
          <>
            {/* 1. Screen Video */}
            <section className="flex flex-col gap-2 pb-3.5 border-b border-white/[0.07]">
              <div className="flex items-center gap-2 min-w-0">
                <Monitor className="w-4 h-4 text-[#00E5D6] shrink-0" aria-hidden="true" />
                <span className="text-xs font-semibold text-white truncate">1. Screen Video</span>
              </div>
              <div className={`text-[11px] truncate ${screen.kind === 'none' ? 'text-neutral-500' : 'text-neutral-400'}`}>
                {screen.kind === 'none' ? 'No screen video uploaded' : screen.fileName}
              </div>
              <input
                ref={screenInputRef}
                type="file"
                accept="video/*,image/*"
                className="hidden"
                aria-label="Upload screen recording file"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) onUploadScreen(f);
                  e.target.value = '';
                }}
              />
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => screenInputRef.current?.click()}
                  className="flex-1 min-h-[40px] py-2 px-3 rounded-lg bg-[#161616] hover:bg-[#202020] border border-white/[0.09] text-xs font-medium text-white flex items-center justify-center gap-2 transition-colors whitespace-nowrap"
                >
                  <Upload className="w-3.5 h-3.5 text-[#00E5D6]" aria-hidden="true" />
                  <span>{screen.kind === 'none' ? 'Upload Screen' : 'Replace Screen'}</span>
                </button>
                {screen.kind !== 'none' && (
                  <button
                    type="button"
                    onClick={onDeleteScreen}
                    aria-label="Delete screen video"
                    className="min-h-[40px] px-3 rounded-lg bg-[#161616] hover:bg-red-500/20 hover:border-red-500/40 border border-white/[0.09] text-xs font-medium text-neutral-300 hover:text-red-200 flex items-center justify-center gap-1.5 transition-colors whitespace-nowrap"
                  >
                    <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Delete</span>
                  </button>
                )}
              </div>
            </section>

            {/* 2. Face Video */}
            <section className="flex flex-col gap-2 pb-3.5 border-b border-white/[0.07]">
              <div className="flex items-center gap-2 min-w-0">
                <UserSquare2 className="w-4 h-4 text-[#00E5D6] shrink-0" aria-hidden="true" />
                <span className="text-xs font-semibold text-white truncate">2. Face Video</span>
              </div>
              <div className={`text-[11px] truncate ${facecam.kind === 'none' ? 'text-neutral-500' : 'text-neutral-400'}`}>
                {facecam.kind === 'none' ? 'No face video uploaded' : facecam.fileName}
              </div>
              <input
                ref={faceInputRef}
                type="file"
                accept="video/*"
                className="hidden"
                aria-label="Upload facecam video file"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) onUploadFacecam(f);
                  e.target.value = '';
                }}
              />
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => faceInputRef.current?.click()}
                  className="flex-1 min-h-[40px] py-2 px-3 rounded-lg bg-[#161616] hover:bg-[#202020] border border-white/[0.09] text-xs font-medium text-white flex items-center justify-center gap-2 transition-colors whitespace-nowrap"
                >
                  <Upload className="w-3.5 h-3.5 text-[#00E5D6]" aria-hidden="true" />
                  <span>{facecam.kind === 'none' ? 'Upload Face Video' : 'Replace Face'}</span>
                </button>
                {facecam.kind !== 'none' && (
                  <button
                    type="button"
                    onClick={onDeleteFacecam}
                    aria-label="Delete face video"
                    className="min-h-[40px] px-3 rounded-lg bg-[#161616] hover:bg-red-500/20 hover:border-red-500/40 border border-white/[0.09] text-xs font-medium text-neutral-300 hover:text-red-200 flex items-center justify-center gap-1.5 transition-colors whitespace-nowrap"
                  >
                    <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Delete</span>
                  </button>
                )}
              </div>
            </section>

            {/* 3. Background */}
            <section className="flex flex-col gap-2.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <ImageIcon className="w-4 h-4 text-[#00E5D6] shrink-0" aria-hidden="true" />
                  <span className="text-xs font-semibold text-white truncate">3. Background</span>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {!bgIsCleared && (
                    <button
                      type="button"
                      onClick={onDeleteBackground}
                      aria-label="Delete background"
                      className="px-2 py-1 rounded-md text-[11px] text-neutral-300 hover:text-red-200 hover:bg-red-500/20 flex items-center gap-1 whitespace-nowrap"
                    >
                      <Trash2 className="w-3 h-3" aria-hidden="true" />
                      <span>Clear</span>
                    </button>
                  )}
                  <label className="flex items-center gap-1.5 cursor-pointer text-[11px] text-neutral-400 hover:text-white">
                    <span>Color</span>
                    <input
                      type="color"
                      aria-label="Pick custom background color"
                      value={background.color || '#EA4C89'}
                      onChange={(e) => onPickBackgroundColor(e.target.value)}
                      className="w-5 h-5 rounded bg-transparent border border-white/25 cursor-pointer p-0"
                    />
                  </label>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-1.5">
                {BACKGROUND_PRESETS.map((preset) => {
                  const active = background.kind === preset.kind;
                  return (
                    <button
                      key={preset.kind}
                      type="button"
                      onClick={() => onSelectBackgroundPreset(preset)}
                      className={`min-h-[38px] flex items-center gap-2 px-2.5 py-2 rounded-lg text-xs font-medium border transition-colors text-left whitespace-nowrap ${
                        active
                          ? 'bg-[#1A1A1A] border-[#00E5D6] text-white'
                          : 'bg-[#121212] border-white/[0.08] text-neutral-300 hover:bg-[#1A1A1A]'
                      }`}
                    >
                      <span
                        className="w-3.5 h-3.5 rounded-sm shrink-0 border border-white/20"
                        style={{
                          background: preset.gradient
                            ? `linear-gradient(135deg, ${preset.gradient[0]}, ${preset.gradient[1]})`
                            : preset.color,
                        }}
                        aria-hidden="true"
                      />
                      <span className="truncate">{preset.label}</span>
                    </button>
                  );
                })}
              </div>

              <input
                ref={bgInputRef}
                type="file"
                accept="image/*,video/*"
                className="hidden"
                aria-label="Upload background image or video"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) onUploadBackground(f);
                  e.target.value = '';
                }}
              />

              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => bgInputRef.current?.click()}
                  className="min-h-[40px] py-2 px-2.5 rounded-lg bg-[#161616] hover:bg-[#202020] border border-white/[0.09] text-xs font-medium text-white flex items-center justify-center gap-1.5 transition-colors whitespace-nowrap"
                >
                  <Upload className="w-3.5 h-3.5 text-[#00E5D6]" aria-hidden="true" />
                  <span>{background.kind === 'image' || background.kind === 'video' ? 'Replace BG' : 'Upload BG'}</span>
                </button>
                <button
                  type="button"
                  onClick={onPasteBackground}
                  className="min-h-[40px] py-2 px-2.5 rounded-lg bg-[#161616] hover:bg-[#202020] border border-white/[0.09] text-xs font-medium text-white flex items-center justify-center gap-1.5 transition-colors whitespace-nowrap"
                >
                  <ClipboardPaste className="w-3.5 h-3.5 text-[#00E5D6]" aria-hidden="true" />
                  <span>Paste BG</span>
                </button>
              </div>
              {pasteNotice && <p className="text-[11px] text-neutral-300">{pasteNotice}</p>}
            </section>
          </>
        )}

        {activeTab === 'cutout' && (
          <div className="flex flex-col gap-4">
            <div className="flex items-center justify-between gap-2 pb-3 border-b border-white/[0.07]">
              <div>
                <div className="text-xs font-semibold text-white">Remove Background</div>
                <div className="text-[11px] text-neutral-400 mt-0.5">
                  {segmenterReady ? 'Auto cutout ready' : 'Loading cutout'}
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={facecam.cutoutEnabled}
                aria-label="Toggle automatic facecam background removal"
                onClick={() =>
                  onUpdateState((prev) => ({
                    ...prev,
                    facecam: { ...prev.facecam, cutoutEnabled: !prev.facecam.cutoutEnabled },
                  }))
                }
                className={`w-11 h-6 rounded-full transition-colors p-0.5 shrink-0 ${
                  facecam.cutoutEnabled ? 'bg-[#00E5D6]' : 'bg-white/20'
                }`}
              >
                <span
                  className={`block w-5 h-5 rounded-full bg-black transition-transform ${
                    facecam.cutoutEnabled ? 'translate-x-5' : 'translate-x-0'
                  }`}
                />
              </button>
            </div>

            <div className="grid grid-cols-2 gap-1 p-1 bg-[#141414] rounded-lg border border-white/[0.06]">
              <button
                type="button"
                onClick={() =>
                  onUpdateState((prev) => ({
                    ...prev,
                    facecam: { ...prev.facecam, cutoutMode: 'ai' },
                  }))
                }
                className={`min-h-[36px] py-1.5 px-2 rounded-md text-xs font-medium transition-colors whitespace-nowrap ${
                  facecam.cutoutMode === 'ai'
                    ? 'bg-[#242424] text-white'
                    : 'text-neutral-400 hover:text-white'
                }`}
              >
                Auto Cutout
              </button>
              <button
                type="button"
                onClick={() =>
                  onUpdateState((prev) => ({
                    ...prev,
                    facecam: { ...prev.facecam, cutoutMode: 'chroma' },
                  }))
                }
                className={`min-h-[36px] py-1.5 px-2 rounded-md text-xs font-medium transition-colors whitespace-nowrap ${
                  facecam.cutoutMode === 'chroma'
                    ? 'bg-[#242424] text-white'
                    : 'text-neutral-400 hover:text-white'
                }`}
              >
                Chroma Key
              </button>
            </div>

            {facecam.cutoutMode === 'chroma' && (
              <div className="flex flex-col gap-2.5 p-3 rounded-lg bg-[#141414] border border-white/[0.07]">
                <div className="flex items-center justify-between">
                  <label htmlFor="chroma-color" className="text-xs text-neutral-300">
                    Key Color
                  </label>
                  <input
                    id="chroma-color"
                    type="color"
                    value={facecam.chromaColor}
                    onChange={(e) =>
                      onUpdateState(
                        (prev) => ({
                          ...prev,
                          facecam: { ...prev.facecam, chromaColor: e.target.value },
                        }),
                        true,
                      )
                    }
                    className="w-6 h-6 rounded bg-transparent border border-white/25 cursor-pointer p-0"
                  />
                </div>
                <SliderRow
                  id="chroma-tol"
                  label="Intensity"
                  valueLabel={`${Math.round(facecam.chromaTolerance * 100)}%`}
                  min={0.1}
                  max={0.85}
                  step={0.01}
                  value={facecam.chromaTolerance}
                  onChange={(val) =>
                    onUpdateState(
                      (prev) => ({
                        ...prev,
                        facecam: { ...prev.facecam, chromaTolerance: val },
                      }),
                      true,
                    )
                  }
                />
              </div>
            )}

            <SliderRow
              id="motion-stability"
              label="Motion Lock"
              valueLabel={`${Math.round(facecam.maskOptions.temporalStability * 100)}%`}
              min={0}
              max={0.95}
              step={0.05}
              value={facecam.maskOptions.temporalStability}
              onChange={(val) =>
                onUpdateState(
                  (prev) => ({
                    ...prev,
                    facecam: {
                      ...prev.facecam,
                      maskOptions: { ...prev.facecam.maskOptions, temporalStability: val },
                    },
                  }),
                  true,
                )
              }
            />

            <SliderRow
              id="hand-expand"
              label="Hand Protection"
              valueLabel={`${facecam.maskOptions.expandPx} px`}
              min={0}
              max={4}
              step={1}
              value={facecam.maskOptions.expandPx}
              onChange={(val) =>
                onUpdateState(
                  (prev) => ({
                    ...prev,
                    facecam: {
                      ...prev.facecam,
                      maskOptions: { ...prev.facecam.maskOptions, expandPx: val },
                    },
                  }),
                  true,
                )
              }
            />

            <SliderRow
              id="edge-feather"
              label="Edge Feather"
              valueLabel={`${facecam.maskOptions.featherPx} px`}
              min={0}
              max={5}
              step={1}
              value={facecam.maskOptions.featherPx}
              onChange={(val) =>
                onUpdateState(
                  (prev) => ({
                    ...prev,
                    facecam: {
                      ...prev.facecam,
                      maskOptions: { ...prev.facecam.maskOptions, featherPx: val },
                    },
                  }),
                  true,
                )
              }
            />

            <SliderRow
              id="cutout-thresh"
              label="Cutout Balance"
              valueLabel={`${Math.round(facecam.maskOptions.threshold * 100)}%`}
              min={0.2}
              max={0.75}
              step={0.02}
              value={facecam.maskOptions.threshold}
              onChange={(val) =>
                onUpdateState(
                  (prev) => ({
                    ...prev,
                    facecam: {
                      ...prev.facecam,
                      maskOptions: { ...prev.facecam.maskOptions, threshold: val },
                    },
                  }),
                  true,
                )
              }
            />
          </div>
        )}

        {activeTab === 'layout' && (
          <div className="flex flex-col gap-4">
            {/* Canvas Format: Wide 16:9 / Phone 9:16 / Square 1:1 */}
            <div className="flex flex-col gap-1.5 pb-3 border-b border-white/[0.07]">
              <span className="text-xs font-semibold text-white">Screen Format</span>
              <div className="grid grid-cols-3 gap-1.5">
                {[
                  { id: '16:9' as AspectMode, label: '16:9 Wide', icon: <Monitor className="w-3.5 h-3.5" /> },
                  { id: '9:16' as AspectMode, label: '9:16 Phone', icon: <Smartphone className="w-3.5 h-3.5" /> },
                  { id: '1:1' as AspectMode, label: '1:1 Square', icon: <Square className="w-3.5 h-3.5" /> },
                ].map((fmt) => {
                  const active = state.aspectMode === fmt.id;
                  return (
                    <button
                      key={fmt.id}
                      type="button"
                      onClick={() => onChangeAspectMode(fmt.id)}
                      className={`min-h-[38px] px-2 py-1.5 rounded-lg border text-[11px] font-medium flex items-center justify-center gap-1.5 transition-colors whitespace-nowrap ${
                        active
                          ? 'bg-[#1A1A1A] border-[#00E5D6] text-white'
                          : 'bg-[#121212] border-white/[0.08] text-neutral-300 hover:bg-[#1A1A1A]'
                      }`}
                    >
                      {fmt.icon}
                      <span>{fmt.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="flex items-center justify-between gap-2 pb-3 border-b border-white/[0.07]">
              <div>
                <div className="text-xs font-semibold text-white">Auto-Adjust Screen</div>
                <div className="text-[11px] text-neutral-400 mt-0.5">
                  Moves screen clear of your facecam
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={state.autoAdjustScreen}
                aria-label="Toggle automatic screen adjustment"
                onClick={() =>
                  onUpdateState((prev) => ({ ...prev, autoAdjustScreen: !prev.autoAdjustScreen }))
                }
                className={`w-11 h-6 rounded-full transition-colors p-0.5 shrink-0 ${
                  state.autoAdjustScreen ? 'bg-[#00E5D6]' : 'bg-white/20'
                }`}
              >
                <span
                  className={`block w-5 h-5 rounded-full bg-black transition-transform ${
                    state.autoAdjustScreen ? 'translate-x-5' : 'translate-x-0'
                  }`}
                />
              </button>
            </div>

            {/* Timed Shift Keyframes */}
            <div className="flex flex-col gap-2 pb-3 border-b border-white/[0.07]">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-white">Timed Position Shifts</span>
                <span className="text-[11px] font-mono tabular-nums text-neutral-400">
                  {formatTimecode(currentTime)}
                </span>
              </div>
              <p className="text-[11px] text-neutral-400 leading-snug">
                Scrub to any part of your video, add a shift point, and move your facecam—or delete any shift point below.
              </p>
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  onClick={onAddKeyframeHere}
                  className="min-h-[38px] px-2.5 py-2 rounded-lg bg-[#161616] hover:bg-[#222222] border border-[#00E5D6]/50 text-xs font-medium text-[#00E5D6] flex items-center justify-center gap-1.5 transition-colors whitespace-nowrap"
                >
                  <Diamond className="w-3.5 h-3.5" />
                  <span>Shift Here</span>
                </button>
                <button
                  type="button"
                  onClick={onReturnToStartKeyframe}
                  className="min-h-[38px] px-2.5 py-2 rounded-lg bg-[#161616] hover:bg-[#222222] border border-white/[0.08] text-xs font-medium text-neutral-200 flex items-center justify-center gap-1.5 transition-colors whitespace-nowrap"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>Return Start</span>
                </button>
              </div>
              {hasKeyframeAtPlayhead && facecam.keyframes.length > 1 && (
                <button
                  type="button"
                  onClick={onDeleteKeyframeAtPlayhead}
                  className="min-h-[36px] px-2.5 py-1.5 rounded-lg bg-red-500/15 hover:bg-red-500/25 border border-red-500/40 text-xs font-medium text-red-200 flex items-center justify-center gap-1.5 transition-colors whitespace-nowrap"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>Delete Shift at Playhead</span>
                </button>
              )}
              {facecam.keyframes.length > 0 && (
                <div className="flex flex-wrap gap-1.5 pt-1">
                  {facecam.keyframes.map((kf) => {
                    const active = Math.abs(kf.time - currentTime) < 0.25;
                    return (
                      <div
                        key={kf.id}
                        className={`inline-flex items-center rounded-md border text-[11px] font-mono tabular-nums overflow-hidden ${
                          active
                            ? 'bg-[#00E5D6]/15 border-[#00E5D6] text-[#00E5D6]'
                            : 'bg-[#141414] border-white/[0.1] text-neutral-300'
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => onSelectKeyframe(kf.time)}
                          className="px-2 py-1 hover:bg-white/[0.06]"
                        >
                          {formatTimecode(kf.time)}
                        </button>
                        {facecam.keyframes.length > 1 && (
                          <button
                            type="button"
                            onClick={() => onDeleteKeyframe(kf.id)}
                            aria-label={`Delete keyframe at ${formatTimecode(kf.time)}`}
                            className="px-1.5 py-1 border-l border-white/[0.08] text-neutral-400 hover:text-red-300 hover:bg-red-500/15"
                          >
                            <X className="w-3 h-3" />
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="flex flex-col gap-1.5">
              <span className="text-xs font-medium text-neutral-300">Facecam Corner</span>
              <div className="grid grid-cols-2 gap-1.5">
                {presets.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() =>
                      onChangeFacecamTransform(
                        snapFacecamPreset(p.id, facecam.transform.scale, state.aspectMode),
                        true,
                      )
                    }
                    className="min-h-[38px] px-2.5 py-2 rounded-lg bg-[#141414] hover:bg-[#1E1E1E] border border-white/[0.08] text-xs font-medium text-neutral-200 transition-colors whitespace-nowrap"
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </div>

            <SliderRow
              id="face-scale"
              label="Facecam Size"
              valueLabel={`${Math.round(facecam.transform.scale * 100)}%`}
              min={0.22}
              max={1.0}
              step={0.01}
              value={facecam.transform.scale}
              onChange={(val) =>
                onChangeFacecamTransform({ ...facecam.transform, scale: val }, true)
              }
            />

            <SliderRow
              id="screen-scale"
              label="Screen Size"
              valueLabel={`${Math.round(screen.manualScale * 100)}%`}
              min={0.65}
              max={1.1}
              step={0.01}
              value={screen.manualScale}
              onChange={(val) =>
                onUpdateState(
                  (prev) => ({
                    ...prev,
                    screen: { ...prev.screen, manualScale: val },
                  }),
                  true,
                )
              }
            />

            <SliderRow
              id="screen-radius"
              label="Screen Corners"
              valueLabel={`${screen.cornerRadius} px`}
              min={0}
              max={48}
              step={2}
              value={screen.cornerRadius}
              onChange={(val) =>
                onUpdateState(
                  (prev) => ({
                    ...prev,
                    screen: { ...prev.screen, cornerRadius: val },
                  }),
                  true,
                )
              }
            />

            <div className="grid grid-cols-2 gap-2 pt-1">
              <button
                type="button"
                onClick={() =>
                  onUpdateState((prev) => ({
                    ...prev,
                    facecam: { ...prev.facecam, mirror: !prev.facecam.mirror },
                  }))
                }
                className={`min-h-[40px] py-2 px-2.5 rounded-lg border text-xs font-medium flex items-center justify-center gap-1.5 transition-colors whitespace-nowrap ${
                  facecam.mirror
                    ? 'bg-[#00E5D6]/15 border-[#00E5D6]/60 text-[#00E5D6]'
                    : 'bg-[#161616] border-white/[0.08] text-neutral-200 hover:bg-[#202020]'
                }`}
              >
                <FlipHorizontal2 className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Mirror</span>
              </button>

              <button
                type="button"
                onClick={() =>
                  onChangeFacecamTransform(
                    snapFacecamPreset('bottom-left', state.aspectMode === '9:16' ? 0.36 : 0.44, state.aspectMode),
                    true,
                  )
                }
                className="min-h-[40px] py-2 px-2.5 rounded-lg bg-[#161616] hover:bg-[#202020] border border-white/[0.08] text-xs font-medium text-neutral-200 flex items-center justify-center gap-1.5 transition-colors whitespace-nowrap"
              >
                <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Reset Pos</span>
              </button>
            </div>
          </div>
        )}

        {activeTab === 'audio' && (
          <div className="flex flex-col gap-4">
            <div className="flex items-center justify-between gap-2 pb-2 border-b border-white/[0.07]">
              <span className="text-xs font-semibold text-white">Facecam Voice</span>
              <button
                type="button"
                onClick={() =>
                  onUpdateState((prev) => ({
                    ...prev,
                    facecam: { ...prev.facecam, muted: !prev.facecam.muted },
                  }))
                }
                aria-label={facecam.muted ? 'Unmute facecam audio' : 'Mute facecam audio'}
                className="p-2 rounded-md bg-[#161616] text-neutral-300 hover:text-white"
              >
                {facecam.muted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
              </button>
            </div>

            <SliderRow
              id="face-vol"
              label="Mic Volume"
              valueLabel={facecam.muted ? 'Muted' : `${Math.round(facecam.volume * 100)}%`}
              min={0}
              max={1}
              step={0.05}
              value={facecam.muted ? 0 : facecam.volume}
              onChange={(val) =>
                onUpdateState(
                  (prev) => ({
                    ...prev,
                    facecam: { ...prev.facecam, volume: val, muted: val === 0 },
                  }),
                  true,
                )
              }
            />

            <div className="flex items-center justify-between gap-2 pt-2 pb-2 border-y border-white/[0.07]">
              <span className="text-xs font-semibold text-white">Screen Audio</span>
              <button
                type="button"
                onClick={() =>
                  onUpdateState((prev) => ({
                    ...prev,
                    screen: { ...prev.screen, muted: !prev.screen.muted },
                  }))
                }
                aria-label={screen.muted ? 'Unmute screen recording audio' : 'Mute screen recording audio'}
                className="p-2 rounded-md bg-[#161616] text-neutral-300 hover:text-white"
              >
                {screen.muted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
              </button>
            </div>

            <SliderRow
              id="screen-vol"
              label="Screen Volume"
              valueLabel={screen.muted ? 'Muted' : `${Math.round(screen.volume * 100)}%`}
              min={0}
              max={1}
              step={0.05}
              value={screen.muted ? 0 : screen.volume}
              onChange={(val) =>
                onUpdateState(
                  (prev) => ({
                    ...prev,
                    screen: { ...prev.screen, muted: val === 0, volume: val },
                  }),
                  true,
                )
              }
            />

            <div className="pt-2 border-t border-white/[0.07] grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={onTrimToPlayhead}
                className="min-h-[40px] py-2 px-2.5 rounded-lg bg-[#161616] hover:bg-[#202020] border border-white/[0.08] text-xs font-medium text-neutral-200 transition-colors whitespace-nowrap"
              >
                Trim End Here
              </button>
              <button
                type="button"
                onClick={onResetTrim}
                className="min-h-[40px] py-2 px-2.5 rounded-lg bg-[#161616] hover:bg-[#202020] border border-white/[0.08] text-xs font-medium text-neutral-200 transition-colors whitespace-nowrap"
              >
                Full Duration
              </button>
            </div>
          </div>
        )}
      </div>
    </aside>
  );
};

interface SliderRowProps {
  id: string;
  label: string;
  valueLabel: string;
  min: number;
  max: number;
  step: number;
  value: number;
  onChange: (value: number) => void;
}

const SliderRow: React.FC<SliderRowProps> = ({
  id,
  label,
  valueLabel,
  min,
  max,
  step,
  value,
  onChange,
}) => (
  <div className="flex flex-col gap-1.5">
    <div className="flex items-center justify-between gap-2">
      <label htmlFor={id} className="text-xs text-neutral-300">
        {label}
      </label>
      <span className="text-xs font-mono tabular-nums text-neutral-400">{valueLabel}</span>
    </div>
    <input
      id={id}
      type="range"
      min={min}
      max={max}
      step={step}
      value={value}
      onChange={(e) => onChange(parseFloat(e.target.value))}
      className="studio-slider w-full"
    />
  </div>
);
