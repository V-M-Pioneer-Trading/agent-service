/** @file MongoDB commands bounded by their size, not by a count that happens to fit (meta#574). */

import { BSON } from "mongodb";

/**
 * Well below 64 KB, because without wire compression the driver waits for the socket's `drain` after a command that large,
 * and a connection that has closed never sends it: the call hangs for ever.
 */
export const COMMAND_BYTES = 32 * 1024;

/** `items` in order, in runs of at most `COMMAND_BYTES` of BSON. One that is larger than that by itself goes alone. */
export function byBytes<T>(items: readonly T[]): T[][] {
  const runs: T[][] = [];
  let run: T[] = [];
  let bytes = 0;
  for (const item of items) {
    const size = BSON.calculateObjectSize({ item });
    if (run.length > 0 && bytes + size > COMMAND_BYTES) {
      runs.push(run);
      run = [];
      bytes = 0;
    }
    run.push(item);
    bytes += size;
  }
  if (run.length > 0) runs.push(run);
  return runs;
}
