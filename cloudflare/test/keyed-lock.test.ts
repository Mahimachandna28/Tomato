import { describe, expect, it } from 'vitest';
import { KeyedLock } from '../src/dispatch/keyed-lock';

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('KeyedLock', () => {
  it('serializes operations on a shared key, in registration order', async () => {
    const lock = new KeyedLock();
    const log: string[] = [];
    const op = (name: string, keys: string[], ms: number) =>
      lock.withKeys(keys, async () => {
        log.push(`${name}+`);
        await tick(ms);
        log.push(`${name}-`);
      });
    await Promise.all([op('a', ['order:1'], 30), op('b', ['order:1', 'rider:9'], 5), op('c', ['rider:9'], 5)]);
    expect(log).toEqual(['a+', 'a-', 'b+', 'b-', 'c+', 'c-']);
  });

  it('runs operations on disjoint keys concurrently', async () => {
    const lock = new KeyedLock();
    let running = 0;
    let peak = 0;
    const op = (k: string) =>
      lock.withKeys([`order:${k}`], async () => {
        running++;
        peak = Math.max(peak, running);
        await tick(20);
        running--;
      });
    const t0 = Date.now();
    await Promise.all(['1', '2', '3', '4', '5'].map(op));
    expect(peak).toBe(5);
    expect(Date.now() - t0).toBeLessThan(80);
  });

  it('exclusive waits for everything before it and blocks everything after it', async () => {
    const lock = new KeyedLock();
    const log: string[] = [];
    const op = (name: string, ms: number) =>
      lock.withKeys([`order:${name}`], async () => {
        log.push(`${name}+`);
        await tick(ms);
        log.push(`${name}-`);
      });
    const all = [
      op('a', 20),
      op('b', 10),
      lock.exclusive(async () => {
        log.push('X+');
        await tick(5);
        log.push('X-');
      }),
      op('c', 1),
    ];
    await Promise.all(all);
    const x = log.indexOf('X+');
    expect(log.indexOf('a-')).toBeLessThan(x);
    expect(log.indexOf('b-')).toBeLessThan(x);
    expect(log.indexOf('X-')).toBeLessThan(log.indexOf('c+'));
  });

  it('a failing operation releases its keys', async () => {
    const lock = new KeyedLock();
    await expect(lock.withKeys(['k'], async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    expect(await lock.withKeys(['k'], async () => 'next')).toBe('next');
  });
});
