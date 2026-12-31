import net from "node:net";
import os from "node:os";
import { MongoClient } from "mongodb";
import request from "supertest";
import { migrate } from "../db/migrate";
import type { HistoryStore, NewTransaction } from "../db/history";
import { openMongo } from "../db/mongo";
import { MongoHistoryStore } from "../db/mongoHistory";
import { MysqlSql, type Sql } from "../db/sql";
import { instantOfTime } from "../db/time";
import { GatewayClient } from "../gateway/client";
import { createTestApp, stubCentre } from "../testSupport/createTestApp";
import { FakeGame } from "../testSupport/fakeGame";
import { FakeSql } from "../testSupport/fakeSql";
import { MemoryHistoryStore } from "../testSupport/memoryHistory";

// Against a real MongoDB replica set when TEST_MONGODB_URI is set, and the copy also against a real MySQL when
// TEST_MYSQL_HOST is (the `test` job of container.yml has both). Both databases here are this file's own to empty.
const uri = process.env.TEST_MONGODB_URI;
const mysqlHost = process.env.TEST_MYSQL_HOST;
const mysql = {
  host: mysqlHost ?? "",
  port: process.env.TEST_MYSQL_PORT ?? "3306",
  user: "root",
  password: process.env.TEST_MYSQL_PASSWORD ?? "example",
  database: `${process.env.TEST_MYSQL_DATABASE ?? "vnm-agent-db"}-history`,
};

const WRITER = { state: "active", identity: { sub: "u", kind: "operator", scopes: ["fleet:control"] } } as const;
const SALE = '{"data":{"agent":{"symbol":"A","credits":5},"transaction":{"shipSymbol":"S-1","waypointSymbol":"W","tradeSymbol":"IRON","type":"SELL","units":1,"pricePerUnit":1,"totalPrice":1,"timestamp":"2026-03-04T05:06:07Z"}}}';
const at = (stamp: string) => instantOfTime(stamp);
const trade = (over: Partial<NewTransaction> = {}): NewTransaction => ({
  type: "SELL", shipSymbol: "Ship-É1", waypointSymbol: "W", shipType: null, tradeSymbol: "T", units: 1n, pricePerUnit: 2n,
  totalPrice: 9007199254740993n, agentCredits: -9007199254740995n, occurredAt: at("2026-03-04T05:06:07Z"), ...over,
});

const settings = { srvHost: "", uri: uri ?? "" };
// Never `agent`: these tests drop it, and a developer's own history is in that one.
const DATABASE = "agent-history-test";
const open = (sql: Sql = new FakeSql(), log: string[] = []): MongoHistoryStore => new MongoHistoryStore(openMongo(settings, () => undefined), sql, (l) => log.push(l), DATABASE);

async function dropDatabase(): Promise<void> {
  const client = new MongoClient(settings.uri, { runtimeAdapters: { os } });
  try {
    await client.db(DATABASE).dropDatabase();
  } finally {
    await client.close();
  }
}

async function documents(collection: string): Promise<Record<string, unknown>[]> {
  const client = new MongoClient(settings.uri, { runtimeAdapters: { os } });
  try {
    return await client.db(DATABASE).collection(collection).find({}, { projection: { _id: 0 } }).toArray();
  } finally {
    await client.close();
  }
}

