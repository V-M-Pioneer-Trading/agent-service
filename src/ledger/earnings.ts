/**
 * @file Earnings read from the ledger (meta#475), stored data only: no call to the game, nothing written.
 *
 * Only the current ledger is read: the one of the stored agent (symbol and headquarters) that has not ended. Older ones are
 * never read. A window is `covered` when that ledger was counting from its start. An answer's money is null when it has no entry
 * and is not covered, so that "nothing was counted" never reads as 0.
 *
 * Earnings are the `work` entries. `investment` stands beside them. `difference` entries are summed, only in the fleet, as
 * `unexplained`. A work entry is by its label, else `byHand` from the first labelled entry on, else `unattributed`.
 *
 * The reads are public, so they go through a queue (`http/readQueue.ts`): one runs at a time and only so many wait (a
 * service's own `GET /earnings` queues apart, `apart`). A read
 * takes a single connection: inside its transaction only `tx` is used.
 *
 * The routes read (meta#492) is folded in `routes.ts`. It folds the whole ledger of the week, on the event loop that the ship
 * actions use, so it is folded in steps and there is one answer per window (meta#524): callers share the read that is waiting or under way, and its text
 * is served again for `ROUTES_KEPT_MS`. So the queue holds at most one per window, and three answers are all that is kept. One
 * who joins counts against the same limit as a read that waits. An answer is for one agent and one current ledger, which
 * every caller looks up (once for all who ask at the same moment): after a reset the old one is not served.
 * A store that has a `version` (every write raises it) gets this for every read here, for `KEPT_MS`, and no look-up of the
 * ledger: what changes a ledger is a write (`http/sharedReads.ts`, meta#574).
 * A finished cycle's report (`report`) is no read: it takes no turn in the queue.
 */

import { rfc3339OfMillis as rfc3339 } from "../db/time";
import { jsonPieces } from "../gateway/json";
import { ReadQueue, STAYS, type Gone } from "../http/readQueue";
import type { Label } from ".";
import { KEPT_MS, SharedReads } from "../http/sharedReads";
import { rangeOf, routesInSteps, type RoutesWindow } from "./routes";
import { inTurns, joined } from "./steps";
import type { LedgerRow, LedgerStore, PaymentShip, RouteCycle, RouteEntry, SumKey, SumRow, TimeRange } from "./store";

/** The longest window a read takes: one universe, a week. */
export const MAX_HOURS = 168;
export { MAX_WAITING_READS } from "../http/readQueue";
/** How many hour windows one statement of the fleet read holds: always this many, so there is one statement text. */
export const HOURS_PER_STATEMENT = 24;
const HOUR_MS = 3600 * 1000;
/** How long a routes answer is served again after it was worked out; its `end` says when that was. */
export const ROUTES_KEPT_MS = 5000;

export interface Earned {
  readonly income: bigint;
  /** 0 or less. */
  readonly costs: bigint;
  readonly net: bigint;
  readonly investment: bigint;
}

export interface Split extends Earned {
  readonly byHandNet: bigint;
  readonly unattributedNet: bigint;
}

export interface FleetMoney extends Split {
  readonly unexplained: bigint;
}

export interface Bucket {
  readonly start: string;
  readonly end: string;
  readonly covered: boolean;
  readonly money: FleetMoney | null;
}

interface Since {
  readonly countsSince: string | null;
  readonly labelledSince: string | null;
}

interface Window extends Since {
  readonly start: string;
  readonly end: string;
  readonly covered: boolean;
}

export interface FleetEarnings extends Since {
  readonly total: Bucket;
  /** Newest first. */
  readonly buckets: Bucket[];
}

export interface ShipsEarnings extends Window {
  readonly ships: { readonly shipSymbol: string; readonly money: Split }[];
  readonly noShip: Split | null;
}

export interface KindsEarnings extends Window {
  readonly kinds: { readonly kind: string; readonly money: Earned }[];
  readonly byHand: Earned | null;
  readonly unattributed: Earned | null;
}

export interface ContractEarnings {
  readonly contractId: string;
  readonly accepted: bigint | null;
  readonly fulfilled: bigint | null;
  readonly sales: bigint;
  readonly spent: bigint | null;
  readonly net: bigint | null;
}

export interface ContractsEarnings extends Since {
  readonly contracts: ContractEarnings[];
}

export interface CycleEarnings {
  readonly countsSince: string | null;
  readonly cycle: string;
  readonly money: Earned | null;
  readonly firstEntryAt: string | null;
  readonly lastEntryAt: string | null;
}

/** Whose money the ledger is: the stored agent; null while there is none. */
export type OwnerSource = () => Promise<{ readonly symbol: string; readonly headquarters: string } | null>;

