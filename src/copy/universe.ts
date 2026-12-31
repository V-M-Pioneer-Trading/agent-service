/**
 * @file The one place that decides "this is a new universe" for the stored copy (meta#415): the game's reset date, as
 * auth-service says it, is later than the one the copy was stored under. Then the copy is emptied, in the caller's transaction
 * on the copy's lock: reads answer "not stored yet", actions are not applied to it, and the next reconcile is a first load,
 * which records no difference.
 *
 * Nothing else is kept about the replacement: a date without an agent is one that is still to be done, so it outlives a failed
 * walk and a restart. A copy that was never loaded gets no date, and so no replacement is started for it. The money ledger
 * holds its own date (ledger/index.ts, meta#474).
 */

import { isLaterUniverse } from "../rank/store";
import type { CopyStore } from "./store";

/** `seen` is null when the date could not be read. A copy stored before any date was read takes the first one as its own. */
export async function enterUniverse(tx: CopyStore, seen: string | null): Promise<void> {
  const stored = await tx.universe();
  if (seen === null || (stored === null && (await tx.agent()) === null)) return;
  if (stored !== null) {
    if (!isLaterUniverse(stored, seen)) return;
    await tx.clear();
  }
  await tx.setUniverse(seen);
}

/** Whether a new universe was seen and no reconcile has stored it yet. */
export async function replacementPending(store: CopyStore): Promise<boolean> {
  return (await store.universe()) !== null && (await store.agent()) === null;
}
