// Bundles the TOMATO web app (web/src, Preact + TypeScript) into
// web/assets/app.js and web/assets/app.css. The output is generated (gitignored);
// web/build.mjs, cloudflare/scripts/build-web.mjs and the Node test setup run this first.
//
//   node web/build-app.mjs            # minified production bundle
//   node web/build-app.mjs --dev      # readable bundle with inline source map
import { build } from 'esbuild';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const dev = process.argv.includes('--dev');

export async function buildApp() {
  const result = await build({
    entryPoints: { app: join(here, 'src', 'main.tsx') },
    outdir: join(here, 'assets'),
    bundle: true,
    format: 'esm',
    target: ['es2020'],
    jsx: 'automatic',
    jsxImportSource: 'preact',
    // Runtime configuration stays a separate file so a deploy can point the
    // app at another API origin without rebuilding (web/build.mjs rewrites it).
    plugins: [
      {
        name: 'runtime-config',
        setup(b) {
          b.onResolve({ filter: /^\.\/config\.js$/ }, () => ({ path: './config.js', external: true }));
        },
      },
    ],
    // Fonts are served as files from /assets/fonts, next to app.css.
    external: ['fonts/*'],
    minify: !dev,
    sourcemap: dev ? 'inline' : false,
    legalComments: 'none',
    logLevel: 'warning',
    metafile: true,
  });
  const out = Object.entries(result.metafile.outputs).map(
    ([f, o]) => `${f.split('/').pop()} ${(o.bytes / 1024).toFixed(1)} KiB`,
  );
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const out = await buildApp();
  console.warn(`web app bundled: ${out.join(', ')}`);
}