export interface EarningsDeps {
  readonly store: LedgerStore;
  readonly agent: OwnerSource;
  readonly clock?: () => number;
}

/** What one read sees: the current ledger, and since when labels are in use. */
interface View {
  readonly ledger: LedgerRow | null;
  readonly labelledSince: number | null;
  readonly now: number;
  sums(by: SumKey, windows: readonly (TimeRange | null)[], cycle?: string): Promise<SumRow[]>;
  paymentShips(range: TimeRange): Promise<PaymentShip[]>;
  routeData(range: TimeRange | null): Promise<{ entries: RouteEntry[]; cycles: RouteCycle[] }>;
}

const orNull = (ms: number | null | undefined): string | null => (ms === null || ms === undefined ? null : rfc3339(ms));
const total = (rows: readonly SumRow[]): bigint => rows.reduce((sum, r) => sum + r.amount, 0n);
/** Every row but the differences: those are no ship's, kind's, contract's or cycle's. */
const entries = (rows: readonly SumRow[]): SumRow[] => rows.filter((r) => r.class !== "difference");

function earned(rows: readonly SumRow[]): Earned {
  const work = rows.filter((r) => r.class === "work");
  return {
    income: total(work.filter((r) => r.amount > 0n)),
    costs: total(work.filter((r) => r.amount < 0n)),
    net: total(work),
    investment: total(rows.filter((r) => r.class === "investment")),
  };
}

function split(rows: readonly SumRow[]): Split {
  const work = rows.filter((r) => r.class === "work");
  return { ...earned(rows), byHandNet: total(work.filter((r) => r.who === "byHand")), unattributedNet: total(work.filter((r) => r.who === "unattributed")) };
}

/** The money of an answer's member: null when it has no entry and nothing says there was none. */
const money = <T>(rows: readonly SumRow[], covered: boolean, of: (r: readonly SumRow[]) => T): T | null => (rows.length === 0 && !covered ? null : of(rows));

/** The rows by key, keys in code unit order; rows without one are left out. */
function byKey(rows: readonly SumRow[]): [string, SumRow[]][] {
  const groups = new Map<string, SumRow[]>();
  for (const r of rows) {
    if (r.key === null) continue;
    const group = groups.get(r.key);
    if (group === undefined) groups.set(r.key, [r]);
    else group.push(r);
  }
  return [...groups].sort(([a], [b]) => (a < b ? -1 : 1));
}

const covers = (ledger: LedgerRow | null, start: number): boolean => ledger !== null && start >= ledger.countsSince;
const since = (view: View): Since => ({ countsSince: orNull(view.ledger?.countsSince), labelledSince: orNull(view.labelledSince) });

function windowOf(view: View, hours: number): Window & { range: TimeRange } {
  const range = { from: view.now - hours * HOUR_MS, to: view.now };
  return { ...since(view), start: rfc3339(range.from), end: rfc3339(range.to), covered: covers(view.ledger, range.from), range };
}

/**
 * The per-ship sums with each contract payment moved to the ship of its cycle label (meta#503): only where the ledger has
 * entries of exactly one ship under that label, else it stays with no ship. The amounts move, so ships and no ship still add
 * up to the fleet.
 */
function placed(rows: readonly SumRow[], pairs: readonly PaymentShip[]): SumRow[] {
  const payments = new Map<number, PaymentShip[]>();
  for (const pair of pairs) payments.set(pair.id, [...(payments.get(pair.id) ?? []), pair]);
  const out = [...rows];
  for (const [payment, ...others] of payments.values()) {
    if (payment === undefined || others.length > 0) continue;
    const i = out.findIndex((r) => r.key === null && r.type === payment.type && r.who === "labelled");
    const from = out[i];
    if (from === undefined) continue;
    out[i] = { ...from, amount: from.amount - payment.amount };
    out.push({ ...from, key: payment.shipSymbol, amount: payment.amount });
  }
  // A sum all of whose payments moved is no entry of "no ship" any more.
  return out.filter((r) => r.amount !== 0n);
}

/**
 * Whether what a contract cost is known: its accept is in the ledger and labelled, and so is its fulfil, if there is one. A
 * contract worked by hand has hand purchases, which are tied to no contract.
 */
function spendingKnown(accept: readonly SumRow[], fulfil: readonly SumRow[]): boolean {
  return accept.length > 0 && [...accept, ...fulfil].every((r) => r.who === "labelled");
}

