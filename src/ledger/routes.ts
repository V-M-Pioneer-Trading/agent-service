/**
 * @file Earnings per route (meta#492): a pure fold of the ledger's work entries and finished cycles. Nothing here reads.
 *
 * A route is kind, from, to and good, exactly as they were named. A cycle is never split: all its entries go to one route,
 * decided in `routeOfCycle` from all of them, also those outside the window. One pass over one list gives the total and the
 * rows, so the rows add up to it.
 */

import { rfc3339OfMillis as rfc3339 } from "../db/time";
import { atOnce, inTurns, STEP_ITEMS, type Steps } from "./steps";
import type { RouteCycle, RouteEntry } from "./store";

export type RoutesWindow = "1h" | "6h" | "reset";

const HOUR_MS = 3600 * 1000;
/** A fixed window's length and the length of its steps; `reset` begins with the ledger. */
const SPANS: Readonly<Record<RoutesWindow, { readonly ms: number | null; readonly step: number }>> = {
  "1h": { ms: HOUR_MS, step: 5 * 60_000 },
  "6h": { ms: 6 * HOUR_MS, step: 30 * 60_000 },
  reset: { ms: null, step: HOUR_MS },
};

export const isRoutesWindow = (text: string): text is RoutesWindow => Object.prototype.hasOwnProperty.call(SPANS, text);

/** What a window's read takes from the store: received, or finished, in it; null is the whole ledger. */
export function rangeOf(window: RoutesWindow, now: number): { from: number; to: number } | null {
  const { ms } = SPANS[window];
  return ms === null ? null : { from: now - ms, to: now };
}

export interface RouteStep {
  readonly start: string;
  readonly end: string;
  readonly covered: boolean;
}

export interface Flow {
  readonly income: bigint;
  /** 0 or less. */
  readonly costs: bigint;
  readonly net: bigint;
  readonly netPerHour: bigint | null;
  readonly stepNet: (bigint | null)[];
  readonly stepNetPerHour: (bigint | null)[];
}

export type RowType = "route" | "not-named" | "by-hand" | "unattributed";

export interface RouteRow {
  readonly row: RowType;
  readonly kind: string | null;
  readonly from: string | null;
  readonly to: string | null;
  readonly good: string | null;
  readonly sold: string[];
  readonly money: Flow | null;
  readonly cycles: number | null;
  readonly averageSeconds: number | null;
}

export interface RoutesEarnings {
  readonly countsSince: string | null;
  readonly labelledSince: string | null;
  readonly start: string | null;
  readonly end: string;
  readonly covered: boolean;
  /** Newest first. */
  readonly steps: RouteStep[];
  readonly total: Flow | null;
  readonly rows: RouteRow[];
}

export interface RoutesInput {
  readonly window: RoutesWindow;
  readonly now: number;
  /** null: there is no ledger. */
  readonly countsSince: number | null;
  readonly labelledSince: number | null;
  /** The work entries of the window, and every work entry of a cycle that has one in it or finished in it; in any order. */
  readonly entries: readonly RouteEntry[];
  /** The finished cycles of those cycle labels. */
  readonly cycles: readonly RouteCycle[];
}

interface Route {
  readonly kind: string;
  readonly from: string | null;
  readonly to: string | null;
  readonly good: string | null;
}

/** What one cycle's entries and report say its route may be. */
interface Candidate extends Route {
  income: bigint;
  /** The id of the entry that named it last; the report counts as last. */
  named: number;
}

/** A step before it is printed. */
interface Step {
  readonly start: number;
  readonly end: number;
  readonly covered: boolean;
  /** How much of it the ledger counted. */
  readonly counted: number;
}

interface Sums {
  income: bigint;
  costs: bigint;
  entries: number;
  readonly steps: (bigint | null)[];
}

interface Group {
  readonly row: RowType;
  readonly route: Route | null;
  readonly kind: string | null;
  readonly sums: Sums;
  readonly sold: Set<string>;
  cycles: number;
  durationMs: number;
}

const keyOf = (r: Route): string => JSON.stringify([r.kind, r.from, r.to, r.good]);

