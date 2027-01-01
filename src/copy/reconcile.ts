/**
 * @file The reconcile (meta#297): compare the copy with the game, take the game's value, and record what differed.
 *
 * The only code that reads the game for the copy, and it runs when asked (`POST /copy/reconcile`) or when `Copy` asks for one
 * (index.ts). Cost for N ships and M contracts: ceil(N/20) + ceil(M/20) + 1 requests.
 *
 *  - The agent is read first, then ships, then contracts, each list walked from `?page=1&limit=20`. The walk has no page cap and
 *    cannot loop: items are deduplicated by id, it stops at an empty page or a page that adds no new id, and when fewer distinct
 *    ids were collected than the latest page's `meta.total` the reconcile fails and writes nothing.
 *  - Then, in one transaction taken on the same lock as `apply`, each row is compared with the stored one and the game's value
 *    is written. A row an action answered after its page was sent keeps the stored value (no difference), and so does a row the
 *    walk did not list that was answered after the walk began (bought meanwhile).
 *  - A failed walk or an upstream error changes nothing: the copy and `last_reconciled_at` stay as they were.
 *  - The universe (universe.ts, meta#415): when the walk's end shows a later one, or one was entered while it ran, what it read
 *    may be of the old universe. It is dropped, and the game is walked again, into the emptied copy.
 *  - After the walk the universe's reset date is asked of auth-service, and after the compare-and-write, on the same lock, the
 *    money ledger is held against the agent read (meta#474). Neither can fail the reconcile.
 */

import { UnreadableAnswer } from "../gateway/errors";
import { stringifyJson } from "../gateway/json";
import type { Caller, GatewayClient } from "../gateway/client";
import type { Agent, Contract, Ship } from "../gateway/schema";
import { instantOfDate, instantOfTime, isZeroTime, toRfc3339 } from "../db/time";
import type { UniverseSource } from "../authStatus";
import type { Ledger } from "../ledger";
import type { Behind } from "./behind";
import type { Mutex } from "./mutex";
import { enterUniverse } from "./universe";
import { decodeAgent, decodeContract, decodeShip, shipAt } from "./read";
import type { CopyStore, DifferenceKind, Kind, NewDifference, Row } from "./store";

/** The most SpaceTraders lists on a page. */
export const PAGE_SIZE = 20;
/** How long a difference is kept. */
export const DIFFERENCE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

interface Walked<T> {
  readonly item: T;
  /** When the page it came from was sent. */
  readonly sentAt: number;
}

/** Reads a list page by page; see the file comment for why it ends. */
export async function walk<T>(
  fetchPage: (page: number) => Promise<{ data: T[] | null; meta: { total: bigint } }>,
  keyOf: (item: T) => string,
  clock: () => number,
  what: string,
): Promise<Walked<T>[]> {
  const seen = new Map<string, Walked<T>>();
  let total = 0n;
  for (let page = 1; ; page++) {
    const sentAt = clock();
    const answer = await fetchPage(page);
    // The list changed while it was read: rows shift between pages, and a row can be missed while the count still adds up.
    // Fail and let the next reconcile start over; nothing is written.
    if (page > 1 && answer.meta.total !== total) throw new UnreadableAnswer(`${what}: the total changed from ${String(total)} to ${String(answer.meta.total)} during the walk`);
    total = answer.meta.total;
    const data = answer.data ?? [];
    if (data.length === 0) break;
    let added = 0;
    for (const item of data) {
      const key = keyOf(item);
      if (key === "" || seen.has(key)) continue;
      seen.set(key, { item, sentAt });
      added++;
    }
    if (added === 0) break;
    if (total > 0n && BigInt(seen.size) >= total) break;
  }
  if (BigInt(seen.size) < total) throw new UnreadableAnswer(`${what}: collected ${String(seen.size)} of ${String(total)}`);
  return [...seen.values()];
}

const millisOf = (time: string): number => {
  const i = instantOfTime(time);
  return i.seconds * 1000 + Math.floor(i.nanos / 1e6);
};

/** A deadline the game gave and that has passed; no deadline (the zero time) is not one that passed. */
const isPast = (time: string, now: number): boolean => !isZeroTime(instantOfTime(time)) && millisOf(time) < now;

const sameList = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && [...a].sort().every((v, i) => v === [...b].sort()[i]);

