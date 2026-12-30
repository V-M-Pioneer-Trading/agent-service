import { migrate } from "../db/migrate";
import { MysqlSql } from "../db/sql";
import { SqlRankStore } from "../rank/store";

// The rank's row on a real MySQL, when TEST_MYSQL_HOST is set (see mysql.integration.test.ts), in a database of its own.
const host = process.env.TEST_MYSQL_HOST;
const config = {
  host: host ?? "",
  port: process.env.TEST_MYSQL_PORT ?? "3306",
  user: "root",
  password: process.env.TEST_MYSQL_PASSWORD ?? "example",
  database: `${process.env.TEST_MYSQL_DATABASE ?? "vnm-agent-db"}-rank`,
};

(host === undefined ? describe.skip : describe)("our rank on MySQL", () => {
  let sql: MysqlSql;
  const T0 = Date.parse("2026-12-13T12:00:00Z");
  const HOUR = 3_600_000;
  const ranking = { rank: 2, agents: 3, top: [{ symbol: "A", credits: 9007199254740993n }], computedAt: T0 };
  const dates = (resetDate: string | null, nextResetAt: string | null = null) => ({ resetDate, nextResetAt });

  beforeAll(async () => {
    const admin = new MysqlSql({ ...config, database: "mysql" });
    try {
      await admin.execute(`CREATE DATABASE IF NOT EXISTS \`${config.database}\``);
    } finally {
      await admin.close();
    }
    sql = new MysqlSql(config);
    await migrate(sql, () => undefined);
    await migrate(sql, () => undefined);
  });
  beforeEach(async () => {
    await sql.execute("DELETE FROM rank_state");
  });
  afterAll(async () => {
    await sql.close();
  });

  it("says nothing is stored on an empty table", async () => {
    expect(await new SqlRankStore(sql).read()).toEqual({ ranking: null, nextResetAt: null });
  });

  it("gives one claim an hour, also to a new process", async () => {
    expect(await new SqlRankStore(sql).claim(T0, T0 - HOUR)).toBe(0n);
    expect(await new SqlRankStore(sql).claim(T0 + HOUR - 1, T0 - 1)).toBeNull();
    expect(await new SqlRankStore(sql).claim(T0 + HOUR, T0)).toBe(0n);
  });

  it("keeps a ranking and the next reset, int64 credits exact, and drops the ranking at a later reset date", async () => {
    const store = new SqlRankStore(sql);
    await store.observe(dates("2026-12-13T00:00:00.000Z", "2026-12-20T00:00:00.000Z"));
    const generation = await store.claim(T0, T0 - HOUR);
    await store.save(generation ?? -1n, ranking);
    await store.observe(dates("2026-12-13T00:00:00.000Z"));
    expect(await store.read()).toEqual({ ranking, nextResetAt: Date.parse("2026-12-20T00:00:00Z") });

    await store.observe(dates("2026-12-20T00:00:00.000Z"));
    expect(await store.read()).toEqual({ ranking: null, nextResetAt: null });
    // The walk that began before the reset stores nothing; the next one does.
    await store.save(generation ?? -1n, ranking);
    expect((await store.read()).ranking).toBeNull();
    await store.save((await store.claim(T0 + HOUR, T0)) ?? -1n, ranking);
    expect((await store.read()).ranking).toEqual(ranking);
  });
});
