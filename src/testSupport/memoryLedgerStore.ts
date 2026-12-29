/**
 * @file The ledger's store in memory, for tests: the same contract as `SqlLedgerStore` (ledger/store.ts), so one scenario runs on
 * both. A transaction works on a copy of the state and replaces the state when it resolves.
 */

import type { CheckedRead, EntryRow, LedgerRow, LedgerStore, NewLedger } from "../ledger/store";

interface State {
  ledgers: LedgerRow[];
  entries: EntryRow[];
}

export class MemoryLedgerStore implements LedgerStore {
  private state: State;

  constructor(state: State = { ledgers: [], entries: [] }) {
    this.state = state;
  }

  /* eslint-disable @typescript-eslint/require-await -- these implement Promise-returning interfaces; async keeps a throw a rejection, as in the real implementation */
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
    const work = new MemoryLedgerStore({ ledgers: [...this.state.ledgers], entries: [...this.state.entries] });
    const result = await fn(work);
    this.state = work.state;
    return result;
  }
  /* eslint-enable @typescript-eslint/require-await -- end of the Promise-returning doubles */
}
