/**
 * @file The door to what the service stores in MongoDB (meta#574), database `agent`: the ledger, the rank and the stored copy.
 * Nothing here runs before the server listens. The indexes are made, and the ledger (ledgerCopy.ts) and the copy's
 * differences (differenceCopy.ts) are taken over from MySQL once, and until that has succeeded:
 *
 *  - a read fails, because a partial ledger would read as a lost one;
 *  - a write waits, in the order it came, and runs after the copy. A booking that went into a store still empty would open a
 *    second ledger beside the one that is about to arrive.
 *
 * No caller waits longer than its deadline, in line and writing together. A write still in line then is withdrawn: nothing of
 * it was sent. One that is under way counts as failed but goes on, and its real outcome is logged: it may land, once. The
 * writes of a process take turns here. A call the driver never ends (within.ts) is given up after `stuckMs`, which frees the
 * line and the one-off copy; so every write made here may be made again.
 */

import { MongoError, MongoNetworkError, MongoServerSelectionError, ReadConcern, WriteConcern, type ClientSession, type Db, type MongoClient } from "mongodb";
import { Mutex } from "../copy/mutex";
import { reasonOf } from "./history";
import { createCopyIndexes } from "./copyCollections";
import { copyDifferences } from "./differenceCopy";
import { createLedgerIndexes } from "./ledgerCollections";
import { copyLedger } from "./ledgerCopy";
import { DATABASE, DEADLINE_MS } from "./mongo";
import type { Sql } from "./sql";
import { StoreTimeout, STUCK_MS, within } from "./within";

export const COPY_RETRY_MS = 30_000;
/** The longest a read waits: the routes read holds a week of entries, which takes more than a write. */
export const READ_DEADLINE_MS = 10_000;

/** Whether the store did not take the call, or may not have: the same write is worth making again. */
export const storeAway = (err: unknown): boolean =>
  err instanceof StoreTimeout ||
  err instanceof MongoNetworkError ||
  err instanceof MongoServerSelectionError ||
  (err instanceof MongoError && (err.hasErrorLabel("RetryableWriteError") || err.hasErrorLabel("TransientTransactionError"))) ||
  (err instanceof Error && (err.name === "MongoTopologyClosedError" || err.name === "MongoWaitQueueTimeoutError"));

export class LedgerDatabase {
  private readonly writes = new Mutex();
  private readonly ready: Promise<Db>;
  private readonly settleReady: { resolve: (db: Db) => void; reject: (err: Error) => void };
  private copying: Promise<Db> | undefined;
  private away: boolean;
  private retry: NodeJS.Timeout | undefined;
  private stopped = false;
  private changes = 0;

  private copyChanges = 0;

  /** `client` is null when no setting is usable: every call then fails at once. */
  constructor(
    private readonly client: MongoClient | null,
    private readonly sql: Sql,
    private readonly log: (line: string) => void = console.log,
    private readonly database: string = DATABASE,
    private readonly stuckMs: number = STUCK_MS,
  ) {
    let settle!: LedgerDatabase["settleReady"];
    this.ready = new Promise((resolve, reject) => {
      settle = { resolve, reject };
    });
    this.ready.catch(() => undefined);
    this.settleReady = settle;
    this.away = client === null;
  }

  /** Rises when a write starts and again when it ends, however late: what was read before is then no longer the store. */
  version(): number {
    return this.changes;
  }

  /** The same for the stored copy's own writes: between two of them the copy is as it was. */
  /**
   * An action was answered: what is kept of the copy is from before it, also when its writes are never sent. The shared
   * ledger answers too where it moved money; else they stay, as every ship action would drop them.
   */
  answered(money: boolean): void {
    if (money) this.changes++;
    this.copyChanges++;
  }

  copyVersion(): number {
    return this.copyChanges;
  }

  /** Whether the last thing asked of the store was answered. */
  reachable(): boolean {
    return !this.away;
  }

  /** Copies MySQL's ledger now, and again every `retryMs` until it has succeeded. A streak of failures is logged once. */
  start(retryMs: number = COPY_RETRY_MS): void {
    if (this.client === null) return;
    let failing = false;
    const attempt = (): void => {
      this.copied().then(
        () => {
          if (failing) this.log("ledger: the store is reachable and the ledger is copied");
        },
        (err: unknown) => {
          if (this.stopped) return;
          if (!failing) this.log(`ledger: not ready, trying again every ${String(retryMs / 1000)} s: ${reasonOf(err)}`);
          failing = true;
          this.retry = setTimeout(attempt, retryMs);
          this.retry.unref();
        },
      );
    };
    attempt();
  }

