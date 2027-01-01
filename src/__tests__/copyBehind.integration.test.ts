/**
 * @file An answered action and an unwell MongoDB (meta#574), when TEST_MONGODB_URI is set: a purchase takes 80,000 of 100,000
 * credits, and from its answer on no read of the copy gives the state from before it, whether the store is slow, gone, loses
 * the answer of a commit, or the service is replaced meanwhile. Through a proxy; in a database of its own.
 */

import { MongoClient } from "mongodb";
import os from "node:os";
import request from "supertest";
import { Copy } from "../copy";
import { MongoCopyStore } from "../copy/mongoStore";
import { LedgerDatabase } from "../db/ledgerDatabase";
import { openMongo } from "../db/mongo";
import { GatewayClient } from "../gateway/client";
import { Ledger } from "../ledger";
import { MongoLedgerStore } from "../ledger/mongoStore";
import { createTestApp, stubCentre } from "../testSupport/createTestApp";
import { agent, FakeGame, line, ship, type Json } from "../testSupport/fakeGame";
import { FakeSql } from "../testSupport/fakeSql";
import { MemoryHistoryStore } from "../testSupport/memoryHistory";
import { mongoProxy, type MongoProxy } from "../testSupport/mongoProxy";

const uri = process.env.TEST_MONGODB_URI;
const DB = "agent-behind-test";
const API = "/api/agent/v1";
const WRITER = { state: "active", identity: { sub: "u", kind: "operator", scopes: ["fleet:control"] } } as const;
const BEFORE = 100_000;
const AFTER = 20_000;

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

