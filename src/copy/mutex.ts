/** One in-process lock: `apply` and the reconcile's compare-and-write take turns on it (the copy has one writer, this process). */
export class Mutex {
  private tail: Promise<unknown> = Promise.resolve();

  /** Runs `fn` after every earlier call has finished, whether it resolved or rejected. */
  run<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.tail.then(fn, fn);
    this.tail = result.catch(() => undefined);
    return result;
  }
}
