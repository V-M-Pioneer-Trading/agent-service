/**
 * @file The ledger's rows (meta#474): the one place that knows the `ledger` and `ledger_entry` tables. The rest of `ledger/` takes a
 * `LedgerStore`, which the unit tests replace with `testSupport/memoryLedgerStore.ts` and the integration test runs the same
 * scenarios against on a real MySQL. Entries are only ever added: nothing here changes or deletes one.
 *
 * Times are milliseconds since the epoch in the interface and DATETIME(3) in the tables; money and units are bigint, BIGINT.
 */

import { inTurns, mapped } from "./steps";
import { asText, type Sql, type SqlRow, type SqlValue } from "../db/sql";
import { fromDatetime, toDatetime } from "../db/time";
import type { MovementType } from ".";

/** A movement's type, or the difference a compare with the game found. */
export type EntryType = MovementType | "difference";
export type EntryClass = "work" | "investment" | "difference";

/** One ledger: what one agent of one universe was paid and paid. */
export interface LedgerRow {
  readonly id: bigint;
  readonly agentSymbol: string;
  readonly headquarters: string;
  /** The universe's reset date; null until a reconcile has read it. */
  readonly resetDate: string | null;
  /** The ledger never claims to count from before this. */
  readonly countsSince: number;
  readonly openingCredits: bigint;
  /** The game's time of the movement that opened the ledger; null when it had none. */
  readonly openerGameTime: number | null;
  /** The opening balance plus every entry's amount. */
  readonly accountedCredits: bigint;
  /** The last read of the game the ledger was compared with. */
  readonly checkedSentAt: number | null;
  readonly checkedReceivedAt: number | null;
  readonly checkedCredits: bigint | null;
  /** Set once a later universe was seen: no answer received after it belongs here. */
  readonly endedAt: number | null;
}

/** A read of the game's credits: when it was sent and received, and what it said. */
export interface CheckedRead {
  readonly sentAt: number;
  readonly receivedAt: number;
  readonly credits: bigint;
}

export type NewLedger = Pick<LedgerRow, "agentSymbol" | "headquarters" | "countsSince" | "openingCredits" | "openerGameTime">;

export interface EntryRow {
  readonly ledgerId: bigint;
  /** The identity of the movement, so that the same answer counts once. */
  readonly movementKey: string;
  readonly type: EntryType;
  readonly class: EntryClass;
  /** Signed: what the credits changed by. */
  readonly amount: bigint;
  readonly creditsAfter: bigint;
  /** The game's time, else `receivedAt`. */
  readonly occurredAt: number;
  readonly receivedAt: number;
  readonly shipSymbol: string | null;
  readonly waypointSymbol: string | null;
  /** The good, part or ship type. */
  readonly subject: string | null;
  readonly units: bigint | null;
  readonly contractId: string | null;
  readonly labelKind: string | null;
  readonly labelCycle: string | null;
  readonly labelContract: string | null;
  readonly routeFrom: string | null;
  readonly routeTo: string | null;
  readonly routeGood: string | null;
}

/** Entries received from `from` and before `to`. */
export interface TimeRange {
  readonly from: number;
  readonly to: number;
}

/** What `sums` groups by beside type, class and who; `contract` leaves out entries without one. */
export type SumKey = "none" | "ship" | "kind" | "contract";
/** `labelled`: it carries a work label. Else `byHand` when received once labels were in use, `unattributed` before. */
export type Who = "labelled" | "byHand" | "unattributed";

export interface SumQuery {
  readonly ledgerId: bigint;
  readonly by: SumKey;
  /** One group of sums per window, told apart by its index; null is the whole ledger. */
  readonly windows: readonly (TimeRange | null)[];
  /** When the first labelled entry was received; null: there is none. */
  readonly labelledSince: number | null;
  /** Only the entries of this cycle label. */
  readonly cycle?: string | undefined;
}

