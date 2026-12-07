/**
 * Generates sampled filmstrip thumbnails for uploaded video tracks
 * using non-blocking Blob ObjectURLs so uploads display instantaneously.
 */
export async function extractVideoFilmstrip(
  mediaUrl: string,
  durationSec: number,
  frameCount = 10,
  signal?: AbortSignal,
  onProgress?: (thumbs: string[]) => void,
): Promise<string[]> {
  if (signal?.aborted) return [];

  // Brief yield so main preview decoder paints frame 0 first without contention
  await new Promise((r) => setTimeout(r, 40));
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
      await seekWithTimeout(video, t, 240);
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
          if (thumbs.length === 1 || thumbs.length % 4 === 0 || i === frameCount - 1) {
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
