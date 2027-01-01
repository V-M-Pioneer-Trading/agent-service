/**
 * @file The writes a store did not take, kept to be made again: oldest first, one at a time, bounded. The ledger's bookings
 * (ledger/index.ts) and the history's rows (mongoHistory.ts, meta#631) each have one. Memory only: a restart loses them.
 * The caller decides what waits behind a held one; `write` must be safe to make again.
 */

/** The most kept for a store that is away; some hours of trading. */
export const MAX_HELD = 500;
export const HELD_RETRY_MS = 5000;

export interface HeldWrites<T> {
  write(item: T): Promise<unknown>;
  /** Whether the same write is worth making again. */
  retryable(err: unknown): boolean;
  /** One that is not: it is given up. */
  failed(item: T, err: unknown): void;
  /** One more than MAX_HELD. */
  dropped(item: T): void;
  /** After a pass that stored some. */
  stored(count: number, waiting: number): void;
  /** Still waiting at the stop. */
  lost(item: T): void;
}

export class HeldQueue<T> {
  private readonly held: T[] = [];
  private timer: NodeJS.Timeout | undefined;
  private draining = false;
  private stopped = false;
  private droppedCount = 0;

  constructor(
    private readonly writes: HeldWrites<T>,
    private readonly retryMs: number = HELD_RETRY_MS,
  ) {}

  get waiting(): number {
    return this.held.length;
  }

  /** Given up since the start because too many were waiting. */
  get dropped(): number {
    return this.droppedCount;
  }

  /** False: too many are waiting, this one is dropped. */
  hold(item: T): boolean {
    if (this.held.length >= MAX_HELD) {
      this.droppedCount++;
      this.writes.dropped(item);
      return false;
    }
    this.held.push(item);
    this.retryLater();
    return true;
  }

  /** Ends the retries and names what is lost with them. */
  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    for (const item of this.held.splice(0)) this.writes.lost(item);
  }

  private retryLater(): void {
    if (this.stopped || this.draining || this.timer !== undefined) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.drain();
    }, this.retryMs);
    this.timer.unref();
  }

  private async drain(): Promise<void> {
    this.draining = true;
    let stored = 0;
    for (let next = this.held[0]; next !== undefined && !this.stopped; next = this.held[0]) {
      try {
        await this.writes.write(next);
        stored++;
      } catch (err) {
        if (this.writes.retryable(err)) break;
        this.writes.failed(next, err);
      }
      this.held.shift();
    }
    this.draining = false;
    if (stored > 0) this.writes.stored(stored, this.held.length);
    if (this.held.length > 0) this.retryLater();
  }
}
