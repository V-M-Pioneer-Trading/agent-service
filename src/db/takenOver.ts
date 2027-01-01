/**
 * @file The markers that the one-off copies from MySQL left in `migrations` (meta#574). The copies are gone with MySQL, so a
 * store without a marker never gets that data here. That is right for a new installation and for nothing else; the service
 * starts either way, and the log and health say which are missing.
 */

import type { Db } from "mongodb";

const MARKERS = { history: "history-from-mysql", ledger: "ledger-from-mysql", differences: "copy-differences-from-mysql" } as const;

export type Taken = keyof typeof MARKERS;

export async function notTakenOver(db: Db): Promise<Taken[]> {
  const found = await db.collection<{ _id: string; copiedAt?: Date }>("migrations").find({ copiedAt: { $exists: true } }).toArray();
  const have = new Set(found.map((m) => m._id));
  return (Object.keys(MARKERS) as Taken[]).filter((name) => !have.has(MARKERS[name]));
}

export const notTakenOverLine = (missing: readonly Taken[]): string =>
  `store: no marker of a copy from MySQL for ${missing.map((name) => `${name} (${MARKERS[name]})`).join(", ")} in migrations. Right for a new ` +
  "installation; on an older one that data is not here: run an image that still copies (meta#574) against it first.";
