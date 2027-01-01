/**
 * @file The ledger in MongoDB (meta#574): `LedgerStore`, as `SqlLedgerStore` was. Entries are only ever added: nothing here
 * changes or deletes one. Labels, cycles and contract ids match exactly; an agent and its headquarters without regard to case,
 * as MySQL's default collation did.
 */

import type { ClientSession, Db, Document, Filter } from "mongodb";
import { integer, text } from "../db/columns";
import { COUNTERS, CYCLES, ENTRIES, LEDGERS, type CounterName, type CycleDoc, type EntryDoc, type LedgerDoc } from "../db/ledgerCollections";
import { storeAway, type LedgerDatabase } from "../db/ledgerDatabase";
import { COLLATION } from "../db/mongo";
import { inTurns, mapped } from "./steps";
import type { CheckedRead, EntryRow, LedgerRow, LedgerStore, NewLedger, PaymentShip, RouteCycle, RouteEntry, SumKey, SumQuery, SumRow, TimeRange, Who } from "./store";

const date = (ms: number): Date => new Date(ms);
const dateOrNull = (ms: number | null): Date | null => (ms === null ? null : new Date(ms));
const millisOrNull = (d: Date | null): number | null => (d === null ? null : d.getTime());
const within = (range: TimeRange, ms: number): boolean => ms >= range.from && ms < range.to;
const receivedIn = (range: TimeRange): { $gte: Date; $lt: Date } => ({ $gte: date(range.from), $lt: date(range.to) });

const ledgerOf = (d: LedgerDoc): LedgerRow => ({
  id: BigInt(d._id),
  agentSymbol: d.agentSymbol,
  headquarters: d.headquarters,
  resetDate: d.resetDate,
  countsSince: d.countsSince.getTime(),
  openingCredits: d.openingCredits,
  accountedCredits: d.accountedCredits,
  openerGameTime: millisOrNull(d.openerGameTime),
  checkedSentAt: millisOrNull(d.checkedSentAt),
  checkedReceivedAt: millisOrNull(d.checkedReceivedAt),
  checkedCredits: d.checkedCredits,
  endedAt: millisOrNull(d.endedAt),
});

const entryOf = ({ _id, ledgerId, occurredAt, receivedAt, ...d }: EntryDoc): EntryRow => ({
  ...d,
  ledgerId: BigInt(ledgerId),
  occurredAt: occurredAt.getTime(),
  receivedAt: receivedAt.getTime(),
});

const optional = <T>(value: T | null, check: (v: T) => T): T | null => (value === null ? null : check(value));
const name = (value: string | null, column: string): string | null => optional(value, (v) => text(v, 64, column));

/** The entry as kept, refused where a column of the old table would have refused it. */
const entryDoc = (id: number, e: EntryRow): EntryDoc => ({
  _id: id,
  ledgerId: Number(e.ledgerId),
  movementKey: e.movementKey,
  type: e.type,
  class: e.class,
  amount: integer(e.amount, 64, "amount"),
  creditsAfter: integer(e.creditsAfter, 64, "credits_after"),
  occurredAt: date(e.occurredAt),
  receivedAt: date(e.receivedAt),
  shipSymbol: name(e.shipSymbol, "ship_symbol"),
  waypointSymbol: name(e.waypointSymbol, "waypoint_symbol"),
  subject: name(e.subject, "subject"),
  units: optional(e.units, (v) => integer(v, 64, "units")),
  contractId: name(e.contractId, "contract_id"),
  labelKind: name(e.labelKind, "label_kind"),
  labelCycle: name(e.labelCycle, "label_cycle"),
  labelContract: name(e.labelContract, "label_contract"),
  routeFrom: name(e.routeFrom, "route_from"),
  routeTo: name(e.routeTo, "route_to"),
  routeGood: name(e.routeGood, "route_good"),
});

const KEY_FIELDS: Readonly<Record<SumKey, string | null>> = { none: null, ship: "$shipSymbol", kind: "$labelKind", contract: "$contractId" };