export interface SumRow {
  readonly window: number;
  readonly key: string | null;
  readonly type: EntryType;
  readonly class: EntryClass;
  readonly who: Who;
  readonly amount: bigint;
  /** When the first and the last of them were received. */
  readonly firstAt: number;
  readonly lastAt: number;
}

/** What the routes read needs of a work entry. */
export interface RouteEntry {
  /** Its place in the order the entries were added. */
  readonly id: number;
  readonly amount: bigint;
  readonly receivedAt: number;
  /** The good of a sale; null for every other entry. */
  readonly sold: string | null;
  readonly kind: string | null;
  readonly cycle: string | null;
  readonly from: string | null;
  readonly to: string | null;
  readonly good: string | null;
}

/** A contract payment with no ship of its own, and one ship with an entry under its cycle label. */
export interface PaymentShip {
  /** The payment entry's place in the order the entries were added. */
  readonly id: number;
  readonly type: EntryType;
  readonly amount: bigint;
  readonly shipSymbol: string;
}

/** A finished work cycle, as it was reported. */
export interface RouteCycle {
  readonly cycle: string;
  readonly kind: string;
  readonly from: string | null;
  readonly to: string | null;
  readonly good: string | null;
  readonly startedAt: number;
  readonly finishedAt: number;
}

export interface LedgerStore {
  /** Rises with every write, so that an answer read before one is not given after it. Absent: nothing is kept. */
  version?(): number;
  /** Whether a failed write is worth making again: the store did not take it. Absent: never. */
  retryable?(err: unknown): boolean;
  /**
   * One ledger's work entries received in `range`, and every work entry of a cycle label that has one received in it or
   * finished in it; null is all of them.
   */
  routeEntries(ledgerId: bigint, range: TimeRange | null): Promise<RouteEntry[]>;
  /** The finished cycles of the cycle labels `routeEntries` of the same range looks at; null is all of them. */
  routeCycles(ledgerId: bigint, range: TimeRange | null): Promise<RouteCycle[]>;
  /** Adds a finished cycle; a cycle label its ledger already has stays as it is. */
  addCycle(ledgerId: bigint, cycle: RouteCycle): Promise<void>;
  /** The sums of one ledger's entries, one row per window, key, type, class and who that has any. */
  sums(query: SumQuery): Promise<SumRow[]>;
  /**
   * The contract payments received in `range`, one row per ship with an entry under the payment's cycle label (whenever
   * received, in the same ledger): none without a label or such a ship, several when several ships share the label.
   */
  paymentShips(ledgerId: bigint, range: TimeRange): Promise<PaymentShip[]>;
  /** When the labelled entry added first, in any ledger, was received; null while there is none. */
  firstLabelledAt(): Promise<number | null>;
  /** Every ledger, oldest first. */
  ledgers(): Promise<LedgerRow[]>;
  /** The ledgers of an agent with these headquarters, oldest first. */
  ledgersOf(agentSymbol: string, headquarters: string): Promise<LedgerRow[]>;
  open(ledger: NewLedger): Promise<LedgerRow>;
  /** A ledger's entries, in the order they were added. */
  entries(ledgerId: bigint): Promise<EntryRow[]>;
  /** Those received at `from` or later. */
  entriesFrom(ledgerId: bigint, from: number): Promise<EntryRow[]>;
  /** Whether a movement received at `from` or later left `credits` and happened at `occurredFrom` or later (null: whenever). */
  leftBalance(ledgerId: bigint, credits: bigint, from: number, occurredFrom: number | null): Promise<boolean>;
  has(ledgerId: bigint, movementKey: string): Promise<boolean>;
  /** Adds the entry and sets its ledger's accounted credits; call it inside `transaction`. */
  add(entry: EntryRow, accountedCredits: bigint): Promise<void>;
  setChecked(ledgerId: bigint, read: CheckedRead): Promise<void>;
  setResetDate(ledgerId: bigint, resetDate: string): Promise<void>;
  setEndedAt(ledgerId: bigint, at: number): Promise<void>;
  /**
   * `fn` sees one consistent state, committed when it resolves and dropped when it rejects. It may run more than once.
   * `patient`: no caller is waiting, so a slow store gets the time it takes.
   */
  transaction<T>(fn: (tx: LedgerStore) => Promise<T>, patient?: boolean): Promise<T>;
  /** `transaction` for a `fn` that only reads: it stands in no writer's line. */
  snapshot<T>(fn: (tx: LedgerStore) => Promise<T>): Promise<T>;
}

