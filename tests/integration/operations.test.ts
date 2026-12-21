import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import path from 'node:path';
import { Queue, Worker } from 'bullmq';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { env } from '../../src/config/env';
import { createBullConnection } from '../../src/database/redis';
import { closeQueues, queues } from '../../src/queues/queues';
import type { DeadLetterJobData } from '../../src/queues/queue-names';
import { attachFailureHandling } from '../../src/workers/dead-letter';
import { resetState } from '../helpers/db';
import { createCustomer, createRestaurant } from '../helpers/factories';
import { waitFor } from '../helpers/flow';
import { placeOrder } from '../helpers/orders';
import { openSse } from '../helpers/sse';
import { TEST_ENV } from '../helpers/test-env';

const app = createApp();
const ROOT = path.resolve(__dirname, '../..');

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, () => {
      const { port } = srv.address() as { port: number };
      srv.close(() => resolve(port));
    });
  });
}

describe('operations: dead-letter queue, metrics, graceful shutdown', () => {
  const cleanups: (() => Promise<unknown>)[] = [];
  beforeEach(async () => {
    await closeQueues();
    await resetState();
  });
  afterEach(async () => {
    for (const c of cleanups.splice(0).reverse()) await c().catch(() => undefined);
  });

  it('retries a failing job with backoff, then moves it to the dead-letter queue with its payload and error', async () => {
    const name = 'ops-always-fails';
    const queue = new Queue(name, { connection: createBullConnection('test:q'), prefix: env.QUEUE_PREFIX });
    const attemptsSeen: number[] = [];
    const worker = new Worker(
      name,
      async (job) => {
        attemptsSeen.push(Date.now());
        throw new Error(`boom on attempt ${job.attemptsMade + 1}`);
      },
      { connection: createBullConnection('test:w'), prefix: env.QUEUE_PREFIX },
    );
    attachFailureHandling(worker, name);
    cleanups.push(
      () => worker.close(),
      () => queue.close(),
    );

    await queue.add(
      'job',
      { orderId: 'o-1' },
      { jobId: 'dlq-case', attempts: 3, backoff: { type: 'exponential', delay: 50 } },
    );

    const dlq = queues.deadLetter();
    const dead = await waitFor(async () => {
      const jobs = await dlq.getJobs(['waiting', 'delayed', 'active', 'completed', 'failed']);
      return jobs.find((j) => (j.data as DeadLetterJobData).jobId === 'dlq-case');
    }, 15_000);

    const data = dead.data as DeadLetterJobData;
    expect(data.queue).toBe(name);
    expect(data.data).toEqual({ orderId: 'o-1' });
    expect(data.attemptsMade).toBe(3);
    expect(data.error).toBe('boom on attempt 3');
    // Exactly the configured number of attempts, with growing gaps (exponential backoff: 50ms, 100ms).
    expect(attemptsSeen).toHaveLength(3);
    const gap1 = attemptsSeen[1]! - attemptsSeen[0]!;
    const gap2 = attemptsSeen[2]! - attemptsSeen[1]!;
    expect(gap1).toBeGreaterThanOrEqual(45);
    expect(gap2).toBeGreaterThanOrEqual(95);
    // Only one dead-letter entry for the job.
    const all = await dlq.getJobs(['waiting', 'delayed', 'active', 'completed', 'failed']);
    expect(all.filter((j) => (j.data as DeadLetterJobData).jobId === 'dlq-case')).toHaveLength(1);

    const metrics = (await request(app).get('/metrics')).text;
    const line = (metric: string, ...labels: string[]) =>
      metrics.split('\n').find((l) => l.startsWith(`${metric}{`) && labels.every((lb) => l.includes(lb)));
    expect(line('tomato_queue_dead_lettered_total', `queue="${name}"`)).toMatch(/ 1$/);
    expect(line('tomato_queue_job_failures_total', `queue="${name}"`, 'final="false"')).toMatch(/ 2$/);
    expect(line('tomato_queue_job_failures_total', `queue="${name}"`, 'final="true"')).toMatch(/ 1$/);
  });

  it('exposes Prometheus metrics including domain counters', async () => {
    const res = await request(app).get('/metrics');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/plain/);
    for (const metric of [
      'tomato_offers_created_total',
      'tomato_offer_outcomes_total',
      'tomato_dispatch_ready_to_assignment_seconds',
      'tomato_payment_webhook_outcomes_total',
      'tomato_riders_online',
      'process_cpu_user_seconds_total',
    ]) {
      expect(res.text).toContain(metric);
    }
  });

  it('SIGTERM on the API process notifies SSE clients, drains and exits 0', async () => {
    const port = await freePort();
    const child: ChildProcess = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
      cwd: ROOT,
      env: { ...process.env, ...TEST_ENV, PORT: String(port), LOG_LEVEL: 'info' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout!.on('data', (d: Buffer) => (output += d.toString()));
    child.stderr!.on('data', (d: Buffer) => (output += d.toString()));
    const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
    cleanups.push(async () => {
      if (child.exitCode === null) child.kill('SIGKILL');
    });

    const base = `http://127.0.0.1:${port}`;
    await waitFor(async () => {
      try {
        return (await fetch(`${base}/health`)).ok;
      } catch {
        return false;
      }
    }, 30_000);

    const customer = await createCustomer();
    const restaurant = await createRestaurant();
    const order = await placeOrder(app, customer.token, restaurant.id);
    expect(order.status).toBe(201);

    const sse = await openSse(base, `/api/orders/${order.body.id}/track`, {
      Authorization: `Bearer ${customer.token}`,
    });
    expect(sse.status).toBe(200);
    await sse.waitFor((e) => e.event === 'snapshot');

    child.kill('SIGTERM');
    const shutdownEvent = await sse.waitFor((e) => e.event === 'shutdown', 10_000);
    expect(shutdownEvent.data).toEqual({ reconnect: true });
    await sse.ended;

    expect(await exited).toBe(0);
    expect(output).toContain('graceful shutdown started');
    expect(output).toContain('graceful shutdown complete');
  });
});