interface Group {
  readonly _id: { readonly k: string | null; readonly type: SumRow["type"]; readonly class: SumRow["class"]; readonly who: Who };
  readonly amount: bigint;
  readonly firstAt: Date;
  readonly lastAt: Date;
}

const ROUTE_FIELDS = { amount: 1, receivedAt: 1, type: 1, subject: 1, labelKind: 1, labelCycle: 1, routeFrom: 1, routeTo: 1, routeGood: 1 } as const;

const routeEntryOf = (d: EntryDoc): RouteEntry => ({
  id: d._id,
  amount: d.amount,
  receivedAt: d.receivedAt.getTime(),
  sold: d.type === "sale" ? d.subject : null,
  kind: d.labelKind,
  cycle: d.labelCycle,
  from: d.routeFrom,
  to: d.routeTo,
  good: d.routeGood,
});

const routeCycleOf = (d: CycleDoc): RouteCycle => ({
  cycle: d.cycle,
  kind: d.kind,
  from: d.from,
  to: d.to,
  good: d.good,
  startedAt: d.startedAt.getTime(),
  finishedAt: d.finishedAt.getTime(),
});

/**
 * What the routes read needs of one ledger, as far as this process has read it. Entries and cycles are only ever added, and
 * their numbers are taken in the transaction that adds them, so they appear in the order of their numbers: asking for the ones
 * after the last one seen misses none. Filled once, then each read asks only for what is new, so that a week's ledger does
 * not cross the wire with every read (meta#574). It is never older than the store: every read asks.
 */
interface Mirror {
  readonly ledger: number;
  readonly entries: RouteEntry[];
  readonly cycles: RouteCycle[];
  lastEntry: number;
  lastCycle: number;
}

interface Bound {
  readonly db: Db;
  readonly session: ClientSession;
}
interface InSession {
  readonly session?: ClientSession;
}

export class MongoLedgerStore implements LedgerStore {
  version(): number {
    return this.database.version();
  }

  retryable(err: unknown): boolean {
    return storeAway(err);
  }

  /** `bound` is the transaction this store belongs to, if it does. */
  constructor(
    private readonly database: LedgerDatabase,
    private readonly bound?: Bound,
    private readonly mirrors: { current?: Mirror } = {},
  ) {}

  private reading<T>(fn: (db: Db, o: InSession) => Promise<T>): Promise<T> {
    return this.bound === undefined ? this.database.read((db) => fn(db, {})) : fn(this.bound.db, { session: this.bound.session });
  }

  private writing<T>(fn: (db: Db, o: InSession) => Promise<T>): Promise<T> {
    return this.bound === undefined ? this.database.write((db) => fn(db, {})) : fn(this.bound.db, { session: this.bound.session });
  }

  private async nextId(db: Db, o: InSession, counter: CounterName): Promise<number> {
    const found = await db.collection<{ _id: string; seq: number }>(COUNTERS).findOneAndUpdate({ _id: counter }, { $inc: { seq: 1 } }, { upsert: true, returnDocument: "after", ...o });
    if (found === null) throw new Error(`no number for a new ${counter}`);
    return found.seq;
  }

  private inTransaction<T>(kind: "read" | "write", fn: (tx: LedgerStore) => Promise<T>, patient = false): Promise<T> {
    if (this.bound !== undefined) return fn(this);
    return this.database.transaction(kind, (db, session) => fn(new MongoLedgerStore(this.database, { db, session }, this.mirrors)), undefined, patient);
  }

  transaction<T>(fn: (tx: LedgerStore) => Promise<T>, patient?: boolean): Promise<T> {
    return this.inTransaction("write", fn, patient);
  }

  snapshot<T>(fn: (tx: LedgerStore) => Promise<T>): Promise<T> {
    return this.inTransaction("read", fn);
  }

