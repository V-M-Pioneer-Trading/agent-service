/**
 * @file The copy's store in memory, for tests: the same contract as `MongoCopyStore` (copy/mongoStore.ts), so one scenario runs on
 * both. A transaction works on a copy of the state and replaces the state when it resolves.
 */

import { instantOfDate, toRfc3339 } from "../db/time";
import type { AgentRow, CopyStore, Difference, Kind, NewDifference, Row } from "../copy/store";

interface State {
  ships: Map<string, Row>;
  contracts: Map<string, Row>;
  agent: AgentRow | null;
  reconciledAt: number | null;
  resetDate: string | null;
  differences: Difference[];
  nextId: bigint;
}

const emptyState = (): State => ({ ships: new Map(), contracts: new Map(), agent: null, reconciledAt: null, resetDate: null, differences: [], nextId: 1n });
const cloneState = (s: State): State => ({ ...s, ships: new Map(s.ships), contracts: new Map(s.contracts), differences: [...s.differences] });

export class MemoryCopyStore implements CopyStore {
  private state: State;
  /** Statements that failed on purpose: `failNext` makes the next write throw. */
  failNext = false;

  constructor(state: State = emptyState()) {
    this.state = state;
  }

  private table(kind: Kind): Map<string, Row> {
    return kind === "ship" ? this.state.ships : this.state.contracts;
  }

  private maybeFail(): void {
    if (this.failNext) {
      this.failNext = false;
      throw new Error("the store failed on purpose");
    }
  }

  /* eslint-disable @typescript-eslint/require-await -- these implement Promise-returning interfaces; async keeps a throw a rejection, as in the real implementation */
  async rows(kind: Kind): Promise<Row[]> {
    return [...this.table(kind).values()].sort((a, b) => a.position - b.position);
  }
  async row(kind: Kind, key: string): Promise<Row | null> {
    return this.table(kind).get(key) ?? null;
  }
  async put(kind: Kind, row: Row): Promise<void> {
    this.maybeFail();
    this.table(kind).set(row.key, row);
  }
  async remove(kind: Kind, key: string): Promise<void> {
    this.table(kind).delete(key);
  }
  async agent(): Promise<AgentRow | null> {
    return this.state.agent;
  }
  async putAgent(row: AgentRow): Promise<void> {
    this.state.agent = row;
  }
  async clear(): Promise<void> {
    this.state.ships.clear();
    this.state.contracts.clear();
    this.state.agent = null;
    this.state.reconciledAt = null;
  }
  async universe(): Promise<string | null> {
    return this.state.resetDate;
  }
  async setUniverse(resetDate: string): Promise<void> {
    this.state.resetDate = resetDate;
  }
  async lastReconciledAt(): Promise<number | null> {
    return this.state.reconciledAt;
  }
  async setLastReconciledAt(at: number): Promise<void> {
    this.state.reconciledAt = at;
  }
  async addDifference(d: NewDifference): Promise<void> {
    this.state.differences.push({ id: this.state.nextId++, detectedAt: toRfc3339(instantOfDate(new Date(d.detectedAt))), kind: d.kind, subject: d.subject, fields: d.fields });
  }
  async pruneDifferences(before: number): Promise<void> {
    this.state.differences = this.state.differences.filter((d) => Date.parse(d.detectedAt) >= before);
  }
  async differences(after: bigint, limit: number): Promise<Difference[]> {
    return this.state.differences.filter((d) => d.id > after).slice(0, limit);
  }
  async latestDifferenceId(): Promise<bigint> {
    return this.state.differences.at(-1)?.id ?? 0n;
  }
  async transaction<T>(fn: (tx: CopyStore) => Promise<T>): Promise<T> {
    const work = new MemoryCopyStore(cloneState(this.state));
    work.failNext = this.failNext;
    this.failNext = false;
    const result = await fn(work);
    this.state = work.state;
    return result;
  }
  /* eslint-enable @typescript-eslint/require-await -- end of the Promise-returning doubles */
}
