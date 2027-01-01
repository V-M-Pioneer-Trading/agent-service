/**
 * @file The stored copy's rows (meta#297) and the store that keeps them: the rest of `copy/` takes a `CopyStore`, which is
 * `mongoStore.ts`, or `testSupport/memoryCopyStore.ts` in the unit tests.
 *
 * A row's `doc` is the object as `stringifyJson` writes it (member order and int64 exactness kept); it is read back through
 * the decoder, never as the store's own objects. Times are milliseconds since the epoch.
 */

export type Kind = "ship" | "contract";

/** One stored ship or contract. `key` is the symbol or the id. */
export interface Row {
  readonly key: string;
  /** The place in the game's list. */
  readonly position: number;
  readonly doc: string;
  /** When the game's word on this row was received: the send time of the page, or `receivedAt` of an action's answer. */
  readonly answeredAt: number;
}

export interface AgentRow {
  readonly symbol: string;
  readonly doc: string;
  readonly answeredAt: number;
}

export type DifferenceKind = "ship" | "contract" | "agent";

export interface NewDifference {
  readonly detectedAt: number;
  readonly kind: DifferenceKind;
  readonly subject: string;
  /** Sorted field names. */
  readonly fields: readonly string[];
}

/** A difference as the route shows it. */
export interface Difference {
  readonly id: bigint;
  /** RFC 3339, UTC. */
  readonly detectedAt: string;
  readonly kind: DifferenceKind;
  readonly subject: string;
  readonly fields: readonly string[];
}

export interface CopyStore {
  /** Every row of a kind, in the game's order. */
  rows(kind: Kind): Promise<Row[]>;
  row(kind: Kind, key: string): Promise<Row | null>;
  put(kind: Kind, row: Row): Promise<void>;
  remove(kind: Kind, key: string): Promise<void>;
  agent(): Promise<AgentRow | null>;
  putAgent(row: AgentRow): Promise<void>;
  /** The agent, every ship, every contract and `lastReconciledAt`: a first load or a universe reset starts from nothing. The universe's date stays. */
  clear(): Promise<void>;
  lastReconciledAt(): Promise<number | null>;
  setLastReconciledAt(at: number): Promise<void>;
  /** The reset date of the universe the copy belongs to (universe.ts); null before one was read. */
  universe(): Promise<string | null>;
  setUniverse(resetDate: string): Promise<void>;
  addDifference(difference: NewDifference): Promise<void>;
  /** Deletes the differences detected before `before`. */
  pruneDifferences(before: number): Promise<void>;
  /** Ascending by id, ids above `after`, at most `limit`. */
  differences(after: bigint, limit: number): Promise<Difference[]>;
  /** 0 when there is none. */
  latestDifferenceId(): Promise<bigint>;
  /** `fn` sees one consistent state, committed when it resolves and dropped when it rejects. */
  /** `patient`: the write of a whole fleet, which gets the longer limit (db/ledgerDatabase.ts). */
  transaction<T>(fn: (tx: CopyStore) => Promise<T>, patient?: boolean): Promise<T>;
  /** An action was answered: drop what is kept of earlier reads. For a store that keeps any. */
  answered?(money: boolean): void;
  /** A small write: rejects while the store takes none. */
  probe?(): Promise<void>;
}
