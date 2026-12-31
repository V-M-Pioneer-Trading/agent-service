import dns from "node:dns";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import request from "supertest";
import { MemoryHistoryStore } from "../testSupport/memoryHistory";
import { GatewayClient } from "../gateway/client";
import { createFetchVerdict, type Verdict } from "../handControl";
import { createTestApp, stubCentre } from "../testSupport/createTestApp";

const AGENT = '{"accountId":"A","symbol":"S","headquarters":"H","credits":9,"startingFaction":"F","shipCount":3}';
const TRADE =
  '{"waypointSymbol":"X1-A","shipSymbol":"S-1","tradeSymbol":"IRON","type":"SELL","units":4,"pricePerUnit":25,"totalPrice":100,"timestamp":"2026-03-04T05:06:07Z"}';
const MARKET = `{"data":{"agent":${AGENT},"cargo":{"capacity":10,"units":1,"inventory":[]},"transaction":${TRADE}}}`;

const OPERATOR = { state: "active", identity: { sub: "u", kind: "operator", scopes: ["fleet:control"] } } as const;
const MACHINE = { state: "active", identity: { sub: "automation", kind: "machine", scopes: ["fleet:control"] } } as const;

const REASON = "On autopilot (armed, live). Take manual control of S-1 first.";
const allow: Verdict = { kind: "verdict", allowed: true, reason: "" };
const deny: Verdict = { kind: "verdict", allowed: false, reason: REASON };

const ROUTES = [
  { name: "purchase cargo", path: "/api/agent/v1/ships/S-1/purchase" },
  { name: "sell cargo", path: "/api/agent/v1/ships/S-1/sell" },
];
const BODY = '{"symbol":"IRON","units":4}';

function appWith(verdict: Verdict | (() => Promise<Verdict>), identity: typeof OPERATOR | typeof MACHINE = OPERATOR) {
  const gatewayCalls: string[] = [];
  const fakeFetch = (url: string | URL | Request) => {
    gatewayCalls.push(typeof url === "string" ? url : "non-string request");
    return Promise.resolve(new Response(MARKET, { status: 200 }));
  };
  const verdicts = jest.fn<Promise<Verdict>, [string]>(typeof verdict === "function" ? verdict : () => Promise.resolve(verdict));
  const { app } = createTestApp(
    {
      gateway: new GatewayClient("http://gateway.invalid/proxy", fakeFetch),
      history: new MemoryHistoryStore(),
      verdictSource: verdicts,
      errorLog: () => undefined,
    },
    stubCentre(identity),
  );
  return { app, verdicts, gatewayCalls };
}
const post = (app: Parameters<typeof request>[0], path: string, body = BODY) =>
  request(app).post(path).set("Authorization", "Bearer a-session").set("Content-Type", "application/json").send(body);

beforeEach(() => {
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  jest.restoreAllMocks();
});