(uri === undefined ? describe.skip : describe)("an answered action and an unwell MongoDB", () => {
  jest.setTimeout(90_000);
  let proxy: MongoProxy;
  let game: FakeGame;
  let url: string;
  const processes: { copy: Copy; ledger: Ledger; db: LedgerDatabase; client: MongoClient }[] = [];

  /** One run of the service, as server.ts builds it. */
  const run = () => {
    const client = openMongo({ srvHost: "", uri: proxy.url }, () => undefined);
    if (client === null) throw new Error("no client");
    const db = new LedgerDatabase(client, new FakeSql(), () => undefined, DB);
    const ledger = new Ledger(new MongoLedgerStore(db), () => undefined, 200);
    const gateway = new GatewayClient(`${url}/proxy`);
    const copy = new Copy({ store: new MongoCopyStore(db), ledger, gateway, log: () => undefined });
    processes.push({ copy, ledger, db, client });
    const app = createTestApp({ copy, gateway, history: new MemoryHistoryStore(), errorLog: () => undefined }, stubCentre(WRITER)).app;
    const get = (path: string) => request(app).get(`${API}${path}`).set("Authorization", "Bearer t");
    const post = (path: string, body = "") => request(app).post(`${API}${path}`).set("Authorization", "Bearer t").send(body);
    const health = async (): Promise<unknown> => (await request(app).get("/health")).body as unknown;
    return { copy, db, client, ledger, get, post, health };
  };
  type Service = ReturnType<typeof run>;

  /** What a reader sees: `refused`, or whether every part is of after the purchase. Anything older fails the test. */
  async function read(s: Service): Promise<"after" | "refused"> {
    let refused = false;
    const answers = [
      [await s.get("/copy/agent"), (b: Json) => b.credits === AFTER],
      [await s.get("/copy/ships/S-1"), (b: Json) => (b.cargo as Json).units === 50],
      [await s.get("/copy/ships"), (b: Json) => ((b as unknown as Json[])[0]?.cargo as Json).units === 50],
    ] as const;
    for (const [i, [answer, isAfter]] of answers.entries()) {
      // 500: the store gave nothing. That is no old state either.
      if (answer.status !== 200) refused = true;
      else expect([i, isAfter(answer.body as Json), answer.text]).toEqual([i, true, answer.text]);
    }
    return refused ? "refused" : "after";
  }

  async function settles(s: Service): Promise<void> {
    const end = Date.now() + 60_000;
    while ((await read(s)) !== "after") {
      if (Date.now() > end) throw new Error("the copy did not come back");
      await pause(200);
    }
  }

  /** A loaded copy, read once so the process holds it; the game is then as it will be after the purchase. */
  async function loaded(): Promise<Service> {
    const s = run();
    game.agent = agent("MINE", BEFORE);
    game.ships = [ship("S-1")];
    expect((await s.post("/copy/reconcile")).status).toBe(200);
    expect(((await s.get("/copy/agent")).body as Json).credits).toBe(BEFORE);
    expect((await s.get("/copy/ships")).status).toBe(200);
    const cargo = { capacity: 100, units: 50, inventory: [line("IRON", 50)] };
    const transaction = { waypointSymbol: "X1-A-1", shipSymbol: "S-1", tradeSymbol: "IRON", type: "PURCHASE", units: 50, pricePerUnit: 1600, totalPrice: BEFORE - AFTER, timestamp: new Date().toISOString() };
    game.script["POST /proxy/my/ships/S-1/purchase"] = JSON.stringify({ data: { agent: agent("MINE", AFTER), cargo, transaction } });
    game.agent = agent("MINE", AFTER);
    game.ships = [{ ...ship("S-1"), cargo }];
    return s;
  }

  const purchase = async (s: Service): Promise<void> => {
    expect((await s.post("/ships/S-1/purchase", '{"symbol":"IRON","units":50}')).status).toBe(200);
  };

  beforeEach(async () => {
    const admin = new MongoClient(uri ?? "", { runtimeAdapters: { os } });
    await admin.db(DB).dropDatabase();
    await admin.close();
    proxy = await mongoProxy(new URL(uri ?? ""));
    game = new FakeGame();
    url = await game.listen();
  });
  afterEach(async () => {
    proxy.freeze(false);
    proxy.down(false);
    for (const p of processes.splice(0)) {
      p.copy.stop();
      p.ledger.stop();
      await p.db.stop();
      await p.client.close();
    }
    await proxy.close();
    await game.close();
  });

  it.each([
    ["hangs 8 s", 8000],
    ["hangs 30 s", 30_000],
  ])("the store %s: the reads are refused, also once it is back, until it holds the purchase", async (_name, ms) => {
    const s = await loaded();
    proxy.freeze(true);
    await purchase(s);
    const end = Date.now() + ms;
    while (Date.now() < end) {
      expect(await read(s)).toBe("refused");
      await pause(500);
    }
    proxy.freeze(false);
    await settles(s);
  });

  it("the store is away: the same, and it is the game that is read again", async () => {
    const s = await loaded();
    proxy.down(true);
    await purchase(s);
    for (let i = 0; i < 5; i++) {
      expect(await read(s)).toBe("refused");
      await pause(500);
    }
    const walks = game.count("/proxy/my/ships?");
    proxy.down(false);
    await settles(s);
    expect(game.count("/proxy/my/ships?")).toBeGreaterThan(walks);
  });

  it.each([
    ["the booking's commit", 0],
    ["the copy's commit", 1],
  ])("the answer of %s is lost: nothing old is read", async (_name, skip) => {
    const s = await loaded();
    proxy.loseNextCommitAnswer(skip);
    await purchase(s);
    expect(proxy.lost()).toBe(1);
    await settles(s);
  });

  it("the service is replaced while the purchase is unwritten: the new one refuses until it has read the game", async () => {
    const old = await loaded();
    proxy.down(true);
    await purchase(old);
    old.copy.stop();
    old.ledger.stop();
    await old.db.stop();
    await old.client.close();
    processes.length = 0;
    proxy.down(false);
    // The store still holds the state from before.
    game.holdTarget = "/proxy/my/agent";
    const next = run();
    next.copy.start();
    expect(await read(next)).toBe("refused");
    await game.held_();
    expect(await read(next)).toBe("refused");
    game.release();
    await settles(next);
  });

  it("the game does not answer at the start: asked again after a pause, refused meanwhile, and health says why", async () => {
    const old = await loaded();
    await purchase(old);
    game.failTarget = "/proxy/my/agent";
    const next = run();
    next.copy.start();
    await pause(1500);
    const asked = game.count("/proxy/my/agent");
    await pause(1500);
    // Not in a loop: one more at the most, 5 s after the first.
    expect(game.count("/proxy/my/agent") - asked).toBeLessThanOrEqual(1);
    expect(asked).toBeLessThanOrEqual(2);
    expect(await read(next)).toBe("refused");
    const health = await next.health();
    expect(health).toEqual({ status: "ok", copyBehind: "the game did not answer the reconcile" });
    game.failTarget = null;
    await settles(next);
    expect(await next.health()).toEqual({ status: "ok" });
  });

  it("a first load that a slow store takes longer than a caller waits is stored, and reads and health follow", async () => {
    game.agent = agent("MINE", AFTER);
    game.ships = Array.from({ length: 60 }, (_, i) => ship(`S-${String(i)}`));
    const s = run();
    await s.db.write((db) => db.collection("warm").insertOne({}), "copy");
    // As server.ts does.
    s.copy.start();
    await pause(300);
    proxy.slow(400);
    // Whatever this one request answers: nobody sends another.
    await s.post("/copy/reconcile");
    proxy.slow(0);
    const end = Date.now() + 30_000;
    while ((await s.get("/copy/ships")).status !== 200 && Date.now() < end) await pause(200);
    expect([((await s.get("/copy/ships")).body as Json[]).length, await s.health()]).toEqual([60, { status: "ok" }]);
  });

  it("a service that starts on an empty copy reads nothing of the game by itself", async () => {
    const s = run();
    s.copy.start();
    await pause(500);
    expect(await s.health()).toEqual({ status: "ok" });
    expect([(await s.get("/copy/agent")).status, game.requests, await s.health()]).toEqual([503, [], { status: "ok", copyBehind: "no reconcile has stored the copy yet" }]);
  });
});
