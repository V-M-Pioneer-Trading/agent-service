/**
 * @file The history in MongoDB (meta#573), database `agent`. Ids: a row copied from MySQL keeps its number, a new one gets
 * an ObjectId, which sorts after every number, so rows of one second stay in the order they were recorded.
 *
 * Nothing here runs before the server listens. The indexes are made on first use, and the history is copied from MySQL
 * once (historyCopy.ts): until that has succeeded a history read fails, because a partial list would read as a lost one.
 * Writes do not wait for it.
 *
 * No call waits longer than DEADLINE_MS. A write past it counts as failed but goes on, and its real outcome is logged:
 * it may land, once (the driver's retry carries the same transaction number, and nothing here sends a row again).
 */

import type { Collection, Db, Filter, MongoClient } from "mongodb";
import type { Sql } from "./sql";
import { contractRow, deliveryRow, transactionRow } from "./columns";
import { copyHistory } from "./historyCopy";
import {
  deliveryOf,
  HistoryUnavailable,
  reasonOf,
  rowText,
  transactionOf,
  type ContractRow,
  type Delivery,
  type DeliveryRow,
  type HistoryStore,
  type NewContract,
  type NewDelivery,
  type NewTransaction,
  type Transaction,
  type TransactionQuery,
  type TransactionRow,
} from "./history";
import { COLLATION, CONTRACTS, DATABASE, DEADLINE_MS, DELIVERIES, TRANSACTIONS } from "./mongo";

export const COPY_RETRY_MS = 30_000;
/** How many reads and writes of a process log their time: enough to report the latency, not a line per trade for ever. */
export const TIMED_OPERATIONS = 5;

export async function createIndexes(db: Db): Promise<void> {
  await db.collection(TRANSACTIONS).createIndexes([
    { key: { occurredAt: -1, _id: -1 } },
    { key: { shipSymbol: 1, occurredAt: -1, _id: -1 }, collation: COLLATION },
  ]);
  await db.collection(DELIVERIES).createIndexes([{ key: { contractId: 1, deliveredAt: 1, _id: 1 }, collation: COLLATION }]);
  await db.collection(CONTRACTS).createIndexes([{ key: { id: 1 }, unique: true, collation: COLLATION }]);
}

/** Runs `fn` once successfully: callers share a run under way, and a failed one is forgotten. */
function once<T>(fn: () => Promise<T>): () => Promise<T> {
  let running: Promise<T> | undefined;
  return () =>
    (running ??= fn().catch((err: unknown) => {
      running = undefined;
      throw err;
    }));
}

export class MongoHistoryStore implements HistoryStore {
  private readonly indexed: () => Promise<Db>;
  private readonly copied: () => Promise<void>;
  private readonly timed = { read: 0, write: 0 };
  private retry: NodeJS.Timeout | undefined;
  private stopped = false;

  /** `client` is null when no setting is usable: every call then fails at once. */
  constructor(
    private readonly client: MongoClient | null,
    sql: Sql,
    private readonly log: (line: string) => void = console.log,
    database: string = DATABASE,
  ) {
    this.indexed = once(async () => {
      if (client === null) throw new Error("no usable MongoDB setting");
      // Said out loud: after a first connect that failed, the driver keeps the closed topology and no operation would
      // ever connect again; `connect` makes a new one.
      await client.connect();
      const db = client.db(database);
      await createIndexes(db);
      return db;
    });
    this.copied = once(async () => {
      await copyHistory(sql, await this.indexed(), log);
    });
  }

