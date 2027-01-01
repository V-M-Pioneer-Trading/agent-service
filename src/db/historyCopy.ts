/**
 * @file The one-off copy of MySQL's history into MongoDB (meta#573). It only reads MySQL. A marker written last says it is
 * done; until then it may run any number of times: each row is inserted under its MySQL id (a contract under its id) and
 * only if it is not there, so a crash loses nothing and a second run doubles nothing. Rows the service records meanwhile
 * have ids of their own. Gone with MySQL (meta#574).
 */

import type { AnyBulkWriteOperation, Db, Document } from "mongodb";
import { byBytes } from "./byBytes";
import { COLLATION, CONTRACTS, DELIVERIES, TRANSACTIONS } from "./mongo";
import { asText, type Sql, type SqlRow } from "./sql";
import { deliveryOf, transactionOf, type ContractRow, type DeliveryRow, type TransactionRow, type TransactionType } from "./history";
import { fromDatetime } from "./time";

export const MARKERS = "migrations";
export const MARKER = "history-from-mysql";
export const BATCH = 500;
/** Of each table: this many of the oldest and of the newest rows are compared field for field. */
const SAMPLE = 5;

interface Marker {
  _id: string;
  copiedAt: Date;
  counts: Record<string, number>;
}

const date = (v: unknown): Date => new Date(fromDatetime(asText(v)));
const int64 = (v: unknown): bigint => BigInt(v as string | number);
const orNull = <T>(v: unknown, f: (v: unknown) => T): T | null => (v === null ? null : f(v));

const transaction = (r: SqlRow): TransactionRow => ({
  type: asText(r[1]) as TransactionType,
  shipSymbol: asText(r[2]),
  waypointSymbol: asText(r[3]),
  shipType: orNull(r[4], asText),
  tradeSymbol: orNull(r[5], asText),
  units: orNull(r[6], int64),
  pricePerUnit: orNull(r[7], int64),
  totalPrice: int64(r[8]),
  agentCredits: int64(r[9]),
  occurredAt: date(r[10]),
});

const delivery = (r: SqlRow): DeliveryRow => ({
  contractId: asText(r[1]),
  shipSymbol: asText(r[2]),
  tradeSymbol: asText(r[3]),
  units: int64(r[4]),
  deliveredAt: date(r[5]),
});

const contract = (r: SqlRow): ContractRow => ({
  id: asText(r[0]),
  factionSymbol: asText(r[1]),
  type: asText(r[2]),
  accepted: Number(r[3]) !== 0,
  fulfilled: Number(r[4]) !== 0,
  rawJson: asText(r[5]),
  updatedAt: date(r[6]),
});

/** A row in comparable form: a bigint has no JSON text of its own. */
const comparable = (row: object): string => JSON.stringify(row, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v));

/** Copies one of the two tables with numbered rows; returns how many MySQL has and how many of them MongoDB holds. */
async function copyNumbered<T extends object>(
  sql: Sql,
  db: Db,
  name: string,
  select: string,
  row: (r: SqlRow) => T,
  shown: (row: T) => object,
): Promise<{ mysql: number; mongodb: number; sampled: number }> {
  const rows = db.collection<Document & { _id: number }>(name);
  let after = 0;
  let count = 0;
  const first: SqlRow[] = [];
  let last: SqlRow[] = [];
  for (;;) {
    // LIMIT as text: the binary protocol sends a number as a double, which LIMIT refuses.
    const batch = await sql.execute(`${select} WHERE id > ? ORDER BY id LIMIT ?`, [after, String(BATCH)]);
    if (batch.length === 0) break;
    const writes = batch.map((r): AnyBulkWriteOperation<Document & { _id: number }> => ({ updateOne: { filter: { _id: Number(r[0]) }, update: { $setOnInsert: row(r) }, upsert: true } }));
    for (const run of byBytes(writes)) await rows.bulkWrite(run, { ordered: false });
    count += batch.length;
    after = Number(batch.at(-1)?.[0]);
    first.push(...batch.slice(0, SAMPLE - first.length));
    last = [...last, ...batch].slice(-SAMPLE);
  }
  const held = await rows.countDocuments({ _id: { $not: { $type: "objectId" } } });
  if (held < count) throw new Error(`${name}: MongoDB holds ${String(held)} of MySQL's ${String(count)} rows`);
  // A short table has rows that are both among the oldest and the newest.
  const sample = [...first, ...last.filter((r) => !first.some((f) => f[0] === r[0]))];
  for (const r of sample) {
    const found = await rows.findOne({ _id: Number(r[0]) });
    if (found === null || comparable(shown(found as unknown as T)) !== comparable(shown(row(r)))) throw new Error(`${name}: row ${String(r[0])} differs between MySQL and MongoDB`);
  }
  return { mysql: count, mongodb: held, sampled: sample.length };
}

