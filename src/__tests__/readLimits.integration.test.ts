import type { Server } from "node:http";
import request from "supertest";
import { Copy } from "../copy";
import { SqlCopyStore } from "../copy/store";
import { HistoryStore } from "../db/history";
import { migrate } from "../db/migrate";
import { MysqlSql, type Sql } from "../db/sql";
import { GatewayClient } from "../gateway/client";
import { MAX_WAITING_COPY_READS, MAX_WAITING_READS } from "../http/readQueue";
import { Ledger } from "../ledger";
import { Earnings } from "../ledger/earnings";
import { SqlLedgerStore } from "../ledger/store";
import { Rank } from "../rank";
import { SqlRankStore } from "../rank/store";
import { createTestApp, stubCentre } from "../testSupport/createTestApp";
import { agent, FakeGame, ship } from "../testSupport/fakeGame";

// The writes beside public reads that are all busy, on a real MySQL (meta#533), when TEST_MYSQL_HOST is set (see
// mysql.integration.test.ts), in a database of its own. Each read first holds a connection for a while.
const host = process.env.TEST_MYSQL_HOST;
const config = {
  host: host ?? "",
  port: process.env.TEST_MYSQL_PORT ?? "3306",
  user: "root",
  password: process.env.TEST_MYSQL_PASSWORD ?? "example",
  database: `${process.env.TEST_MYSQL_DATABASE ?? "vnm-agent-db"}-limits`,
};
const API = "/api/agent/v1";
const HELD_SECONDS = 3;

(host === undefined ? describe.skip : describe)("the trades beside full public reads on MySQL", () => {
  let sql: MysqlSql;
  let game: FakeGame;
  let server: Server;
  let slow = false;
  let holding = 0;
  let arrived = 0;

  const occupy = async (): Promise<void> => {
    if (!slow) return;
    holding++;
    await sql.execute(`SELECT SLEEP(${String(HELD_SECONDS)})`);
  };
  const slowed = <T extends object>(target: T, methods: readonly string[]): T =>
    new Proxy(target, {
      get(of, name) {
        const value = Reflect.get(of, name) as unknown;
        if (typeof value !== "function") return value;
        const bound = value.bind(of) as (...args: unknown[]) => Promise<unknown>;
        if (typeof name !== "string" || !methods.includes(name)) return bound;
        return async (...args: unknown[]) => {
          await occupy();
          return bound(...args);
        };
      },
    });

  beforeAll(async () => {
    const admin = new MysqlSql({ ...config, database: "mysql" });
    try {
      await admin.execute(`CREATE DATABASE IF NOT EXISTS \`${config.database}\``);
    } finally {
      await admin.close();
    }
    sql = new MysqlSql(config);
    await migrate(sql, () => undefined);

    const store = new SqlCopyStore(sql);
    await store.putAgent({ symbol: "MINE", doc: JSON.stringify(agent("MINE", 1000)), answeredAt: 0 });
    await store.put("ship", { key: "S-1", position: 0, doc: JSON.stringify(ship("S-1")), answeredAt: 0 });

    game = new FakeGame();
    const url = await game.listen();
    game.script["POST /proxy/my/ships/S-1/sell"] = JSON.stringify({ data: { agent: agent("MINE", 1100), transaction: { shipSymbol: "S-1", waypointSymbol: "W", tradeSymbol: "IRON", type: "SELL", units: 1, pricePerUnit: 100, totalPrice: 100, timestamp: "2026-12-13T12:00:00Z" } } });
    const gateway = new GatewayClient(`${url}/proxy`);
    const copyStore = slowed(store, ["rows", "row", "lastReconciledAt", "differences"]);
    const ledger = new SqlLedgerStore(sql);
    const copy = new Copy({ store: copyStore, ledger: new Ledger(ledger, () => undefined), gateway, log: () => undefined });
    const historySql: Sql = {
      execute: async (statement, params) => {
        if (/^\s*SELECT/.test(statement)) await occupy();
        return sql.execute(statement, params);
      },
      transaction: (fn) => sql.transaction(fn),
      ping: () => sql.ping(),
      close: () => Promise.resolve(),
    };
    const { app } = createTestApp(
      {
        gateway,
        copy,
        history: new HistoryStore(historySql),
        earnings: new Earnings({ store: ledger, agent: async () => { await occupy(); return null; } }),
        rank: new Rank({ store: slowed(new SqlRankStore(sql), ["read"]), gateway, ourSymbol: () => Promise.resolve(null) }),
        errorLog: (line) => { throw new Error(line); },
      },
      stubCentre({ state: "active", identity: { sub: "u", kind: "operator", scopes: ["fleet:control"] } }),
    );
    server = app.listen(0);
    await new Promise((resolve) => server.once("listening", resolve));
    server.on("request", () => arrived++);
  }, 60_000);

  afterAll(async () => {
    slow = false;
    server.closeAllConnections();
    server.close();
    await game.close();
    // The queries still sleeping end first.
    await new Promise((resolve) => setTimeout(resolve, (HELD_SECONDS + 1) * 1000));
    await sql.close();
  }, 60_000);

  const timed = async (): Promise<{ sale: number; apply: number }> => {
    const measure = async (path: string, body: string, status: number): Promise<number> => {
      const began = performance.now();
      const answer = await request(server).post(API + path).set("Authorization", "Bearer t").send(body);
      expect(answer.status).toBe(status);
      return performance.now() - began;
    };
    return {
      sale: await measure("/ships/S-1/sell", '{"symbol":"IRON","units":1}', 200),
      apply: await measure("/copy/apply", JSON.stringify({ method: "POST", path: "/my/ships/S-1/orbit", receivedAt: "2026-12-13T12:00:00Z", data: { nav: (ship("S-1") as { nav: unknown }).nav } }), 204),
    };
  };

  it("a sale and a copy update take about as long as without them", async () => {
    await timed(); // the first call of a connection pays for its handshake
    const without = await timed();

    slow = true;
    const reads: Promise<unknown>[] = [];
    const send = (path: string, times: number, headers: Record<string, string>): void => {
      for (let i = 0; i < times; i++) reads.push(request(server).get(API + path).set(headers).then(() => undefined, () => undefined));
    };
    const before = arrived;
    const edge = { "X-Forwarded-For": "203.0.113.9" };
    send("/copy/ships", MAX_WAITING_COPY_READS + 1, edge);
    send("/transactions", MAX_WAITING_READS + 1, edge);
    send("/earnings", MAX_WAITING_READS + 1, edge);
    send("/rank", MAX_WAITING_READS + 1, { ...edge, Authorization: "Bearer t" });
    // The reads of the copy that automation-service makes for its own public reads, at the same moment.
    send("/copy/ships", 1, {});
    send("/copy/ships/S-1", 1, {});
    send("/copy/contracts", 3, {});
    send("/copy/ships", 1, {});
    const all = MAX_WAITING_COPY_READS + 1 + 3 * (MAX_WAITING_READS + 1) + 6;
    // One connection per public queue and one per direct read.
    while (arrived < before + all || holding < 10) await new Promise((resolve) => setTimeout(resolve, 10));

    const loaded = await timed();
    process.stdout.write(`meta#533 ms without ${JSON.stringify(without)} with ${JSON.stringify(loaded)}\n`);
    // Waiting for a read would cost most of HELD_SECONDS.
    expect(loaded.sale).toBeLessThan(without.sale + 1000);
    expect(loaded.apply).toBeLessThan(without.apply + 1000);
    slow = false;
  }, 60_000);
});