  /** A facet per window: each window is its own group of sums, and they may overlap. */
  sums({ ledgerId, by, windows, labelledSince, cycle }: SumQuery): Promise<SumRow[]> {
    const labelled = { $cond: [labelledSince === null ? false : { $gte: ["$receivedAt", date(labelledSince)] }, "byHand", "unattributed"] };
    const group = {
      $group: {
        _id: { k: KEY_FIELDS[by], type: "$type", class: "$class", who: { $cond: [{ $ne: ["$labelKind", null] }, "labelled", labelled] } },
        amount: { $sum: "$amount" },
        firstAt: { $min: "$receivedAt" },
        lastAt: { $max: "$receivedAt" },
      },
    };
    const facets = Object.fromEntries(windows.map((range, i) => [`w${String(i)}`, [...(range === null ? [] : [{ $match: { receivedAt: receivedIn(range) } }]), group]]));
    // What any window can hold, for the index: an empty window holds nothing and widens nothing.
    const bounded = windows.every((w) => w !== null) ? windows.filter((w) => w.from < w.to) : [];
    const match: Document = {
      ledgerId: Number(ledgerId),
      ...(by === "contract" ? { contractId: { $ne: null } } : {}),
      ...(cycle === undefined ? {} : { labelCycle: cycle }),
      ...(bounded.length === 0 ? {} : { receivedAt: receivedIn({ from: Math.min(...bounded.map((w) => w.from)), to: Math.max(...bounded.map((w) => w.to)) }) }),
    };
    return this.reading(async (db, o) => {
      const [found] = await db.collection(ENTRIES).aggregate<Record<string, Group[]>>([{ $match: match }, { $facet: facets }], o).toArray();
      return windows.flatMap((_range, window) =>
        (found?.[`w${String(window)}`] ?? []).map(
          (g): SumRow => ({ window, key: g._id.k, type: g._id.type, class: g._id.class, who: g._id.who, amount: g.amount, firstAt: g.firstAt.getTime(), lastAt: g.lastAt.getTime() }),
        ),
      );
    });
  }

  /**
   * The mirror of one ledger with everything committed by now. It reads outside a transaction, majority only: what is in the
   * mirror stays there, so it must never be something that could still be taken back.
   */
  private caughtUp(ledgerId: number): Promise<Mirror> {
    return this.database.read(async (db) => {
      if (this.mirrors.current?.ledger !== ledgerId) this.mirrors.current = { ledger: ledgerId, entries: [], cycles: [], lastEntry: 0, lastCycle: 0 };
      const mirror = this.mirrors.current;
      const o = { sort: { _id: 1 }, readConcern: { level: "majority" } } as const;
      const entries = await db.collection<EntryDoc>(ENTRIES).find({ ledgerId, _id: { $gt: mirror.lastEntry }, class: "work" }, { ...o, projection: ROUTE_FIELDS }).toArray();
      const added = await inTurns(mapped(entries, routeEntryOf));
      // Another read may have caught up meanwhile: only what is still new goes in.
      for (const e of added) {
        if (e.id <= mirror.lastEntry) continue;
        mirror.entries.push(e);
        mirror.lastEntry = e.id;
      }
      const cycles = await db.collection<CycleDoc>(CYCLES).find({ ledgerId, _id: { $gt: mirror.lastCycle } }, o).toArray();
      for (const c of cycles) {
        if (c._id <= mirror.lastCycle) continue;
        mirror.cycles.push(routeCycleOf(c));
        mirror.lastCycle = c._id;
      }
      return mirror;
    });
  }

  /** The cycle labels with a work entry received in the range, or finished in it. */
  private static cyclesOfRange({ entries, cycles }: Mirror, range: TimeRange): Set<string> {
    const found = new Set<string>();
    for (const e of entries) if (e.cycle !== null && within(range, e.receivedAt)) found.add(e.cycle);
    for (const c of cycles) if (within(range, c.finishedAt)) found.add(c.cycle);
    return found;
  }

