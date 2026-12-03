# CutStage Studio

Multi-layer screen recording and facecam video editor built with React, Vite, MediaPipe, and WebCodecs MP4 export.

## Local Development

```bash
npm install
npm run dev
```

## Testing & Verification

```bash
npm test
npm run lint
npm run build
```

## Production Deployment

Run `npm run build` to generate the static `dist/` bundle. You can deploy `dist/` directly to Vercel, Netlify, Cloudflare Pages, or any static host (build command: `npm run build`, output directory: `dist`). All MediaPipe segmentation models and video export run 100% client-side in the browser with no external API keys required.