/**
 * The route of one cycle: one that names where it goes before one that does not, then the one that took in most over all of
 * the cycle's entries, then the one named last. It never looks at the kind.
 */
export function routeOfCycle(entries: readonly RouteEntry[], report: RouteCycle | undefined): Route | null {
  const candidates = new Map<string, Candidate>();
  const name = (route: Route, income: bigint, at: number): void => {
    if (route.from === null && route.to === null && route.good === null) return;
    const key = keyOf(route);
    const found = candidates.get(key);
    if (found === undefined) candidates.set(key, { kind: route.kind, from: route.from, to: route.to, good: route.good, income, named: at });
    else {
      found.income += income;
      found.named = Math.max(found.named, at);
    }
  };
  for (const e of entries) name({ kind: e.kind ?? "", from: e.from, to: e.to, good: e.good }, e.amount > 0n ? e.amount : 0n, e.id);
  if (report !== undefined) name(report, 0n, Number.POSITIVE_INFINITY);
  const better = (a: Candidate, b: Candidate): boolean => {
    if ((a.to === null) !== (b.to === null)) return b.to === null;
    return a.income === b.income ? a.named > b.named : a.income > b.income;
  };
  return [...candidates.values()].reduce<Candidate | null>((best, c) => (best === null || better(c, best) ? c : best), null);
}

/** Net per hour of the counted time, rounded once to the nearest credit, halves away from zero; null without counted time. */
function perHour(net: bigint, ms: number): bigint | null {
  if (ms <= 0) return null;
  const [twice, divisor] = [2n * (net < 0n ? -net : net) * BigInt(HOUR_MS), 2n * BigInt(ms)];
  const rounded = (twice + BigInt(ms)) / divisor;
  return net < 0n ? -rounded : rounded;
}

/** The steps of a window, newest first, ending now. Since the reset the oldest one is shorter. */
function stepsOf(window: RoutesWindow, now: number, countsSince: number | null): Step[] {
  const { ms, step } = SPANS[window];
  const start = ms === null ? countsSince : now - ms;
  if (start === null) return [];
  const count = Math.max(1, Math.ceil((now - start) / step));
  return Array.from({ length: count }, (_, i) => {
    const end = now - i * step;
    const from = ms === null && i === count - 1 ? start : end - step;
    const covered = countsSince !== null && from >= countsSince;
    return { start: from, end, covered, counted: countsSince === null ? 0 : end - Math.max(from, countsSince) };
  });
}

const emptySums = (steps: number): Sums => ({ income: 0n, costs: 0n, entries: 0, steps: Array<bigint | null>(steps).fill(null) });

function add(sums: Sums, amount: bigint, step: number): void {
  if (amount > 0n) sums.income += amount;
  else sums.costs += amount;
  sums.entries++;
  sums.steps[step] = (sums.steps[step] ?? 0n) + amount;
}

const ORDER: Readonly<Record<RowType, number>> = { route: 0, "not-named": 1, "by-hand": 2, unattributed: 3 };

/** Code unit order, null first. */
function compare(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null || b === null) return a === null ? -1 : 1;
  return a < b ? -1 : 1;
}

export const routesOf = (input: RoutesInput): RoutesEarnings => atOnce(fold(input));

/** The same answer, one step per turn of the event loop: a week's ledger is folded while ship actions run (meta#524). */
export const routesInSteps = (input: RoutesInput): Promise<RoutesEarnings> => inTurns(fold(input));

