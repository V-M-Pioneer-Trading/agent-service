/** @file The one row of our rank in MongoDB (meta#574): `RankStore`, as `SqlRankStore` was. Each change is of one document. */

import type { Collection, Db } from "mongodb";
import { RANK, type RankDoc } from "../db/ledgerCollections";
import type { LedgerDatabase } from "../db/ledgerDatabase";
import { isLaterUniverse, type Ranking, type RankStore, type StoredRank, type UniverseStatus } from "./store";

const EMPTY: Omit<RankDoc, "_id"> = { generation: 0n, attemptedAt: null, computedAt: null, rank: null, agents: null, top: null, resetDate: null, nextResetAt: null };
const ONE = { _id: 1 };

const rows = (db: Db): Collection<RankDoc> => db.collection<RankDoc>(RANK);
/** The row, made if it is not there. */
const makeRow = async (db: Db): Promise<void> => {
  await rows(db).updateOne(ONE, { $setOnInsert: EMPTY }, { upsert: true });
};

export class MongoRankStore implements RankStore {
  constructor(private readonly database: LedgerDatabase) {}

  version(): number {
    return this.database.version();
  }

  read(): Promise<StoredRank> {
    return this.database.read(async (db) => {
      const found = await rows(db).findOne(ONE);
      if (found === null) return { ranking: null, nextResetAt: null };
      const { computedAt, rank, agents, top, nextResetAt } = found;
      return {
        ranking: computedAt === null ? null : { rank: Number(rank), agents: Number(agents), top: (top ?? []).map((a) => ({ symbol: a.symbol, credits: a.credits })), computedAt: computedAt.getTime() },
        nextResetAt: nextResetAt === null ? null : nextResetAt.getTime(),
      };
    });
  }

  claim(at: number, notAfter: number): Promise<bigint | null> {
    return this.database.write(async (db) => {
      await makeRow(db);
      const taken = await rows(db).findOneAndUpdate(
        { ...ONE, $or: [{ attemptedAt: null }, { attemptedAt: { $lte: new Date(notAfter) } }] },
        { $set: { attemptedAt: new Date(at) } },
        { returnDocument: "after" },
      );
      return taken === null ? null : taken.generation;
    });
  }

  save(generation: bigint, ranking: Ranking): Promise<void> {
    return this.database.write(async (db) => {
      await rows(db).updateOne(
        { ...ONE, generation },
        { $set: { computedAt: new Date(ranking.computedAt), rank: ranking.rank, agents: ranking.agents, top: ranking.top.map((a) => ({ symbol: a.symbol, credits: a.credits })) } },
      );
    });
  }

  observe(status: UniverseStatus): Promise<void> {
    return this.database.write(async (db) => {
      await makeRow(db);
      const stored = (await rows(db).findOne(ONE))?.resetDate ?? null;
      const next = status.nextResetAt === null ? null : new Date(Date.parse(status.nextResetAt));
      if (isLaterUniverse(stored, status.resetDate)) {
        // Matched on the date it was read with, so that a command sent twice counts the reset once.
        await rows(db).updateOne(
          { ...ONE, resetDate: stored },
          { $inc: { generation: 1n }, $set: { computedAt: null, rank: null, agents: null, top: null, resetDate: status.resetDate, nextResetAt: next } },
        );
      } else {
        await rows(db).updateOne(ONE, { $set: { resetDate: stored ?? status.resetDate, ...(next === null ? {} : { nextResetAt: next }) } });
      }
    });
  }
}
