/**
 * @file The history in memory, with the real store's row rules (db/columns.ts) and its matching of symbols and ids.
 * Tests import this; nothing else does.
 */

import { contractRow, deliveryRow, transactionRow } from "../db/columns";
import {
  deliveryOf,
  transactionOf,
  type ContractRow,
  type Delivery,
  type DeliveryRow,
  type HistoryStore,
  type NewContract,
  type NewDelivery,
  type NewTransaction,
  type Transaction,
  type TransactionQuery,
  type TransactionRow,
} from "../db/history";

export type HistoryCall =
  | { readonly op: "upsertContract"; readonly arg: NewContract }
  | { readonly op: "insertDelivery"; readonly arg: NewDelivery }
  | { readonly op: "insertTransaction"; readonly arg: NewTransaction }
  | { readonly op: "deliveriesForContract"; readonly arg: string | Buffer }
  | { readonly op: "listTransactions"; readonly arg: TransactionQuery };

const same = new Intl.Collator("en", { sensitivity: "base" });
const matches = (stored: string, asked: string | Buffer): boolean => typeof asked === "string" && same.compare(stored, asked) === 0;

export class MemoryHistoryStore implements HistoryStore {
  readonly calls: HistoryCall[] = [];
  readonly contracts: ContractRow[] = [];
  readonly deliveries: DeliveryRow[] = [];
  readonly transactions: TransactionRow[] = [];

  /** `before` runs first in every call: a test makes a call wait, or fail. */
  constructor(private readonly before: (call: HistoryCall) => void | Promise<void> = () => undefined) {}

  private async enter(call: HistoryCall): Promise<void> {
    this.calls.push(call);
    await this.before(call);
  }

  async upsertContract(c: NewContract): Promise<void> {
    await this.enter({ op: "upsertContract", arg: c });
    const row = contractRow(c);
    const at = this.contracts.findIndex((held) => matches(held.id, row.id));
    const held = this.contracts[at];
    if (held === undefined) this.contracts.push(row);
    else this.contracts[at] = { ...held, accepted: row.accepted, fulfilled: row.fulfilled, rawJson: row.rawJson, updatedAt: row.updatedAt };
  }

  async insertDelivery(d: NewDelivery): Promise<void> {
    await this.enter({ op: "insertDelivery", arg: d });
    this.deliveries.push(deliveryRow(d));
  }

  async deliveriesForContract(contractId: string | Buffer): Promise<Delivery[]> {
    await this.enter({ op: "deliveriesForContract", arg: contractId });
    return this.deliveries
      .filter((d) => matches(d.contractId, contractId))
      .sort((a, b) => a.deliveredAt.getTime() - b.deliveredAt.getTime())
      .map(deliveryOf);
  }

  async insertTransaction(t: NewTransaction): Promise<void> {
    await this.enter({ op: "insertTransaction", arg: t });
    this.transactions.push(transactionRow(t));
  }

  async listTransactions(q: TransactionQuery): Promise<Transaction[]> {
    await this.enter({ op: "listTransactions", arg: q });
    return this.transactions
      .filter((t) => (q.shipSymbol.length === 0 || matches(t.shipSymbol, q.shipSymbol)) && (q.type === null || t.type === q.type))
      .reverse()
      .sort((a, b) => b.occurredAt.getTime() - a.occurredAt.getTime())
      .slice(0, q.limit)
      .map(transactionOf);
  }
}
