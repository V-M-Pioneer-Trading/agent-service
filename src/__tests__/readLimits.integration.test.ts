import type { Server } from "node:http";
import type { MongoClient } from "mongodb";
import request from "supertest";
import { Copy } from "../copy";
import { MongoCopyStore } from "../copy/mongoStore";
import { MemoryHistoryStore } from "../testSupport/memoryHistory";
import { LedgerDatabase } from "../db/ledgerDatabase";
import { openMongo } from "../db/mongo";
import { GatewayClient } from "../gateway/client";
import { MAX_WAITING_COPY_READS, MAX_WAITING_READS } from "../http/readQueue";
import { Ledger } from "../ledger";
import { Earnings } from "../ledger/earnings";
import { MongoLedgerStore } from "../ledger/mongoStore";
import { Rank } from "../rank";
import { MongoRankStore } from "../rank/mongoStore";
import { createTestApp, stubCentre } from "../testSupport/createTestApp";
import { agent, FakeGame, ship } from "../testSupport/fakeGame";

// The writes beside public reads that are all busy, on a real MongoDB (meta#533), when TEST_MONGODB_URI is set, in a
// database of its own. Each public queue's running read holds one of the client's few connections for a while.
const uri = process.env.TEST_MONGODB_URI;
const DB = "agent-limits-test";
const API = "/api/agent/v1";
const HELD_SECONDS = 3;

(uri === undefined ? describe.skip : describe)("the trades beside full public reads on MongoDB", () => {
  let client: MongoClient;
  let books: LedgerDatabase;
  let game: FakeGame;
  let server: Server;
  let slow = false;
  let holding = 0;
  let arrived = 0;

  const occupy = async (): Promise<void> => {
    if (!slow) return;
    holding++;
    await client.db(DB).collection("slow").findOne({ $where: `sleep(${String(HELD_SECONDS * 1000)}) || true` });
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
    const made = openMongo({ srvHost: "", uri: uri ?? "" }, () => undefined);
    if (made === null) throw new Error("no client");
    client = made;
    await client.connect();
    await client.db(DB).dropDatabase();
    await client.db(DB).collection("slow").insertOne({});
    books = new LedgerDatabase(client, () => undefined, DB);

    const store = new MongoCopyStore(books);
    await store.putAgent({ symbol: "MINE", doc: JSON.stringify(agent("MINE", 1000)), answeredAt: 0 });
    await store.put("ship", { key: "S-1", position: 0, doc: JSON.stringify(ship("S-1")), answeredAt: 0 });

    game = new FakeGame();
    const url = await game.listen();
    game.script["POST /proxy/my/ships/S-1/sell"] = JSON.stringify({ data: { agent: agent("MINE", 1100), transaction: { shipSymbol: "S-1", waypointSymbol: "W", tradeSymbol: "IRON", type: "SELL", units: 1, pricePerUnit: 100, totalPrice: 100, timestamp: "2026-12-13T12:00:00Z" } } });
    const gateway = new GatewayClient(`${url}/proxy`);
    const copyStore = slowed(store, ["rows", "row", "lastReconciledAt", "differences"]);
    const ledger = new MongoLedgerStore(books);
    const copy = new Copy({ store: copyStore, ledger: new Ledger(ledger, () => undefined), gateway, log: () => undefined });
    const history = new MemoryHistoryStore(async (call) => { if (call.op === "listTransactions") await occupy(); });
    const { app } = createTestApp(
      {
        gateway,
        copy,
        history,
        earnings: new Earnings({ store: ledger, agent: async () => { await occupy(); return null; } }),
        rank: new Rank({ store: slowed(new MongoRankStore(books), ["read"]), gateway, ourSymbol: () => Promise.resolve(null) }),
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
    await books.stop();
    await client.close();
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
    // One held connection per public queue. automation-service's own reads of the copy, then, are not held.
    while (holding < 4) await new Promise((resolve) => setTimeout(resolve, 10));
    slow = false;
    send("/copy/ships", 1, {});
    send("/copy/ships/S-1", 1, {});
    send("/copy/contracts", 3, {});
    send("/copy/ships", 1, {});
    const all = MAX_WAITING_COPY_READS + 1 + 3 * (MAX_WAITING_READS + 1) + 6;
    while (arrived < before + all) await new Promise((resolve) => setTimeout(resolve, 10));

    const loaded = await timed();
    process.stdout.write(`meta#533 ms without ${JSON.stringify(without)} with ${JSON.stringify(loaded)}\n`);
    // Waiting for a read would cost most of HELD_SECONDS.
    expect(loaded.sale).toBeLessThan(without.sale + 1000);
    expect(loaded.apply).toBeLessThan(without.apply + 1000);
  }, 60_000);
});
