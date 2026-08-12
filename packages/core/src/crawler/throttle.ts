/**
 * A dead-simple, globally serialised rate limiter.
 *
 * Timestamp based: every `acquire()` resolves no earlier than
 * `1000 / requestsPerSecond` ms after the previously granted slot, so N
 * concurrent callers queue up rather than all firing at once.
 */
export class Throttle {
  private readonly intervalMs: number;
  private nextSlotAt = 0;
  private tail: Promise<void> = Promise.resolve();

  constructor(requestsPerSecond: number) {
    const rps = Number.isFinite(requestsPerSecond) && requestsPerSecond > 0 ? requestsPerSecond : 1;
    this.intervalMs = 1000 / rps;
  }

  /** Resolves when the caller is allowed to issue its request. */
  acquire(): Promise<void> {
    const wait = this.tail.then(async () => {
      const now = Date.now();
      const slot = Math.max(now, this.nextSlotAt);
      this.nextSlotAt = slot + this.intervalMs;
      const delay = slot - now;
      if (delay > 0) await sleep(delay);
    });
    // Swallow rejections on the chain so one failure cannot poison the queue.
    this.tail = wait.then(
      () => undefined,
      () => undefined,
    );
    return wait;
  }

  /** Milliseconds between grants. Exposed for logging/tests. */
  get spacingMs(): number {
    return this.intervalMs;
  }
}

export function createThrottle(requestsPerSecond: number): Throttle {
  return new Throttle(requestsPerSecond);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, Math.max(0, ms));
  });
}
