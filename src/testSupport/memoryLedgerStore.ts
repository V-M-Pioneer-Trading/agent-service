/**
 * @file The ledger's store in memory, for tests: the same contract as `MongoLedgerStore` (ledger/mongoStore.ts), so one scenario runs on
 * both. A transaction works on a copy of the state and replaces the state when it resolves.
 */

import type { CheckedRead, EntryRow, LedgerRow, LedgerStore, NewLedger, PaymentShip, RouteCycle, RouteEntry, SumQuery, SumRow, TimeRange, Who } from "../ledger/store";

interface State {
  ledgers: LedgerRow[];
  entries: EntryRow[];
  cycles: (RouteCycle & { readonly ledgerId: bigint })[];
}

export class MemoryLedgerStore implements LedgerStore {
  private state: State;

  constructor(state: State = { ledgers: [], entries: [], cycles: [] }) {
    this.state = state;
  }

  /** The cycle labels with a work entry received in the range, or finished in it. */
  private cyclesOfRange(ledgerId: bigint, range: TimeRange): Set<string> {
    const inRange = (t: number): boolean => t >= range.from && t < range.to;
    const worked = this.state.entries.filter((e) => e.ledgerId === ledgerId && e.class === "work" && inRange(e.receivedAt)).map((e) => e.labelCycle);
    const finished = this.state.cycles.filter((c) => c.ledgerId === ledgerId && inRange(c.finishedAt)).map((c) => c.cycle);
    return new Set([...worked, ...finished].filter((c): c is string => c !== null));
  }