  async routeEntries(ledgerId: bigint, range: TimeRange | null): Promise<RouteEntry[]> {
    const mirror = await this.caughtUp(Number(ledgerId));
    if (range === null) return mirror.entries.slice();
    // The entries of those cycles, and the entries in the range that have none.
    const cycles = MongoLedgerStore.cyclesOfRange(mirror, range);
    return mirror.entries.filter((e) => (e.cycle === null ? within(range, e.receivedAt) : cycles.has(e.cycle)));
  }

  async routeCycles(ledgerId: bigint, range: TimeRange | null): Promise<RouteCycle[]> {
    const mirror = await this.caughtUp(Number(ledgerId));
    if (range === null) return mirror.cycles.slice();
    const cycles = MongoLedgerStore.cyclesOfRange(mirror, range);
    return mirror.cycles.filter((c) => cycles.has(c.cycle));
  }

  addCycle(ledgerId: bigint, c: RouteCycle): Promise<void> {
    const add = async (db: Db, o: InSession): Promise<void> => {
      const cycles = db.collection<CycleDoc>(CYCLES);
      const key = { ledgerId: Number(ledgerId), cycle: text(c.cycle, 64, "cycle") };
      const doc = {
        kind: text(c.kind, 64, "kind"),
        from: name(c.from, "route_from"),
        to: name(c.to, "route_to"),
        good: name(c.good, "route_good"),
        startedAt: date(c.startedAt),
        finishedAt: date(c.finishedAt),
      };
      // The first report of a cycle stays.
      if ((await cycles.findOne(key, { projection: { _id: 1 }, ...o })) !== null) return;
      await cycles.insertOne({ _id: await this.nextId(db, o, "ledgerCycle"), ...key, ...doc }, o);
    };
    // Its number and its row together, or a number could show up after a higher one.
    return this.bound === undefined ? this.database.transaction("write", (db, session) => add(db, { session })) : add(this.bound.db, { session: this.bound.session });
  }

  paymentShips(ledgerId: bigint, range: TimeRange): Promise<PaymentShip[]> {
    const id = Number(ledgerId);
    return this.reading(async (db, o) => {
      const entries = db.collection<EntryDoc>(ENTRIES);
      const payments = await entries
        .find({ ledgerId: id, receivedAt: receivedIn(range), type: { $in: ["contract_accept", "contract_fulfil"] }, shipSymbol: null, labelCycle: { $ne: null } }, o)
        .toArray();
      if (payments.length === 0) return [];
      const ships = await entries
        .aggregate<{ _id: { cycle: string; ship: string } }>(
          [{ $match: { ledgerId: id, labelCycle: { $in: payments.map((p) => p.labelCycle) }, shipSymbol: { $ne: null } } }, { $group: { _id: { cycle: "$labelCycle", ship: "$shipSymbol" } } }],
          o,
        )
        .toArray();
      return payments.flatMap((p) => ships.filter((s) => s._id.cycle === p.labelCycle).map((s) => ({ id: p._id, type: p.type, amount: p.amount, shipSymbol: s._id.ship })));
    });
  }

  firstLabelledAt(): Promise<number | null> {
    return this.reading(async (db, o) => {
      const found = await db.collection<EntryDoc>(ENTRIES).findOne({ labelKind: { $ne: null } }, { sort: { _id: 1 }, ...o });
      return found === null ? null : found.receivedAt.getTime();
    });
  }

  private findLedgers(filter: Filter<LedgerDoc>): Promise<LedgerRow[]> {
    return this.reading(async (db, o) => (await db.collection<LedgerDoc>(LEDGERS).find(filter, { sort: { _id: 1 }, collation: COLLATION, ...o }).toArray()).map(ledgerOf));
  }

  ledgers(): Promise<LedgerRow[]> {
    return this.findLedgers({});
  }

  ledgersOf(agentSymbol: string, headquarters: string): Promise<LedgerRow[]> {
    return this.findLedgers({ agentSymbol, headquarters });
  }