/** Contracts are one row each by id. One the service has written since (a later `updatedAt`) is left as it is. */
async function copyContracts(sql: Sql, db: Db): Promise<{ mysql: number; mongodb: number; sampled: number }> {
  const source = (await sql.execute("SELECT id, faction_symbol, type, accepted, fulfilled, CAST(raw_json AS CHAR), updated_at FROM contracts ORDER BY id")).map(contract);
  const rows = db.collection<ContractRow>(CONTRACTS);
  const collation = COLLATION;
  const writes = source.map(({ id, ...rest }) => ({ updateOne: { filter: { id }, update: { $setOnInsert: rest }, upsert: true, collation } }));
  for (const run of byBytes(writes)) await rows.bulkWrite(run, { ordered: false });
  let held = 0;
  for (const ids of byBytes(source.map((c) => c.id))) held += await rows.countDocuments({ id: { $in: ids } }, { collation });
  if (held < source.length) throw new Error(`contracts: MongoDB holds ${String(held)} of MySQL's ${String(source.length)} rows`);
  const sample = [...source.slice(0, SAMPLE), ...source.slice(SAMPLE).slice(-SAMPLE)];
  for (const c of sample) {
    const found = await rows.findOne({ id: c.id }, { collation, projection: { _id: 0 } });
    const same = (f: ContractRow): string => comparable([f.id, f.factionSymbol, f.type, f.accepted, f.fulfilled, f.rawJson, f.updatedAt]);
    if (found === null || (found.updatedAt <= c.updatedAt && same(found) !== same(c))) throw new Error(`contracts: ${c.id} differs between MySQL and MongoDB`);
  }
  return { mysql: source.length, mongodb: held, sampled: sample.length };
}

const summary = (counts: Record<string, number>): string => Object.entries(counts).map(([k, v]) => `${k}=${String(v)}`).join(" ");

export async function copyHistory(sql: Sql, db: Db, log: (line: string) => void): Promise<void> {
  const markers = db.collection<Marker>(MARKERS);
  const done = await markers.findOne({ _id: MARKER });
  if (done !== null) {
    log(`history already copied from MySQL at ${done.copiedAt.toISOString()} (${summary(done.counts)}): nothing to copy`);
    return;
  }
  const started = Date.now();
  const transactions = await copyNumbered(
    sql,
    db,
    TRANSACTIONS,
    "SELECT id, type, ship_symbol, waypoint_symbol, ship_type, trade_symbol, units, price_per_unit, total_price, agent_credits, occurred_at FROM transactions",
    transaction,
    transactionOf,
  );
  const deliveries = await copyNumbered(
    sql,
    db,
    DELIVERIES,
    "SELECT id, contract_id, ship_symbol, trade_symbol, units, delivered_at FROM contract_deliveries",
    delivery,
    deliveryOf,
  );
  const contracts = await copyContracts(sql, db);
  const counts = { transactions: transactions.mysql, contractDeliveries: deliveries.mysql, contracts: contracts.mysql };
  await markers.updateOne({ _id: MARKER }, { $setOnInsert: { copiedAt: new Date(), counts } }, { upsert: true });
  const both = (name: string, c: { mysql: number; mongodb: number }): string => `${name} mysql=${String(c.mysql)} mongodb=${String(c.mongodb)}`;
  log(
    `history copied from MySQL in ${String(Date.now() - started)} ms: ${both("transactions", transactions)}, ${both("contractDeliveries", deliveries)}, ` +
      `${both("contracts", contracts)}; ${String(transactions.sampled + deliveries.sampled + contracts.sampled)} sampled rows match field for field`,
  );
}
