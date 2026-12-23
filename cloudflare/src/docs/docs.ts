import { openApiSpec } from '../../../src/docs/openapi';
import { storefrontPaths } from './storefront-openapi';

/** The OpenAPI document, served at /openapi.json: the Node backend's spec plus the Worker-only storefront paths. */
export function spec() {
  return {
    ...openApiSpec,
    info: {
      ...openApiSpec.info,
      description:
        `${openApiSpec.info.description ?? ''}\n\nThis deployment runs on Cloudflare Workers (D1, Durable Objects, Queues, Cron Triggers). ` +
        'Live tracking is SSE with Last-Event-ID replay; each stream lasts ~25 s and the browser reconnects automatically.',
    },
    paths: { ...openApiSpec.paths, ...storefrontPaths },
    servers: [{ url: '/' }],
  };
}

/** Swagger UI page; its scripts and styles are static files under /swagger/ (same origin, strict CSP). */
export const DOCS_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Tomato Live API</title>
<link rel="stylesheet" href="/swagger/swagger-ui.css" />
</head>
<body>
<div id="swagger-ui"></div>
<script src="/swagger/swagger-ui-bundle.js"></script>
<script src="/swagger/init.js"></script>
</body>
</html>`;

export const DOCS_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
].join('; ');