function cargoDiffers(a: Ship["cargo"], b: Ship["cargo"]): boolean {
  if (a.units !== b.units) return true;
  const count = (c: Ship["cargo"]): Map<string, bigint> => {
    const m = new Map<string, bigint>();
    for (const line of c.inventory ?? []) if (line.units > 0n) m.set(line.symbol, (m.get(line.symbol) ?? 0n) + line.units);
    return m;
  };
  const x = count(a);
  const y = count(b);
  return x.size !== y.size || [...x].some(([symbol, units]) => y.get(symbol) !== units);
}

/** The fields in which the stored ship (as of `now`) differs from the game's; time-moved and wear values are no difference. */
export function shipFields(stored: Ship, game: Ship, now: number): string[] {
  const asOfNow = shipAt(stored, now);
  const out: string[] = [];
  if (cargoDiffers(asOfNow.cargo, game.cargo)) out.push("cargo");
  if (asOfNow.fuel.current !== game.fuel.current || asOfNow.fuel.capacity !== game.fuel.capacity) out.push("fuel");
  // Both under way: only the destination and the mode count, our clock and the game's differ by a moment at the arrival.
  const underway = stored.nav.status === "IN_TRANSIT" && game.nav.status === "IN_TRANSIT";
  const where = underway
    ? stored.nav.route.destination.symbol !== game.nav.route.destination.symbol
    : asOfNow.nav.waypointSymbol !== game.nav.waypointSymbol || asOfNow.nav.status !== game.nav.status;
  if (where || asOfNow.nav.flightMode !== game.nav.flightMode) out.push("nav");
  if (!sameList((asOfNow.mounts ?? []).map((m) => m.symbol), (game.mounts ?? []).map((m) => m.symbol))) out.push("mounts");
  if (!sameList((asOfNow.modules ?? []).map((m) => m.symbol), (game.modules ?? []).map((m) => m.symbol))) out.push("modules");
  if (game.cooldown.remainingSeconds > 0n && asOfNow.cooldown.remainingSeconds === 0n) out.push("cooldown");
  return out.sort();
}

export function contractFields(stored: Contract, game: Contract): string[] {
  const out: string[] = [];
  if (stored.accepted !== game.accepted) out.push("accepted");
  if (stored.fulfilled !== game.fulfilled) out.push("fulfilled");
  const delivered = (c: Contract): string[] => (c.terms.deliver ?? []).map((d) => `${d.tradeSymbol}|${d.destinationSymbol}|${String(d.unitsFulfilled)}`);
  if (!sameList(delivered(stored), delivered(game))) out.push("deliver");
  return out.sort();
}

const same = (a: Row | undefined, b: Row): boolean => a?.doc === b.doc && a.position === b.position && a.answeredAt === b.answeredAt;

export interface ReconcileDeps {
  readonly store: CopyStore;
  readonly ledger: Ledger;
  readonly universe: UniverseSource;
  readonly gateway: GatewayClient;
  readonly mutex: Mutex;
  readonly clock: () => number;
  /** Told when what a walk read is stored. */
  readonly behind: Behind;
}

export async function reconcile(deps: ReconcileDeps, caller: Caller): Promise<{ lastReconciledAt: string }> {
  for (;;) {
    const done = await attempt(deps, caller);
    if (done !== null) return done;
  }
}

/** One walk and its compare-and-write; null when the universe moved on meanwhile and nothing of the walk was stored. */
async function attempt(deps: ReconcileDeps, caller: Caller): Promise<{ lastReconciledAt: string } | null> {
  const { gateway, clock } = deps;
  const universeBefore = await deps.store.universe();
  const walkStartedAt = clock();
  const agentSentAt = clock();
  const agent = await gateway.getMyAgent(caller);
  const agentReceivedAt = clock();
  const ships = await walk<Ship>((p) => gateway.getMyShipsPage(caller, p, PAGE_SIZE), (s) => s.symbol, clock, "ships");
  const contracts = await walk<Contract>((p) => gateway.getMyContractsPage(caller, p, PAGE_SIZE), (c) => c.id, clock, "contracts");
  // Before the lock: no action waits on auth-service.
  const resetDate = await deps.universe();
  const observedAt = clock();
  const at = await deps.mutex.run(async () => {
    const settled = await deps.store.transaction(async (tx) => {
      await enterUniverse(tx, resetDate);
      // Committed all the same: the copy stays emptied.
      if (universeBefore !== null && (await tx.universe()) !== universeBefore) return null;
      const now = await settle(tx, { agent, agentSentAt }, ships, contracts, walkStartedAt, clock());
      // A first load has an agent only now.
      await enterUniverse(tx, resetDate);
      return now;
      // A whole fleet: a caller's 3 s would give up a first load that a slow store still takes.
    }, true);
    if (settled === null) return null;
    deps.behind.readSince(walkStartedAt);
    const { symbol: agentSymbol, headquarters, credits } = agent;
    await deps.ledger.compare({ agentSymbol, headquarters, credits, sentAt: agentSentAt, receivedAt: agentReceivedAt, resetDate, observedAt });
    return settled;
  });
  return at === null ? null : { lastReconciledAt: toRfc3339(instantOfDate(new Date(at))) };
}

