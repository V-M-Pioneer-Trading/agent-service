import fs from "node:fs";
import path from "node:path";
import request from "supertest";
import { routePolicy } from "../auth";
import { Copy } from "../copy";
import { HistoryStore } from "../db/history";
import { GatewayClient } from "../gateway/client";
import { agent, contract, FakeGame, ship } from "../testSupport/fakeGame";
import { FakeSql } from "../testSupport/fakeSql";
import { MemoryCopyStore } from "../testSupport/memoryCopyStore";
import { MemoryLedgerStore } from "../testSupport/memoryLedgerStore";
import { Ledger } from "../ledger";
import { createTestApp, stubCentre } from "../testSupport/createTestApp";

// meta#199: a signed-out visitor can look, never touch, and nothing a visitor does reaches the game (an anonymous call must cost nothing).
const API = "/api/agent/v1";
const COPY_READS = ["/copy", "/copy/agent", "/copy/ships", "/copy/ships/S-1", "/copy/contracts", "/copy/differences"];
const WRITER = { state: "active", identity: { sub: "u", kind: "operator", scopes: ["fleet:control"] } } as const;
const READER = { state: "active", identity: { sub: "u", kind: "operator", scopes: [] } } as const;

async function harness() {
  const game = new FakeGame();
  game.ships = [ship("S-1")];
  game.contracts = [contract("C-1")];
  game.agent = agent();
  const url = await game.listen();
  const gateway = new GatewayClient(`${url}/proxy`);
  const copy = new Copy({ store: new MemoryCopyStore(), ledger: new Ledger(new MemoryLedgerStore(), () => undefined), gateway, log: () => undefined });
  const deps = { gateway, copy, history: new HistoryStore(new FakeSql()), errorLog: () => undefined };
  const appFor = (answer: Parameters<typeof stubCentre>[0]) => createTestApp(deps, stubCentre(answer));
  return { game, appFor, stop: () => game.close() };
}

describe("the stored copy's reads are public", () => {
  let h: Awaited<ReturnType<typeof harness>>;
  beforeEach(async () => {
    h = await harness();
  });
  afterEach(async () => {
    await h.stop();
  });

  it("routePolicy names exactly these public routes: a new one is a deliberate edit", () => {
    const open = Object.entries(routePolicy).filter(([, tier]) => tier === "none").map(([route]) => route).sort();
    expect(open).toEqual(
      [
        "GET /api/agent/v1/contracts/:contractId/deliveries",
        "GET /api/agent/v1/transactions",
        `GET ${API}/rank`,
        ...["", "/ships", "/kinds", "/contracts", "/cycle", "/routes"].map((p) => `GET ${API}/earnings${p}`),
        ...COPY_READS.map((p) => `GET ${API}${p.replace("S-1", ":shipSymbol")}`),
      ].sort(),
    );
  });

  it("before the first reconcile: 503 with Retry-After and no call to the game, headerless, GET and HEAD", async () => {
    const { app } = h.appFor({ state: "unavailable" });
    for (const p of COPY_READS.filter((x) => x !== "/copy" && x !== "/copy/differences")) {
      for (const method of ["get", "head"] as const) {
        const res = await request(app)[method](`${API}${p}`);
        expect([p, method, res.status, res.headers["retry-after"]]).toEqual([p, method, 503, "10"]);
      }
    }
    expect(h.game.requests).toEqual([]);
  });

  it("after a reconcile: every copy read answers a visitor from the store; a good session gets the same body; a bad token is a 401", async () => {
    const writer = h.appFor(WRITER).app;
    expect((await request(writer).post(`${API}/copy/reconcile`).set("Authorization", "Bearer w")).status).toBe(200);
    const served = h.game.requests.length;
    const visitor = h.appFor({ state: "unavailable" });
    const session = h.appFor(READER).app;
    const bad = h.appFor({ state: "inactive" }).app;
    for (const p of COPY_READS) {
      for (const method of ["get", "head"] as const) {
        const anon = await request(visitor.app)[method](`${API}${p}`);
        expect([p, method, anon.status]).toEqual([p, method, 200]);
        const withSession = await request(session)[method](`${API}${p}`).set("Authorization", "Bearer s");
        expect([withSession.status, withSession.body]).toEqual([200, anon.body]);
        expect([p, method, (await request(bad)[method](`${API}${p}`).set("Authorization", "Bearer x")).status]).toEqual([p, method, 401]);
      }
    }
    expect(visitor.centre.asked).toEqual([]);
    expect(h.game.requests.length).toBe(served);
  });
});

describe("every write refuses a visitor", () => {
  const spec = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "..", "openapi.json"), "utf8")) as { paths: Record<string, Record<string, unknown>> };
  const writes = Object.entries(spec.paths).flatMap(([p, methods]) =>
    Object.keys(methods)
      .filter((m) => ["post", "put", "patch", "delete"].includes(m))
      .map((m) => ({ method: m as "post" | "put" | "patch" | "delete", url: p.replace(/\{\w+\}/g, "x") })),
  );

  it("the spec has mutating routes", () => {
    expect(writes.length).toBeGreaterThan(0);
  });

  it("no header, malformed JSON, or a bad token: 401, and the game sees nothing", async () => {
    const h = await harness();
    try {
      const visitor = h.appFor({ state: "unavailable" }).app;
      const bad = h.appFor({ state: "inactive" }).app;
      for (const { method, url } of writes) {
        const label = `${method.toUpperCase()} ${url}`;
        const empty = await request(visitor)[method](url);
        const malformed = await request(visitor)[method](url).set("Content-Type", "application/json").send("{not json");
        const token = await request(bad)[method](url).set("Authorization", "Bearer x").set("Content-Type", "application/json").send("{not json");
        expect([label, empty.status, malformed.status, token.status]).toEqual([label, 401, 401, 401]);
      }
      expect(h.game.requests).toEqual([]);
    } finally {
      await h.stop();
    }
  });
});
