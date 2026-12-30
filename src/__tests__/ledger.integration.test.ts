import { Mutex } from "../copy/mutex";
import { CopyReader } from "../copy/read";
import { SqlCopyStore } from "../copy/store";
import { migrate, SCHEMA } from "../db/migrate";
import { MysqlSql, type Sql } from "../db/sql";
import { Earnings } from "../ledger/earnings";
import { SqlLedgerStore } from "../ledger/store";
import { ledgerScenarios } from "../testSupport/ledgerScenarios";

// The ledger's scenarios on a real MySQL, when TEST_MYSQL_HOST is set (see mysql.integration.test.ts). In a database of its own:
// the other integration files migrate theirs at the same time, and the migration takes no lock. Emptied before each scenario.
const host = process.env.TEST_MYSQL_HOST;
const config = {
  host: host ?? "",
  port: process.env.TEST_MYSQL_PORT ?? "3306",
  user: "root",
  password: process.env.TEST_MYSQL_PASSWORD ?? "example",
  database: `${process.env.TEST_MYSQL_DATABASE ?? "vnm-agent-db"}-ledger`,
};

if (host === undefined) {
  describe.skip("the money ledger on MySQL", () => {
    it("needs TEST_MYSQL_HOST", () => undefined);
  });
} else {
  jest.setTimeout(30000);

  beforeAll(async () => {
    const admin = new MysqlSql({ ...config, database: "mysql" });
    try {
      await admin.execute(`CREATE DATABASE IF NOT EXISTS \`${config.database}\``);
    } finally {
      await admin.close();
    }
  });

  it("labels and contract ids that differ only in case stay apart", async () => {
    const sql = new MysqlSql(config);
    try {
      await migrate(sql, () => undefined);
      await sql.execute("TRUNCATE TABLE ledger_entry");
      for (const [key, value] of [["a", "Run-a"], ["b", "run-A"]] as const) {
        await sql.execute(
          `INSERT INTO ledger_entry (ledger_id, movement_key, type, class, amount, credits_after, occurred_at, received_at, contract_id, label_kind, label_cycle, label_contract)
			VALUES (1, ?, 'sale', 'work', 1, 1, '2026-12-13', '2026-12-13', ?, ?, ?, ?)`,
          [key, value, value, value, value],
        );
      }
      for (const column of ["contract_id", "label_kind", "label_cycle", "label_contract"]) {
        expect([column, (await sql.execute(`SELECT ${column} FROM ledger_entry GROUP BY ${column}`)).length]).toEqual([column, 2]);
      }
    } finally {
      await sql.close();
    }
  });

  it("migrates a database of the schema before routes, rows and all, more than once, and the previous image's insert goes on", async () => {
    const sql = new MysqlSql(config);
    // Every statement the previous image sends names its columns: this is its insert.
    const before = (key: string): Promise<unknown> =>
      sql.execute(
        `INSERT INTO ledger_entry (ledger_id, movement_key, type, class, amount, credits_after, occurred_at, received_at, ship_symbol, waypoint_symbol, subject, units, contract_id, label_kind, label_cycle, label_contract)
		VALUES (1, ?, 'sale', 'work', 1, 1, '2026-12-13', '2026-12-13', 'S-1', 'W', 'IRON', 1, NULL, 'mining', 'm-1', NULL)`,
        [key],
      );
    try {
      for (const table of ["ledger_entry", "ledger_cycle"]) await sql.execute(`DROP TABLE IF EXISTS ${table}`);
      await sql.execute(SCHEMA.find((s) => s.includes("EXISTS ledger_entry")) ?? "");
      await before("a");
      await migrate(sql, () => undefined);
      await migrate(sql, () => undefined);
      await before("b");
      const entries = await new SqlLedgerStore(sql).entries(1n);
      expect(entries.map((e) => [e.movementKey, e.routeFrom, e.routeTo, e.routeGood])).toEqual([["a", null, null, null], ["b", null, null, null]]);
      const indexes = await sql.execute("SELECT DISTINCT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'ledger_entry' AND INDEX_NAME LIKE 'idx%' ORDER BY INDEX_NAME");
      expect(indexes.map((r) => String(r[0]))).toEqual(["idx_ledger_entry_cycle", "idx_ledger_entry_received"]);
    } finally {
      await sql.close();
    }
  });

  /** A pool of one: whatever takes a second connection while it holds one waits for ever. */
  const poolOfOne = (sql: Sql): Sql => {
    const connection = new Mutex();
    return {
      execute: (text, params) => connection.run(() => sql.execute(text, params)),
      transaction: (fn) => connection.run(() => sql.transaction(fn)),
      ping: () => sql.ping(),
      close: () => sql.close(),
    };
  };

  it("all earnings reads answer on a pool of one connection", async () => {
    const sql = new MysqlSql(config);
    try {
      await migrate(sql, () => undefined);
      for (const table of ["ledger", "ledger_entry", "ledger_cycle", "copy_agent"]) await sql.execute(`TRUNCATE TABLE ${table}`);
      await sql.execute("INSERT INTO copy_agent (id, symbol, doc, answered_at) VALUES (1, 'MINE', ?, '2026-12-13')", ['{"symbol":"MINE","headquarters":"X1-A-1","credits":1}']);
      await sql.execute("INSERT INTO ledger (agent_symbol, headquarters, counts_since, opening_credits, accounted_credits) VALUES ('MINE', 'X1-A-1', '2026-12-13', 0, 7)");
      await sql.execute(
        `INSERT INTO ledger_entry (ledger_id, movement_key, type, class, amount, credits_after, occurred_at, received_at, ship_symbol, contract_id, label_kind, label_cycle)
		VALUES (LAST_INSERT_ID(), 'a', 'sale', 'work', 7, 7, '2026-12-13 01:00:00', '2026-12-13 01:00:00', 'S-1', 'C-1', 'mining', 'm-1')`,
      );
      const one = poolOfOne(sql);
      const copy = new CopyReader(new SqlCopyStore(one));
      const earnings = new Earnings({ store: new SqlLedgerStore(one), agent: () => copy.owner(), clock: () => Date.parse("2026-12-13T02:00:00Z") });
      const [fleet, ships, kinds, contracts, cycle] = await Promise.all([earnings.fleet(168), earnings.ships(6), earnings.kinds(6), earnings.contracts(), earnings.cycle("m-1")]);
      expect([fleet.total.money?.net, ships.ships[0]?.money.net, kinds.kinds[0]?.money.net, contracts.contracts[0]?.sales, cycle.money?.net]).toEqual([7n, 7n, 7n, 7n, 7n]);
      expect([fleet.labelledSince, fleet.buckets[0]?.money?.net, cycle.firstEntryAt]).toEqual(["2026-12-13T01:00:00Z", 7n, "2026-12-13T01:00:00Z"]);
      await earnings.report({ kind: "mining", cycle: "m-1", contract: null, from: "F", to: "M", good: null }, Date.parse("2026-12-13T01:59:00Z"));
      const texts = await Promise.all([earnings.routes("1h"), earnings.routes("6h"), earnings.routes("reset")]);
      const all = texts.map((t) => JSON.parse(t.toString()) as { total: { net: number } | null; rows: unknown[] });
      expect(all.map((a) => [a.total?.net, a.rows.length])).toEqual([[7, 1], [7, 1], [7, 1]]);
      expect(all[2]?.rows[0]).toMatchObject({ row: "route", from: "F", to: "M", cycles: 1, averageSeconds: 60 });
    } finally {
      await sql.close();
    }
  });

  ledgerScenarios("MySQL", async () => {
    const sql = new MysqlSql(config);
    await migrate(sql, () => undefined);
    for (const table of ["ledger", "ledger_entry", "ledger_cycle"]) await sql.execute(`TRUNCATE TABLE ${table}`);
    return { store: new SqlLedgerStore(sql), stop: () => sql.close() };
  });
}