/** One scenario set, against the memory store the other tests use and against MongoDB. */
function scenarios(make: () => HistoryStore): void {
  it("answers newest first, rows of one second newest recorded first, int64 exactly and unset members absent", async () => {
    const store = make();
    await store.insertTransaction(trade({ tradeSymbol: "A" }));
    await store.insertTransaction(trade({ tradeSymbol: "B" }));
    await store.insertTransaction(trade({ type: "SHIP_PURCHASE", shipType: "P", tradeSymbol: null, units: null, pricePerUnit: null, occurredAt: at("2026-03-04T05:06:06.6Z") }));
    await store.insertTransaction(trade({ tradeSymbol: "OLD", occurredAt: at("2026-03-04T05:00:00Z") }));
    const rows = await store.listTransactions({ shipSymbol: "", type: null, limit: 10 });
    expect(rows.map((r) => r.tradeSymbol ?? r.shipType)).toEqual(["P", "B", "A", "OLD"]);
    expect(rows[0]).toEqual({ type: "SHIP_PURCHASE", shipSymbol: "Ship-É1", waypointSymbol: "W", shipType: "P", totalPrice: 9007199254740993n, agentCredits: -9007199254740995n, occurredAt: "2026-03-04T05:06:07Z" });
    expect((await store.listTransactions({ shipSymbol: "", type: null, limit: 2 })).map((r) => r.tradeSymbol ?? r.shipType)).toEqual(["P", "B"]);
    expect(await store.listTransactions({ shipSymbol: "", type: "SHIP_PURCHASE", limit: 10 })).toHaveLength(1);
  });

  it("matches a ship without regard to case or accents, and returns the stored spelling", async () => {
    const store = make();
    await store.insertTransaction(trade());
    await store.insertTransaction(trade({ shipSymbol: "Ship-E1-2" }));
    for (const asked of ["ship-é1", "SHIP-É1", "ship-e1"]) {
      expect((await store.listTransactions({ shipSymbol: asked, type: "SELL", limit: 10 })).map((r) => r.shipSymbol)).toEqual(["Ship-É1"]);
    }
    expect(await store.listTransactions({ shipSymbol: "Ship", type: null, limit: 10 })).toEqual([]);
    expect(await store.listTransactions({ shipSymbol: Buffer.from([0xff]), type: null, limit: 10 })).toEqual([]);
  });

  it("answers a contract's deliveries oldest first, the id matched without regard to case", async () => {
    const store = make();
    const delivery = { contractId: "Abc", shipSymbol: "S", tradeSymbol: "LATE", units: 5n, deliveredAt: at("2026-03-04T05:06:09Z") };
    await store.insertDelivery(delivery);
    await store.insertDelivery({ ...delivery, tradeSymbol: "FIRST", deliveredAt: at("2026-03-04T05:06:07Z") });
    await store.insertDelivery({ ...delivery, tradeSymbol: "SECOND", deliveredAt: at("2026-03-04T05:06:07Z") });
    await store.insertDelivery({ ...delivery, contractId: "other" });
    const rows = await store.deliveriesForContract("aBC");
    expect(rows.map((r) => r.tradeSymbol)).toEqual(["FIRST", "SECOND", "LATE"]);
    expect(rows[0]).toEqual({ contractId: "Abc", shipSymbol: "S", tradeSymbol: "FIRST", units: 5n, deliveredAt: "2026-03-04T05:06:07Z" });
    expect(await store.deliveriesForContract(Buffer.from([0xff]))).toEqual([]);
  });
}

describe("the history in memory", () => {
  scenarios(() => new MemoryHistoryStore());
});

