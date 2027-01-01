/**
 * @file One answer for identical public reads (meta#574): the store's transfer is limited, and every open tab asks the same.
 * Callers that arrive together wait for one read, and its answer is given again for a while. An answer is for one `stamp`
 * (whose money, and the store's version): another stamp reads again, so nothing from before a write is given after it. A
 * failed read is not kept.
 */

import type { Gone, ReadQueue } from "./readQueue";

/** The longest an answer is given again; a window in it ends that much earlier than now. */
export const KEPT_MS = 10_000;

interface Shared {
  readonly stamp: string;
  /** Whether each of its callers has left. */
  readonly callers: Gone[];
  result: Promise<unknown>;
  keptAt: number | null;
}

export class SharedReads {
  private readonly answers = new Map<string, Shared>();

  /** One who joins a read under way counts against `queue`'s limit like one that waits. */
  constructor(
    private readonly clock: () => number,
    private readonly queue?: ReadQueue,
  ) {}

  get<T>(key: string, stamp: string, keptMs: number, gone: Gone, run: (gone: Gone) => Promise<T>): Promise<T> {
    const found = this.answers.get(key);
    if (found?.stamp === stamp) {
      if (found.keptAt === null) {
        const join = (): Promise<unknown> => {
          found.callers.push(gone);
          return found.result;
        };
        return (this.queue === undefined ? join() : this.queue.join(join)) as Promise<T>;
      }
      if (this.clock() - found.keptAt < keptMs) return found.result as Promise<T>;
    }
    const shared: Shared = { stamp, callers: [gone], result: Promise.resolve(), keptAt: null };
    this.answers.set(key, shared);
    const result = run(() => shared.callers.every((left) => left())).then(
      (answer) => {
        shared.keptAt = this.clock();
        // Keys come from callers (a cycle label): what has run out goes.
        for (const [k, a] of this.answers) if (a.keptAt !== null && shared.keptAt - a.keptAt >= keptMs) this.answers.delete(k);
        return answer;
      },
      (err: unknown) => {
        if (this.answers.get(key) === shared) this.answers.delete(key);
        throw err;
      },
    );
    shared.result = result;
    return result;
  }
}
