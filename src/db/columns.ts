/**
 * @file What MySQL's history columns enforced, now the service's (meta#573): lengths in characters, the range of a number,
 * and a time rounded to the whole second within a TIMESTAMP's range. Every history store makes its rows here.
 */

import type { Instant } from "./time";
import type { ContractRow, DeliveryRow, NewContract, NewDelivery, NewTransaction, TransactionRow } from "./history";

/** A row the columns would not have taken. The message is safe to answer with: it names a column, never the store. */
export class HistoryRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HistoryRefusal";
  }
}

export function text(value: string, max: number, column: string): string {
  // eslint-disable-next-line @typescript-eslint/no-misused-spread -- VARCHAR counts code points, which is what the spread yields
  if ([...value].length > max) throw new HistoryRefusal(`Data too long for column '${column}'`);
  return value;
}

export function integer(value: bigint, bits: 32 | 64, column: string): bigint {
  if (BigInt.asIntN(bits, value) !== value) throw new HistoryRefusal(`Out of range value for column '${column}'`);
  return value;
}

/** A TIMESTAMP's last second (2038-01-19 03:14:07 UTC); its first is one second after the epoch. */
const MAX_TIMESTAMP_SECONDS = 2 ** 31 - 1;

/** Whole seconds, half a second (of whole microseconds) rounded up. */
function timestamp(t: Instant, column: string): Date {
  const seconds = t.seconds + (Math.floor(t.nanos / 1000) >= 500_000 ? 1 : 0);
  if (seconds < 1 || seconds > MAX_TIMESTAMP_SECONDS) throw new HistoryRefusal(`Incorrect datetime value for column '${column}'`);
  return new Date(seconds * 1000);
}

export function transactionRow(t: NewTransaction): TransactionRow {
  const optional = <T, U>(v: T | null, f: (v: T) => U): U | null => (v === null ? null : f(v));
  return {
    type: t.type,
    shipSymbol: text(t.shipSymbol, 64, "ship_symbol"),
    waypointSymbol: text(t.waypointSymbol, 64, "waypoint_symbol"),
    shipType: optional(t.shipType, (v) => text(v, 64, "ship_type")),
    tradeSymbol: optional(t.tradeSymbol, (v) => text(v, 64, "trade_symbol")),
    units: optional(t.units, (v) => integer(v, 32, "units")),
    pricePerUnit: optional(t.pricePerUnit, (v) => integer(v, 32, "price_per_unit")),
    totalPrice: integer(t.totalPrice, 64, "total_price"),
    agentCredits: integer(t.agentCredits, 64, "agent_credits"),
    occurredAt: timestamp(t.occurredAt, "occurred_at"),
  };
}

export function deliveryRow(d: NewDelivery): DeliveryRow {
  return {
    contractId: text(d.contractId, 64, "contract_id"),
    shipSymbol: text(d.shipSymbol, 64, "ship_symbol"),
    tradeSymbol: text(d.tradeSymbol, 64, "trade_symbol"),
    units: integer(d.units, 32, "units"),
    deliveredAt: timestamp(d.deliveredAt, "delivered_at"),
  };
}

export function contractRow(c: NewContract): ContractRow {
  return {
    id: text(c.id, 64, "id"),
    factionSymbol: text(c.factionSymbol, 64, "faction_symbol"),
    type: text(c.type, 32, "type"),
    accepted: c.accepted,
    fulfilled: c.fulfilled,
    rawJson: c.rawJson,
    updatedAt: timestamp(c.updatedAt, "updated_at"),
  };
}
