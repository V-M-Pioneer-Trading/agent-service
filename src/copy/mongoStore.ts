/**
 * @file The stored copy in MongoDB (meta#574): `CopyStore`, as `SqlCopyStore` was.
 *
 * The services read the copy every few seconds and the cluster's transfer is limited, so a process keeps what it has read.
 * This service is the only writer of the copy, so until it writes again a read is answered from memory and asks nothing.
 * After a write the state document's version says what is new, and only the rows written since are fetched (all of them
 * after a removal). The store is also asked again every `ASK_AGAIN_MS`, for what no count here can see: a write whose end
 * was never heard of, or a database that was emptied or restored.
 *
 * A transaction starts from such a view, changes a copy of it, and writes what it changed in one batch at its end: its own
 * reads see its writes, and nobody else sees any of them before all are there.
 */

import { byBytes } from "../db/byBytes";
import { foldSymbol } from "./behind";
import type { AnyBulkWriteOperation, ClientSession, Db } from "mongodb";
import { COPY_AGENT, COPY_CONTRACTS, COPY_STATE, DIFFERENCES, SHIPS, type CopyAgentDoc, type CopyRowDoc, type CopyStateDoc, type DifferenceDoc } from "../db/copyCollections";
import { integer, text } from "../db/columns";
import { COUNTERS, type CounterName } from "../db/ledgerCollections";
import type { LedgerDatabase } from "../db/ledgerDatabase";
import { instantOfDate, toRfc3339 } from "../db/time";
import type { AgentRow, CopyStore, Difference, Kind, NewDifference, Row } from "./store";

const COLLECTIONS: Readonly<Record<Kind, string>> = { ship: SHIPS, contract: COPY_CONTRACTS };
const WHAT = "copy";
/** One document that `probe` raises. */
const COPY_PROBE = "copyProbe";
/** The longest the held copy is served without asking the store. */
export const ASK_AGAIN_MS = 60_000;
/** Pages of the differences kept between two writes; callers choose the cursor, so their number is bounded. */
const KEPT_PAGES = 20;
const EMPTY: CopyStateDoc = { _id: 1, version: 0, reloadVersion: 0, reconciledAt: null, resetDate: null };

/** How a symbol or an id is compared: without regard to case or accents, as MySQL's default collation did. */
const fold = foldSymbol;

interface View {
  readonly state: CopyStateDoc;
  readonly rows: Readonly<Record<Kind, ReadonlyMap<string, Row>>>;
  readonly agent: AgentRow | null;
}

const rowOf = (d: CopyRowDoc): Row => ({ key: d.key, position: d.position, doc: d.doc, answeredAt: d.answeredAt.getTime() });
const agentOf = (d: CopyAgentDoc): AgentRow => ({ symbol: d.symbol, doc: d.doc, answeredAt: d.answeredAt.getTime() });
const inOrder = (rows: ReadonlyMap<string, Row>): Row[] => [...rows.values()].sort((a, b) => a.position - b.position);
const millisOrNull = (d: Date | null): number | null => (d === null ? null : d.getTime());

const differenceOf = (d: DifferenceDoc): Difference => ({
  id: BigInt(d._id),
  detectedAt: toRfc3339(instantOfDate(d.detectedAt)),
  kind: d.kind,
  subject: d.subject,
  fields: d.fields,
});

/** What one transaction changes, on a view of its own. */
class Changes implements CopyStore {
  private readonly tables: Record<Kind, Map<string, Row>>;
  private agentRow: AgentRow | null;
  private state: CopyStateDoc;
  private readonly version: number;
  private dirty = false;
  private cleared = false;
  private agentWritten = false;
  private readonly written: Record<Kind, Set<string>> = { ship: new Set(), contract: new Set() };
  private readonly removed: Record<Kind, Set<string>> = { ship: new Set(), contract: new Set() };
  private readonly found: NewDifference[] = [];
  private prunedBefore: number | null = null;

  constructor(
    view: View,
    private readonly db: Db,
    private readonly session: ClientSession,
  ) {
    this.tables = { ship: new Map(view.rows.ship), contract: new Map(view.rows.contract) };
    this.agentRow = view.agent;
    this.state = view.state;
    this.version = view.state.version + 1;
  }

