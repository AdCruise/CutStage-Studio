import { ALL_FORMATS, BlobSource, Input, VideoSampleSink } from 'mediabunny';
import { getMediaFile } from '../utils/mediaCache';

/**
 * Generates sampled filmstrip thumbnails for uploaded video tracks
 * cleanly off the DOM video pipeline using cached File/Blob slices via Mediabunny,
 * falling back to an offscreen <video> element only for exotic containers.
 */
export async function extractVideoFilmstrip(
  mediaUrl: string,
  durationSec: number,
  frameCount = 8,
  signal?: AbortSignal,
  onProgress?: (thumbs: string[]) => void,
): Promise<string[]> {
  if (signal?.aborted) return [];

  // Brief yield so main preview paints frame 0 immediately without contention
  await new Promise((r) => setTimeout(r, 100));
  if (signal?.aborted) return [];

  const cachedFile = getMediaFile(mediaUrl);
  if (cachedFile && typeof VideoDecoder !== 'undefined') {
    const fastThumbs = await extractFilmstripWithMediabunny(
      cachedFile,
      durationSec,
      Math.min(8, Math.max(4, frameCount)),
      signal,
      onProgress,
    );
    if (fastThumbs && fastThumbs.length > 0) {
      return fastThumbs;
    }
    if (signal?.aborted) return [];
  }

  return extractFilmstripWithVideoElement(
    mediaUrl,
    durationSec,
    Math.min(8, Math.max(4, frameCount)),
    signal,
    onProgress,
  );
}

async function extractFilmstripWithMediabunny(
  file: File | Blob,
  durationSec: number,
  frameCount: number,
  signal?: AbortSignal,
  onProgress?: (thumbs: string[]) => void,
): Promise<string[] | null> {
  let input: Input | null = null;
  let iterator: AsyncGenerator<import('mediabunny').VideoSample | null, void, unknown> | null = null;
  try {
    input = new Input({
      formats: ALL_FORMATS,
      source: new BlobSource(file),
    });
    const track = await input.getPrimaryVideoTrack();
    if (!track || !(await track.canDecode())) return null;

    const metaDur =
      (await track.getDurationFromMetadata()) ??
      (await input.getDurationFromMetadata()) ??
      durationSec;
    const safeDur = Number.isFinite(metaDur) && metaDur > 0 ? metaDur : Math.max(1, durationSec);

    const vw = Math.max(16, track.displayWidth || track.codedWidth || 160);
    const vh = Math.max(16, track.displayHeight || track.codedHeight || 90);
    const thumbH = 40;
    const thumbW = Math.max(40, Math.min(84, Math.round((vw / vh) * thumbH)));

    const canvas = document.createElement('canvas');
    canvas.width = thumbW;
    canvas.height = thumbH;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    const timestamps: number[] = [];
    for (let i = 0; i < frameCount; i++) {
      timestamps.push(
        Math.min(Math.max(0.02, safeDur - 0.05), ((i + 0.5) / frameCount) * safeDur),
      );
    }

    const sink = new VideoSampleSink(track, { hardwareAcceleration: 'no-preference' });
    iterator = sink.samplesAtTimestamps(timestamps);

    const thumbs: string[] = [];
    for await (const sample of iterator) {
      if (signal?.aborted) {
        sample?.close();
        break;
      }
      if (!sample) continue;
      try {
        sample.draw(ctx, 0, 0, thumbW, thumbH);
      } finally {
        sample.close();
      }
      const thumbUrl = await canvasToThumbUrl(canvas);
      if (thumbUrl) {
        if (signal?.aborted) {
          URL.revokeObjectURL(thumbUrl);
          break;
        }
        thumbs.push(thumbUrl);
        if (thumbs.length === 1 || thumbs.length % 3 === 0 || thumbs.length === frameCount) {
          onProgress?.([...thumbs]);
        }
      }
      await new Promise((r) => setTimeout(r, 4));
    }

    if (thumbs.length > 0 && !signal?.aborted) {
      onProgress?.([...thumbs]);
    }
    return thumbs;
  } catch {
    return null;
  } finally {
    try {
      await iterator?.return?.();
    } catch {
      // ignore
    }
    try {
      input?.dispose();
    } catch {
      // ignore
    }
  }
}

