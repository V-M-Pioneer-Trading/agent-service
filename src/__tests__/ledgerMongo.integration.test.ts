/**
 * @file The ledger and the rank on a real MongoDB replica set (meta#574), when TEST_MONGODB_URI is set: the ledger's scenarios,
 * the rank's row, a transaction that is run again or whose commit answer is lost, and a store that is away. In a database of
 * its own, dropped before each test.
 */

import net from "node:net";
import type { MongoClient } from "mongodb";
import request from "supertest";
import { LedgerDatabase } from "../db/ledgerDatabase";
import { openMongo } from "../db/mongo";
import { Earnings } from "../ledger/earnings";
import { COUNTERS } from "../db/ledgerCollections";
import { MongoLedgerStore } from "../ledger/mongoStore";
import type { EntryRow, LedgerStore, NewLedger } from "../ledger/store";
import { Rank } from "../rank";
import { MongoRankStore } from "../rank/mongoStore";
import { createTestApp, noGateway } from "../testSupport/createTestApp";
import { FakeSql } from "../testSupport/fakeSql";
import { ledgerScenarios } from "../testSupport/ledgerScenarios";

const uri = process.env.TEST_MONGODB_URI;
const DB = "agent-ledger-test";
const T0 = Date.parse("2026-12-13T12:00:00.123Z");
const HOUR = 3_600_000;

const client = (url: string): MongoClient => {
  const made = openMongo({ srvHost: "", uri: url }, () => undefined);
  if (made === null) throw new Error("no client");
  return made;
};

const NEW: NewLedger = { agentSymbol: "MINE", headquarters: "X1-A-1", countsSince: T0, openingCredits: 9007199254740993n, openerGameTime: null };
const entry = (ledgerId: bigint, movementKey: string, amount = 1n): EntryRow => ({
  ledgerId, movementKey, type: "sale", class: "work", amount, creditsAfter: amount, occurredAt: T0, receivedAt: T0,
  shipSymbol: "S-1", waypointSymbol: null, subject: "IRON", units: 3_000_000_000n, contractId: null,
  labelKind: null, labelCycle: null, labelContract: null, routeFrom: null, routeTo: null, routeGood: null,
});

