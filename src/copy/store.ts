/**
 * @file The stored copy's rows (meta#297): the one place that knows the five `copy_*` tables. The rest of `copy/` takes a
 * `CopyStore`, which the unit tests replace with `testSupport/memoryCopyStore.ts` and the integration test runs the same
 * scenarios against on a real MySQL.
 *
 * A row's `doc` is the object as `stringifyJson` writes it (member order and int64 exactness kept); it is read back through the
 * decoder, never as a MySQL JSON value. Times are milliseconds since the epoch in the interface and DATETIME(3) in the table.
 */

import { asText, type Sql, type SqlRow, type SqlValue } from "../db/sql";
import { fromDatetime, instantOfDate, toDatetime, toRfc3339 } from "../db/time";

export type Kind = "ship" | "contract";

/** One stored ship or contract. `key` is the symbol or the id. */
export interface Row {
  readonly key: string;
  /** The place in the game's list. */
  readonly position: number;
  readonly doc: string;
  /** When the game's word on this row was received: the send time of the page, or `receivedAt` of an action's answer. */
  readonly answeredAt: number;
}

export interface AgentRow {
  readonly symbol: string;
  readonly doc: string;
  readonly answeredAt: number;
}

export type DifferenceKind = "ship" | "contract" | "agent";

export interface NewDifference {
  readonly detectedAt: number;
  readonly kind: DifferenceKind;
  readonly subject: string;
  /** Sorted field names. */
  readonly fields: readonly string[];
}

/** A difference as the route shows it. */
export interface Difference {
  readonly id: bigint;
  /** RFC 3339, UTC. */
  readonly detectedAt: string;
  readonly kind: DifferenceKind;
  readonly subject: string;
  readonly fields: readonly string[];
}

export interface CopyStore {
  /** Every row of a kind, in the game's order. */
  rows(kind: Kind): Promise<Row[]>;
  row(kind: Kind, key: string): Promise<Row | null>;
  put(kind: Kind, row: Row): Promise<void>;
  remove(kind: Kind, key: string): Promise<void>;
  agent(): Promise<AgentRow | null>;
  putAgent(row: AgentRow): Promise<void>;
  /** The agent, every ship, every contract and `lastReconciledAt`: a first load or a universe reset starts from nothing. The universe's date stays. */
  clear(): Promise<void>;
  lastReconciledAt(): Promise<number | null>;
  setLastReconciledAt(at: number): Promise<void>;
  /** The reset date of the universe the copy belongs to (universe.ts); null before one was read. */
  universe(): Promise<string | null>;
  setUniverse(resetDate: string): Promise<void>;
  addDifference(difference: NewDifference): Promise<void>;
  /** Deletes the differences detected before `before`. */
  pruneDifferences(before: number): Promise<void>;
  /** Ascending by id, ids above `after`, at most `limit`. */
  differences(after: bigint, limit: number): Promise<Difference[]>;
  /** 0 when there is none. */
  latestDifferenceId(): Promise<bigint>;
  /** `fn` sees one consistent state, committed when it resolves and dropped when it rejects. */
  /** `patient`: the write of a whole fleet, which gets the longer limit (db/ledgerDatabase.ts). */
  transaction<T>(fn: (tx: CopyStore) => Promise<T>, patient?: boolean): Promise<T>;
  /** An action was answered: drop what is kept of earlier reads. For a store that keeps any. */
  answered?(money: boolean): void;
  /** A small write: rejects while the store takes none. */
  probe?(): Promise<void>;
}

const TABLES = { ship: { table: "copy_ship", key: "symbol" }, contract: { table: "copy_contract", key: "id" } } as const;

const rowOf = (r: SqlRow): Row => ({ key: asText(r[0]), position: Number(r[1]), doc: asText(r[2]), answeredAt: fromDatetime(r[3]) });

export class SqlCopyStore implements CopyStore {
  private readonly sql: Sql;

  constructor(sql: Sql) {
    this.sql = sql;
  }

  async rows(kind: Kind): Promise<Row[]> {
    const { table, key } = TABLES[kind];
    return (await this.sql.execute(`SELECT ${key}, position, doc, answered_at FROM ${table} ORDER BY position ASC`)).map(rowOf);
  }

  async row(kind: Kind, key: string): Promise<Row | null> {
    const t = TABLES[kind];
    const found = await this.sql.execute(`SELECT ${t.key}, position, doc, answered_at FROM ${t.table} WHERE ${t.key} = ?`, [key]);
    return found[0] === undefined ? null : rowOf(found[0]);
  }

