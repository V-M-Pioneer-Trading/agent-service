/**
 * @file The schema and its idempotent migration: the former Go service's src/db/db.go (deleted in agent-service#38; `git show 65bb4b2:src/db/db.go`), statement for statement, so a
 * database written by the Go image is read and written by this one and the other way round.
 * Those statements stay as they were; what this service added since is additive only: new tables, new nullable columns, new
 * indexes.
 *
 * `Migrate` runs on every boot (invariant 7): every statement is `IF NOT EXISTS` or guarded by an
 * information_schema lookup. Order: create tables, widen columns, add columns, create indexes: widening must
 * precede indexing, so an index is never built on a column about to be rebuilt.
 */

import type { Sql } from "./sql";

// Money columns are BIGINT, not INT: a late-game agent's credit balance passes INT's
// 2,147,483,647 ceiling, and MySQL in strict mode rejects the insert at that point (in
// non-strict mode it silently clamps, which is worse). One statement per table: the driver
// does not run several in one call.
export const SCHEMA: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS contracts (
		id             VARCHAR(64) PRIMARY KEY,
		faction_symbol VARCHAR(64) NOT NULL,
		type           VARCHAR(32) NOT NULL,
		accepted       BOOLEAN NOT NULL DEFAULT FALSE,
		fulfilled      BOOLEAN NOT NULL DEFAULT FALSE,
		raw_json       JSON NOT NULL,
		updated_at     TIMESTAMP NOT NULL
	)`,
  `CREATE TABLE IF NOT EXISTS contract_deliveries (
		id            INT AUTO_INCREMENT PRIMARY KEY,
		contract_id   VARCHAR(64) NOT NULL,
		ship_symbol   VARCHAR(64) NOT NULL,
		trade_symbol  VARCHAR(64) NOT NULL,
		units         INT NOT NULL,
		delivered_at  TIMESTAMP NOT NULL
	)`,
  `CREATE TABLE IF NOT EXISTS transactions (
		id              INT AUTO_INCREMENT PRIMARY KEY,
		type            VARCHAR(32) NOT NULL,
		ship_symbol     VARCHAR(64) NOT NULL,
		waypoint_symbol VARCHAR(64) NOT NULL,
		ship_type       VARCHAR(64) NULL,
		trade_symbol    VARCHAR(64) NULL,
		units           INT NULL,
		price_per_unit  INT NULL,
		total_price     BIGINT NOT NULL,
		agent_credits   BIGINT NOT NULL,
		occurred_at     TIMESTAMP NOT NULL
	)`,
  // The stored copy of the game (meta#297). Additive: the previous image ignores these tables. `doc` is LONGTEXT
  // written by stringifyJson and read through the decoder, never a JSON column: MySQL reorders members and mysql2
  // reads numbers as doubles, and member order and int64 exactness are pinned shapes. `position` keeps the game's list order.
  `CREATE TABLE IF NOT EXISTS copy_ship (
		symbol      VARCHAR(64) PRIMARY KEY,
		position    INT NOT NULL,
		doc         LONGTEXT NOT NULL,
		answered_at DATETIME(3) NOT NULL
	)`,
  `CREATE TABLE IF NOT EXISTS copy_contract (
		id          VARCHAR(64) PRIMARY KEY,
		position    INT NOT NULL,
		doc         LONGTEXT NOT NULL,
		answered_at DATETIME(3) NOT NULL
	)`,
  `CREATE TABLE IF NOT EXISTS copy_agent (
		id          TINYINT PRIMARY KEY,
		symbol      VARCHAR(64) NOT NULL,
		doc         LONGTEXT NOT NULL,
		answered_at DATETIME(3) NOT NULL
	)`,
  `CREATE TABLE IF NOT EXISTS copy_state (
		id                 TINYINT PRIMARY KEY,
		last_reconciled_at DATETIME(3) NULL
	)`,
  `CREATE TABLE IF NOT EXISTS copy_difference (
		id          BIGINT AUTO_INCREMENT PRIMARY KEY,
		detected_at DATETIME(3) NOT NULL,
		kind        VARCHAR(16) NOT NULL,
		subject     VARCHAR(64) NOT NULL,
		fields      TEXT NOT NULL
	)`,
  // The money ledger (meta#474). Additive: the previous image ignores these tables, and they are never emptied: entries are
  // neither changed nor deleted. One ledger per agent and universe.
  `CREATE TABLE IF NOT EXISTS ledger (
		id                  BIGINT AUTO_INCREMENT PRIMARY KEY,
		agent_symbol        VARCHAR(64) NOT NULL,
		headquarters        VARCHAR(64) NOT NULL,
		reset_date          VARCHAR(64) NULL,
		counts_since        DATETIME(3) NOT NULL,
		opening_credits     BIGINT NOT NULL,
		accounted_credits   BIGINT NOT NULL,
		checked_sent_at     DATETIME(3) NULL,
		checked_received_at DATETIME(3) NULL,
		checked_credits     BIGINT NULL,
		ended_at            DATETIME(3) NULL,
		opener_game_time    DATETIME(3) NULL
	)`,
  `CREATE TABLE IF NOT EXISTS ledger_entry (
		id              BIGINT AUTO_INCREMENT PRIMARY KEY,
		ledger_id       BIGINT NOT NULL,
		movement_key    CHAR(64) NOT NULL,
		type            VARCHAR(64) NOT NULL,
		class           VARCHAR(64) NOT NULL,
		amount          BIGINT NOT NULL,
		credits_after   BIGINT NOT NULL,
		occurred_at     DATETIME(3) NOT NULL,
		received_at     DATETIME(3) NOT NULL,
		ship_symbol     VARCHAR(64) NULL,
		waypoint_symbol VARCHAR(64) NULL,
		subject         VARCHAR(64) NULL,
		units           BIGINT NULL,
		contract_id     VARCHAR(64) COLLATE utf8mb4_bin NULL,
		label_kind      VARCHAR(64) COLLATE utf8mb4_bin NULL,
		label_cycle     VARCHAR(64) COLLATE utf8mb4_bin NULL,
		label_contract  VARCHAR(64) COLLATE utf8mb4_bin NULL,
		UNIQUE (ledger_id, movement_key)
	)`,
  // Finished work cycles (meta#492), as automation-service reports them: one row per cycle and ledger, never changed or deleted.
  `CREATE TABLE IF NOT EXISTS ledger_cycle (
		id          BIGINT AUTO_INCREMENT PRIMARY KEY,
		ledger_id   BIGINT NOT NULL,
		cycle       VARCHAR(64) COLLATE utf8mb4_bin NOT NULL,
		kind        VARCHAR(64) COLLATE utf8mb4_bin NOT NULL,
		route_from  VARCHAR(64) COLLATE utf8mb4_bin NULL,
		route_to    VARCHAR(64) COLLATE utf8mb4_bin NULL,
		route_good  VARCHAR(64) COLLATE utf8mb4_bin NULL,
		started_at  DATETIME(3) NOT NULL,
		finished_at DATETIME(3) NOT NULL,
		UNIQUE (ledger_id, cycle)
	)`,
  // Our rank among all agents (meta#525), one row. Additive: the previous image ignores it. `generation` counts the resets seen.
  `CREATE TABLE IF NOT EXISTS rank_state (
		id            TINYINT PRIMARY KEY,
		generation    BIGINT NOT NULL,
		attempted_at  DATETIME(3) NULL,
		computed_at   DATETIME(3) NULL,
		our_rank      INT NULL,
		agents        INT NULL,
		top           TEXT NULL,
		reset_date    VARCHAR(64) NULL,
		next_reset_at DATETIME(3) NULL
	)`,
];

/**
 * Money columns created as INT by earlier versions. MySQL has no conditional DDL, so the
 * migration is guarded by a catalogue lookup instead: a bare ALTER on every boot would rebuild the
 * table each time.
 */
export const WIDENED_COLUMNS: readonly { readonly table: string; readonly column: string; readonly definition: string }[] = [
  { table: "transactions", column: "total_price", definition: "BIGINT NOT NULL" },
  { table: "transactions", column: "agent_credits", definition: "BIGINT NOT NULL" },
];

/**
 * Columns added to a table after it was first created, guarded like the widened ones. Nullable, so that the previous image,
 * which names its columns in every INSERT and SELECT, goes on beside the new one. A fresh database takes the same path.
 */
export const ADDED_COLUMNS: readonly { readonly table: string; readonly column: string; readonly definition: string }[] = [
  { table: "copy_state", column: "reset_date", definition: "VARCHAR(64) NULL" },
  { table: "ledger_entry", column: "route_from", definition: "VARCHAR(64) COLLATE utf8mb4_bin NULL" },
  { table: "ledger_entry", column: "route_to", definition: "VARCHAR(64) COLLATE utf8mb4_bin NULL" },
  { table: "ledger_entry", column: "route_good", definition: "VARCHAR(64) COLLATE utf8mb4_bin NULL" },
];

/**
 * The only two access patterns either history table has: newest first, optionally narrowed to one
 * ship or one contract; and the ledger's: one ledger's entries over a time, or of some cycle labels. MySQL has no CREATE INDEX
 * IF NOT EXISTS, so these are likewise guarded by a catalogue lookup.
 */
export const INDEXES: readonly { readonly table: string; readonly name: string; readonly columns: string }[] = [
  { table: "contract_deliveries", name: "idx_deliveries_contract", columns: "(contract_id, delivered_at)" },
  { table: "transactions", name: "idx_transactions_occurred", columns: "(occurred_at)" },
  { table: "transactions", name: "idx_transactions_ship", columns: "(ship_symbol, occurred_at)" },
  { table: "ledger_entry", name: "idx_ledger_entry_received", columns: "(ledger_id, received_at)" },
  { table: "ledger_entry", name: "idx_ledger_entry_cycle", columns: "(ledger_id, label_cycle)" },
];

export const COLUMN_TYPE_SQL = `
		SELECT DATA_TYPE FROM information_schema.COLUMNS
		WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?
	`;

export const INDEX_EXISTS_SQL = `
		SELECT COUNT(*) FROM information_schema.STATISTICS
		WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?
	`;

/** The declared type of a column, or "" when the table or column does not exist. */
async function columnType(sql: Sql, table: string, column: string): Promise<string> {
  const rows = await sql.execute(COLUMN_TYPE_SQL, [table, column]);
  const value = rows[0]?.[0];
  // The catalogue's text columns may arrive as bytes.
  // eslint-disable-next-line @typescript-eslint/no-base-to-string -- null and undefined are handled above; the catalogue's text column is a string or a Buffer, whose String() is its UTF-8 text
  return value === undefined || value === null ? "" : String(value);
}

async function indexExists(sql: Sql, table: string, name: string): Promise<boolean> {
  const rows = await sql.execute(INDEX_EXISTS_SQL, [table, name]);
  return Number(rows[0]?.[0] ?? 0) > 0;
}

/** Idempotent: safe on a fresh database or one created by an earlier version of the service (or by the Go one). */
export async function migrate(sql: Sql, log: (line: string) => void = console.log): Promise<void> {
  for (const statement of SCHEMA) await sql.execute(statement);

  for (const c of WIDENED_COLUMNS) {
    const dataType = await columnType(sql, c.table, c.column);
    if (dataType === "" || dataType === "bigint") continue;
    log(`widening ${c.table}.${c.column} from ${dataType} to ${c.definition}`);
    await sql.execute(`ALTER TABLE ${c.table} MODIFY ${c.column} ${c.definition}`);
  }

  for (const c of ADDED_COLUMNS) {
    if ((await columnType(sql, c.table, c.column)) !== "") continue;
    await sql.execute(`ALTER TABLE ${c.table} ADD COLUMN ${c.column} ${c.definition}`);
  }

  for (const ix of INDEXES) {
    if (await indexExists(sql, ix.table, ix.name)) continue;
    await sql.execute(`CREATE INDEX ${ix.name} ON ${ix.table} ${ix.columns}`);
  }
}
