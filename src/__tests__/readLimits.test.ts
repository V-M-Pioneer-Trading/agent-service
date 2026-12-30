import type { Server } from "node:http";
import http from "node:http";
import type { AddressInfo } from "node:net";
import request from "supertest";
import { Copy } from "../copy";
import { HistoryStore } from "../db/history";
import { GatewayClient } from "../gateway/client";
import { MAX_WAITING_COPY_READS, MAX_WAITING_READS } from "../http/readQueue";
import { Ledger } from "../ledger";
import { Earnings } from "../ledger/earnings";
import { Rank } from "../rank";
import { createTestApp, stubCentre } from "../testSupport/createTestApp";
import { agent, ship } from "../testSupport/fakeGame";
import { FakeSql } from "../testSupport/fakeSql";
import { MemoryCopyStore } from "../testSupport/memoryCopyStore";
import { MemoryLedgerStore } from "../testSupport/memoryLedgerStore";
import { MemoryRankStore } from "../testSupport/memoryRankStore";

// The limits of the public reads (meta#533): a queue per group of reads, and the services' own reads beside them.
const API = "/api/agent/v1";
const COPY_ROUTES = ["/copy", "/copy/agent", "/copy/ships", "/copy/ships/S-1", "/copy/contracts", "/copy/differences"];
/** What a request the edge proxy passed on carries. */
const PUBLIC = { "X-Forwarded-For": "203.0.113.9" };
/** One under way and those that wait behind it. */
const COPY_PLACES = MAX_WAITING_COPY_READS + 1;
const PLACES = MAX_WAITING_READS + 1;

/** Stores whose reads wait while `hold` is on; a read begun after `open` passes. */
function gate() {
  let waiting: (() => void)[] = [];
  const state = { holding: true, failure: null as Error | null, calls: 0 };
  const pass = async (): Promise<void> => {
    state.calls++;
    if (state.holding) await new Promise<void>((resolve) => waiting.push(resolve));
    if (state.failure !== null) throw state.failure;
  };
  return {
    state,
    pass,
    open: (): void => { state.holding = false; },
    release: (): void => {
      state.holding = false;
      for (const resolve of waiting) resolve();
      waiting = [];
    },
  };
}

function gated<T extends object>(target: T, methods: readonly (keyof T & string)[], pass: () => Promise<void>): T {
  return new Proxy(target, {
    get(of, name) {
      const value = Reflect.get(of, name) as unknown;
      if (typeof value !== "function") return value;
      const bound = value.bind(of) as (...args: unknown[]) => Promise<unknown>;
      if (!(methods as readonly PropertyKey[]).includes(name)) return bound;
      return async (...args: unknown[]) => {
        await pass();
        return bound(...args);
      };
    },
  });
}

async function held() {
  const g = gate();
  const memory = new MemoryCopyStore();
  await memory.putAgent({ symbol: "MINE", doc: JSON.stringify(agent("MINE", 1000)), answeredAt: 0 });
  await memory.put("ship", { key: "S-1", position: 0, doc: JSON.stringify(ship("S-1")), answeredAt: 0 });
  const copyStore = gated(memory, ["rows", "row", "agent", "lastReconciledAt", "differences"], g.pass);
  const ledgerStore = gated(new MemoryLedgerStore(), ["transaction"], g.pass);
  const sql = new FakeSql()
    .on(/FROM transactions/, (async () => { await g.pass(); return []; }) as never)
    .on(/FROM contract_deliveries/, (async () => { await g.pass(); return []; }) as never);
  const gateway = new GatewayClient("http://gateway.invalid/proxy");
  const copy = new Copy({ store: copyStore, ledger: new Ledger(new MemoryLedgerStore(), () => undefined), gateway, log: () => undefined });
  const rank = new Rank({ store: gated(new MemoryRankStore(), ["read"], g.pass), gateway, ourSymbol: () => Promise.resolve(null) });
  const { app } = createTestApp(
    { copy, rank, earnings: new Earnings({ store: ledgerStore, agent: () => Promise.resolve(null) }), history: new HistoryStore(sql) },
    stubCentre({ state: "active", identity: { sub: "u", kind: "operator", scopes: ["fleet:control"] } }),
  );
  return { g, app };
}

