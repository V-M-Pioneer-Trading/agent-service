/**
 * @file The history: trades, contract deliveries and contracts, as the handlers see it. `mongoHistory.ts` keeps it
 * (meta#573); handlers call these named functions and never build a query. The rows' rules are `columns.ts`.
 */

import { instantOfDate, toRfc3339, type Instant } from "./time";

/** The credit-moving events this service records; the `?type=` filter is validated against the same list. */
export const TRANSACTION_TYPES = ["SHIP_PURCHASE", "PURCHASE", "SELL"] as const;
export type TransactionType = (typeof TRANSACTION_TYPES)[number];

export const isTransactionType = (s: string): s is TransactionType => (TRANSACTION_TYPES as readonly string[]).includes(s);
/** For the 400 message. */
export const transactionTypeNames = (): string => TRANSACTION_TYPES.join(", ");

/** A contract's deliveries, as the API shows one (member order is the order of the answer). */
export interface Delivery {
  contractId: string;
  shipSymbol: string;
  tradeSymbol: string;
  units: bigint;
  /** RFC 3339, UTC. */
  deliveredAt: string;
}

/** A history row as the API shows it: a member that was not recorded is absent. */
export interface Transaction {
  type: TransactionType;
  shipSymbol: string;
  waypointSymbol: string;
  shipType?: string;
  tradeSymbol?: string;
  units?: bigint;
  pricePerUnit?: bigint;
  totalPrice: bigint;
  agentCredits: bigint;
  /** RFC 3339, UTC, whole seconds. */
  occurredAt: string;
}

/** A row to record, as the handlers have it. */
export interface NewTransaction {
  readonly type: TransactionType;
  readonly shipSymbol: string;
  readonly waypointSymbol: string;
  readonly shipType: string | null;
  readonly tradeSymbol: string | null;
  readonly units: bigint | null;
  readonly pricePerUnit: bigint | null;
  readonly totalPrice: bigint;
  readonly agentCredits: bigint;
  readonly occurredAt: Instant;
}

export interface NewDelivery {
  readonly contractId: string;
  readonly shipSymbol: string;
  readonly tradeSymbol: string;
  readonly units: bigint;
  readonly deliveredAt: Instant;
}

export interface NewContract {
  readonly id: string;
  readonly factionSymbol: string;
  readonly type: string;
  readonly accepted: boolean;
  readonly fulfilled: boolean;
  readonly rawJson: string;
  readonly updatedAt: Instant;
}

/** The rows as they are kept: checked, and the time in whole seconds. */
export type TransactionRow = Omit<NewTransaction, "occurredAt"> & { readonly occurredAt: Date };
export type DeliveryRow = Omit<NewDelivery, "deliveredAt"> & { readonly deliveredAt: Date };
export type ContractRow = Omit<NewContract, "updatedAt"> & { readonly updatedAt: Date };

export interface TransactionQuery {
  /** "" is no filter on the ship. Bytes are a symbol that is not UTF-8, which no row has. */
  readonly shipSymbol: string | Buffer;
  readonly type: TransactionType | null;
  readonly limit: number;
}

export interface HistoryStore {
  /** The latest known state of a contract, keyed by SpaceTraders' contract id (without regard to case). */
  upsertContract(c: NewContract): Promise<void>;
  /** One deliver-contract event, reported by fleet-service after it delivered cargo on SpaceTraders. */
  insertDelivery(d: NewDelivery): Promise<void>;
  /** A contract's recorded deliveries, oldest first. Never null: no deliveries is []. */
  deliveriesForContract(contractId: string | Buffer): Promise<Delivery[]>;
  /** A ship purchase, a cargo purchase or a cargo sale, recorded right after the SpaceTraders call that made it. */
  insertTransaction(t: NewTransaction): Promise<void>;
  /** Transactions, newest first, optionally narrowed to a ship and/or a type. Never null. */
  listTransactions(q: TransactionQuery): Promise<Transaction[]>;
}

/** The store did not answer. The message is what a caller may see; the cause (which can name the host) is for the log. */
export class HistoryUnavailable extends Error {
  constructor(cause: unknown) {
    super("the history store is unavailable", { cause });
    this.name = "HistoryUnavailable";
  }
}

/** An error's message and those of its causes, for the log. */
export function reasonOf(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  return err.cause === undefined ? err.message : `${err.message}: ${reasonOf(err.cause)}`;
}

/** A row as one line of a log, so that a lost one can be written again by hand. It holds no secret. */
export const rowText = (row: object): string => JSON.stringify(row, (_key, v: unknown) => (typeof v === "bigint" ? v.toString() : v));

const time = (date: Date): string => toRfc3339(instantOfDate(date));

export const deliveryOf = (r: DeliveryRow): Delivery => ({
  contractId: r.contractId,
  shipSymbol: r.shipSymbol,
  tradeSymbol: r.tradeSymbol,
  units: r.units,
  deliveredAt: time(r.deliveredAt),
});

export function transactionOf(r: TransactionRow): Transaction {
  const t = { type: r.type, shipSymbol: r.shipSymbol, waypointSymbol: r.waypointSymbol } as Transaction;
  if (r.shipType !== null) t.shipType = r.shipType;
  if (r.tradeSymbol !== null) t.tradeSymbol = r.tradeSymbol;
  if (r.units !== null) t.units = r.units;
  if (r.pricePerUnit !== null) t.pricePerUnit = r.pricePerUnit;
  t.totalPrice = r.totalPrice;
  t.agentCredits = r.agentCredits;
  t.occurredAt = time(r.occurredAt);
  return t;
}