const LEDGER_COLUMNS = "id, agent_symbol, headquarters, reset_date, counts_since, opening_credits, accounted_credits, checked_sent_at, checked_received_at, checked_credits, ended_at, opener_game_time";
const ENTRY_COLUMNS =
  "ledger_id, movement_key, type, class, amount, credits_after, occurred_at, received_at, ship_symbol, waypoint_symbol, subject, units, contract_id, label_kind, label_cycle, label_contract, route_from, route_to, route_good";

const KEY_COLUMNS: Readonly<Record<SumKey, string>> = { none: "NULL", ship: "ship_symbol", kind: "label_kind", contract: "contract_id" };

const ROUTE_COLUMNS = ["id", "amount", "received_at", "type", "label_kind", "label_cycle", "route_from", "route_to", "route_good"];
/**
 * The routes read's select list. It is the longest read (a week is 35,000 rows), so the time comes as milliseconds (the session
 * is UTC) and only a sale's good comes at all: cheaper to send and to read than the column texts.
 */
const routeColumns = (alias: string): string =>
  ROUTE_COLUMNS.map((c) => {
    if (c === "received_at") return `CAST(UNIX_TIMESTAMP(${alias}received_at) * 1000 AS SIGNED)`;
    return c === "type" ? `IF(${alias}type = 'sale', ${alias}subject, NULL)` : `${alias}${c}`;
  }).join(", ");
/** The cycle labels with a work entry received in a range, or finished in it: ledger, from, to, twice over. */
const CYCLES_OF_A_RANGE =
  "WITH cycles AS (SELECT label_cycle AS c FROM ledger_entry WHERE ledger_id = ? AND received_at >= ? AND received_at < ? AND class = 'work' AND label_cycle IS NOT NULL" +
  " UNION SELECT cycle FROM ledger_cycle WHERE ledger_id = ? AND finished_at >= ? AND finished_at < ?)";

const textOrNull = (v: unknown): string | null => (v === null ? null : asText(v));
const big = (v: unknown): bigint => BigInt(asText(v));
const bigOrNull = (v: unknown): bigint | null => (v === null ? null : big(v));
const timeOrNull = (v: unknown): number | null => (v === null ? null : fromDatetime(v));
const sqlBig = (v: bigint | null): SqlValue => (v === null ? null : v.toString());

const ledgerOf = (r: SqlRow): LedgerRow => ({
  id: big(r[0]),
  agentSymbol: asText(r[1]),
  headquarters: asText(r[2]),
  resetDate: textOrNull(r[3]),
  countsSince: fromDatetime(r[4]),
  openingCredits: big(r[5]),
  accountedCredits: big(r[6]),
  checkedSentAt: timeOrNull(r[7]),
  checkedReceivedAt: timeOrNull(r[8]),
  checkedCredits: bigOrNull(r[9]),
  endedAt: timeOrNull(r[10]),
  openerGameTime: timeOrNull(r[11]),
});

const entryOf = (r: SqlRow): EntryRow => ({
  ledgerId: big(r[0]),
  movementKey: asText(r[1]),
  type: asText(r[2]) as EntryType,
  class: asText(r[3]) as EntryClass,
  amount: big(r[4]),
  creditsAfter: big(r[5]),
  occurredAt: fromDatetime(r[6]),
  receivedAt: fromDatetime(r[7]),
  shipSymbol: textOrNull(r[8]),
  waypointSymbol: textOrNull(r[9]),
  subject: textOrNull(r[10]),
  units: bigOrNull(r[11]),
  contractId: textOrNull(r[12]),
  labelKind: textOrNull(r[13]),
  labelCycle: textOrNull(r[14]),
  labelContract: textOrNull(r[15]),
  routeFrom: textOrNull(r[16]),
  routeTo: textOrNull(r[17]),
  routeGood: textOrNull(r[18]),
});