  async put(kind: Kind, row: Row): Promise<void> {
    const t = TABLES[kind];
    await this.sql.execute(
      `INSERT INTO ${t.table} (${t.key}, position, doc, answered_at) VALUES (?, ?, ?, ?)
		ON DUPLICATE KEY UPDATE position = VALUES(position), doc = VALUES(doc), answered_at = VALUES(answered_at)`,
      [row.key, row.position, row.doc, toDatetime(row.answeredAt)],
    );
  }

  async remove(kind: Kind, key: string): Promise<void> {
    const t = TABLES[kind];
    await this.sql.execute(`DELETE FROM ${t.table} WHERE ${t.key} = ?`, [key]);
  }

  async agent(): Promise<AgentRow | null> {
    const found = await this.sql.execute("SELECT symbol, doc, answered_at FROM copy_agent WHERE id = 1");
    const r = found[0];
    return r === undefined ? null : { symbol: asText(r[0]), doc: asText(r[1]), answeredAt: fromDatetime(r[2]) };
  }

  async putAgent(row: AgentRow): Promise<void> {
    await this.sql.execute(
      `INSERT INTO copy_agent (id, symbol, doc, answered_at) VALUES (1, ?, ?, ?)
		ON DUPLICATE KEY UPDATE symbol = VALUES(symbol), doc = VALUES(doc), answered_at = VALUES(answered_at)`,
      [row.symbol, row.doc, toDatetime(row.answeredAt)],
    );
  }

  async clear(): Promise<void> {
    for (const table of ["copy_ship", "copy_contract", "copy_agent"]) await this.sql.execute(`DELETE FROM ${table}`);
    await this.sql.execute("UPDATE copy_state SET last_reconciled_at = NULL WHERE id = 1");
  }

  async lastReconciledAt(): Promise<number | null> {
    const found = await this.sql.execute("SELECT last_reconciled_at FROM copy_state WHERE id = 1");
    const v = found[0]?.[0];
    return v === undefined || v === null ? null : fromDatetime(v);
  }

  async setLastReconciledAt(at: number): Promise<void> {
    await this.sql.execute(
      "INSERT INTO copy_state (id, last_reconciled_at) VALUES (1, ?) ON DUPLICATE KEY UPDATE last_reconciled_at = VALUES(last_reconciled_at)",
      [toDatetime(at)],
    );
  }

  async universe(): Promise<string | null> {
    const found = await this.sql.execute("SELECT reset_date FROM copy_state WHERE id = 1");
    const v = found[0]?.[0];
    return v === undefined || v === null ? null : asText(v);
  }

  async setUniverse(resetDate: string): Promise<void> {
    await this.sql.execute("INSERT INTO copy_state (id, reset_date) VALUES (1, ?) ON DUPLICATE KEY UPDATE reset_date = VALUES(reset_date)", [resetDate]);
  }

  async addDifference(d: NewDifference): Promise<void> {
    await this.sql.execute("INSERT INTO copy_difference (detected_at, kind, subject, fields) VALUES (?, ?, ?, ?)", [toDatetime(d.detectedAt), d.kind, d.subject, JSON.stringify(d.fields)]);
  }

  async pruneDifferences(before: number): Promise<void> {
    await this.sql.execute("DELETE FROM copy_difference WHERE detected_at < ?", [toDatetime(before)]);
  }

  async differences(after: bigint, limit: number): Promise<Difference[]> {
    // The id and the LIMIT travel as text: the binary protocol sends a number as a double, which LIMIT refuses and an id above 2^53 would lose.
    const args: SqlValue[] = [after.toString(), String(limit)];
    const found = await this.sql.execute("SELECT id, detected_at, kind, subject, fields FROM copy_difference WHERE id > ? ORDER BY id ASC LIMIT ?", args);
    return found.map(
      (r): Difference => ({
        id: BigInt(asText(r[0])),
        detectedAt: toRfc3339(instantOfDate(new Date(fromDatetime(r[1])))),
        kind: asText(r[2]) as DifferenceKind,
        subject: asText(r[3]),
        fields: JSON.parse(asText(r[4])) as string[],
      }),
    );
  }

  async latestDifferenceId(): Promise<bigint> {
    const found = await this.sql.execute("SELECT COALESCE(MAX(id), 0) FROM copy_difference");
    return BigInt(asText(found[0]?.[0] ?? "0"));
  }

  async transaction<T>(fn: (tx: CopyStore) => Promise<T>): Promise<T> {
    return await this.sql.transaction((tx) => fn(new SqlCopyStore(tx)));
  }
}
