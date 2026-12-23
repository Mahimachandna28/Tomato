import { APP_CSP, STATIC_BINARY, STATIC_FILES } from '../generated/static-assets';

const TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  svg: 'image/svg+xml',
  json: 'application/json',
  txt: 'text/plain; charset=utf-8',
  woff2: 'font/woff2',
  woff: 'font/woff',
  png: 'image/png',
};

/** Binary files (fonts) are embedded as base64 and decoded once, on first use. */
const decoded = new Map<string, Uint8Array>();
function binaryFile(file: string): Uint8Array | undefined {
  const b64 = STATIC_BINARY[file];
  if (b64 === undefined) return undefined;
  let bytes = decoded.get(file);
  if (!bytes) {
    const raw = atob(b64);
    bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    decoded.set(file, bytes);
  }
  return bytes;
}

const SWAGGER_CSP = APP_CSP.includes("style-src 'self' 'unsafe-inline'")
  ? APP_CSP
  : APP_CSP.replace("style-src 'self'", "style-src 'self' 'unsafe-inline'");

/**
 * Serves the web app embedded in the Worker bundle: exact files, then
 * index.html for any other GET path without an extension (SPA routing).
 * Returns null when the request is not for the web app.
 */
export function serveStatic(req: Request): Response | null {
  if (req.method !== 'GET' && req.method !== 'HEAD') return null;
  const path = new URL(req.url).pathname;
  let file = path === '/' ? '/index.html' : path;
  let body: string | Uint8Array | undefined = STATIC_FILES[file] ?? binaryFile(file);
  if (body === undefined) {
    if (/\.[a-z0-9]+$/i.test(path)) return null; // a missing file is a real 404
    file = '/index.html';
    body = STATIC_FILES[file];
    if (body === undefined) return null;
  }
  const ext = file.slice(file.lastIndexOf('.') + 1);
  const headers = new Headers({
    'Content-Type': TYPES[ext] ?? 'application/octet-stream',
    'Content-Security-Policy': file.startsWith('/swagger/') ? SWAGGER_CSP : APP_CSP,
    'X-Content-Type-Options': 'nosniff',
    // Razorpay Checkout identifies the merchant site by its origin; no paths or queries leak.
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'X-Frame-Options': 'DENY',
    // the app is small and changes with each deploy; Swagger UI is versioned with the deploy too
    'Cache-Control': file.startsWith('/swagger/')
      ? 'public, max-age=3600'
      : file.startsWith('/assets/fonts/')
        ? 'public, max-age=604800'
        : 'no-cache',
  });
  return new Response(req.method === 'HEAD' ? null : body, { headers });
}
