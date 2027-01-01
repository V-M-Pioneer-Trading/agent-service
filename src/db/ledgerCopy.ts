/**
 * @file The one-off copy of MySQL's ledger and rank into MongoDB (meta#574), as historyCopy.ts did for the history. It only
 * reads MySQL, and nothing else writes these collections until it has ended (ledgerDatabase.ts).
 *
 * The marker is written when it begins and marked done last. It begins only into empty collections; begun and not done, they
 * hold nothing but its own half, which is written over. Done means every count, every sum of money and every row agree.
 * Gone with MySQL.
 */

import type { AnyBulkWriteOperation, Db, Document } from "mongodb";
import { byBytes } from "./byBytes";
import { COUNTERS, CYCLES, ENTRIES, LEDGERS, RANK, type CounterName } from "./ledgerCollections";
import { asText, type Sql, type SqlRow } from "./sql";
import { fromDatetime } from "./time";

export const MARKERS = "migrations";
export const LEDGER_MARKER = "ledger-from-mysql";
export const BATCH = 500;

interface Marker {
  _id: string;
  startedAt: Date;
  copiedAt?: Date;
  summary?: string;
}

type Numbered = Document & { _id: number };

const text = (v: unknown): string | null => (v === null ? null : asText(v));
const big = (v: unknown): bigint => BigInt(asText(v));
const bigOrNull = (v: unknown): bigint | null => (v === null ? null : big(v));
const date = (v: unknown): Date => new Date(fromDatetime(v));
const dateOrNull = (v: unknown): Date | null => (v === null ? null : date(v));
const numberOrNull = (v: unknown): number | null => (v === null ? null : Number(v));

interface Table {
  readonly name: string;
  readonly collection: string;
  readonly from: string;
  readonly columns: string;
  /** What is summed on both sides: the column and the field. */
  readonly sums: readonly (readonly [string, string])[];
  readonly doc: (r: SqlRow) => Numbered;
}

const TABLES: readonly Table[] = [
  {
    name: "ledgers",
    collection: LEDGERS,
    from: "ledger",
    columns: "id, agent_symbol, headquarters, reset_date, counts_since, opening_credits, accounted_credits, checked_sent_at, checked_received_at, checked_credits, ended_at, opener_game_time",
    sums: [["opening_credits", "openingCredits"], ["accounted_credits", "accountedCredits"]],
    doc: (r) => ({
      _id: Number(r[0]),
      agentSymbol: asText(r[1]),
      headquarters: asText(r[2]),
      resetDate: text(r[3]),
      countsSince: date(r[4]),
      openingCredits: big(r[5]),
      accountedCredits: big(r[6]),
      checkedSentAt: dateOrNull(r[7]),
      checkedReceivedAt: dateOrNull(r[8]),
      checkedCredits: bigOrNull(r[9]),
      endedAt: dateOrNull(r[10]),
      openerGameTime: dateOrNull(r[11]),
    }),
  },
  {
    name: "entries",
    collection: ENTRIES,
    from: "ledger_entry",
    columns:
      "id, ledger_id, movement_key, type, class, amount, credits_after, occurred_at, received_at, ship_symbol, waypoint_symbol, subject, units, contract_id, label_kind, label_cycle, label_contract, route_from, route_to, route_good",
    sums: [["amount", "amount"], ["units", "units"]],
    doc: (r) => ({
      _id: Number(r[0]),
      ledgerId: Number(r[1]),
      movementKey: asText(r[2]),
      type: asText(r[3]),
      class: asText(r[4]),
      amount: big(r[5]),
      creditsAfter: big(r[6]),
      occurredAt: date(r[7]),
      receivedAt: date(r[8]),
      shipSymbol: text(r[9]),
      waypointSymbol: text(r[10]),
      subject: text(r[11]),
      units: bigOrNull(r[12]),
      contractId: text(r[13]),
      labelKind: text(r[14]),
      labelCycle: text(r[15]),
      labelContract: text(r[16]),
      routeFrom: text(r[17]),
      routeTo: text(r[18]),
      routeGood: text(r[19]),
    }),
  },
  {
    name: "cycles",
    collection: CYCLES,
    from: "ledger_cycle",
    columns: "id, ledger_id, cycle, kind, route_from, route_to, route_good, started_at, finished_at",
    sums: [],
    doc: (r) => ({
      _id: Number(r[0]),
      ledgerId: Number(r[1]),
      cycle: asText(r[2]),
      kind: asText(r[3]),
      from: text(r[4]),
      to: text(r[5]),
      good: text(r[6]),
      startedAt: date(r[7]),
      finishedAt: date(r[8]),
    }),
  },
  {
    name: "rank",
    collection: RANK,
    from: "rank_state",
    columns: "id, generation, attempted_at, computed_at, our_rank, agents, top, reset_date, next_reset_at",
    sums: [["generation", "generation"]],
    doc: (r) => ({
      _id: Number(r[0]),
      generation: big(r[1]),
      attemptedAt: dateOrNull(r[2]),
      computedAt: dateOrNull(r[3]),
      rank: numberOrNull(r[4]),
      agents: numberOrNull(r[5]),
      top: r[6] === null ? null : (JSON.parse(asText(r[6])) as { symbol: string; credits: string }[]).map((a) => ({ symbol: a.symbol, credits: BigInt(a.credits) })),
      resetDate: text(r[7]),
      nextResetAt: dateOrNull(r[8]),
    }),
  },
];