  /** Copies MySQL's history now, and again every `retryMs` until it has succeeded. A streak of failures is logged once. */
  start(retryMs: number = COPY_RETRY_MS): void {
    if (this.client === null) return;
    let failing = false;
    const attempt = (): void => {
      this.copied().then(
        () => {
          if (failing) this.log("history: the store is reachable and the history is copied");
        },
        (err: unknown) => {
          if (this.stopped) return;
          if (!failing) this.log(`history: not ready, trying again every ${String(retryMs / 1000)} s: ${reasonOf(err)}`);
          failing = true;
          this.retry = setTimeout(attempt, retryMs);
          this.retry.unref();
        },
      );
    };
    attempt();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.retry);
    await this.client?.close();
  }

  async upsertContract(c: NewContract): Promise<void> {
    const { id, factionSymbol, type, ...latest } = contractRow(c);
    await this.run(
      "write",
      false,
      async (db) => {
        await db.collection<ContractRow>(CONTRACTS).updateOne({ id }, { $set: latest, $setOnInsert: { factionSymbol, type } }, { upsert: true, collation: COLLATION });
      },
      { id, accepted: latest.accepted, fulfilled: latest.fulfilled },
    );
  }

  async insertDelivery(d: NewDelivery): Promise<void> {
    const row = deliveryRow(d);
    await this.run(
      "write",
      false,
      async (db) => {
        await db.collection<DeliveryRow>(DELIVERIES).insertOne({ ...row });
      },
      row,
    );
  }

  async deliveriesForContract(contractId: string | Buffer): Promise<Delivery[]> {
    return await this.run("read", true, async (db) => {
      // Bytes that are not UTF-8 are no stored id.
      if (typeof contractId !== "string") return [];
      const rows: Collection<DeliveryRow> = db.collection(DELIVERIES);
      return (await rows.find({ contractId }, { collation: COLLATION, sort: { deliveredAt: 1, _id: 1 } }).toArray()).map(deliveryOf);
    });
  }

  async insertTransaction(t: NewTransaction): Promise<void> {
    const row = transactionRow(t);
    await this.run(
      "write",
      false,
      async (db) => {
        await db.collection<TransactionRow>(TRANSACTIONS).insertOne({ ...row });
      },
      row,
    );
  }

  async listTransactions(q: TransactionQuery): Promise<Transaction[]> {
    return await this.run("read", true, async (db) => {
      if (q.shipSymbol.length > 0 && typeof q.shipSymbol !== "string") return [];
      const filter: Filter<TransactionRow> = {
        ...(q.shipSymbol.length === 0 ? {} : { shipSymbol: q.shipSymbol }),
        ...(q.type === null ? {} : { type: q.type }),
      };
      const rows: Collection<TransactionRow> = db.collection(TRANSACTIONS);
      const found = rows.find(filter, { sort: { occurredAt: -1, _id: -1 }, limit: q.limit, ...(q.shipSymbol.length === 0 ? {} : { collation: COLLATION }) });
      return (await found.toArray()).map(transactionOf);
    });
  }

  /** `written` is what a write's late outcome is logged with. */
  private async run<T>(kind: "read" | "write", needsCopy: boolean, fn: (db: Db) => Promise<T>, written?: object): Promise<T> {
    const started = Date.now();
    const work = (async () => {
      if (needsCopy) await this.copied();
      return await fn(await this.indexed());
    })();
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        if (written !== undefined) this.logLate(work, started, written);
        reject(new Error(`no answer within ${String(DEADLINE_MS)} ms${written === undefined ? "" : "; the write may still land"}`));
      }, DEADLINE_MS);
    });
    try {
      const result = await Promise.race([work, deadline]);
      if (this.timed[kind] < TIMED_OPERATIONS) {
        this.timed[kind]++;
        this.log(`history ${kind} took ${String(Date.now() - started)} ms`);
      }
      return result;
    } catch (err) {
      throw new HistoryUnavailable(err);
    } finally {
      clearTimeout(timer);
    }
  }

  private logLate(work: Promise<unknown>, started: number, written: object): void {
    const after = (): string => `after ${String(Date.now() - started)} ms, past the deadline`;
    work.then(
      () => {
        this.log(`history write landed ${after()}: ${rowText(written)}`);
      },
      (err: unknown) => {
        this.log(`history write failed ${after()}: ${reasonOf(err)}; row ${rowText(written)}`);
      },
    );
  }
}
