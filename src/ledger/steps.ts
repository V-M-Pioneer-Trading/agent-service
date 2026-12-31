/**
 * @file Long work on the event loop in steps (meta#524): between two, what waits for the loop (a ship action's requests and
 * queries) gets its turn.
 */

/** How many items one step holds: a few milliseconds of the routes fold at a week's ledger. */
export const STEP_ITEMS = 1000;

/** Work that yields wherever it may pause, and returns its result. */
export type Steps<T> = Generator<undefined, T>;

/** All steps at once. */
export function atOnce<T>(steps: Steps<T>): T {
  for (;;) {
    const next = steps.next();
    if (next.done === true) return next.value;
  }
}

/** One step per turn of the event loop. */
export async function inTurns<T>(steps: Steps<T>): Promise<T> {
  for (;;) {
    const next = steps.next();
    if (next.done === true) return next.value;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

/** The pieces of a text joined, as steps. */
export function* joined(pieces: Iterable<string>): Steps<string> {
  const out: string[] = [];
  for (const piece of pieces) {
    out.push(piece);
    if (out.length % STEP_ITEMS === 0) yield;
  }
  return out.join("");
}

/** `items.map(of)`, as steps. */
export function* mapped<T, U>(items: readonly T[], of: (item: T) => U): Steps<U[]> {
  const out: U[] = [];
  for (const item of items) {
    out.push(of(item));
    if (out.length % STEP_ITEMS === 0) yield;
  }
  return out;
}