(uri === undefined ? describe.skip : describe)("the ledger and the rank on MongoDB", () => {
  jest.setTimeout(30_000);
  let admin: MongoClient;
  const open: { db: LedgerDatabase; client: MongoClient }[] = [];

  /** A process's way to the store: its own client, as after a restart. MySQL is empty, so the one-off copy brings nothing. */
  const connect = (url: string = uri ?? "", log: (line: string) => void = () => undefined): LedgerDatabase => {
    const c = client(url);
    const db = new LedgerDatabase(c, new FakeSql(), log, DB);
    open.push({ db, client: c });
    return db;
  };
  const shut = async (): Promise<void> => {
    for (const o of open.splice(0)) {
      await o.db.stop();
      await o.client.close();
    }
  };

  beforeAll(async () => {
    admin = client(uri ?? "");
    await admin.connect();
  });
  beforeEach(async () => {
    await admin.db(DB).dropDatabase();
  });
  afterEach(shut);
  afterAll(async () => {
    await admin.close();
  });

  ledgerScenarios("MongoDB", async () => {
    await admin.db(DB).dropDatabase();
    const db = connect();
    return { store: new MongoLedgerStore(db), stop: shut };
  });

  it("keeps int64 money, milliseconds and the order of entries across a restart", async () => {
    const store = new MongoLedgerStore(connect());
    const { id } = await store.open(NEW);
    await store.transaction((tx) => tx.add(entry(id, "a", -5_000_000_000n), 4n));
    await shut();
    const again = new MongoLedgerStore(connect());
    await again.transaction((tx) => tx.add(entry(id, "b"), 9007199254740995n));
    expect((await again.entries(id)).map((e) => [e.movementKey, e.amount, e.units, e.receivedAt])).toEqual([
      ["a", -5_000_000_000n, 3_000_000_000n, T0],
      ["b", 1n, 3_000_000_000n, T0],
    ]);
    expect(await again.ledgers()).toEqual([expect.objectContaining({ openingCredits: 9007199254740993n, accountedCredits: 9007199254740995n, countsSince: T0 })]);
  });

  it("drops a transaction that rejects, and refuses what the columns refused", async () => {
    const store = new MongoLedgerStore(connect());
    const { id } = await store.open(NEW);
    await expect(store.transaction(async (tx) => {
      await tx.add(entry(id, "a"), 1n);
      throw new Error("broken off");
    })).rejects.toThrow("broken off");
    await expect(store.transaction((tx) => tx.add({ ...entry(id, "b"), shipSymbol: "x".repeat(65) }, 1n))).rejects.toThrow("Data too long for column 'ship_symbol'");
    await expect(store.transaction((tx) => tx.add(entry(id, "c", 1n << 63n), 1n))).rejects.toThrow("Out of range value for column 'amount'");
    expect(await store.entries(id)).toEqual([]);
    expect((await store.ledgers())[0]?.accountedCredits).toBe(NEW.openingCredits);
  });

  it("does not add a movement key twice", async () => {
    const store = new MongoLedgerStore(connect());
    const { id } = await store.open(NEW);
    await store.transaction((tx) => tx.add(entry(id, "a"), 1n));
    await expect(store.transaction((tx) => tx.add(entry(id, "a"), 2n))).rejects.toThrow();
    expect(await store.entries(id)).toHaveLength(1);
    expect((await store.ledgers())[0]?.accountedCredits).toBe(1n);
  });

  it("runs a transaction again that lost a conflict, and books once", async () => {
    const store = new MongoLedgerStore(connect());
    const { id } = await store.open(NEW);
    await store.transaction((tx) => tx.add(entry(id, "first"), 1n));
    let runs = 0;
    await store.transaction(async (tx) => {
      runs++;
      await tx.has(id, "a");
      // Another writer takes the counter after this transaction has read its state.
      if (runs === 1) await admin.db(DB).collection<{ _id: string; seq: number }>(COUNTERS).updateOne({ _id: "ledgerEntry" }, { $inc: { seq: 1 } });
      await tx.add(entry(id, "a"), 2n);
    });
    expect(runs).toBeGreaterThan(1);
    expect((await store.entries(id)).map((e) => e.movementKey)).toEqual(["first", "a"]);
  });

  it("books once when the answer of the commit is lost", async () => {
    const proxy = await lossyProxy(new URL(uri ?? ""));
    const store = new MongoLedgerStore(connect(proxy.url));
    const { id } = await store.open(NEW);
    proxy.loseNextCommitAnswer();
    await store.transaction((tx) => tx.add(entry(id, "a"), 1n));
    expect(proxy.lost()).toBe(1);
    expect(await store.entries(id)).toHaveLength(1);
    await shut();
    await proxy.close();
  });

  describe("our rank", () => {
    const ranking = { rank: 2, agents: 3, top: [{ symbol: "A", credits: 9007199254740993n }], computedAt: T0 };
    const dates = (resetDate: string | null, nextResetAt: string | null = null) => ({ resetDate, nextResetAt });

    it("says nothing is stored on an empty store", async () => {
      expect(await new MongoRankStore(connect()).read()).toEqual({ ranking: null, nextResetAt: null });
    });

    it("gives one claim an hour, also to a new process", async () => {
      expect(await new MongoRankStore(connect()).claim(T0, T0 - HOUR)).toBe(0n);
      expect(await new MongoRankStore(connect()).claim(T0 + HOUR - 1, T0 - 1)).toBeNull();
      expect(await new MongoRankStore(connect()).claim(T0 + HOUR, T0)).toBe(0n);
    });

    it("keeps a ranking and the next reset, int64 credits exact, and drops the ranking at a later reset date", async () => {
      const store = new MongoRankStore(connect());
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
});

describe.each([
  ["with no setting", null],
  ["with MongoDB unreachable", "mongodb://127.0.0.1:1/?directConnection=true"],
])("the ledger %s", (_name, url) => {
  let db: LedgerDatabase;
  let c: MongoClient | null;
  let store: LedgerStore;
  beforeAll(() => {
    c = url === null ? null : client(url);
    db = new LedgerDatabase(c, new FakeSql(), () => undefined, DB);
    db.start();
    store = new MongoLedgerStore(db);
  });
  afterAll(async () => {
    await db.stop();
    await c?.close();
  });

  it("fails reads and writes within the limits, and health says so while the service goes on", async () => {
    const rank = new Rank({ store: new MongoRankStore(db), gateway: noGateway, ourSymbol: () => Promise.resolve(null) });
    const earnings = new Earnings({ store, agent: () => Promise.resolve({ symbol: "MINE", headquarters: "X1-A-1" }) });
    const { app } = createTestApp({ earnings, rank, storeReachable: () => db.reachable(), errorLog: () => undefined });
    const quiet = jest.spyOn(console, "error").mockImplementation(() => undefined);
    const started = Date.now();
    expect((await request(app).get("/api/agent/v1/earnings")).status).toBe(500);
    expect((await request(app).get("/api/agent/v1/rank")).status).toBe(500);
    await expect(store.transaction((tx) => tx.ledgers())).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(15_000);
    const health = await request(app).get("/api/agent/health");
    expect([health.status, health.body]).toEqual([200, { status: "ok", store: "unavailable" }]);
    quiet.mockRestore();
  }, 40_000);
});


/** A TCP pass-through to the server that can cut the connection instead of passing on the answer of a `commitTransaction`. */
async function lossyProxy(target: URL): Promise<{ url: string; loseNextCommitAnswer(): void; lost(): number; close(): Promise<void> }> {
  let armed = false;
  let lost = 0;
  const sockets = new Set<net.Socket>();
  const server = net.createServer((down) => {
    const up = net.connect(Number(target.port), target.hostname);
    let cut = false;
    for (const s of [down, up]) {
      sockets.add(s);
      s.on("error", () => undefined);
      s.on("close", () => { down.destroy(); up.destroy(); });
    }
    down.on("data", (bytes) => {
      if (armed && bytes.includes("commitTransaction")) {
        armed = false;
        cut = true;
      }
      up.write(bytes);
    });
    up.on("data", (bytes) => {
      // The server has committed: only its answer is lost.
      if (cut) {
        lost++;
        down.destroy();
      } else down.write(bytes);
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as net.AddressInfo).port;
  return {
    url: `mongodb://127.0.0.1:${String(port)}/?directConnection=true`,
    loseNextCommitAnswer: () => { armed = true; },
    lost: () => lost,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise((done) => server.close(done));
    },
  };
}