async function extractFilmstripWithVideoElement(
  mediaUrl: string,
  durationSec: number,
  frameCount: number,
  signal?: AbortSignal,
  onProgress?: (thumbs: string[]) => void,
): Promise<string[]> {
  if (signal?.aborted) return [];

  const video = document.createElement('video');
  video.src = mediaUrl;
  video.muted = true;
  video.playsInline = true;
  video.crossOrigin = 'anonymous';
  video.preload = 'metadata';

  try {
    await new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error('Aborted'));
        return;
      }
      const onReady = () => {
        cleanup();
        resolve();
      };
      const onError = () => {
        cleanup();
        reject(new Error('Thumbnail extraction failed'));
      };
      const onAbort = () => {
        cleanup();
        reject(new Error('Aborted'));
      };
      const cleanup = () => {
        video.removeEventListener('loadeddata', onReady);
        video.removeEventListener('loadedmetadata', onReady);
        video.removeEventListener('error', onError);
        signal?.removeEventListener('abort', onAbort);
      };
      video.addEventListener('loadeddata', onReady);
      video.addEventListener('loadedmetadata', onReady);
      video.addEventListener('error', onError);
      signal?.addEventListener('abort', onAbort, { once: true });
      video.load();
    });

    if (signal?.aborted) return [];

    const vw = Math.max(16, video.videoWidth || 160);
    const vh = Math.max(16, video.videoHeight || 90);
    const thumbH = 40;
    const thumbW = Math.max(40, Math.min(84, Math.round((vw / vh) * thumbH)));

    const canvas = document.createElement('canvas');
    canvas.width = thumbW;
    canvas.height = thumbH;
    const ctx = canvas.getContext('2d');
    if (!ctx) return [];

    const safeDur =
      Number.isFinite(video.duration) && video.duration > 0 ? video.duration : Math.max(1, durationSec);
    const thumbs: string[] = [];

    for (let i = 0; i < frameCount; i++) {
      if (signal?.aborted) break;
      const t = Math.min(Math.max(0.02, safeDur - 0.05), ((i + 0.5) / frameCount) * safeDur);
      await seekWithTimeout(video, t, 220);
      if (signal?.aborted) break;
      if (video.readyState >= 2) {
        ctx.drawImage(video, 0, 0, thumbW, thumbH);
        const thumbUrl = await canvasToThumbUrl(canvas);
        if (thumbUrl) {
          if (signal?.aborted) {
            URL.revokeObjectURL(thumbUrl);
            break;
          }
          thumbs.push(thumbUrl);
          if (thumbs.length === 1 || thumbs.length % 3 === 0 || i === frameCount - 1) {
            onProgress?.([...thumbs]);
          }
        }
      }
      await new Promise((r) => setTimeout(r, 0));
    }
    if (thumbs.length > 0 && !signal?.aborted) {
      onProgress?.([...thumbs]);
    }

    return thumbs;
  } finally {
    video.src = '';
    video.load();
  }
}

function canvasToThumbUrl(canvas: HTMLCanvasElement): Promise<string | null> {
  return new Promise((resolve) => {
    if (typeof canvas.toBlob === 'function') {
      canvas.toBlob(
        (blob) => {
          resolve(blob ? URL.createObjectURL(blob) : null);
        },
        'image/jpeg',
        0.55,
      );
    } else {
      try {
        resolve(canvas.toDataURL('image/jpeg', 0.55));
      } catch {
        resolve(null);
      }
    }
  });
}

function seekWithTimeout(video: HTMLVideoElement, timeSec: number, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      video.removeEventListener('seeked', finish);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    video.addEventListener('seeked', finish);
    try {
      video.currentTime = timeSec;
    } catch {
      finish();
    }
  });
}