const routeEntryOf = (r: SqlRow): RouteEntry => ({
  id: Number(r[0]),
  amount: big(r[1]),
  receivedAt: Number(r[2]),
  sold: textOrNull(r[3]),
  kind: textOrNull(r[4]),
  cycle: textOrNull(r[5]),
  from: textOrNull(r[6]),
  to: textOrNull(r[7]),
  good: textOrNull(r[8]),
});

const routeCycleOf = (r: SqlRow): RouteCycle => ({
  cycle: asText(r[0]),
  kind: asText(r[1]),
  from: textOrNull(r[2]),
  to: textOrNull(r[3]),
  good: textOrNull(r[4]),
  startedAt: fromDatetime(r[5]),
  finishedAt: fromDatetime(r[6]),
});

export class SqlLedgerStore implements LedgerStore {
  private readonly sql: Sql;

  constructor(sql: Sql) {
    this.sql = sql;
  }

  /** One statement, a branch per window. Its text does not depend on the values, so there are few to prepare. */
  async sums({ ledgerId, by, windows, labelledSince, cycle }: SumQuery): Promise<SumRow[]> {
    const params: SqlValue[] = [];
    const branches = windows.map((range, i) => {
      params.push(labelledSince === null ? null : toDatetime(labelledSince), ledgerId.toString());
      let where = "ledger_id = ?";
      if (range !== null) {
        where += " AND received_at >= ? AND received_at < ?";
        params.push(toDatetime(range.from), toDatetime(range.to));
      }
      if (by === "contract") where += " AND contract_id IS NOT NULL";
      if (cycle !== undefined) {
        where += " AND label_cycle = ?";
        params.push(cycle);
      }
      // `w` and `k`, as `window` and `key` are reserved words. Grouped by alias: a repeated CASE with a parameter is refused.
      return `SELECT ${String(i)} AS w, ${KEY_COLUMNS[by]} AS k, type, class, CASE WHEN label_kind IS NOT NULL THEN 'labelled' WHEN received_at >= ? THEN 'byHand' ELSE 'unattributed' END AS who, SUM(amount), MIN(received_at), MAX(received_at) FROM ledger_entry WHERE ${where} GROUP BY w, k, type, class, who`;
    });
    return (await this.sql.execute(branches.join(" UNION ALL "), params)).map((r) => ({
      window: Number(r[0]),
      key: textOrNull(r[1]),
      type: asText(r[2]) as EntryType,
      class: asText(r[3]) as EntryClass,
      who: asText(r[4]) as Who,
      amount: big(r[5]),
      firstAt: fromDatetime(r[6]),
      lastAt: fromDatetime(r[7]),
    }));
  }

  async routeEntries(ledgerId: bigint, range: TimeRange | null): Promise<RouteEntry[]> {
    const id = ledgerId.toString();
    if (range === null) return await inTurns(mapped(await this.sql.execute(`SELECT ${routeColumns("")} FROM ledger_entry WHERE ledger_id = ? AND class = 'work'`, [id]), routeEntryOf));
    const [from, to] = [toDatetime(range.from), toDatetime(range.to)];
    // The entries of those cycles by their label, then the entries in the range that have none: each once.
    const text =
      `${CYCLES_OF_A_RANGE} SELECT ${routeColumns("e.")} FROM cycles JOIN ledger_entry e ON e.ledger_id = ? AND e.label_cycle = cycles.c WHERE e.class = 'work'` +
      ` UNION ALL SELECT ${routeColumns("")} FROM ledger_entry WHERE ledger_id = ? AND received_at >= ? AND received_at < ? AND class = 'work' AND label_cycle IS NULL`;
    return await inTurns(mapped(await this.sql.execute(text, [id, from, to, id, from, to, id, id, from, to]), routeEntryOf));
  }

