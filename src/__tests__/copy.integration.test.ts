import { SqlCopyStore } from "../copy/store";
import { migrate } from "../db/migrate";
import { MysqlSql } from "../db/sql";
import { copyScenarios } from "../testSupport/copyScenarios";

// The copy's scenarios on a real MySQL, when TEST_MYSQL_HOST is set (see mysql.integration.test.ts). The copy tables are emptied
// before each scenario; the history tables are not touched.
const host = process.env.TEST_MYSQL_HOST;
const config = {
  host: host ?? "",
  port: process.env.TEST_MYSQL_PORT ?? "3306",
  user: "root",
  password: process.env.TEST_MYSQL_PASSWORD ?? "example",
  database: process.env.TEST_MYSQL_DATABASE ?? "vnm-agent-db",
};
const TABLES = ["copy_ship", "copy_contract", "copy_agent", "copy_state", "copy_difference"];

if (host === undefined) {
  describe.skip("the stored copy on MySQL", () => {
    it("needs TEST_MYSQL_HOST", () => undefined);
  });
} else {
  jest.setTimeout(30000);

  copyScenarios("MySQL", async () => {
    const sql = new MysqlSql(config);
    await migrate(sql, () => undefined);
    for (const table of TABLES) await sql.execute(`TRUNCATE TABLE ${table}`);
    return { store: new SqlCopyStore(sql), stop: () => sql.close() };
  });

  describe("the copy's schema on MySQL", () => {
    it("migrates twice without a change, and the tables exist", async () => {
      const sql = new MysqlSql(config);
      try {
        await migrate(sql, () => undefined);
        await migrate(sql, () => undefined);
        const rows = await sql.execute("SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME LIKE 'copy\\_%'");
        expect(Number(rows[0]?.[0])).toBe(5);
      } finally {
        await sql.close();
      }
    });

    it("keeps member order and an int64 beyond 2^53 in a doc, which a JSON column would not", async () => {
      const sql = new MysqlSql(config);
      try {
        await migrate(sql, () => undefined);
        await sql.execute("TRUNCATE TABLE copy_agent");
        const store = new SqlCopyStore(sql);
        const doc = '{"z":9007199254740993,"a":1}';
        await store.putAgent({ symbol: "A", doc, answeredAt: Date.parse("2026-12-13T12:00:00.123Z") });
        expect(await store.agent()).toEqual({ symbol: "A", doc, answeredAt: Date.parse("2026-12-13T12:00:00.123Z") });
      } finally {
        await sql.close();
      }
    });
  });
}