  private change(to: Partial<CopyStateDoc>): void {
    this.dirty = true;
    this.state = { ...this.state, ...to };
  }

  /** A removal: readers that hold rows have to read all of them again. */
  private reload(): void {
    this.change({ reloadVersion: this.version });
  }

  /* eslint-disable @typescript-eslint/require-await -- these implement Promise-returning interfaces; async keeps a throw a rejection, as in the other implementations */
  async rows(kind: Kind): Promise<Row[]> {
    return inOrder(this.tables[kind]);
  }

  async row(kind: Kind, key: string): Promise<Row | null> {
    return this.tables[kind].get(fold(key)) ?? null;
  }

  async put(kind: Kind, row: Row): Promise<void> {
    const id = fold(text(row.key, 64, kind === "ship" ? "symbol" : "id"));
    const had = this.tables[kind].get(id);
    // As an upsert by primary key: the key stays as it was first written.
    this.tables[kind].set(id, { ...row, key: had?.key ?? row.key, position: Number(integer(BigInt(row.position), 32, "position")) });
    this.written[kind].add(id);
    this.change({});
  }

  async remove(kind: Kind, key: string): Promise<void> {
    const id = fold(key);
    if (!this.tables[kind].delete(id)) return;
    this.written[kind].delete(id);
    this.removed[kind].add(id);
    this.reload();
  }

  async agent(): Promise<AgentRow | null> {
    return this.agentRow;
  }

  async putAgent(row: AgentRow): Promise<void> {
    this.agentRow = { ...row, symbol: text(row.symbol, 64, "symbol") };
    this.agentWritten = true;
    this.change({});
  }

  async clear(): Promise<void> {
    this.cleared = true;
    this.agentRow = null;
    this.agentWritten = false;
    for (const kind of ["ship", "contract"] as const) {
      this.tables[kind].clear();
      this.written[kind].clear();
      this.removed[kind].clear();
    }
    this.change({ reconciledAt: null });
    this.reload();
  }

  async lastReconciledAt(): Promise<number | null> {
    return millisOrNull(this.state.reconciledAt);
  }

  async setLastReconciledAt(at: number): Promise<void> {
    this.change({ reconciledAt: new Date(at) });
  }

  async universe(): Promise<string | null> {
    return this.state.resetDate;
  }

  async setUniverse(resetDate: string): Promise<void> {
    this.change({ resetDate: text(resetDate, 64, "reset_date") });
  }

  async addDifference(d: NewDifference): Promise<void> {
    this.found.push({ ...d, subject: text(d.subject, 64, "subject") });
    this.dirty = true;
  }

  async pruneDifferences(before: number): Promise<void> {
    this.prunedBefore = before;
  }
  /* eslint-enable @typescript-eslint/require-await -- end of the Promise-returning methods */

  async differences(after: bigint, limit: number): Promise<Difference[]> {
    return await findDifferences(this.db, after, limit, this.session);
  }

  async latestDifferenceId(): Promise<bigint> {
    return await latestId(this.db, this.session);
  }

  transaction<T>(fn: (tx: CopyStore) => Promise<T>): Promise<T> {
    return fn(this);
  }

  /** Writes what changed, in the transaction. */
  async commit(): Promise<void> {
    const session = this.session;
    if (this.prunedBefore !== null) await this.db.collection(DIFFERENCES).deleteMany({ detectedAt: { $lt: new Date(this.prunedBefore) } }, { session });
    if (!this.dirty) return;
    for (const kind of ["ship", "contract"] as const) await this.commitRows(kind);
    const agents = this.db.collection<CopyAgentDoc>(COPY_AGENT);
    if (this.cleared && !this.agentWritten) await agents.deleteMany({}, { session });
    if (this.agentWritten && this.agentRow !== null) {
      const { symbol, doc, answeredAt } = this.agentRow;
      await agents.replaceOne({ _id: 1 }, { symbol, doc, answeredAt: new Date(answeredAt), v: this.version }, { upsert: true, session });
    }
    await this.commitDifferences();
    const { reloadVersion, reconciledAt, resetDate } = this.state;
    // Two transactions from the same version cannot both write this: one is run again.
    await this.db.collection<CopyStateDoc>(COPY_STATE).updateOne({ _id: 1 }, { $set: { reloadVersion, reconciledAt, resetDate, version: this.version } }, { upsert: true, session });
  }