(uri === undefined ? describe.skip : describe)("the history in MongoDB", () => {
  const stores: MongoHistoryStore[] = [];
  const make = (sql?: Sql, log?: string[]): MongoHistoryStore => {
    const store = open(sql, log);
    stores.push(store);
    return store;
  };
  beforeEach(dropDatabase);
  afterAll(async () => {
    await Promise.all(stores.map((s) => s.stop()));
  });

  scenarios(() => make());

  it("keeps one row per contract id whatever its case, with the latest state", async () => {
    const store = make();
    const contract = { id: "Abc", factionSymbol: "COSMIC", type: "PROCUREMENT", accepted: true, fulfilled: false, rawJson: '{"a":1}', updatedAt: at("2026-03-04T05:06:07Z") };
    await store.upsertContract(contract);
    await store.upsertContract({ ...contract, id: "ABC", type: "OTHER", fulfilled: true, rawJson: '{"a":2}' });
    expect(await documents("contracts")).toEqual([
      { id: "Abc", factionSymbol: "COSMIC", type: "PROCUREMENT", accepted: true, fulfilled: true, rawJson: '{"a":2}', updatedAt: new Date("2026-03-04T05:06:07Z") },
    ]);
  });

  it("works once MongoDB can be reached, with the client made while it could not", async () => {
    const target = new URL(settings.uri);
    let up = false;
    const proxy = net.createServer((from) => {
      if (!up) return void from.destroy();
      const to = net.connect(Number(target.port), target.hostname);
      from.pipe(to).pipe(from);
      for (const s of [from, to]) s.on("error", () => { from.destroy(); to.destroy(); });
    });
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
    const { port } = proxy.address() as net.AddressInfo;
    const log: string[] = [];
    const store = new MongoHistoryStore(openMongo({ srvHost: "", uri: `mongodb://127.0.0.1:${String(port)}/?directConnection=true` }, () => undefined), new FakeSql(), (l) => log.push(l), DATABASE);
    try {
      store.start(100);
      await expect(store.listTransactions({ shipSymbol: "", type: null, limit: 1 })).rejects.toThrow("the history store is unavailable");
      up = true;
      while (!log.some((l) => l.includes("the history is copied"))) await new Promise((r) => setTimeout(r, 50));
      expect(log.filter((l) => l.startsWith("history: not ready"))).toHaveLength(1);
      expect(await store.listTransactions({ shipSymbol: "", type: null, limit: 1 })).toEqual([]);
    } finally {
      await store.stop();
      proxy.close();
    }
  }, 30_000);

  it("answers a sale in time while the store takes no write, logs the row, and keeps it once when the write lands", async () => {
    const game = new FakeGame();
    const url = await game.listen();
    game.script["POST /proxy/my/ships/S-1/sell"] = SALE;
    const logged: string[] = [];
    const history = make(undefined, logged);
    const { app } = createTestApp({ history, gateway: new GatewayClient(`${url}/proxy`), errorLog: (l) => logged.push(l) }, stubCentre(WRITER));
    const admin = new MongoClient(settings.uri, { runtimeAdapters: { os } });
    try {
      // Connected, indexed and copied before the store stops taking writes.
      expect(await history.listTransactions({ shipSymbol: "", type: null, limit: 1 })).toEqual([]);
      await admin.db("admin").command({ fsync: 1, lock: true });
      try {
        const started = Date.now();
        const sale = await request(app).post("/api/agent/v1/ships/S-1/sell").set("Authorization", "Bearer t").send('{"symbol":"IRON","units":1}');
        expect(sale.status).toBe(200);
        expect(Date.now() - started).toBeLessThan(5000);
        expect(logged.join("\n")).toMatch(/failed to persist SELL transaction for S-1: .*"totalPrice":"1"/);
      } finally {
        await admin.db("admin").command({ fsyncUnlock: 1 });
      }
      while (!logged.some((l) => l.startsWith("history write landed"))) await new Promise((r) => setTimeout(r, 50));
      expect(await documents("transactions")).toHaveLength(1);
    } finally {
      await admin.close();
      await game.close();
    }
  }, 60_000);
});

