import { TEST_ENV } from './test-env';

for (const [k, v] of Object.entries(TEST_ENV)) {
  if (process.env[k] === undefined || k === 'NODE_ENV' || k === 'DATABASE_URL' || k === 'REDIS_URL') {
    process.env[k] = v;
  }
}
