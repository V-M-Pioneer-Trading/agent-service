/**
 * @file The limit on a public read of our own database (meta#475, meta#517): the reads of one queue run one at a time, and
 * only `MAX_WAITING_READS` wait behind the one under way.
 */

import { Mutex } from "../copy/mutex";
import { CallerGone } from "../gateway/client";
import { TextAnswer } from "./json";

/** The most reads that wait behind the one under way; one more is a 503 at once. */
export const MAX_WAITING_READS = 20;
/** `Retry-After` of that 503, in seconds. */
const BUSY_RETRY_AFTER_SECONDS = 1;

/** Whether the caller of a read has left. */
export type Gone = () => boolean;
export const STAYS: Gone = () => false;

export class ReadQueue {
  private readonly queue = new Mutex();
  /** Reads under way and waiting. */
  private reads = 0;
  private readonly busy: string;

  /** `what` names the reads in the 503. */
  constructor(what: string) {
    this.busy = `too many ${what} reads are waiting: try again`;
  }

  /** `gone` says whether the caller has left: such a read is dropped when its turn comes, before `fn` asks MySQL anything. */
  run<T>(gone: Gone, fn: () => Promise<T>): Promise<T> {
    return this.counted(() =>
      this.queue.run(async () => {
        if (gone()) throw new CallerGone();
        return await fn();
      }),
    );
  }

  /** One more who waits for a read already in the queue: counted, and refused, like a read that waits. */
  join<T>(wait: () => Promise<T>): Promise<T> {
    return this.counted(wait);
  }

  private async counted<T>(wait: () => Promise<T>): Promise<T> {
    if (this.reads > MAX_WAITING_READS) throw new TextAnswer(503, this.busy, { "Retry-After": String(BUSY_RETRY_AFTER_SECONDS) });
    this.reads++;
    try {
      return await wait();
    } finally {
      this.reads--;
    }
  }
}