async function settle(
  tx: CopyStore,
  game: { agent: Agent; agentSentAt: number },
  ships: Walked<Ship>[],
  contracts: Walked<Contract>[],
  walkStartedAt: number,
  now: number,
): Promise<number> {
  const found: NewDifference[] = [];
  const note = (kind: DifferenceKind, subject: string, fields: string[]): void => {
    if (fields.length > 0) found.push({ detectedAt: now, kind, subject, fields });
  };

  const storedAgent = await tx.agent();
  const firstLoad = storedAgent?.symbol !== game.agent.symbol;
  if (firstLoad) await tx.clear();

  // The agent: kept when an action answered it after the read was sent.
  if (firstLoad || storedAgent.answeredAt <= game.agentSentAt) {
    if (!firstLoad && decodeAgent(storedAgent.doc).credits !== game.agent.credits) note("agent", game.agent.symbol, ["credits"]);
    await tx.putAgent({ symbol: game.agent.symbol, doc: stringifyJson(game.agent), answeredAt: game.agentSentAt });
  }

  await settleList<Ship>(tx, "ship", ships, walkStartedAt, firstLoad, {
    keyOf: (s) => s.symbol,
    decodeRow: decodeShip,
    fields: (stored, g) => shipFields(stored, g, now),
    addedFields: () => ["added"],
    removedFields: () => ["removed"],
    note: (subject, fields) => { note("ship", subject, fields); },
  });
  await settleList<Contract>(tx, "contract", contracts, walkStartedAt, firstLoad, {
    keyOf: (c) => c.id,
    decodeRow: decodeContract,
    fields: contractFields,
    // An offered contract the copy lacks is added silently; an accepted one the copy did not know of is a difference.
    addedFields: (c) => (c.accepted ? ["added"] : []),
    // An unaccepted contract gone past its deadline to accept is removed silently.
    removedFields: (c) => (!c.accepted && isPast(c.deadlineToAccept, now) ? [] : ["removed"]),
    note: (subject, fields) => { note("contract", subject, fields); },
  });

  if (!firstLoad) for (const d of found) await tx.addDifference(d);
  await tx.setLastReconciledAt(now);
  await tx.pruneDifferences(now - DIFFERENCE_RETENTION_MS);
  return now;
}

interface ListRules<T> {
  keyOf(item: T): string;
  decodeRow(row: Row): T;
  fields(stored: T, game: T): string[];
  addedFields(game: T): string[];
  removedFields(stored: T): string[];
  note(subject: string, fields: string[]): void;
}

async function settleList<T>(tx: CopyStore, kind: Kind, fetched: Walked<T>[], walkStartedAt: number, firstLoad: boolean, rules: ListRules<T>): Promise<void> {
  const stored = new Map((await tx.rows(kind)).map((r) => [r.key, r]));
  const final: Row[] = [];
  const listed = new Set<string>();
  for (const { item, sentAt } of fetched) {
    const key = rules.keyOf(item);
    listed.add(key);
    const had = stored.get(key);
    // An action answered this row after the page was sent: the page is the older word.
    if (had !== undefined && had.answeredAt > sentAt) {
      final.push(had);
      continue;
    }
    if (!firstLoad) rules.note(key, had === undefined ? rules.addedFields(item) : rules.fields(rules.decodeRow(had), item));
    final.push({ key, position: 0, doc: stringifyJson(item), answeredAt: sentAt });
  }
  // Rows the walk did not list: bought or accepted while it ran (kept), or gone from the game.
  for (const [key, had] of stored) {
    if (listed.has(key)) continue;
    if (had.answeredAt > walkStartedAt) {
      final.push(had);
      continue;
    }
    if (!firstLoad) rules.note(key, rules.removedFields(rules.decodeRow(had)));
    await tx.remove(kind, key);
  }
  for (const [position, row] of final.entries()) {
    const next: Row = { ...row, position };
    if (!same(stored.get(row.key), next)) await tx.put(kind, next);
  }
}