(uri === undefined || mysqlHost === undefined ? describe.skip : describe)("the one-off copy from MySQL", () => {
  let sql: MysqlSql;
  const stores: MongoHistoryStore[] = [];
  const make = (from: Sql, log: string[] = []): MongoHistoryStore => {
    const store = open(from, log);
    stores.push(store);
    return store;
  };
  /** More than one batch of trades. */
  const TRADES = 1203;

  beforeAll(async () => {
    const admin = new MysqlSql({ ...mysql, database: "mysql" });
    try {
      await admin.execute(`DROP DATABASE IF EXISTS \`${mysql.database}\``);
      await admin.execute(`CREATE DATABASE \`${mysql.database}\``);
    } finally {
      await admin.close();
    }
    sql = new MysqlSql(mysql);
    await migrate(sql, () => undefined);
    const rows = Array.from({ length: TRADES }, (_, i) => `('SELL','SHIP-1','W',NULL,'T',${String(i)},1,9007199254740993,${String(i)},'2026-03-04 05:06:07')`);
    await sql.execute(`INSERT INTO transactions (type, ship_symbol, waypoint_symbol, ship_type, trade_symbol, units, price_per_unit, total_price, agent_credits, occurred_at) VALUES ${rows.join(",")}`);
    await sql.execute("INSERT INTO contract_deliveries (contract_id, ship_symbol, trade_symbol, units, delivered_at) VALUES ('C-1','S','ÉÜ日本',5,'2026-03-04 05:06:07'), ('C-1','S','B',6,'2026-03-04 05:06:07')");
    await sql.execute(`INSERT INTO contracts (id, faction_symbol, type, accepted, fulfilled, raw_json, updated_at) VALUES ('C-1','COSMIC','PROCUREMENT',1,0,'{"big":9007199254740993}','2026-03-04 05:06:07')`);
  }, 60_000);
  beforeEach(dropDatabase);
  afterAll(async () => {
    await Promise.all(stores.map((s) => s.stop()));
    await sql.close();
  });

  const all = (store: HistoryStore) => store.listTransactions({ shipSymbol: "", type: null, limit: TRADES + 10 });
  const units = async (store: HistoryStore): Promise<number[]> => (await all(store)).map((r) => Number(r.units));
  const everyTrade = Array.from({ length: TRADES }, (_, i) => TRADES - 1 - i);

  it("copies every row once, field for field, and says the counts; a second start copies nothing", async () => {
    const log: string[] = [];
    const store = make(sql, log);
    const rows = await all(store);
    expect(rows.map((r) => Number(r.units))).toEqual(everyTrade);
    expect(rows.at(-1)).toEqual({ type: "SELL", shipSymbol: "SHIP-1", waypointSymbol: "W", tradeSymbol: "T", units: 0n, pricePerUnit: 1n, totalPrice: 9007199254740993n, agentCredits: 0n, occurredAt: "2026-03-04T05:06:07Z" });
    expect((await store.deliveriesForContract("c-1")).map((d) => d.tradeSymbol)).toEqual(["ÉÜ日本", "B"]);
    expect(await documents("contracts")).toEqual([
      { id: "C-1", factionSymbol: "COSMIC", type: "PROCUREMENT", accepted: true, fulfilled: false, rawJson: '{"big": 9007199254740993}', updatedAt: new Date("2026-03-04T05:06:07Z") },
    ]);
    expect(log.join("\n")).toMatch(
      /history copied from MySQL in \d+ ms: transactions mysql=1203 mongodb=1203, contractDeliveries mysql=2 mongodb=2, contracts mysql=1 mongodb=1; 13 sampled rows match field for field/,
    );

    const reads: string[] = [];
    const spy: Sql = { ...passThrough(sql), execute: (s, p) => (reads.push(s), sql.execute(s, p)) };
    const second: string[] = [];
    expect(await all(make(spy, second))).toHaveLength(TRADES);
    expect(reads).toEqual([]);
    expect(second.join("\n")).toContain("(transactions=1203 contractDeliveries=2 contracts=1): nothing to copy");
  }, 60_000);

  it("after a failure half way, fails reads until a run succeeds, which loses and doubles nothing", async () => {
    let broken = true;
    const flaky: Sql = {
      ...passThrough(sql),
      execute: (s, p) => (broken && s.includes("FROM contract_deliveries") ? Promise.reject(new Error("gone away")) : sql.execute(s, p)),
    };
    const store = make(flaky);
    await expect(all(store)).rejects.toThrow("the history store is unavailable");
    expect(await documents("transactions")).toHaveLength(TRADES);
    broken = false;
    expect(await units(store)).toEqual(everyTrade);
    expect(await store.deliveriesForContract("C-1")).toHaveLength(2);
  }, 60_000);

  it("keeps a trade and a newer contract state recorded while it runs", async () => {
    let written = false;
    const racing: Sql = {
      ...passThrough(sql),
      execute: async (s, p) => {
        if (!written && s.includes("FROM contract_deliveries")) {
          written = true;
          await store.insertTransaction(trade({ shipSymbol: "NEW", units: 7000n, occurredAt: at("2026-04-01T00:00:00Z") }));
          await store.upsertContract({ id: "c-1", factionSymbol: "COSMIC", type: "PROCUREMENT", accepted: true, fulfilled: true, rawJson: "{}", updatedAt: at("2026-04-01T00:00:00Z") });
        }
        return sql.execute(s, p);
      },
    };
    const store = make(racing);
    expect(await units(store)).toEqual([7000, ...everyTrade]);
    expect(await documents("contracts")).toMatchObject([{ fulfilled: true, rawJson: "{}" }]);
  }, 60_000);
});

/** A `Sql` whose methods are the real one's, so that a test can replace `execute`. */
function passThrough(sql: Sql): Sql {
  return { execute: (s, p) => sql.execute(s, p), transaction: (fn) => sql.transaction(fn), ping: () => sql.ping(), close: () => sql.close() };
}