  private async commitRows(kind: Kind): Promise<void> {
    const operations: AnyBulkWriteOperation<CopyRowDoc>[] = [];
    if (this.cleared) operations.push({ deleteMany: { filter: {} } });
    else for (const ids of byBytes([...this.removed[kind]])) operations.push({ deleteMany: { filter: { _id: { $in: ids } } } });
    for (const id of this.written[kind]) {
      const row = this.tables[kind].get(id);
      if (row === undefined) continue;
      const replacement = { key: row.key, position: row.position, doc: row.doc, answeredAt: new Date(row.answeredAt), v: this.version };
      operations.push({ replaceOne: { filter: { _id: id }, replacement, upsert: true } });
    }
    // By size: a whole fleet with its raw documents is far above what one command may hold (db/byBytes.ts).
    for (const run of byBytes(operations)) await this.db.collection<CopyRowDoc>(COLLECTIONS[kind]).bulkWrite(run, { session: this.session, ordered: true });
  }

  private async commitDifferences(): Promise<void> {
    if (this.found.length === 0) return;
    const session = this.session;
    const counter = await this.db
      .collection<{ _id: CounterName; seq: number }>(COUNTERS)
      .findOneAndUpdate({ _id: "copyDifference" }, { $inc: { seq: this.found.length } }, { upsert: true, returnDocument: "after", session });
    if (counter === null) throw new Error("no number for a new difference");
    const first = counter.seq - this.found.length + 1;
    const docs = this.found.map((d, i) => ({ _id: first + i, detectedAt: new Date(d.detectedAt), kind: d.kind, subject: d.subject, fields: [...d.fields] }));
    for (const run of byBytes(docs)) await this.db.collection<DifferenceDoc>(DIFFERENCES).insertMany(run, { session });
  }
}

async function findDifferences(db: Db, after: bigint, limit: number, session?: ClientSession): Promise<Difference[]> {
  const found = db.collection<DifferenceDoc>(DIFFERENCES).find({ _id: { $gt: Number(after) } }, { sort: { _id: 1 }, limit, ...(session === undefined ? {} : { session }) });
  return (await found.toArray()).map(differenceOf);
}

async function latestId(db: Db, session?: ClientSession): Promise<bigint> {
  const newest = await db.collection<DifferenceDoc>(DIFFERENCES).findOne({}, { sort: { _id: -1 }, projection: { _id: 1 }, ...(session === undefined ? {} : { session }) });
  return BigInt(newest?._id ?? 0);
}

export class MongoCopyStore implements CopyStore {
  private held: View | undefined;
  /** What was read of the store since the copy's last write; `writes` is the count it belongs to. */
  private kept: { writes: number; askedAt: number; view?: Promise<View> | undefined; readonly pages: Map<string, Promise<unknown>> } | undefined;

  constructor(
    private readonly database: LedgerDatabase,
    private readonly clock: () => number = Date.now,
  ) {}

  /** An action was answered: nothing read before this is served again, whatever becomes of its writes. */
  answered(money: boolean): void {
    this.database.answered(money);
  }

  /** A small write of its own, in the writers' line as the copy's: rejects while the store takes none. */
  async probe(): Promise<void> {
    await this.database.write((db) => db.collection<{ _id: number; n: number }>(COPY_PROBE).updateOne({ _id: 1 }, { $inc: { n: 1 } }, { upsert: true }), WHAT);
  }

  private sinceWrite(): NonNullable<MongoCopyStore["kept"]> {
    const writes = this.database.copyVersion();
    const now = this.clock();
    if (this.kept?.writes !== writes || now - this.kept.askedAt >= ASK_AGAIN_MS) this.kept = { writes, askedAt: now, pages: new Map() };
    return this.kept;
  }

  /** One read of `key` until the next write; a failed one is not kept. */
  private page<T>(key: string, read: () => Promise<T>): Promise<T> {
    const { pages } = this.sinceWrite();
    const found = pages.get(key);
    if (found !== undefined) return found as Promise<T>;
    const result = read().catch((err: unknown) => {
      pages.delete(key);
      throw err;
    });
    if (pages.size >= KEPT_PAGES) pages.clear();
    pages.set(key, result);
    return result;
  }