  async routeCycles(ledgerId: bigint, range: TimeRange | null): Promise<RouteCycle[]> {
    const id = ledgerId.toString();
    const columns = "cycle, kind, route_from, route_to, route_good, started_at, finished_at";
    if (range === null) return await inTurns(mapped(await this.sql.execute(`SELECT ${columns} FROM ledger_cycle WHERE ledger_id = ?`, [id]), routeCycleOf));
    const [from, to] = [toDatetime(range.from), toDatetime(range.to)];
    const text = `${CYCLES_OF_A_RANGE} SELECT ${columns} FROM cycles JOIN ledger_cycle f ON f.ledger_id = ? AND f.cycle = cycles.c`;
    return await inTurns(mapped(await this.sql.execute(text, [id, from, to, id, from, to, id]), routeCycleOf));
  }

  async addCycle(ledgerId: bigint, c: RouteCycle): Promise<void> {
    await this.sql.execute(
      "INSERT INTO ledger_cycle (ledger_id, cycle, kind, route_from, route_to, route_good, started_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE id = id",
      [ledgerId.toString(), c.cycle, c.kind, c.from, c.to, c.good, toDatetime(c.startedAt), toDatetime(c.finishedAt)],
    );
  }

  async paymentShips(ledgerId: bigint, range: TimeRange): Promise<PaymentShip[]> {
    // A label that is NULL joins nothing.
    const text =
      "SELECT DISTINCT p.id, p.type, p.amount, s.ship_symbol FROM ledger_entry p JOIN ledger_entry s ON s.ledger_id = p.ledger_id AND s.label_cycle = p.label_cycle" +
      " WHERE p.ledger_id = ? AND p.received_at >= ? AND p.received_at < ? AND p.type IN ('contract_accept', 'contract_fulfil') AND p.ship_symbol IS NULL AND s.ship_symbol IS NOT NULL";
    return (await this.sql.execute(text, [ledgerId.toString(), toDatetime(range.from), toDatetime(range.to)])).map((r) => ({
      id: Number(r[0]),
      type: asText(r[1]) as EntryType,
      amount: big(r[2]),
      shipSymbol: asText(r[3]),
    }));
  }

  async firstLabelledAt(): Promise<number | null> {
    const found = await this.sql.execute("SELECT received_at FROM ledger_entry WHERE label_kind IS NOT NULL ORDER BY id ASC LIMIT 1");
    return found[0] === undefined ? null : fromDatetime(found[0][0]);
  }

  async ledgers(): Promise<LedgerRow[]> {
    return (await this.sql.execute(`SELECT ${LEDGER_COLUMNS} FROM ledger ORDER BY id ASC`)).map(ledgerOf);
  }

  async ledgersOf(agentSymbol: string, headquarters: string): Promise<LedgerRow[]> {
    return (await this.sql.execute(`SELECT ${LEDGER_COLUMNS} FROM ledger WHERE agent_symbol = ? AND headquarters = ? ORDER BY id ASC`, [agentSymbol, headquarters])).map(ledgerOf);
  }

  async open(ledger: NewLedger): Promise<LedgerRow> {
    const opening = ledger.openingCredits.toString();
    await this.sql.execute("INSERT INTO ledger (agent_symbol, headquarters, counts_since, opening_credits, accounted_credits, opener_game_time) VALUES (?, ?, ?, ?, ?, ?)", [
      ledger.agentSymbol,
      ledger.headquarters,
      toDatetime(ledger.countsSince),
      opening,
      opening,
      ledger.openerGameTime === null ? null : toDatetime(ledger.openerGameTime),
    ]);
    // Of its agent and headquarters none other is running: that is why this one is opened.
    const found = await this.sql.execute(`SELECT ${LEDGER_COLUMNS} FROM ledger WHERE agent_symbol = ? AND headquarters = ? AND ended_at IS NULL`, [ledger.agentSymbol, ledger.headquarters]);
    if (found[0] === undefined) throw new Error("the ledger just opened is not there");
    return ledgerOf(found[0]);
  }

