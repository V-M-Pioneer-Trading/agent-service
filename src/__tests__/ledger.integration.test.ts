import { migrate } from "../db/migrate";
import { MysqlSql } from "../db/sql";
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

  ledgerScenarios("MySQL", async () => {
    const sql = new MysqlSql(config);
    await migrate(sql, () => undefined);
    for (const table of ["ledger", "ledger_entry"]) await sql.execute(`TRUNCATE TABLE ${table}`);
    return { store: new SqlLedgerStore(sql), stop: () => sql.close() };
  });
}
