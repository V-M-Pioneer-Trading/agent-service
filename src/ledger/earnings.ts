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
 * The reads are public, so one runs at a time: a queue of visitors holds one pool connection, never all of them, and the trades
 * get theirs. Only `MAX_WAITING_READS` wait behind it, so a flood cannot grow the queue until the process is out of memory. A
 * read takes a single connection: inside its transaction only `tx` is used.
 *
 * The routes read (meta#492) is folded in `routes.ts`; callers of one window share the read that is waiting or under way, so
 * the queue holds at most one per window. One who joins counts against the same limit as a read that waits, and its answer is
 * written to text once for all of them, so a flood neither grows without bound nor serialises the same answer over and over.
 * A finished cycle's report (`report`) is no read: it takes no turn in the queue.
 */

import { Mutex } from "../copy/mutex";
import { rfc3339OfMillis as rfc3339 } from "../db/time";
import { CallerGone } from "../gateway/client";
import { stringifyJson } from "../gateway/json";
import { TextAnswer } from "../http/json";
import type { Label } from ".";
import { rangeOf, routesOf, type RoutesWindow } from "./routes";
import type { LedgerRow, LedgerStore, RouteCycle, RouteEntry, SumKey, SumRow, TimeRange } from "./store";

/** The longest window a read takes: one universe, a week. */
export const MAX_HOURS = 168;
/** The most reads that wait behind the one under way; one more is a 503 at once. Bounds the memory and the wait of the queue. */
export const MAX_WAITING_READS = 20;
/** `Retry-After` of that 503: the queue holds little more than a second of the longest reads; at most three of them are route reads. */
const BUSY_RETRY_AFTER_SECONDS = 1;
/** How many hour windows one statement of the fleet read holds: always this many, so there is one statement text. */
export const HOURS_PER_STATEMENT = 24;
const HOUR_MS = 3600 * 1000;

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

/** Whether the caller of a read has left. */
type Gone = () => boolean;
const STAYS: Gone = () => false;

/** What one read sees: the current ledger, and since when labels are in use. */
interface View {
  readonly ledger: LedgerRow | null;
  readonly labelledSince: number | null;
  readonly now: number;
  sums(by: SumKey, windows: readonly (TimeRange | null)[], cycle?: string): Promise<SumRow[]>;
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
  private readonly store: LedgerStore;
  private readonly agent: OwnerSource;
  private readonly clock: () => number;
  private readonly queue = new Mutex();
  /** Reads under way and waiting. */
  private reads = 0;
  /** Entries never change, so the first labelled one is asked for only until there is one. */
  private labelledSince: number | null = null;
  /** The routes read waiting or under way, per window, and whether each of its callers has left. */
  private readonly shared = new Map<RoutesWindow, { readonly result: Promise<Buffer>; readonly callers: Gone[] }>();

  constructor(deps: EarningsDeps) {
    this.store = deps.store;
    this.agent = deps.agent;
    this.clock = deps.clock ?? Date.now;
  }

  /** Counts one more who waits for a read, or refuses it with a 503. */
  private enter(): void {
    if (this.reads > MAX_WAITING_READS) throw new TextAnswer(503, "too many earnings reads are waiting: try again", { "Retry-After": String(BUSY_RETRY_AFTER_SECONDS) });
    this.reads++;
  }

  /** `gone` says whether the caller has left: such a read is dropped when its turn comes, before it asks MySQL anything. */
  private async read<T>(gone: Gone, fn: (view: View) => Promise<T>): Promise<T> {
    this.enter();
    try {
      return await this.queue.run(async () => {
        if (gone()) throw new CallerGone();
        // Before the transaction: a second connection taken inside one can lock the whole pool for good.
        const owner = await this.agent();
        return await this.store.transaction(async (tx) => {
          const own = owner === null ? [] : await tx.ledgersOf(owner.symbol, owner.headquarters);
          const ledger = own.find((l) => l.endedAt === null) ?? null;
          this.labelledSince ??= await tx.firstLabelledAt();
          const { labelledSince } = this;
          const sums: View["sums"] = async (by, windows, cycle) => (ledger === null ? [] : await tx.sums({ ledgerId: ledger.id, by, windows, labelledSince, cycle }));
          const routeData: View["routeData"] = async (range) =>
            ledger === null ? { entries: [], cycles: [] } : { entries: await tx.routeEntries(ledger.id, range), cycles: await tx.routeCycles(ledger.id, range) };
          return await fn({ ledger, labelledSince, now: this.clock(), sums, routeData });
        });
      });
    } finally {
      this.reads--;
    }
  }

  fleet(hours: number, gone: Gone = STAYS): Promise<FleetEarnings> {
    return this.read(gone, async (view) => {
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
    return this.read(gone, async (view) => {
      const { range, ...window } = windowOf(view, hours);
      const rows = entries(await view.sums("ship", [range]));
      return {
        ...window,
        ships: byKey(rows).map(([shipSymbol, of]) => ({ shipSymbol, money: split(of) })),
        noShip: money(rows.filter((r) => r.key === null), window.covered, split),
      };
    });
  }

  kinds(hours: number, gone: Gone = STAYS): Promise<KindsEarnings> {
    return this.read(gone, async (view) => {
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

  /** The answer as the JSON text to send, the same bytes for every caller who shares the read. */
  async routes(window: RoutesWindow, gone: Gone = STAYS): Promise<Buffer> {
    const running = this.shared.get(window);
    if (running !== undefined) {
      this.enter();
      running.callers.push(gone);
      try {
        return await running.result;
      } finally {
        this.reads--;
      }
    }
    const callers = [gone];
    const result = this.read(
      () => callers.every((left) => left()),
      async (view) => {
        const data = await view.routeData(rangeOf(window, view.now));
        const answer = routesOf({ window, now: view.now, countsSince: view.ledger?.countsSince ?? null, labelledSince: view.labelledSince, ...data });
        return Buffer.from(`${stringifyJson(answer)}\n`);
      },
    ).finally(() => this.shared.delete(window));
    this.shared.set(window, { result, callers });
    return result;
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
    return this.read(gone, async (view) => {
      const rows = entries(await view.sums("contract", [null]));
      return { ...since(view), contracts: byKey(rows).map(([id, of]) => contractOf(id, of)) };
    });
  }

  cycle(cycle: string, gone: Gone = STAYS): Promise<CycleEarnings> {
    return this.read(gone, async (view) => {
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