function* fold({ window, now, countsSince, labelledSince, entries, cycles }: RoutesInput): Steps<RoutesEarnings> {
  let seen = 0;
  const range = rangeOf(window, now);
  const start = range === null ? countsSince : range.from;
  const covered = countsSince !== null && start !== null && start >= countsSince;
  const steps = stepsOf(window, now, countsSince);
  const counted = countsSince === null || start === null ? 0 : now - Math.max(start, countsSince);
  const inWindow = (t: number): boolean => range === null || (t >= range.from && t < range.to);
  // The newest step holds what is after it, the oldest what is before it.
  const stepOf = (t: number): number => Math.min(steps.length - 1, Math.max(0, Math.ceil((now - t) / SPANS[window].step) - 1));

  const byCycle = new Map<string, RouteEntry[]>();
  for (const e of entries) {
    if (++seen % STEP_ITEMS === 0) yield;
    if (e.cycle === null) continue;
    const found = byCycle.get(e.cycle);
    if (found === undefined) byCycle.set(e.cycle, [e]);
    else found.push(e);
  }
  const reports = new Map(cycles.map((c) => [c.cycle, c]));
  const routes = new Map<string, Route | null>();
  const routeFor = (cycle: string): Route | null => {
    let route = routes.get(cycle);
    if (route === undefined) {
      route = routeOfCycle(byCycle.get(cycle) ?? [], reports.get(cycle));
      routes.set(cycle, route);
    }
    return route;
  };

  const groups = new Map<string, Group>();
  const group = (row: RowType, route: Route | null, kind: string | null): Group => {
    const key = JSON.stringify([row, kind, route?.from ?? null, route?.to ?? null, route?.good ?? null]);
    let found = groups.get(key);
    if (found === undefined) {
      found = { row, route, kind, sums: emptySums(steps.length), sold: new Set(), cycles: 0, durationMs: 0 };
      groups.set(key, found);
    }
    return found;
  };
  const groupOf = (e: RouteEntry): Group => {
    if (e.cycle === null) return group(labelledSince !== null && e.receivedAt >= labelledSince ? "by-hand" : "unattributed", null, null);
    const route = routeFor(e.cycle);
    return route === null ? group("not-named", null, e.kind) : group("route", route, route.kind);
  };

  const total = emptySums(steps.length);
  for (const e of entries) {
    if (++seen % STEP_ITEMS === 0) yield;
    if (!inWindow(e.receivedAt)) continue;
    const own = groupOf(e);
    const step = stepOf(e.receivedAt);
    add(own.sums, e.amount, step);
    add(total, e.amount, step);
    if (e.sold !== null) own.sold.add(e.sold);
  }
  for (const c of cycles) {
    if (++seen % STEP_ITEMS === 0) yield;
    if (!inWindow(c.finishedAt)) continue;
    const route = routeFor(c.cycle);
    if (route === null) continue;
    const own = group("route", route, route.kind);
    own.cycles++;
    own.durationMs += c.finishedAt - c.startedAt;
  }

  /** null when it has no entry and nothing says there was none. */
  const flow = (sums: Sums): Flow | null => {
    if (sums.entries === 0 && !covered) return null;
    const net = sums.income + sums.costs;
    const stepNet = steps.map((s, i) => sums.steps[i] ?? (s.covered ? 0n : null));
    return {
      income: sums.income,
      costs: sums.costs,
      net,
      netPerHour: perHour(net, counted),
      stepNet,
      stepNetPerHour: steps.map((s, i) => {
        const of = stepNet[i];
        return of === null || of === undefined ? null : perHour(of, s.counted);
      }),
    };
  };

  const rows = [...groups.values()]
    .sort(
      (a, b) =>
        ORDER[a.row] - ORDER[b.row] ||
        compare(a.kind, b.kind) ||
        compare(a.route?.from ?? null, b.route?.from ?? null) ||
        compare(a.route?.to ?? null, b.route?.to ?? null) ||
        compare(a.route?.good ?? null, b.route?.good ?? null),
    )
    .map((g): RouteRow => ({
      row: g.row,
      kind: g.kind,
      from: g.route?.from ?? null,
      to: g.route?.to ?? null,
      good: g.route?.good ?? null,
      sold: [...g.sold].sort(),
      money: flow(g.sums),
      cycles: g.row !== "route" || (g.cycles === 0 && !covered) ? null : g.cycles,
      averageSeconds: g.cycles === 0 ? null : Math.round(g.durationMs / g.cycles / 1000),
    }));

  return {
    countsSince: countsSince === null ? null : rfc3339(countsSince),
    labelledSince: labelledSince === null ? null : rfc3339(labelledSince),
    start: start === null ? null : rfc3339(start),
    end: rfc3339(now),
    covered,
    steps: steps.map((s) => ({ start: rfc3339(s.start), end: rfc3339(s.end), covered: s.covered })),
    total: flow(total),
    rows,
  };
}
