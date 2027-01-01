/**
 * @file The one row of our rank among all agents (meta#525): the last walk's result, when the last walk began, and what the
 * status read said of the universe. `generation` counts the resets seen: a walk stores only into the one it began in.
 */

import type { Sql } from "../db/sql";
import { asText } from "../db/sql";
import { fromDatetime, toDatetime } from "../db/time";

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

const millisOrNull = (value: string | null): number | null => (value === null ? null : Date.parse(value));

/** Whether `status` shows a later universe than the one dated `stored`. */
export const isLaterUniverse = (stored: string | null, seen: string | null): boolean => stored !== null && seen !== null && Date.parse(seen) > Date.parse(stored);

const ROW = "INSERT IGNORE INTO rank_state (id, generation) VALUES (1, 0)";

export class SqlRankStore implements RankStore {
  private readonly sql: Sql;

  constructor(sql: Sql) {
    this.sql = sql;
  }

  async read(): Promise<StoredRank> {
    const row = (await this.sql.execute("SELECT computed_at, our_rank, agents, top, next_reset_at FROM rank_state WHERE id = 1"))[0];
    if (row === undefined) return { ranking: null, nextResetAt: null };
    const [computedAt, rank, agents, top, nextResetAt] = row;
    return {
      ranking:
        computedAt === null
          ? null
          : {
              rank: Number(rank),
              agents: Number(agents),
              top: (JSON.parse(asText(top)) as { symbol: string; credits: string }[]).map((a) => ({ symbol: a.symbol, credits: BigInt(a.credits) })),
              computedAt: fromDatetime(computedAt),
            },
      nextResetAt: nextResetAt === null ? null : fromDatetime(nextResetAt),
    };
  }

  claim(at: number, notAfter: number): Promise<bigint | null> {
    return this.sql.transaction(async (tx) => {
      await tx.execute(ROW);
      const row = (await tx.execute("SELECT attempted_at, generation FROM rank_state WHERE id = 1 FOR UPDATE"))[0];
      const attempted = row?.[0] ?? null;
      if (attempted !== null && fromDatetime(attempted) > notAfter) return null;
      await tx.execute("UPDATE rank_state SET attempted_at = ? WHERE id = 1", [toDatetime(at)]);
      return BigInt(String(row?.[1]));
    });
  }

  async save(generation: bigint, ranking: Ranking): Promise<void> {
    const top = JSON.stringify(ranking.top.map((a) => ({ symbol: a.symbol, credits: String(a.credits) })));
    await this.sql.execute("UPDATE rank_state SET computed_at = ?, our_rank = ?, agents = ?, top = ? WHERE id = 1 AND generation = ?", [
      toDatetime(ranking.computedAt),
      ranking.rank,
      ranking.agents,
      top,
      String(generation),
    ]);
  }

  observe(status: UniverseStatus): Promise<void> {
    return this.sql.transaction(async (tx) => {
      await tx.execute(ROW);
      const stored = (await tx.execute("SELECT reset_date FROM rank_state WHERE id = 1 FOR UPDATE"))[0]?.[0] ?? null;
      const resetDate = stored === null ? null : asText(stored);
      const next = millisOrNull(status.nextResetAt);
      const nextAt = next === null ? null : toDatetime(next);
      if (isLaterUniverse(resetDate, status.resetDate)) {
        await tx.execute("UPDATE rank_state SET generation = generation + 1, computed_at = NULL, our_rank = NULL, agents = NULL, top = NULL, reset_date = ?, next_reset_at = ? WHERE id = 1", [status.resetDate, nextAt]);
      } else {
        await tx.execute("UPDATE rank_state SET reset_date = COALESCE(reset_date, ?), next_reset_at = COALESCE(?, next_reset_at) WHERE id = 1", [status.resetDate, nextAt]);
      }
    });
  }
}
