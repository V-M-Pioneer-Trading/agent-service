import dgram from "node:dgram";
import dns from "node:dns";
import request from "supertest";
import { mongoTarget, openMongo } from "../db/mongo";
import { MongoHistoryStore } from "../db/mongoHistory";
import { GatewayClient } from "../gateway/client";
import { createTestApp, stubCentre } from "../testSupport/createTestApp";
import { FakeGame } from "../testSupport/fakeGame";
import { FakeSql } from "../testSupport/fakeSql";

// The service without a store it can use (meta#573). Needs no container.
const WRITER = { state: "active", identity: { sub: "u", kind: "operator", scopes: ["fleet:control"] } } as const;
const SALE = '{"data":{"agent":{"symbol":"A","credits":5},"transaction":{"shipSymbol":"S-1","waypointSymbol":"W","tradeSymbol":"IRON","type":"SELL","units":1,"pricePerUnit":1,"totalPrice":1,"timestamp":"2026-03-04T05:06:07Z"}}}';

describe("the MongoDB setting", () => {
  it("is the SRV host first, with TLS and the host's AWS role and no password", () => {
    const target = mongoTarget({ srvHost: "cluster.example.net", uri: "mongodb://localhost:27017" });
    expect(target?.url).toBe("mongodb+srv://cluster.example.net/");
    expect(target?.options).toMatchObject({ tls: true, authMechanism: "MONGODB-AWS", authSource: "$external", serverSelectionTimeoutMS: 2000, connectTimeoutMS: 2000 });
    expect(target?.options.auth).toBeUndefined();
  });

  it("else the URI, and none is none", () => {
    expect(mongoTarget({ srvHost: "", uri: "mongodb://localhost:27017" })?.url).toBe("mongodb://localhost:27017");
    expect(mongoTarget({ srvHost: "", uri: "" })).toBeNull();
  });

  it("makes a client without connecting; an unusable setting makes none and is not quoted in the log", () => {
    const log: string[] = [];
    expect(openMongo({ srvHost: "cluster.example.net", uri: "" }, (l) => log.push(l))).not.toBeNull();
    expect(openMongo({ srvHost: "", uri: "postgres://user:hunter2@host" }, (l) => log.push(l))).toBeNull();
    expect(openMongo({ srvHost: "", uri: "" }, (l) => log.push(l))).toBeNull();
    expect(log).toHaveLength(2);
    expect(log.join()).not.toContain("hunter2");
  });
});

describe.each([
  ["with no setting", { srvHost: "", uri: "" }],
  ["with MongoDB unreachable", { srvHost: "", uri: "mongodb://127.0.0.1:1/" }],
])("history %s", (_name, config) => {
  const game = new FakeGame();
  const logged: string[] = [];
  let history: MongoHistoryStore;
  let app: ReturnType<typeof createTestApp>["app"];

  beforeAll(async () => {
    const url = await game.listen();
    game.script["POST /proxy/my/ships/S-1/sell"] = SALE;
    history = new MongoHistoryStore(openMongo(config, () => undefined), new FakeSql(), (l) => logged.push(l));
    ({ app } = createTestApp({ history, gateway: new GatewayClient(`${url}/proxy`), errorLog: (l) => logged.push(l) }, stubCentre(WRITER)));
  });
  afterAll(async () => {
    await history.stop();
    await game.close();
  });

  it("fails a read within the timeout, without saying where the store is; the reason is logged", async () => {
    const started = Date.now();
    const transactions = await request(app).get("/api/agent/v1/transactions");
    expect([transactions.status, transactions.text]).toEqual([500, "failed to load transactions: the history store is unavailable\n"]);
    const deliveries = await request(app).get("/api/agent/v1/contracts/C/deliveries");
    expect([deliveries.status, deliveries.text]).toEqual([500, "failed to load deliveries: the history store is unavailable\n"]);
    expect(Date.now() - started).toBeLessThan(9000);
    expect(logged.join("\n")).toMatch(/failed to load transactions: the history store is unavailable: ./);
  });

  it("still answers a sale as sold, and a delivery that cannot be recorded as a 500", async () => {
    const sale = await request(app).post("/api/agent/v1/ships/S-1/sell").set("Authorization", "Bearer t").send('{"symbol":"IRON","units":1}');
    expect(sale.status).toBe(200);
    expect(logged.join("\n")).toContain("failed to persist SELL transaction for S-1: the history store is unavailable");
    const delivery = await request(app).post("/api/agent/v1/contracts/C/deliveries").set("Authorization", "Bearer t").send('{"shipSymbol":"S","tradeSymbol":"T","units":1}');
    expect([delivery.status, delivery.text]).toEqual([500, "failed to record delivery: the history store is unavailable\n"]);
  }, 15_000);

  it("serves the health and the stored copy's routes", async () => {
    expect((await request(app).get("/health")).status).toBe(200);
    expect((await request(app).get("/api/agent/v1/copy/ships")).status).toBe(503);
  });
});

// A resolver that never answers: the driver's SRV lookup has no limit of its own.
describe("history with an SRV lookup that never answers", () => {
  const silent = dgram.createSocket("udp4");
  const servers = dns.promises.getServers();
  const game = new FakeGame();
  const logged: string[] = [];
  let history: MongoHistoryStore;
  let app: ReturnType<typeof createTestApp>["app"];

  beforeAll(async () => {
    await new Promise<void>((done) => silent.bind(0, "127.0.0.1", done));
    dns.promises.setServers([`127.0.0.1:${String(silent.address().port)}`]);
    const url = await game.listen();
    game.script["POST /proxy/my/ships/S-1/sell"] = SALE;
    history = new MongoHistoryStore(openMongo({ srvHost: "cluster0.example.test", uri: "" }, () => undefined), new FakeSql(), (l) => logged.push(l));
    ({ app } = createTestApp({ history, gateway: new GatewayClient(`${url}/proxy`), errorLog: (l) => logged.push(l) }, stubCentre(WRITER)));
  });
  afterAll(async () => {
    dns.promises.setServers(servers);
    await history.stop();
    await game.close();
    silent.close();
  });

  it("answers a sale and a read in time, and the log line of the sale carries its row", async () => {
    let started = Date.now();
    const sale = await request(app).post("/api/agent/v1/ships/S-1/sell").set("Authorization", "Bearer t").send('{"symbol":"IRON","units":1}');
    expect(sale.status).toBe(200);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(logged.join("\n")).toMatch(/failed to persist SELL transaction for S-1: .*"waypointSymbol":"W".*"units":"1".*"totalPrice":"1"/);
    started = Date.now();
    expect((await request(app).get("/api/agent/v1/transactions")).status).toBe(500);
    expect(Date.now() - started).toBeLessThan(5000);
  }, 120_000);
});