  async entries(ledgerId: bigint): Promise<EntryRow[]> {
    return (await this.sql.execute(`SELECT ${ENTRY_COLUMNS} FROM ledger_entry WHERE ledger_id = ? ORDER BY id ASC`, [ledgerId.toString()])).map(entryOf);
  }

  async entriesFrom(ledgerId: bigint, from: number): Promise<EntryRow[]> {
    return (await this.sql.execute(`SELECT ${ENTRY_COLUMNS} FROM ledger_entry WHERE ledger_id = ? AND received_at >= ? ORDER BY id ASC`, [ledgerId.toString(), toDatetime(from)])).map(entryOf);
  }

  async leftBalance(ledgerId: bigint, credits: bigint, from: number, occurredFrom: number | null): Promise<boolean> {
    const found = await this.sql.execute(
      `SELECT id FROM ledger_entry WHERE ledger_id = ? AND received_at >= ? AND credits_after = ? AND type <> 'difference'${occurredFrom === null ? "" : " AND occurred_at >= ?"} LIMIT 1`,
      [ledgerId.toString(), toDatetime(from), credits.toString(), ...(occurredFrom === null ? [] : [toDatetime(occurredFrom)])],
    );
    return found.length > 0;
  }

  async has(ledgerId: bigint, movementKey: string): Promise<boolean> {
    const found = await this.sql.execute("SELECT id FROM ledger_entry WHERE ledger_id = ? AND movement_key = ?", [ledgerId.toString(), movementKey]);
    return found.length > 0;
  }

  async add(entry: EntryRow, accountedCredits: bigint): Promise<void> {
    await this.sql.execute(`INSERT INTO ledger_entry (${ENTRY_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
      entry.ledgerId.toString(),
      entry.movementKey,
      entry.type,
      entry.class,
      entry.amount.toString(),
      entry.creditsAfter.toString(),
      toDatetime(entry.occurredAt),
      toDatetime(entry.receivedAt),
      entry.shipSymbol,
      entry.waypointSymbol,
      entry.subject,
      sqlBig(entry.units),
      entry.contractId,
      entry.labelKind,
      entry.labelCycle,
      entry.labelContract,
      entry.routeFrom,
      entry.routeTo,
      entry.routeGood,
    ]);
    await this.sql.execute("UPDATE ledger SET accounted_credits = ? WHERE id = ?", [accountedCredits.toString(), entry.ledgerId.toString()]);
  }

  async setChecked(ledgerId: bigint, read: CheckedRead): Promise<void> {
    await this.sql.execute("UPDATE ledger SET checked_sent_at = ?, checked_received_at = ?, checked_credits = ? WHERE id = ?", [
      toDatetime(read.sentAt),
      toDatetime(read.receivedAt),
      read.credits.toString(),
      ledgerId.toString(),
    ]);
  }

  async setResetDate(ledgerId: bigint, resetDate: string): Promise<void> {
    await this.sql.execute("UPDATE ledger SET reset_date = ? WHERE id = ?", [resetDate, ledgerId.toString()]);
  }

  async setEndedAt(ledgerId: bigint, at: number): Promise<void> {
    await this.sql.execute("UPDATE ledger SET ended_at = ? WHERE id = ?", [toDatetime(at), ledgerId.toString()]);
  }

  transaction<T>(fn: (tx: LedgerStore) => Promise<T>): Promise<T> {
    return this.sql.transaction((tx) => fn(new SqlLedgerStore(tx)));
  }

  snapshot<T>(fn: (tx: LedgerStore) => Promise<T>): Promise<T> {
    return this.transaction(fn);
  }
}