describe("the limits of the public reads", () => {
  let h: Awaited<ReturnType<typeof held>>;
  let server: Server;
  let count: number;
  beforeEach(async () => {
    h = await held();
    count = 0;
    server = h.app.listen(0);
    await new Promise((resolve) => server.once("listening", resolve));
    server.on("request", () => count++);
  });
  afterEach(() => {
    h.g.release();
    server.closeAllConnections();
    server.close();
  });

  const get = (path: string, headers: Record<string, string> = PUBLIC) => request(server).get(API + path).set("Authorization", "Bearer t").set(headers).then((r) => r);
  /** `n` reads of `path`, sent and arrived. */
  async function fill(path: string, n: number, headers?: Record<string, string>) {
    const expected = count + n;
    const reads = Array.from({ length: n }, () => get(path, headers));
    while (count < expected) await new Promise(setImmediate);
    await new Promise(setImmediate);
    return reads;
  }
  const statuses = async (reads: ReturnType<typeof get>[]): Promise<number[]> => [...new Set((await Promise.all(reads)).map((r) => r.status))];
  const refusal = async (path: string, headers?: Record<string, string>) => {
    const r = await get(path, headers);
    return [r.status, r.headers["retry-after"], r.text];
  };
  const busy = (what: string) => [503, "1", `too many ${what} reads are waiting: try again\n`];
  const fillAll = async () => [
    ...(await fill("/copy/ships", COPY_PLACES)),
    ...(await fill("/transactions", PLACES)),
    ...(await fill("/earnings", PLACES)),
    ...(await fill("/rank", PLACES)),
  ];

  it.each(COPY_ROUTES)("%s: one too many is a 503 with Retry-After at once", async (path) => {
    const reads = await fill(path, COPY_PLACES);
    expect(await refusal(path)).toEqual(busy("copy"));
    h.g.release();
    expect(await statuses(reads)).toEqual([200]);
  });

  it("GET /contracts/{id}/deliveries: one too many is a 503, in one queue with the transactions", async () => {
    const reads = await fill("/contracts/c1/deliveries", PLACES);
    expect(await refusal("/contracts/c1/deliveries")).toEqual(busy("history"));
    expect(await refusal("/transactions")).toEqual(busy("history"));
    h.g.release();
    expect(await statuses(reads)).toEqual([200]);
  });

  it("refuses no other queue's read when one is full", async () => {
    const reads = await fill("/copy", COPY_PLACES);
    h.g.open();
    expect(await statuses(["/transactions", "/contracts/c1/deliveries", "/earnings", "/rank"].map((p) => get(p)))).toEqual([200]);
    h.g.release();
    await Promise.all(reads);
  });

  it("frees the places after failures", async () => {
    const reads = await fill("/copy/ships", COPY_PLACES);
    h.g.state.failure = new Error("down");
    const silenced = jest.spyOn(console, "error").mockImplementation(() => undefined);
    h.g.release();
    expect(await statuses(reads)).toEqual([500]);
    silenced.mockRestore();
    h.g.state.failure = null;
    expect(await statuses(await fill("/copy/ships", COPY_PLACES))).toEqual([200]);
  });

  // What one read asks its store: a copy read whether there is a copy, then its rows; a deliveries read one query.
  it.each([
    ["/copy/contracts", MAX_WAITING_COPY_READS, 2],
    ["/contracts/c1/deliveries", MAX_WAITING_READS, 1],
  ])("%s: asks nothing for callers who have left, and frees their places", async (path, waiting, asked) => {
    const first = await fill(path, 1);
    const gone: Promise<unknown>[] = [];
    server.on("request", (_req, res: http.ServerResponse) => gone.push(new Promise((resolve) => res.once("close", resolve))));
    const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}${API}${path}`;
    const before = count;
    const leaving = Array.from({ length: waiting }, () => http.get(url, { agent: false, headers: PUBLIC }).on("error", () => undefined));
    while (count < before + leaving.length) await new Promise(setImmediate);
    for (const client of leaving) client.destroy();
    await Promise.all(gone);
    h.g.release();
    expect(await statuses(first)).toEqual([200]);
    expect(await statuses(await fill(path, 1))).toEqual([200]);
    expect(h.g.state.calls).toBe(2 * asked);
    h.g.state.holding = true;
    const again = await fill(path, waiting + 1);
    h.g.release();
    expect(await statuses(again)).toEqual([200]);
  });

  it("answers the services' reads while every queue is full", async () => {
    const reads = await fillAll();
    h.g.open();
    // automation-service's reads, and fleet-service's read of one ship: straight to the service, so no forwarded header.
    expect(await statuses([...COPY_ROUTES, "/earnings"].map((p) => get(p, {})))).toEqual([200]);
    // The same through the edge proxy waits, whatever value the header has.
    expect(await refusal("/copy/ships/S-1", { "X-Forwarded-For": "" })).toEqual(busy("copy"));
    expect((await get("/earnings")).status).toBe(503);
    h.g.release();
    expect(await statuses(reads)).toEqual([200]);
  });

  it("lets every other limited read wait, whoever asks", async () => {
    const reads = await fillAll();
    for (const path of ["/transactions", "/contracts/c1/deliveries"]) expect(await refusal(path, {})).toEqual(busy("history"));
    for (const path of ["/earnings/ships", "/rank"]) expect((await get(path, {})).status).toBe(503);
    h.g.release();
    await Promise.all(reads);
  });

  it.each([
    ["ten tabs that load the dashboard", ["/copy/ships", "/copy/agent", "/copy/contracts"], 10],
    ["eight tabs that all reconcile", ["/copy", "/copy/ships", "/copy/agent", "/copy/contracts", "/copy/differences"], 8],
  ])("meets no 503: %s at one moment", async (_name, paths, tabs) => {
    const reads: ReturnType<typeof get>[] = [];
    for (let tab = 0; tab < tabs; tab++) for (const path of paths) reads.push(...(await fill(path, 1)));
    h.g.release();
    expect(await statuses(reads)).toEqual([200]);
  });
});

describe("the request log", () => {
  it("holds method and path only, at most 200 characters", async () => {
    const lines: string[] = [];
    const { app } = createTestApp({ log: (line) => lines.push(line) });
    await request(app).get(`${API}/health?secret=1&x=?y`);
    await request(app).get(`/${"a".repeat(500)}?secret=2`);
    expect(lines).toEqual([`GET request: to ${API}/health`, `GET request: to /${"a".repeat(199)}`]);
  });
});
