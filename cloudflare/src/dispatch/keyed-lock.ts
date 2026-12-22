/**
 * Keyed locks inside the single DispatchCoordinator instance.
 *
 * - `withKeys(keys, fn)`: runs after every earlier operation that holds any of
 *   the same keys, and after any earlier `exclusive` operation. Operations on
 *   disjoint keys (different orders and riders) run concurrently.
 * - `exclusive(fn)`: runs alone, after every operation registered before it;
 *   operations registered later wait for it.
 *
 * All bookkeeping happens synchronously when an operation is registered, so
 * the wait order is the registration order and there is no lock cycle: every
 * operation only ever waits for operations registered before it.
 */
export class KeyedLock {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly inFlight = new Set<Promise<void>>();
  private globalTail: Promise<void> = Promise.resolve();

  async withKeys<T>(keys: readonly string[], fn: () => Promise<T>): Promise<T> {
    const unique = [...new Set(keys)];
    const waitFor = [this.globalTail, ...unique.map((k) => this.tails.get(k) ?? Promise.resolve())];
    let release!: () => void;
    const done = new Promise<void>((r) => (release = r));
    for (const k of unique) this.tails.set(k, done);
    this.inFlight.add(done);
    try {
      await Promise.all(waitFor);
      return await fn();
    } finally {
      release();
      this.inFlight.delete(done);
      for (const k of unique) if (this.tails.get(k) === done) this.tails.delete(k);
    }
  }

  async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const waitFor = [this.globalTail, ...this.inFlight];
    let release!: () => void;
    const done = new Promise<void>((r) => (release = r));
    this.globalTail = done;
    this.inFlight.add(done);
    try {
      await Promise.all(waitFor);
      return await fn();
    } finally {
      release();
      this.inFlight.delete(done);
    }
  }
}
