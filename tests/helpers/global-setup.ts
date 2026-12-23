import { execSync } from 'node:child_process';
import { TEST_ENV } from './test-env';

/**
 * Applies the real Prisma migrations (migrate deploy, never db push) to the
 * dedicated test database once per run. Data is cleaned per test file by
 * tests/helpers/db.ts, which refuses to touch databases not named *_test.
 */
export default function setup(): void {
  const dbName = new URL(TEST_ENV.DATABASE_URL!).pathname.slice(1);
  if (!dbName.endsWith('_test')) {
    throw new Error(`Refusing to run tests against non-test database "${dbName}"`);
  }
  execSync('npx prisma migrate deploy', { env: { ...process.env, ...TEST_ENV }, stdio: 'pipe' });
  // The web app is served from web/assets; its bundle (app.js, app.css) is generated.
  execSync('node web/build-app.mjs', { stdio: 'pipe' });
}
