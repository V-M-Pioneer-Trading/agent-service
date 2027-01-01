import net from "node:net";
import os from "node:os";
import { MongoClient } from "mongodb";
import request from "supertest";
import type { HistoryStore, NewTransaction } from "../db/history";
import { openMongo } from "../db/mongo";
import { MongoHistoryStore } from "../db/mongoHistory";
import { instantOfTime } from "../db/time";
import { GatewayClient } from "../gateway/client";
import { createTestApp, stubCentre } from "../testSupport/createTestApp";
import { mongoProxy } from "../testSupport/mongoProxy";
import { FakeGame } from "../testSupport/fakeGame";
import { MemoryHistoryStore } from "../testSupport/memoryHistory";

// Against a real MongoDB replica set when TEST_MONGODB_URI is set. The database is this file's own to empty.
const uri = process.env.TEST_MONGODB_URI;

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
const open = (log: string[] = []): MongoHistoryStore => new MongoHistoryStore(openMongo(settings, () => undefined), (l) => log.push(l), DATABASE);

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
  const make = (log?: string[]): MongoHistoryStore => {
    const store = open(log);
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
    const store = new MongoHistoryStore(openMongo({ srvHost: "", uri: `mongodb://127.0.0.1:${String(port)}/?directConnection=true` }, () => undefined), (l) => log.push(l), DATABASE);
    try {
      store.start(100);
      await expect(store.listTransactions({ shipSymbol: "", type: null, limit: 1 })).rejects.toThrow("the history store is unavailable");
      up = true;
      while (!log.some((l) => l.includes("the store is reachable"))) await new Promise((r) => setTimeout(r, 50));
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
    // This store alone is slowed: a lock on the server would stop every other test file's writes too, and queues behind the
    // locks ledgerStuck's cut transactions leave, for longer than this test may run.
    const proxy = await mongoProxy(new URL(settings.uri));
    const history = new MongoHistoryStore(openMongo({ srvHost: "", uri: proxy.url }, () => undefined), (l) => logged.push(l), DATABASE);
    stores.push(history);
    const { app } = createTestApp({ history, gateway: new GatewayClient(`${url}/proxy`), errorLog: (l) => logged.push(l) }, stubCentre(WRITER));
    try {
      // Connected and indexed before the store turns slow.
      expect(await history.listTransactions({ shipSymbol: "", type: null, limit: 1 })).toEqual([]);
      proxy.slow(4000);
      try {
        const started = Date.now();
        const sale = await request(app).post("/api/agent/v1/ships/S-1/sell").set("Authorization", "Bearer t").send('{"symbol":"IRON","units":1}');
        expect(sale.status).toBe(200);
        expect(Date.now() - started).toBeLessThan(5000);
        expect(logged.join("\n")).toMatch(/failed to persist SELL transaction for S-1: .*"totalPrice":"1"/);
      } finally {
        proxy.slow(0);
      }
      while (!logged.some((l) => l.startsWith("history write landed"))) await new Promise((r) => setTimeout(r, 50));
      expect(await documents("transactions")).toHaveLength(1);
    } finally {
      await history.stop();
      await proxy.close();
      await game.close();
    }
  }, 60_000);
});
