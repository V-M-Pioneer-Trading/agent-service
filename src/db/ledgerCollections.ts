/** @file The ledger's and the rank's collections in MongoDB (meta#574): their names, documents and indexes. */

import type { Db } from "mongodb";
import type { EntryRow, LedgerRow } from "../ledger/store";

export const LEDGERS = "ledgers";
export const ENTRIES = "ledgerEntries";
export const CYCLES = "ledgerCycles";
export const RANK = "rank";
/** The last number given to a ledger, an entry and a cycle, taken in the transaction that adds one. */
export const COUNTERS = "counters";

export type CounterName = "ledger" | "ledgerEntry" | "ledgerCycle" | "copyDifference";

/** A ledger as kept. Ids are numbers, money int64, times dates (milliseconds, UTC). */
export interface LedgerDoc extends Omit<LedgerRow, "id" | "countsSince" | "openerGameTime" | "checkedSentAt" | "checkedReceivedAt" | "endedAt"> {
  readonly _id: number;
  readonly countsSince: Date;
  readonly openerGameTime: Date | null;
  readonly checkedSentAt: Date | null;
  readonly checkedReceivedAt: Date | null;
  readonly endedAt: Date | null;
}

/** `_id` is the entry's place in the order the entries were added. */
export interface EntryDoc extends Omit<EntryRow, "ledgerId" | "occurredAt" | "receivedAt"> {
  readonly _id: number;
  readonly ledgerId: number;
  readonly occurredAt: Date;
  readonly receivedAt: Date;
}

/** `_id` is the cycle's place in the order the cycles were added. */
export interface CycleDoc {
  readonly _id: number;
  readonly ledgerId: number;
  readonly cycle: string;
  readonly kind: string;
  readonly from: string | null;
  readonly to: string | null;
  readonly good: string | null;
  readonly startedAt: Date;
  readonly finishedAt: Date;
}

/** The one row of our rank, `_id` 1. */
export interface RankDoc {
  readonly _id: number;
  readonly generation: bigint;
  readonly attemptedAt: Date | null;
  readonly computedAt: Date | null;
  readonly rank: number | null;
  readonly agents: number | null;
  readonly top: readonly { readonly symbol: string; readonly credits: bigint }[] | null;
  readonly resetDate: string | null;
  readonly nextResetAt: Date | null;
}

export async function createLedgerIndexes(db: Db): Promise<void> {
  await db.collection(ENTRIES).createIndexes([
    { key: { ledgerId: 1, movementKey: 1 }, unique: true },
    { key: { ledgerId: 1, receivedAt: 1 } },
    { key: { ledgerId: 1, labelCycle: 1 } },
    // What the routes read asks for: the ones it has not seen.
    { key: { ledgerId: 1, _id: 1 } },
  ]);
  await db.collection(CYCLES).createIndexes([{ key: { ledgerId: 1, cycle: 1 }, unique: true }, { key: { ledgerId: 1, _id: 1 } }]);
}
