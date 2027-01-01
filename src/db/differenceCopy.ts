/**
 * @file What the stored copy takes over from MySQL, once (meta#574): the differences. The copy itself is not taken over, the
 * first reconcile fills it. automation-service pages the differences by their id and may not have pulled the newest ones yet,
 * so the rows come with their ids, and new ids go on after MySQL's highest one. Only reads MySQL. Gone with MySQL.
 */

import type { Db } from "mongodb";
import { DIFFERENCES, type DifferenceDoc } from "./copyCollections";
import { COUNTERS, type CounterName } from "./ledgerCollections";
import { BATCH, MARKERS, type Step } from "./ledgerCopy";
import { asText, type Sql } from "./sql";
import { fromDatetime } from "./time";
import type { DifferenceKind } from "../copy/store";

export const DIFFERENCE_MARKER = "copy-differences-from-mysql";

export async function copyDifferences(sql: Sql, db: Db, log: (line: string) => void, step: Step): Promise<void> {
  const markers = db.collection<{ _id: string; copiedAt: Date }>(MARKERS);
  if ((await step(markers.findOne({ _id: DIFFERENCE_MARKER }))) !== null) return;
  const rows = await sql.execute("SELECT id, detected_at, kind, subject, fields FROM copy_difference ORDER BY id ASC");
  const docs = rows.map(
    (r): DifferenceDoc => ({
      _id: Number(r[0]),
      detectedAt: new Date(fromDatetime(r[1])),
      kind: asText(r[2]) as DifferenceKind,
      subject: asText(r[3]),
      fields: JSON.parse(asText(r[4])) as string[],
    }),
  );
  const collection = db.collection<DifferenceDoc>(DIFFERENCES);
  // By id, so that a half copy is written over.
  for (let first = 0; first < docs.length; first += BATCH) {
    await step(collection.bulkWrite(docs.slice(first, first + BATCH).map((d) => ({ replaceOne: { filter: { _id: d._id }, replacement: d, upsert: true } }))));
  }
  const highest = docs.at(-1)?._id ?? 0;
  const copied = await step(collection.countDocuments({ _id: { $lte: highest } }));
  if (copied !== docs.length) throw new Error(`differences: mysql=${String(docs.length)} mongodb=${String(copied)}: not copied`);
  await step(db.collection<{ _id: CounterName; seq: number }>(COUNTERS).updateOne({ _id: "copyDifference" }, { $max: { seq: highest } }, { upsert: true }));
  await step(markers.insertOne({ _id: DIFFERENCE_MARKER, copiedAt: new Date() }));
  log(`copy differences copied from MySQL: mysql=${String(docs.length)} mongodb=${String(copied)}, ids go on after ${String(highest)}`);
}
