/** @file The stored copy's collections in MongoDB (meta#574): their names, documents and indexes. */

import type { Db } from "mongodb";
import type { DifferenceKind } from "../copy/store";

export const SHIPS = "copyShips";
export const COPY_CONTRACTS = "copyContracts";
export const COPY_AGENT = "copyAgent";
export const COPY_STATE = "copyState";
export const DIFFERENCES = "copyDifferences";

/**
 * The one state document, `_id` 1. `version` goes up with every transaction that writes the copy, and what it wrote carries
 * that number: a reader asks only for the version, and then only for what is newer than what it has. `reloadVersion` is the
 * last version that removed something, which no newer row can tell.
 */
export interface CopyStateDoc {
  readonly _id: number;
  readonly version: number;
  readonly reloadVersion: number;
  readonly reconciledAt: Date | null;
  readonly resetDate: string | null;
}

/** `_id` is the symbol or id as it is compared (without regard to case or accents), `key` as the game wrote it. */
export interface CopyRowDoc {
  readonly _id: string;
  readonly key: string;
  readonly position: number;
  readonly doc: string;
  readonly answeredAt: Date;
  readonly v: number;
}

export interface CopyAgentDoc {
  readonly _id: number;
  readonly symbol: string;
  readonly doc: string;
  readonly answeredAt: Date;
  readonly v: number;
}

/** `_id` is the difference's id, which automation-service pages by. */
export interface DifferenceDoc {
  readonly _id: number;
  readonly detectedAt: Date;
  readonly kind: DifferenceKind;
  readonly subject: string;
  readonly fields: string[];
}

export async function createCopyIndexes(db: Db): Promise<void> {
  await db.collection(SHIPS).createIndexes([{ key: { v: 1 } }]);
  await db.collection(COPY_CONTRACTS).createIndexes([{ key: { v: 1 } }]);
  await db.collection(DIFFERENCES).createIndexes([{ key: { detectedAt: 1 } }]);
}