  /* eslint-disable @typescript-eslint/require-await -- these implement Promise-returning interfaces; async keeps a throw a rejection, as in the real implementation */
  async sums({ ledgerId, by, windows, labelledSince, cycle }: SumQuery): Promise<SumRow[]> {
    const column = { none: null, ship: "shipSymbol", kind: "labelKind", contract: "contractId" } as const;
    const groups = new Map<string, SumRow>();
    windows.forEach((range, window) => {
      for (const e of this.state.entries) {
        if (e.ledgerId !== ledgerId || (cycle !== undefined && e.labelCycle !== cycle) || (by === "contract" && e.contractId === null)) continue;
        if (range !== null && (e.receivedAt < range.from || e.receivedAt >= range.to)) continue;
        const name = column[by];
        const key = name === null ? null : e[name];
        const who: Who = e.labelKind !== null ? "labelled" : labelledSince !== null && e.receivedAt >= labelledSince ? "byHand" : "unattributed";
        const id = JSON.stringify([window, key, e.type, e.class, who]);
        const sum = groups.get(id) ?? { window, key, type: e.type, class: e.class, who, amount: 0n, firstAt: e.receivedAt, lastAt: e.receivedAt };
        groups.set(id, { ...sum, amount: sum.amount + e.amount, firstAt: Math.min(sum.firstAt, e.receivedAt), lastAt: Math.max(sum.lastAt, e.receivedAt) });
      }
    });
    return [...groups.values()];
  }
  async routeEntries(ledgerId: bigint, range: TimeRange | null): Promise<RouteEntry[]> {
    const cycles = range === null ? null : this.cyclesOfRange(ledgerId, range);
    return this.state.entries.flatMap((e, i) => {
      if (e.ledgerId !== ledgerId || e.class !== "work") return [];
      if (range !== null && (e.labelCycle === null ? e.receivedAt < range.from || e.receivedAt >= range.to : cycles?.has(e.labelCycle) !== true)) return [];
      return [{ id: i + 1, amount: e.amount, receivedAt: e.receivedAt, sold: e.type === "sale" ? e.subject : null, kind: e.labelKind, cycle: e.labelCycle, from: e.routeFrom, to: e.routeTo, good: e.routeGood }];
    });
  }
  async routeCycles(ledgerId: bigint, range: TimeRange | null): Promise<RouteCycle[]> {
    const cycles = range === null ? null : this.cyclesOfRange(ledgerId, range);
    return this.state.cycles.filter((c) => c.ledgerId === ledgerId && (cycles === null || cycles.has(c.cycle)));
  }
  async addCycle(ledgerId: bigint, cycle: RouteCycle): Promise<void> {
    if (!this.state.cycles.some((c) => c.ledgerId === ledgerId && c.cycle === cycle.cycle)) this.state.cycles.push({ ...cycle, ledgerId });
  }
  async paymentShips(ledgerId: bigint, range: TimeRange): Promise<PaymentShip[]> {
    const own = this.state.entries.map((e, i) => ({ ...e, id: i + 1 })).filter((e) => e.ledgerId === ledgerId);
    const payments = own.filter((e) => (e.type === "contract_accept" || e.type === "contract_fulfil") && e.shipSymbol === null && e.labelCycle !== null);
    return payments
      .filter((p) => p.receivedAt >= range.from && p.receivedAt < range.to)
      .flatMap((p) => {
        const ships = new Set(own.filter((e) => e.labelCycle === p.labelCycle).map((e) => e.shipSymbol));
        return [...ships].flatMap((shipSymbol) => (shipSymbol === null ? [] : [{ id: p.id, type: p.type, amount: p.amount, shipSymbol }]));
      });
  }
  async firstLabelledAt(): Promise<number | null> {
    return this.state.entries.find((e) => e.labelKind !== null)?.receivedAt ?? null;
  }
  async ledgers(): Promise<LedgerRow[]> {
    return [...this.state.ledgers];
  }
  async ledgersOf(agentSymbol: string, headquarters: string): Promise<LedgerRow[]> {
    return this.state.ledgers.filter((l) => l.agentSymbol === agentSymbol && l.headquarters === headquarters);
  }
  async open(ledger: NewLedger): Promise<LedgerRow> {
    const row: LedgerRow = {
      ...ledger,
      id: BigInt(this.state.ledgers.length + 1),
      resetDate: null,
      accountedCredits: ledger.openingCredits,
      checkedSentAt: null,
      checkedReceivedAt: null,
      checkedCredits: null,
      endedAt: null,
    };
    this.state.ledgers.push(row);
    return row;
  }
  async entries(ledgerId: bigint): Promise<EntryRow[]> {
    return this.state.entries.filter((e) => e.ledgerId === ledgerId);
  }
  async entriesFrom(ledgerId: bigint, from: number): Promise<EntryRow[]> {
    return this.state.entries.filter((e) => e.ledgerId === ledgerId && e.receivedAt >= from);
  }
  async leftBalance(ledgerId: bigint, credits: bigint, from: number, occurredFrom: number | null): Promise<boolean> {
    const found = await this.entriesFrom(ledgerId, from);
    return found.some((e) => e.type !== "difference" && e.creditsAfter === credits && (occurredFrom === null || e.occurredAt >= occurredFrom));
  }
  async has(ledgerId: bigint, movementKey: string): Promise<boolean> {
    return this.state.entries.some((e) => e.ledgerId === ledgerId && e.movementKey === movementKey);
  }
  async add(entry: EntryRow, accountedCredits: bigint): Promise<void> {
    if (await this.has(entry.ledgerId, entry.movementKey)) throw new Error("duplicate movement key");
    this.state.entries.push(entry);
    this.change(entry.ledgerId, { accountedCredits });
  }
  private change(ledgerId: bigint, to: Partial<LedgerRow>): void {
    this.state.ledgers = this.state.ledgers.map((l) => (l.id === ledgerId ? { ...l, ...to } : l));
  }
  async setChecked(ledgerId: bigint, read: CheckedRead): Promise<void> {
    this.change(ledgerId, { checkedSentAt: read.sentAt, checkedReceivedAt: read.receivedAt, checkedCredits: read.credits });
  }
  async setResetDate(ledgerId: bigint, resetDate: string): Promise<void> {
    this.change(ledgerId, { resetDate });
  }
  async setEndedAt(ledgerId: bigint, at: number): Promise<void> {
    this.change(ledgerId, { endedAt: at });
  }
  async transaction<T>(fn: (tx: LedgerStore) => Promise<T>): Promise<T> {
    const work = new MemoryLedgerStore({ ledgers: [...this.state.ledgers], entries: [...this.state.entries], cycles: [...this.state.cycles] });
    const result = await fn(work);
    this.state = work.state;
    return result;
  }
  snapshot<T>(fn: (tx: LedgerStore) => Promise<T>): Promise<T> {
    return this.transaction(fn);
  }
  /* eslint-enable @typescript-eslint/require-await -- end of the Promise-returning doubles */
}