/** A document in comparable form, its members in the order of `like`. */
const comparable = (doc: Document, like: Document): string =>
  JSON.stringify(Object.keys(like).map((k) => doc[k] as unknown), (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v));

interface Copied {
  readonly name: string;
  readonly mysql: number;
  readonly mongodb: number;
  readonly sums: readonly { readonly field: string; readonly mysql: bigint; readonly mongodb: bigint }[];
  readonly lastId: number;
}

/** Bounds one call to MongoDB (within.ts). */
export type Step = <T>(work: Promise<T>) => Promise<T>;

async function copyTable(sql: Sql, db: Db, table: Table, step: Step): Promise<Copied> {
  const rows = db.collection<Numbered>(table.collection);
  let after = 0;
  let count = 0;
  for (;;) {
    // LIMIT as text, as in historyCopy.ts.
    const batch = (await sql.execute(`SELECT ${table.columns} FROM ${table.from} WHERE id > ? ORDER BY id LIMIT ?`, [after, String(BATCH)])).map(table.doc);
    const first = batch[0];
    const last = batch.at(-1);
    if (first === undefined || last === undefined) break;
    const writes = batch.map((doc): AnyBulkWriteOperation<Numbered> => ({ replaceOne: { filter: { _id: doc._id }, replacement: doc, upsert: true } }));
    for (const run of byBytes(writes)) await step(rows.bulkWrite(run, { ordered: false }));
    const found = new Map((await step(rows.find({ _id: { $gte: first._id, $lte: last._id } }).toArray())).map((d) => [d._id, d]));
    for (const doc of batch) {
      const held = found.get(doc._id);
      if (held === undefined || comparable(held, doc) !== comparable(doc, doc)) throw new Error(`${table.name}: row ${String(doc._id)} differs between MySQL and MongoDB`);
    }
    count += batch.length;
    after = last._id;
  }
  const held = await step(rows.countDocuments());
  if (held !== count) throw new Error(`${table.name}: MongoDB holds ${String(held)} rows, MySQL ${String(count)}`);
  const sums = [];
  for (const [column, field] of table.sums) {
    const [mysql] = await sql.execute(`SELECT SUM(${column}) FROM ${table.from}`);
    const [mongo] = await step(rows.aggregate<{ sum: bigint | number }>([{ $group: { _id: null, sum: { $sum: `$${field}` } } }]).toArray());
    const sum = { field, mysql: bigOrNull(mysql?.[0] ?? null) ?? 0n, mongodb: BigInt(mongo?.sum ?? 0) };
    if (sum.mysql !== sum.mongodb) throw new Error(`${table.name}: the sum of ${field} is ${String(sum.mongodb)} in MongoDB, ${String(sum.mysql)} in MySQL`);
    sums.push(sum);
  }
  return { name: table.name, mysql: count, mongodb: held, sums, lastId: after };
}

const summary = (copied: readonly Copied[]): string =>
  copied
    .map((c) => [`${c.name} mysql=${String(c.mysql)} mongodb=${String(c.mongodb)}`, ...c.sums.map((s) => `${s.field}Sum mysql=${String(s.mysql)} mongodb=${String(s.mongodb)}`)].join(" "))
    .join(", ");

export async function copyLedger(sql: Sql, db: Db, log: (line: string) => void, step: Step): Promise<void> {
  const markers = db.collection<Marker>(MARKERS);
  const marker = await step(markers.findOne({ _id: LEDGER_MARKER }));
  if (marker?.copiedAt !== undefined) {
    log(`ledger already copied from MySQL at ${marker.copiedAt.toISOString()} (${marker.summary ?? ""}): nothing to copy`);
    return;
  }
  const started = Date.now();
  if (marker === null) {
    for (const table of TABLES) {
      if ((await step(db.collection(table.collection).countDocuments({}, { limit: 1 }))) > 0) throw new Error(`the collection ${table.collection} is not empty: the ledger is not copied over it`);
    }
    await step(markers.insertOne({ _id: LEDGER_MARKER, startedAt: new Date() }));
  }
  const copied: Copied[] = [];
  for (const table of TABLES) copied.push(await copyTable(sql, db, table, step));
  // Numbers go on after the highest one MySQL gave.
  const counters = db.collection<{ _id: CounterName; seq: number }>(COUNTERS);
  for (const [counter, name] of [["ledger", "ledgers"], ["ledgerEntry", "entries"], ["ledgerCycle", "cycles"]] as const) {
    await step(counters.updateOne({ _id: counter }, { $max: { seq: copied.find((c) => c.name === name)?.lastId ?? 0 } }, { upsert: true }));
  }
  const done = summary(copied);
  await step(markers.updateOne({ _id: LEDGER_MARKER }, { $set: { copiedAt: new Date(), summary: done } }));
  log(`ledger copied from MySQL in ${String(Date.now() - started)} ms: ${done}; all rows match field for field`);
}
