import { ALL_FORMATS, BlobSource, Input } from 'mediabunny';

export interface FastVideoProbeResult {
  duration: number | null;
  width: number;
  height: number;
  hasAudio: boolean;
}

const mediaFileRegistry = new Map<string, File | Blob>();
const mediaAudioFlagRegistry = new Map<string, boolean>();
const MAX_CACHED_FILES = 24;

export function registerMediaFile(objectUrl: string, file: File | Blob): void {
  if (!objectUrl) return;
  if (mediaFileRegistry.has(objectUrl)) {
    mediaFileRegistry.delete(objectUrl);
  }
  mediaFileRegistry.set(objectUrl, file);
  while (mediaFileRegistry.size > MAX_CACHED_FILES) {
    const oldestKey = mediaFileRegistry.keys().next().value;
    if (!oldestKey) break;
    mediaFileRegistry.delete(oldestKey);
    mediaAudioFlagRegistry.delete(oldestKey);
  }
}

export function getMediaFile(objectUrl?: string): File | Blob | null {
  if (!objectUrl) return null;
  return mediaFileRegistry.get(objectUrl) ?? null;
}

export function unregisterMediaFile(objectUrl?: string): void {
  if (!objectUrl) return;
  mediaFileRegistry.delete(objectUrl);
  mediaAudioFlagRegistry.delete(objectUrl);
}

export function setMediaHasAudio(objectUrl: string | undefined, hasAudio: boolean): void {
  if (!objectUrl) return;
  mediaAudioFlagRegistry.set(objectUrl, hasAudio);
}

export function getMediaHasAudio(objectUrl?: string): boolean | undefined {
  if (!objectUrl) return undefined;
  return mediaAudioFlagRegistry.get(objectUrl);
}

/**
 * Probes container metadata in-memory via BlobSource slice reads (typically 3-15ms)
 * without spinning up a full DOM <video> decoder or scanning entire files.
 */
export async function probeVideoMetadataFast(
  file: File | Blob,
): Promise<FastVideoProbeResult | null> {
  let input: Input | null = null;
  try {
    input = new Input({
      formats: ALL_FORMATS,
      source: new BlobSource(file),
    });

    const videoTrack = await input.getPrimaryVideoTrack();
    if (!videoTrack) return null;

    let duration: number | null = await videoTrack.getDurationFromMetadata();
    if (duration === null || !Number.isFinite(duration) || duration <= 0) {
      duration = await input.getDurationFromMetadata();
    }
    if (
      (duration === null || !Number.isFinite(duration) || duration <= 0) &&
      file.size <= 16 * 1024 * 1024
    ) {
      const computed = await videoTrack.computeDuration();
      duration = Number.isFinite(computed) && computed > 0 ? computed : null;
    }

    const width = videoTrack.displayWidth || videoTrack.codedWidth || 0;
    const height = videoTrack.displayHeight || videoTrack.codedHeight || 0;
    const audioTrack = await input.getPrimaryAudioTrack();

    return {
      duration: duration !== null && Number.isFinite(duration) && duration > 0 ? duration : null,
      width,
      height,
      hasAudio: Boolean(audioTrack),
    };
  } catch {
    return null;
  } finally {
    try {
      input?.dispose();
    } catch {
      // ignore
    }
  }
}