  open(ledger: NewLedger): Promise<LedgerRow> {
    return this.writing(async (db, o) => {
      const opening = integer(ledger.openingCredits, 64, "opening_credits");
      const doc: LedgerDoc = {
        _id: await this.nextId(db, o, "ledger"),
        agentSymbol: text(ledger.agentSymbol, 64, "agent_symbol"),
        headquarters: text(ledger.headquarters, 64, "headquarters"),
        resetDate: null,
        countsSince: date(ledger.countsSince),
        openingCredits: opening,
        accountedCredits: opening,
        openerGameTime: dateOrNull(ledger.openerGameTime),
        checkedSentAt: null,
        checkedReceivedAt: null,
        checkedCredits: null,
        endedAt: null,
      };
      await db.collection<LedgerDoc>(LEDGERS).insertOne({ ...doc }, o);
      return ledgerOf(doc);
    });
  }

  private findEntries(filter: Filter<EntryDoc>): Promise<EntryRow[]> {
    return this.reading(async (db, o) => (await db.collection<EntryDoc>(ENTRIES).find(filter, { sort: { _id: 1 }, ...o }).toArray()).map(entryOf));
  }

  entries(ledgerId: bigint): Promise<EntryRow[]> {
    return this.findEntries({ ledgerId: Number(ledgerId) });
  }

  entriesFrom(ledgerId: bigint, from: number): Promise<EntryRow[]> {
    return this.findEntries({ ledgerId: Number(ledgerId), receivedAt: { $gte: date(from) } });
  }

  leftBalance(ledgerId: bigint, credits: bigint, from: number, occurredFrom: number | null): Promise<boolean> {
    return this.reading(async (db, o) => {
      const filter: Filter<EntryDoc> = {
        ledgerId: Number(ledgerId),
        receivedAt: { $gte: date(from) },
        creditsAfter: credits,
        type: { $ne: "difference" },
        ...(occurredFrom === null ? {} : { occurredAt: { $gte: date(occurredFrom) } }),
      };
      return (await db.collection<EntryDoc>(ENTRIES).findOne(filter, { projection: { _id: 1 }, ...o })) !== null;
    });
  }

  has(ledgerId: bigint, movementKey: string): Promise<boolean> {
    return this.reading(async (db, o) => (await db.collection<EntryDoc>(ENTRIES).findOne({ ledgerId: Number(ledgerId), movementKey }, { projection: { _id: 1 }, ...o })) !== null);
  }

  add(entry: EntryRow, accountedCredits: bigint): Promise<void> {
    return this.writing(async (db, o) => {
      const accounted = integer(accountedCredits, 64, "accounted_credits");
      await db.collection<EntryDoc>(ENTRIES).insertOne(entryDoc(await this.nextId(db, o, "ledgerEntry"), entry), o);
      await db.collection<LedgerDoc>(LEDGERS).updateOne({ _id: Number(entry.ledgerId) }, { $set: { accountedCredits: accounted } }, o);
    });
  }

  private change(ledgerId: bigint, to: Partial<LedgerDoc>): Promise<void> {
    return this.writing(async (db, o) => {
      await db.collection<LedgerDoc>(LEDGERS).updateOne({ _id: Number(ledgerId) }, { $set: to }, o);
    });
  }

  setChecked(ledgerId: bigint, read: CheckedRead): Promise<void> {
    return this.change(ledgerId, { checkedSentAt: date(read.sentAt), checkedReceivedAt: date(read.receivedAt), checkedCredits: integer(read.credits, 64, "checked_credits") });
  }

  setResetDate(ledgerId: bigint, resetDate: string): Promise<void> {
    return this.change(ledgerId, { resetDate: text(resetDate, 64, "reset_date") });
  }

  setEndedAt(ledgerId: bigint, at: number): Promise<void> {
    return this.change(ledgerId, { endedAt: date(at) });
  }
}