  /** What is held, brought up to the transaction's snapshot. */
  private async load(db: Db, session: ClientSession): Promise<View> {
    const state = (await db.collection<CopyStateDoc>(COPY_STATE).findOne({ _id: 1 }, { session })) ?? EMPTY;
    const held = this.held;
    if (held?.state.version === state.version) return held;
    // A lower version than the one held is a store that was emptied or restored.
    const all = held === undefined || state.reloadVersion > held.state.version || state.version < held.state.version;
    const newer = all ? {} : { v: { $gt: held.state.version } };
    const table = async (kind: Kind): Promise<ReadonlyMap<string, Row>> => {
      const rows = new Map(all ? [] : held.rows[kind]);
      for (const d of await db.collection<CopyRowDoc>(COLLECTIONS[kind]).find(newer, { session }).toArray()) rows.set(d._id, rowOf(d));
      return rows;
    };
    const ship = await table("ship");
    const contract = await table("contract");
    const agentDoc = await db.collection<CopyAgentDoc>(COPY_AGENT).findOne({ _id: 1, ...newer }, { session });
    const agent = agentDoc === null ? (all ? null : held.agent) : agentOf(agentDoc);
    const view: View = { state, rows: { ship, contract }, agent };
    // Another read may have brought it further meanwhile.
    if (this.held === held) this.held = view;
    return view;
  }

  /** The copy as it is now, from memory when nothing was written since it was read. */
  private view(): Promise<View> {
    const kept = this.sinceWrite();
    kept.view ??= this.fetch().catch((err: unknown) => {
      kept.view = undefined;
      throw err;
    });
    return kept.view;
  }

  private async fetch(): Promise<View> {
    const version = await this.database.read(
      async (db) => (await db.collection<CopyStateDoc>(COPY_STATE).findOne({ _id: 1 }, { projection: { version: 1 }, readConcern: { level: "majority" } }))?.version ?? 0,
    );
    if (this.held?.state.version === version) return this.held;
    return await this.database.transaction("read", (db, session) => this.load(db, session), WHAT);
  }

  async rows(kind: Kind): Promise<Row[]> {
    return inOrder((await this.view()).rows[kind]);
  }

  async row(kind: Kind, key: string): Promise<Row | null> {
    return (await this.view()).rows[kind].get(fold(key)) ?? null;
  }

  async agent(): Promise<AgentRow | null> {
    return (await this.view()).agent;
  }

  async lastReconciledAt(): Promise<number | null> {
    return millisOrNull((await this.view()).state.reconciledAt);
  }

  async universe(): Promise<string | null> {
    return (await this.view()).state.resetDate;
  }

  differences(after: bigint, limit: number): Promise<Difference[]> {
    return this.page(`${String(after)} ${String(limit)}`, () => this.database.read((db) => findDifferences(db, after, limit)));
  }

  latestDifferenceId(): Promise<bigint> {
    return this.page("latest", () => this.database.read((db) => latestId(db)));
  }

  transaction<T>(fn: (tx: CopyStore) => Promise<T>, patient = false): Promise<T> {
    return this.database.transaction(
      "write",
      async (db, session) => {
        const changes = new Changes(await this.load(db, session), db, session);
        const result = await fn(changes);
        await changes.commit();
        return result;
      },
      WHAT,
      patient,
    );
  }

  put(kind: Kind, row: Row): Promise<void> {
    return this.transaction((tx) => tx.put(kind, row));
  }

  remove(kind: Kind, key: string): Promise<void> {
    return this.transaction((tx) => tx.remove(kind, key));
  }

  putAgent(row: AgentRow): Promise<void> {
    return this.transaction((tx) => tx.putAgent(row));
  }

  clear(): Promise<void> {
    return this.transaction((tx) => tx.clear());
  }

  setLastReconciledAt(at: number): Promise<void> {
    return this.transaction((tx) => tx.setLastReconciledAt(at));
  }

  setUniverse(resetDate: string): Promise<void> {
    return this.transaction((tx) => tx.setUniverse(resetDate));
  }

  addDifference(difference: NewDifference): Promise<void> {
    return this.transaction((tx) => tx.addDifference(difference));
  }

  pruneDifferences(before: number): Promise<void> {
    return this.transaction((tx) => tx.pruneDifferences(before));
  }
}