function contractOf(contractId: string, rows: readonly SumRow[]): ContractEarnings {
  const ofTypes = (...types: SumRow["type"][]): SumRow[] => rows.filter((r) => r.class === "work" && types.includes(r.type));
  const accept = ofTypes("contract_accept");
  const fulfil = ofTypes("contract_fulfil");
  const accepted = accept.length === 0 ? null : total(accept);
  const fulfilled = fulfil.length === 0 ? null : total(fulfil);
  const sales = total(ofTypes("sale"));
  const spent = spendingKnown(accept, fulfil) ? total(ofTypes("cargo_purchase", "fuel")) : null;
  // A running contract or a lost answer is no loss: without all three there is no difference to show.
  const net = accepted === null || fulfilled === null || spent === null ? null : accepted + fulfilled + sales + spent;
  return { contractId, accepted, fulfilled, sales, spent, net };
}

export class Earnings {
  private readonly deps: EarningsDeps;
  private readonly store: LedgerStore;
  private readonly agent: OwnerSource;
  private readonly clock: () => number;
  private readonly queue = new ReadQueue("earnings");
  /** Entries never change, so the first labelled one is asked for only until there is one. */
  private labelledSince: number | null = null;
  private readonly shared: SharedReads;
  private asking: ReturnType<OwnerSource> | null = null;
  /** The look-up of `universe` under way. */
  private lookingUp: Promise<string> | null = null;

  constructor(deps: EarningsDeps) {
    this.deps = deps;
    this.store = deps.store;
    this.agent = deps.agent;
    this.clock = deps.clock ?? Date.now;
    this.shared = new SharedReads(this.clock, this.queue);
  }

  /** The same reads of the same store with a queue of their own, for the services' own calls (meta#533). */
  apart(): Earnings {
    return new Earnings(this.deps);
  }

  /** A read whose answer identical ones share, where the store can say when it changed. */
  private async kept<T>(key: string, gone: Gone, fn: (view: View) => Promise<T>): Promise<T> {
    const version = this.store.version?.();
    if (version === undefined) return await this.read(gone, fn);
    return await this.shared.get(key, await this.stamp(version), KEPT_MS, gone, (left) => this.read(left, fn));
  }

  /** The store's version and whose money it is, looked up once for all who ask at the same moment. */
  private async stamp(version: number): Promise<string> {
    this.asking ??= this.agent().finally(() => (this.asking = null));
    const owner = await this.asking;
    return JSON.stringify([version, owner?.symbol, owner?.headquarters]);
  }

  /** `gone` says whether the caller has left: such a read is dropped when its turn comes, before it asks the store anything. */
  private read<T>(gone: Gone, fn: (view: View) => Promise<T>): Promise<T> {
    return this.queue.run(gone, async () => {
      // Before the transaction: a second connection taken inside one can lock the whole pool for good.
      const owner = await this.agent();
      return await this.store.snapshot(async (tx) => {
        const own = owner === null ? [] : await tx.ledgersOf(owner.symbol, owner.headquarters);
        const ledger = own.find((l) => l.endedAt === null) ?? null;
        this.labelledSince ??= await tx.firstLabelledAt();
        const { labelledSince } = this;
        const sums: View["sums"] = async (by, windows, cycle) => (ledger === null ? [] : await tx.sums({ ledgerId: ledger.id, by, windows, labelledSince, cycle }));
        const paymentShips: View["paymentShips"] = async (range) => (ledger === null ? [] : await tx.paymentShips(ledger.id, range));
        const routeData: View["routeData"] = async (range) =>
          ledger === null ? { entries: [], cycles: [] } : { entries: await tx.routeEntries(ledger.id, range), cycles: await tx.routeCycles(ledger.id, range) };
        return await fn({ ledger, labelledSince, now: this.clock(), sums, paymentShips, routeData });
      });
    });
  }

  fleet(hours: number, gone: Gone = STAYS): Promise<FleetEarnings> {
    return this.kept(`fleet ${String(hours)}`, gone, async (view) => {
      const ranges = Array.from({ length: hours }, (_, i) => ({ from: view.now - (i + 1) * HOUR_MS, to: view.now - i * HOUR_MS }));
      const rows: SumRow[] = [];
      for (let first = 0; first < hours; first += HOURS_PER_STATEMENT) {
        const windows = Array.from({ length: HOURS_PER_STATEMENT }, (_, i) => ranges[first + i] ?? { from: 0, to: 0 });
        rows.push(...(await view.sums("none", windows)).map((r) => ({ ...r, window: first + r.window })));
      }
      const bucket = (range: TimeRange, of: readonly SumRow[]): Bucket => {
        const covered = covers(view.ledger, range.from);
        return {
          start: rfc3339(range.from),
          end: rfc3339(range.to),
          covered,
          money: money(of, covered, (r) => ({ ...split(r), unexplained: total(r.filter((x) => x.class === "difference")) })),
        };
      };
      return {
        ...since(view),
        total: bucket({ from: view.now - hours * HOUR_MS, to: view.now }, rows),
        buckets: ranges.map((range, i) => bucket(range, rows.filter((r) => r.window === i))),
      };
    });
  }