describe.each(ROUTES)("$name is gated", ({ path }) => {
  it("operator + denied: 409 JSON with code and reason, zero gateway calls", async () => {
    const { app, gatewayCalls } = appWith(deny);
    const res = await post(app, path);
    expect(res.status).toBe(409);
    expect(res.headers["content-type"]).toBe("application/json");
    expect(res.body).toEqual({ error: { code: "ship_on_autopilot", message: REASON } });
    expect(gatewayCalls).toEqual([]);
  });

  it("operator + allowed: forwarded, and the verdict is asked about the path ship", async () => {
    const { app, gatewayCalls, verdicts } = appWith(allow);
    const res = await post(app, path);
    expect(res.status).toBe(200);
    expect(gatewayCalls).toHaveLength(1);
    expect(verdicts).toHaveBeenCalledWith("S-1");
  });

  it("machine token: no verdict asked, forwarded", async () => {
    const { app, gatewayCalls, verdicts } = appWith(deny, MACHINE);
    const res = await post(app, path);
    expect(res.status).toBe(200);
    expect(verdicts).not.toHaveBeenCalled();
    expect(gatewayCalls).toHaveLength(1);
  });

  it("automation-service absent (refused connection / 404): forwarded", async () => {
    const { app, gatewayCalls } = appWith({ kind: "absent" });
    expect((await post(app, path)).status).toBe(200);
    expect(gatewayCalls).toHaveLength(1);
  });

  it("state unavailable (timeout / 5xx): 503 JSON, zero gateway calls", async () => {
    const { app, gatewayCalls } = appWith({ kind: "unavailable" });
    const res = await post(app, path);
    expect(res.status).toBe(503);
    expect(res.body).toEqual({
      error: { code: "autopilot_state_unavailable", message: "Cannot confirm the autopilot state; the ship was not acted on." },
    });
    expect(gatewayCalls).toEqual([]);
  });

  it("a bad body is refused before the verdict is asked", async () => {
    const { app, verdicts } = appWith(deny);
    const res = await post(app, path, '{"symbol":"","units":4}');
    expect(res.status).toBe(400);
    expect(verdicts).not.toHaveBeenCalled();
  });
});

describe("routes that are not gated", () => {
  it.each([
    ["purchase ship", "/api/agent/v1/ships/purchase", '{"shipType":"T","waypointSymbol":"W"}'],
    ["record delivery", "/api/agent/v1/contracts/C-1/deliveries", '{"shipSymbol":"S","tradeSymbol":"T","units":2}'],
  ])("%s never asks for a verdict", async (_name, path, body) => {
    const { app, verdicts } = appWith(deny);
    await post(app, path, body);
    expect(verdicts).not.toHaveBeenCalled();
  });
});

