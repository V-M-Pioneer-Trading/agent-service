/**
 * @file The history in MongoDB (meta#573), database `agent`. Ids: a row copied from MySQL keeps its number, a new one gets
 * an ObjectId, which sorts after every number, so rows of one second stay in the order they were recorded.
 *
 * Nothing here runs before the server listens. The indexes are made on first use, and the history is copied from MySQL
 * once (historyCopy.ts): until that has succeeded a history read fails, because a partial list would read as a lost one.
 * Writes do not wait for it.
 *
 * No call waits longer than DEADLINE_MS. A write past it counts as failed but goes on, and its real outcome is logged.
 * A trade or delivery row the store did not take is kept and stored later (heldQueue.ts, meta#631). Its _id is set before
 * the first try, so one that did land is not added twice, and keeps the place it was recorded at in a list. A row refused
 * for good is dropped, so that it does not hold up the ones behind it.
 */

import { MongoServerError, ObjectId, type Collection, type Db, type Filter, type MongoClient } from "mongodb";
import type { Sql } from "./sql";
import { contractRow, deliveryRow, transactionRow } from "./columns";
import { HELD_RETRY_MS, HeldQueue, MAX_HELD } from "./heldQueue";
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
import { storeAway } from "./ledgerDatabase";
import { StoreTimeout, STUCK_MS, within } from "./within";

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

/** A row on its way into the store, under the _id it has from the first try to the last. */
interface Row {
  readonly collection: string;
  readonly doc: { readonly _id: ObjectId };
}

const named = ({ collection, doc }: Row): string => `${collection} row ${rowText(doc)}`;
const DUPLICATE_KEY = 11000;

/** May be made again: a row already there stays as it is (_id is these collections' only unique index). */
async function put(db: Db, { collection, doc }: Row): Promise<void> {
  try {
    await db.collection(collection).insertOne({ ...doc });
  } catch (err) {
    if (!(err instanceof MongoServerError && err.code === DUPLICATE_KEY)) throw err;
  }
}

/**
 * The server's codes for a node that is not (or no longer) primary, is recovering or shuts down: the driver's state-change
 * errors, whose list it does not export. A label says so only on a write, not on an interrupted `createIndexes`.
 */
const STATE_CHANGE_CODES: ReadonlySet<unknown> = new Set([91, 189, 10058, 10107, 11600, 11602, 13435, 13436]);

/**
 * Whether the same row may be taken later: the ledger's test, a state change of the store, and a lookup of its address that
 * failed (a system error, which the driver passes on as it is). Anything else, known or not, would hold up every row behind
 * this one.
 */
const passes = (err: unknown): boolean =>
  storeAway(err) || (err instanceof MongoServerError && STATE_CHANGE_CODES.has(err.code)) || (typeof err === "object" && err !== null && "syscall" in err);

export class MongoHistoryStore implements HistoryStore {
  private readonly held: HeldQueue<Row>;
  private refused = 0;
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
    retryMs: number = HELD_RETRY_MS,
  ) {
    this.held = new HeldQueue<Row>(
      {
        // Not held to DEADLINE_MS: nobody waits for it, and a store that is only slow gets through them one by one.
        write: (row) => within(this.indexed().then((db) => put(db, row)), STUCK_MS, "history held write", log),
        retryable: passes,
        failed: (row, err) => { this.refuse(row, err); },
        dropped: (row) => { log(`history: dropped, ${String(MAX_HELD)} rows are waiting already: ${named(row)}`); },
        stored: (count, waiting) => { log(`history: stored ${String(count)} held rows, ${String(waiting)} still waiting`); },
        lost: (row) => { log(`history: lost at the stop: ${named(row)}`); },
      },
      retryMs,
    );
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

  /** Rows given up since the start: too many were waiting, or the store refused them. Health tells it. */
  get dropped(): number {
    return this.held.dropped + this.refused;
  }

  async stop(): Promise<void> {
    this.held.stop();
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
    await this.insert(DELIVERIES, deliveryRow(d));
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
    await this.insert(TRANSACTIONS, transactionRow(t));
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

  /**
   * Rejects when the row is not stored yet, as before rows were kept. Behind a held one it waits its turn, so rows are
   * stored in the order they came, and its caller does not wait at all.
   */
  private async insert(collection: string, values: TransactionRow | DeliveryRow): Promise<void> {
    const row: Row = { collection, doc: { _id: new ObjectId(), ...values } };
    if (this.held.waiting > 0) throw this.keep(row, new Error(`${String(this.held.waiting)} rows are waiting to be stored`));
    try {
      await this.run("write", false, (db) => put(db, row), values);
    } catch (err) {
      // With no usable setting nothing will ever be stored.
      if (this.client === null || !(err instanceof HistoryUnavailable)) throw err;
      if (passes(err.cause)) throw this.keep(row, err.cause);
      this.refuse(row, err.cause);
      throw new HistoryUnavailable(new Error(`${reasonOf(err.cause)}; the row is dropped`));
    }
  }

  private refuse(row: Row, err: unknown): void {
    this.refused++;
    this.log(`history: dropped, the store refuses it (${reasonOf(err)}): ${named(row)}`);
  }

  /** What the caller is told; the log gets the cause, which says what became of the row. */
  private keep(row: Row, cause: unknown): HistoryUnavailable {
    const fate = this.held.hold(row) ? "the row is kept and stored later" : "the row is dropped";
    return new HistoryUnavailable(new Error(`${reasonOf(cause)}; ${fate}`));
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
        reject(new StoreTimeout(`no answer within ${String(DEADLINE_MS)} ms${written === undefined ? "" : "; the write may still land"}`));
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
