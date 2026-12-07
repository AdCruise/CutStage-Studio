import type {
  AspectMode,
  FacecamKeyframe,
  FacecamTransform,
  TimelineSegment,
} from '../utils/compositorMath';
import type { MaskStabilizeOptions } from '../utils/maskStabilizer';

export type BackgroundPresetId =
  | 'preset-white'
  | 'preset-pink'
  | 'preset-peach'
  | 'preset-slate'
  | 'image'
  | 'video'
  | 'color';

export interface BackgroundSource {
  kind: BackgroundPresetId;
  label: string;
  color: string;
  gradient?: [string, string];
  mediaUrl?: string;
  fileName?: string;
  segments: TimelineSegment[];
  blur: number;
  dim: number;
}

export interface ScreenMediaSource {
  kind: 'video' | 'image' | 'none';
  fileName: string;
  mediaUrl?: string;
  duration: number;
  aspect: number;
  volume: number;
  muted: boolean;
  trimStart: number;
  trimEnd: number;
  segments: TimelineSegment[];
  cornerRadius: number;
  shadow: boolean;
  manualScale: number;
  manualWidthScale?: number;
  manualOffsetX: number;
  manualOffsetY: number;
  contentZoom?: number;
  contentPanX?: number;
  contentPanY?: number;
}

export interface FacecamMediaSource {
  kind: 'video' | 'none';
  fileName: string;
  mediaUrl?: string;
  duration: number;
  aspect: number;
  volume: number;
  muted: boolean;
  trimStart: number;
  trimEnd: number;
  segments: TimelineSegment[];
  cutoutEnabled: boolean;
  cutoutMode: 'ai' | 'chroma';
  chromaColor: string;
  chromaTolerance: number;
  transform: FacecamTransform;
  keyframes: FacecamKeyframe[];
  maskOptions: MaskStabilizeOptions;
  mirror: boolean;
  shadow: boolean;
}

export interface EditorProjectState {
  aspectMode: AspectMode;
  exportFps: 30 | 60;
  background: BackgroundSource;
  screen: ScreenMediaSource;
  facecam: FacecamMediaSource;
  autoAdjustScreen: boolean;
  duration: number;
}

export const BACKGROUND_PRESETS: BackgroundSource[] = [
  {
    kind: 'preset-white',
    label: 'Clean White',
    color: '#F8FAFC',
    gradient: ['#FFFFFF', '#EEF2F6'],
    segments: [{ id: 'bg_0', start: 0, end: 15, sourceStart: 0 }],
    blur: 0,
    dim: 0,
  },
  {
    kind: 'preset-pink',
    label: 'Soft Pink',
    color: '#EA4C89',
    gradient: ['#F472B6', '#DB2777'],
    segments: [{ id: 'bg_0', start: 0, end: 15, sourceStart: 0 }],
    blur: 0,
    dim: 0,
  },
  {
    kind: 'preset-peach',
    label: 'Warm Peach',
    color: '#F59E7A',
    gradient: ['#FAD2B8', '#F28A72'],
    segments: [{ id: 'bg_0', start: 0, end: 15, sourceStart: 0 }],
    blur: 0,
    dim: 0,
  },
  {
    kind: 'preset-slate',
    label: 'Dark Studio',
    color: '#111827',
    gradient: ['#1E293B', '#090D16'],
    segments: [{ id: 'bg_0', start: 0, end: 15, sourceStart: 0 }],
    blur: 0,
    dim: 0,
  },
];
