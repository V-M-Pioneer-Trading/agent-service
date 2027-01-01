/**
 * @file The one row of our rank among all agents (meta#525): the last walk's result, when the last walk began, and what the
 * status read said of the universe. `generation` counts the resets seen: a walk stores only into the one it began in.
 */


export interface RankedAgent {
  readonly symbol: string;
  readonly credits: bigint;
}

export interface Ranking {
  readonly rank: number;
  readonly agents: number;
  /** The first three by credits. */
  readonly top: readonly RankedAgent[];
  readonly computedAt: number;
}

/** What the status read said; null: it did not say. */
export interface UniverseStatus {
  readonly resetDate: string | null;
  readonly nextResetAt: string | null;
}

export interface StoredRank {
  readonly ranking: Ranking | null;
  readonly nextResetAt: number | null;
}

export interface RankStore {
  /** As `LedgerStore.version`. */
  version?(): number;
  read(): Promise<StoredRank>;
  /** Takes the right to walk: the generation to store into, or null when a walk began after `notAfter`. */
  claim(at: number, notAfter: number): Promise<bigint | null>;
  /** Stores nothing when a reset has been seen since the claim. */
  save(generation: bigint, ranking: Ranking): Promise<void>;
  /** A later reset date than the stored one drops the ranking. */
  observe(status: UniverseStatus): Promise<void>;
}


/** Whether `status` shows a later universe than the one dated `stored`. */
export const isLaterUniverse = (stored: string | null, seen: string | null): boolean => stored !== null && seen !== null && Date.parse(seen) > Date.parse(stored);
