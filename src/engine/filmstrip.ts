/**
 * Generates sampled filmstrip thumbnails for uploaded video tracks
 * so the timeline shows real visual moments across the video (CapCut-style).
 */
export async function extractVideoFilmstrip(
  mediaUrl: string,
  durationSec: number,
  frameCount = 6,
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
    const thumbH = 44;
    const thumbW = Math.max(44, Math.min(96, Math.round((vw / vh) * thumbH)));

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
      await seekWithTimeout(video, t, 420);
      if (signal?.aborted) break;
      if (video.readyState >= 2) {
        ctx.drawImage(video, 0, 0, thumbW, thumbH);
        try {
          thumbs.push(canvas.toDataURL('image/jpeg', 0.65));
          onProgress?.([...thumbs]);
        } catch {
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 8));
    }

    return thumbs;
  } finally {
    video.src = '';
    video.load();
  }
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