  /** Ends the retries; writes still waiting for the copy fail, and say so. The client is closed by its owner. */
  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.retry);
    this.settleReady.reject(new Error("the service stops before the ledger was copied"));
    await this.copying?.catch(() => undefined);
  }

  /** One run at a time; a failed one is forgotten. */
  private copied(): Promise<Db> {
    this.copying ??= (async () => {
      if (this.client === null) throw new Error("no usable MongoDB setting");
      // As in mongoHistory.ts: after a failed first connect nothing else would connect again.
      const step = <T>(work: Promise<T>): Promise<T> => within(work, this.stuckMs, "ledger copy", this.log);
      await step(this.client.connect());
      const db = this.client.db(this.database);
      await step(createLedgerIndexes(db));
      await copyLedger(this.sql, db, this.log, step);
      await step(createCopyIndexes(db));
      await copyDifferences(this.sql, db, this.log, step);
      this.away = false;
      this.settleReady.resolve(db);
      return db;
    })().catch((err: unknown) => {
      this.copying = undefined;
      this.away = true;
      throw err;
    });
    return this.copying;
  }

  read<T>(fn: (db: Db) => Promise<T>): Promise<T> {
    return this.bounded(READ_DEADLINE_MS, null, async () => fn(await this.copied()));
  }

  /**
   * `what` names the write in the log when it ends past its deadline. `patient`: nobody is waiting for the answer, so only
   * a call the driver never ends is given up.
   */
  write<T>(fn: (db: Db) => Promise<T>, what = "ledger", patient = false): Promise<T> {
    if (this.client === null) return Promise.reject(new Error("no usable MongoDB setting"));
    const state = { what, sent: false, withdrawn: false };
    return this.bounded(patient ? 2 * this.stuckMs : DEADLINE_MS, state, () =>
      this.writes.run(async () => {
        // Its failure is `start`'s to report; this write waits for the run that succeeds.
        this.copied().catch(() => undefined);
        const db = await this.ready;
        if (state.withdrawn) throw new StoreTimeout("withdrawn while in line");
        state.sent = true;
        // The copy's own writes change no money, and come with every action of a ship: they drop no shared answer. Whose
        // money an answer is goes into its key (ledger/earnings.ts).
        const counts = what !== "copy";
        const wrote = (): void => {
          if (counts) this.changes++;
          else this.copyChanges++;
        };
        wrote();
        const call = fn(db).finally(wrote);
        return await within(call, this.stuckMs, `${what} write`, this.log);
      }),
    );
  }

  /** `fn` in one transaction: it sees one state, and what it wrote is there as a whole or not at all. It may run again. */
  transaction<T>(kind: "read" | "write", fn: (db: Db, session: ClientSession) => Promise<T>, what?: string, patient = false): Promise<T> {
    const run = (db: Db): Promise<T> => {
      // Never: `read` and `write` have refused without a client.
      if (this.client === null) throw new Error("no usable MongoDB setting");
      return this.client.withSession((session) => session.withTransaction(() => fn(db, session), { readConcern: new ReadConcern("snapshot"), writeConcern: new WriteConcern("majority") }));
    };
    return kind === "read" ? this.read(run) : this.write(run, what, patient);
  }

  /** `write` is null for a read. */
  private async bounded<T>(ms: number, write: { what: string; sent: boolean; withdrawn: boolean } | null, fn: () => Promise<T>): Promise<T> {
    const started = Date.now();
    const work = fn();
    work.then(
      () => {
        this.away = false;
      },
      (err: unknown) => {
        if (storeAway(err)) this.away = true;
      },
    );
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        this.away = true;
        let end = "";
        if (write?.sent === true) {
          this.logLate(write.what, work, started);
          end = "; the write may still land";
        } else if (write !== null) {
          write.withdrawn = true;
          end = "; nothing was sent";
        }
        reject(new StoreTimeout(`the store gave no answer within ${String(ms)} ms${end}`));
      }, ms);
    });
    try {
      return await Promise.race([work, deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  private logLate(what: string, work: Promise<unknown>, started: number): void {
    const after = (): string => `after ${String(Date.now() - started)} ms, past the deadline`;
    work.then(
      () => {
        this.log(`${what} write landed ${after()}`);
      },
      (err: unknown) => {
        this.log(`${what} write failed ${after()}: ${reasonOf(err)}`);
      },
    );
  }
}