  ships(hours: number, gone: Gone = STAYS): Promise<ShipsEarnings> {
    return this.kept(`ships ${String(hours)}`, gone, async (view) => {
      const { range, ...window } = windowOf(view, hours);
      const rows = placed(entries(await view.sums("ship", [range])), await view.paymentShips(range));
      return {
        ...window,
        ships: byKey(rows).map(([shipSymbol, of]) => ({ shipSymbol, money: split(of) })),
        noShip: money(rows.filter((r) => r.key === null), window.covered, split),
      };
    });
  }

  kinds(hours: number, gone: Gone = STAYS): Promise<KindsEarnings> {
    return this.kept(`kinds ${String(hours)}`, gone, async (view) => {
      const { range, ...window } = windowOf(view, hours);
      const rows = entries(await view.sums("kind", [range]));
      return {
        ...window,
        kinds: byKey(rows).map(([kind, of]) => ({ kind, money: earned(of) })),
        byHand: money(rows.filter((r) => r.who === "byHand"), window.covered, earned),
        unattributed: money(rows.filter((r) => r.who === "unattributed"), window.covered, earned),
      };
    });
  }

  /** Whose money a read would see now: the agent and its current ledger. */
  private universe(): Promise<string> {
    this.lookingUp ??= (async () => {
      const owner = await this.agent();
      if (owner === null) return "no agent";
      const current = (await this.store.ledgersOf(owner.symbol, owner.headquarters)).find((l) => l.endedAt === null);
      return JSON.stringify([owner.symbol, owner.headquarters, String(current?.id)]);
    })().finally(() => (this.lookingUp = null));
    return this.lookingUp;
  }

  /** The answer as the JSON text to send, the same bytes for every caller it serves. */
  async routes(window: RoutesWindow, gone: Gone = STAYS): Promise<Buffer> {
    const version = this.store.version?.();
    const stamp = version === undefined ? await this.universe() : await this.stamp(version);
    return await this.shared.get(`routes ${window}`, stamp, version === undefined ? ROUTES_KEPT_MS : KEPT_MS, gone, (left) =>
      this.read(left, async (view) => {
        const data = await view.routeData(rangeOf(window, view.now));
        const answer = await routesInSteps({ window, now: view.now, countsSince: view.ledger?.countsSince ?? null, labelledSince: view.labelledSince, ...data });
        return Buffer.from(`${await inTurns(joined(jsonPieces(answer)))}\n`);
      }),
    );
  }

  /**
   * Stores a finished cycle in the current ledger, its finish now, its first report kept. Nothing is stored without a ledger,
   * or for a cycle that began before the ledger counted: it may be of the universe before.
   */
  async report({ kind, cycle, from, to, good }: Label, startedAt: number): Promise<void> {
    const finishedAt = this.clock();
    const owner = await this.agent();
    if (owner === null) return;
    const ledger = (await this.store.ledgersOf(owner.symbol, owner.headquarters)).find((l) => l.endedAt === null);
    if (ledger === undefined || startedAt < ledger.countsSince) return;
    await this.store.addCycle(ledger.id, { cycle, kind, from, to, good, startedAt: Math.min(startedAt, finishedAt), finishedAt });
  }

  contracts(gone: Gone = STAYS): Promise<ContractsEarnings> {
    return this.kept("contracts", gone, async (view) => {
      const rows = entries(await view.sums("contract", [null]));
      return { ...since(view), contracts: byKey(rows).map(([id, of]) => contractOf(id, of)) };
    });
  }

  cycle(cycle: string, gone: Gone = STAYS): Promise<CycleEarnings> {
    return this.kept(`cycle ${cycle}`, gone, async (view) => {
      // No stored label starts or ends with a space, and MySQL's comparison would ignore a trailing one.
      const rows = cycle !== cycle.trim() ? [] : entries(await view.sums("none", [null], cycle));
      return {
        countsSince: orNull(view.ledger?.countsSince),
        cycle,
        money: rows.length === 0 ? null : earned(rows),
        firstEntryAt: rows.length === 0 ? null : rfc3339(Math.min(...rows.map((r) => r.firstAt))),
        lastEntryAt: rows.length === 0 ? null : rfc3339(Math.max(...rows.map((r) => r.lastAt))),
      };
    });
  }
}
