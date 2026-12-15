import { defineConfig } from 'vitest/config';
import type { Plugin } from 'vite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { sessionTemplate } from './session-template.ts';
// The browser calls /api on its own origin; Vite forwards that to the local FastAPI backend.
// Same-origin means no CORS, and the backend only needs to accept this page's origin.
const backend = `http://127.0.0.1:${process.env.CODEVIZ_BACKEND_PORT ?? '8000'}`;
// The backend writes a random per-session token to this file at startup. The proxy adds it to every
// /api request (read on each request, so restarting the backend needs no Vite restart).
const tokenFile = process.env.CODEVIZ_TOKEN_FILE ?? fileURLToPath(new URL('../.codeviz-token', import.meta.url));
const proxy = { '/api': { target: backend, changeOrigin: false, configure: (p: any) => {
  p.on('proxyReq', (req: any) => { try { req.setHeader('x-codeviz-token', readFileSync(tokenFile, 'utf8').trim()); } catch { /* backend not started yet */ } });
} } };
// Dev server: serve the minimal embed page for /embed/<id>, as FastAPI does in public mode, so the route has no
// analytics scripts in development either.
function embedRoute(): Plugin {
  const file = fileURLToPath(new URL('./embed.html', import.meta.url));
  return {
    name: 'codeviz-embed-route',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const path = (req.url ?? '').split('?')[0];
        if (!/^\/embed\/[^/]+\/?$/.test(path)) return next();
        server.transformIndexHtml('/embed.html', readFileSync(file, 'utf8'))
          .then((html) => { res.statusCode = 200; res.setHeader('content-type', 'text/html'); res.end(html); }, next);
      });
    },
  };
}
// The served app uses root-relative assets so /s/<id> and /embed/<id> load the same files. The offline export template
// is a separate build with base './' (session-template.ts).
export default defineConfig({
  base: '/', plugins: [sessionTemplate(), embedRoute()], server: { proxy }, preview: { proxy }, test: { include: ['tests/**/*.test.ts'] },
  build: { rollupOptions: { input: { main: fileURLToPath(new URL('./index.html', import.meta.url)),
    embed: fileURLToPath(new URL('./embed.html', import.meta.url)) } } },
});