describe("createFetchVerdict against a stub automation-service", () => {
  let server: Server;
  let reply: (url: string) => { status: number; body: string; delayMs?: number };
  const seen: string[] = [];
  let verdict: ReturnType<typeof createFetchVerdict>;

  beforeAll(async () => {
    server = createServer((req, res) => {
      seen.push(`${req.method ?? ""} ${req.url ?? ""} auth=${String(req.headers.authorization)}`);
      const r = reply(req.url ?? "");
      setTimeout(() => {
        res.writeHead(r.status, { "Content-Type": "application/json" });
        res.end(r.body);
      }, r.delayMs ?? 0);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    verdict = createFetchVerdict(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}/api/automation/v1`);
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  beforeEach(() => {
    seen.length = 0;
  });

  it("200 allowed: one GET, no Authorization", async () => {
    reply = () => ({ status: 200, body: '{"allowed":true,"reason":""}' });
    expect(await verdict("S-1")).toEqual({ kind: "verdict", allowed: true, reason: "" });
    expect(seen).toEqual(["GET /api/automation/v1/autopilot/ships/S-1/hand-control auth=undefined"]);
  });

  it("200 denied carries the reason", async () => {
    reply = () => ({ status: 200, body: '{"allowed":false,"reason":"no"}' });
    expect(await verdict("S-1")).toEqual({ kind: "verdict", allowed: false, reason: "no" });
  });

  it("404 is absent", async () => {
    reply = () => ({ status: 404, body: "{}" });
    expect(await verdict("S-1")).toEqual({ kind: "absent" });
  });

  it("500 is unavailable", async () => {
    reply = () => ({ status: 500, body: "{}" });
    expect(await verdict("S-1")).toEqual({ kind: "unavailable" });
  });

  it("bad JSON and a body without a boolean are unavailable", async () => {
    reply = () => ({ status: 200, body: "not json" });
    expect(await verdict("S-1")).toEqual({ kind: "unavailable" });
    reply = () => ({ status: 200, body: '{"allowed":"yes"}' });
    expect(await verdict("S-1")).toEqual({ kind: "unavailable" });
  });

  it("a hang past 2 s is unavailable", async () => {
    reply = () => ({ status: 200, body: '{"allowed":true,"reason":""}', delayMs: 2600 });
    expect(await verdict("S-1")).toEqual({ kind: "unavailable" });
  }, 10_000);

  it("a closed port is absent", async () => {
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise((resolve) => closed.close(resolve));
    expect(await createFetchVerdict(`http://127.0.0.1:${String(port)}/api/automation/v1`)("S-1")).toEqual({ kind: "absent" });
  });
});

/**
 * meta#413: only "this name does not exist" counts as not running. The real
 * fetch runs; only the resolver's answer is faked, as docker's DNS gives it for
 * a stopped container (ENOTFOUND) or a failing upstream (EAI_AGAIN).
 */
describe("automation-service's name at the resolver", () => {
  const verdict = createFetchVerdict("http://automation-service.invalid:3003/api/automation/v1");

  /** Fails automation-service's name only: supertest resolves its own address through the same function. */
  const resolverFails = (code: string) => {
    const real = dns.lookup;
    return jest.spyOn(dns, "lookup").mockImplementation((...args: Parameters<typeof dns.lookup>) => {
      const [host, , done] = args as unknown as [string, unknown, (err: Error) => void];
      if (!host.endsWith(".invalid")) {
        real(...args);
        return;
      }
      process.nextTick(done, Object.assign(new Error(`getaddrinfo ${code} ${host}`), { code, syscall: "getaddrinfo" }));
    });
  };

  it("a name that does not resolve is absent", async () => {
    const lookup = resolverFails("ENOTFOUND");
    expect(await verdict("S-1")).toEqual({ kind: "absent" });
    expect(lookup).toHaveBeenCalled();
  });

  it("a temporary resolver failure is unavailable", async () => {
    const lookup = resolverFails("EAI_AGAIN");
    expect(await verdict("S-1")).toEqual({ kind: "unavailable" });
    expect(lookup).toHaveBeenCalled();
  });

  it("a resolver that does not answer within 2 s is unavailable", async () => {
    const lookup = jest.spyOn(dns, "lookup").mockImplementation(() => undefined);
    expect(await verdict("S-1")).toEqual({ kind: "unavailable" });
    expect(lookup).toHaveBeenCalled();
  }, 10_000);

  /** Node's AggregateError for a name with several addresses: its own `code` is the first address's. */
  const failsPerAddress = (codes: string[]) =>
    jest.spyOn(global, "fetch").mockRejectedValue(
      new TypeError("fetch failed", { cause: { code: codes[0], errors: codes.map((code) => ({ code })) } })
    );

  it.each([
    ["ECONNREFUSED", "ETIMEDOUT"],
    ["ETIMEDOUT", "ECONNREFUSED"],
  ])("addresses failing with %s then %s are unavailable", async (first, second) => {
    failsPerAddress([first, second]);
    expect(await verdict("S-1")).toEqual({ kind: "unavailable" });
  });

  it.each([
    ["ECONNREFUSED", "ECONNREFUSED"],
    ["ECONNREFUSED", "ENOTFOUND"],
  ])("addresses failing with %s then %s are absent", async (first, second) => {
    failsPerAddress([first, second]);
    expect(await verdict("S-1")).toEqual({ kind: "absent" });
  });

  it.each(["UND_ERR_CONNECT_TIMEOUT", "ETIMEDOUT", "ECONNRESET", "ENETUNREACH"])(
    "a connection that fails with %s is unavailable",
    async (code) => {
      jest.spyOn(global, "fetch").mockRejectedValue(new TypeError("fetch failed", { cause: { code } }));
      expect(await verdict("S-1")).toEqual({ kind: "unavailable" });
    },
  );

  it.each(ROUTES)("an operator's $name runs when the name does not resolve", async ({ path }) => {
    resolverFails("ENOTFOUND");
    const { app, gatewayCalls } = appWith(() => verdict("S-1"));
    expect((await post(app, path)).status).toBe(200);
    expect(gatewayCalls).toHaveLength(1);
  });
});
