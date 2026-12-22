import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '..', '..');
const script = path.join(root, 'web', 'build.mjs');
const dist = path.join(root, 'web', 'dist');

function build(env: Record<string, string>) {
  const clean = { ...process.env };
  delete clean.TOMATO_API_URL;
  delete clean.TOMATO_SHOW_ADMIN_DEMO;
  return spawnSync(process.execPath, [script], { env: { ...clean, ...env }, encoding: 'utf8' });
}

describe('web static build for a separate frontend host (Vercel)', () => {
  it('points the app at the API origin and locks the CSP to it', () => {
    const res = build({ TOMATO_API_URL: 'https://tomato-api.onrender.com/' });
    expect(res.status, res.stderr).toBe(0);
    const config = readFileSync(path.join(dist, 'assets', 'config.js'), 'utf8');
    expect(config).toContain('export const API_BASE = "https://tomato-api.onrender.com";');
    expect(config).toContain('export const SHOW_ADMIN_DEMO = false;');
    const html = readFileSync(path.join(dist, 'index.html'), 'utf8');
    expect(html).toContain("connect-src 'self' https://tomato-api.onrender.com;");
    expect(html).toContain("script-src 'self';");
    expect(html).not.toMatch(/unsafe-inline|unsafe-eval/);
    // Every source asset is shipped.
    const src = readdirSync(path.join(root, 'web', 'assets')).sort();
    expect(readdirSync(path.join(dist, 'assets')).sort()).toEqual(src);
  });

  it('rejects missing, insecure or non-origin API URLs', () => {
    for (const bad of [
      '',
      'http://api.example.com',
      'https://api.example.com/api',
      'https://u:p@api.example.com',
      'nope',
    ]) {
      const res = build({ TOMATO_API_URL: bad });
      expect(res.status, bad).toBe(1);
      expect(res.stderr).toMatch(/web build failed/);
    }
    expect(build({ TOMATO_API_URL: 'http://localhost:3000' }).status).toBe(0);
    expect(existsSync(path.join(dist, 'index.html'))).toBe(true);
  });

  it('keeps the same-origin default in the source tree', () => {
    const config = readFileSync(path.join(root, 'web', 'assets', 'config.js'), 'utf8');
    expect(config).toContain("export const API_BASE = '';");
  });
});
