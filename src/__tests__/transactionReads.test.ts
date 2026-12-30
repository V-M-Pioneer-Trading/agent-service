import type { Server } from "node:http";
import http from "node:http";
import type { AddressInfo } from "node:net";
import request from "supertest";
import { HistoryStore } from "../db/history";
import { GatewayClient } from "../gateway/client";
import { MAX_WAITING_READS } from "../http/readQueue";
import { createTestApp, stubCentre } from "../testSupport/createTestApp";
import { agent, FakeGame } from "../testSupport/fakeGame";
import { FakeSql } from "../testSupport/fakeSql";

// GET /transactions has the same limit as the earnings reads (meta#517).
const ROUTE = "/api/agent/v1/transactions";
const WRITER = { state: "active", identity: { sub: "u", kind: "operator", scopes: ["fleet:control"] } } as const;
/** One under way and those that wait behind it. */
const PLACES = MAX_WAITING_READS + 1;

/** An app whose list query waits until `release`, and then fails if `failure` is set. */
function held() {
  const state = { queries: 0, failure: null as Error | null };
  let release: () => void = () => undefined;
  let gate: Promise<void> = Promise.resolve();
  const hold = (): void => {
    gate = new Promise((resolve) => {
      release = resolve;
    });
  };
  hold();
  const sql = new FakeSql().on(/FROM transactions/, (async () => {
    state.queries++;
    await gate;
    if (state.failure !== null) throw state.failure;
    return [];
  }) as never);
  const game = new FakeGame();
  return { state, sql, game, hold, release: (): void => { release(); } };
}

/** Listening, with a count of the requests that have reached it. */
async function listen(app: ReturnType<typeof createTestApp>["app"]): Promise<{ server: Server; arrived: (n: number) => Promise<void> }> {
  let count = 0;
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  server.on("request", () => count++);
  return {
    server,
    arrived: async (n) => {
      while (count < n) await new Promise(setImmediate);
      await new Promise(setImmediate);
    },
  };
}

describe("the limit of GET /transactions", () => {
  let h: ReturnType<typeof held>;
  let server: Server;
  let arrived: (n: number) => Promise<void>;
  beforeEach(async () => {
    h = held();
    const url = await h.game.listen();
    const { app } = createTestApp({ history: new HistoryStore(h.sql), gateway: new GatewayClient(`${url}/proxy`) }, stubCentre(WRITER));
    ({ server, arrived } = await listen(app));
  });
  afterEach(async () => {
    h.release();
    server.closeAllConnections();
    server.close();
    await h.game.close();
  });

  const get = () => request(server).get(ROUTE).then((r) => r);
  const many = (n: number) => Array.from({ length: n }, get);
  const statuses = async (reads: ReturnType<typeof many>): Promise<number[]> => (await Promise.all(reads)).map((r) => r.status).sort();

  it("runs one query at a time and refuses at once above the limit", async () => {
    const reads = many(PLACES);
    await arrived(PLACES);
    const refused = await get();
    expect([refused.status, refused.headers["retry-after"], refused.text]).toEqual([503, "1", "too many transaction reads are waiting: try again\n"]);
    expect(h.state.queries).toBe(1);
    h.release();
    expect(await statuses(reads)).toEqual(Array<number>(PLACES).fill(200));
  });

  it("lets a sale through while reads wait", async () => {
    const reads = many(PLACES);
    await arrived(PLACES);
    h.game.script["POST /proxy/my/ships/S-1/sell"] = JSON.stringify({ data: { agent: agent("MINE", 1100), transaction: { shipSymbol: "S-1", waypointSymbol: "W", tradeSymbol: "IRON", type: "SELL", units: 1, pricePerUnit: 100, totalPrice: 100, timestamp: "2026-12-13T12:00:00Z" } } });
    const sale = await request(server).post("/api/agent/v1/ships/S-1/sell").set("Authorization", "Bearer t").send('{"symbol":"IRON","units":1}');
    expect(sale.status).toBe(200);
    expect(h.sql.statements().filter((s) => s.startsWith("INSERT INTO transactions"))).toHaveLength(1);
    h.release();
    await Promise.all(reads);
  });

  it("runs no query for a caller who has left, and frees the place", async () => {
    const first = get();
    await arrived(1);
    const gone: Promise<unknown>[] = [];
    server.on("request", (_req, res: http.ServerResponse) => gone.push(new Promise((resolve) => res.once("close", resolve))));
    const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}${ROUTE}`;
    const leaving = Array.from({ length: MAX_WAITING_READS }, () => http.get(url, { agent: false }).on("error", () => undefined));
    await arrived(PLACES);
    for (const client of leaving) client.destroy();
    await Promise.all(gone);
    h.release();
    expect((await first).status).toBe(200);
    expect(await statuses(many(PLACES))).toEqual(Array<number>(PLACES).fill(200));
    expect(h.state.queries).toBe(1 + PLACES);
  });

  it("frees the place of a read whose query failed", async () => {
    const reads = many(PLACES);
    await arrived(PLACES);
    h.state.failure = new Error("down");
    h.release();
    expect(await statuses(reads)).toEqual(Array<number>(PLACES).fill(500));
    h.state.failure = null;
    expect(await statuses(many(PLACES))).toEqual(Array<number>(PLACES).fill(200));
  });
});
