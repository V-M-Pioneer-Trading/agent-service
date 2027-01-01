/**
 * @file A history row the store did not take is kept and stored later, once (meta#631). Against a real MongoDB when
 * TEST_MONGODB_URI is set, behind a pass-through that slows it. The database is this file's own to empty.
 */

import os from "node:os";
import { MongoClient } from "mongodb";
import type { NewDelivery, NewTransaction } from "../db/history";
import { openMongo } from "../db/mongo";
import { MongoHistoryStore } from "../db/mongoHistory";
import { instantOfTime } from "../db/time";
import { FakeSql } from "../testSupport/fakeSql";
import { mongoProxy, type MongoProxy } from "../testSupport/mongoProxy";

const uri = process.env.TEST_MONGODB_URI;
const DATABASE = "agent-history-held-test";
const at = instantOfTime("2026-03-04T05:06:07Z");
const trade = (n: number): NewTransaction => ({
  type: "SELL", shipSymbol: "S-1", waypointSymbol: "W", shipType: null, tradeSymbol: `T${String(n)}`, units: 1n, pricePerUnit: 2n,
  totalPrice: 2n, agentCredits: 5n, occurredAt: at,
});
const delivery = (n: number): NewDelivery => ({ contractId: "C", shipSymbol: "S", tradeSymbol: `D${String(n)}`, units: 1n, deliveredAt: at });
const TWELVE = Array.from({ length: 12 }, (_, n) => n);
const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
/** Gives up after 30 s: a test that fails must not leave a loop behind. */
const until = async (done: () => boolean | Promise<boolean>): Promise<void> => {
  const end = Date.now() + 30_000;
  while (!(await done())) {
    if (Date.now() > end) throw new Error("not within 30 s");
    await pause(100);
  }
};

(uri === undefined ? describe.skip : describe)("history rows the store did not take", () => {
  let admin: MongoClient;
  let proxy: MongoProxy;
  let store: MongoHistoryStore;
  const log: string[] = [];

  beforeAll(() => {
    admin = new MongoClient(uri ?? "", { runtimeAdapters: { os } });
  });
  beforeEach(async () => {
    log.length = 0;
    await admin.db(DATABASE).dropDatabase();
    proxy = await mongoProxy(new URL(uri ?? ""));
    store = new MongoHistoryStore(openMongo({ srvHost: "", uri: proxy.url }, () => undefined), new FakeSql(), (l) => log.push(l), DATABASE, 200);
    // Connected, indexed and copied while the store is fast.
    await store.listTransactions({ shipSymbol: "", type: null, limit: 1 });
  });
  afterEach(async () => {
    proxy.slow(0);
    await store.stop();
    await proxy.close();
  });
  afterAll(async () => {
    await admin.close();
  });

  const names = async (collection: string): Promise<string[]> =>
    (await admin.db(DATABASE).collection(collection).find({}).toArray()).map((d) => String(d.tradeSymbol)).sort();

  /** All at once; how many the caller was told had failed, and how long the slowest waited. */
  async function atOnce(writes: (() => Promise<void>)[]): Promise<{ failed: number; waited: number }> {
    const started = Date.now();
    const results = await Promise.allSettled(writes.map((write) => write()));
    return { failed: results.filter((r) => r.status === "rejected").length, waited: Date.now() - started };
  }

  it.each([
    ["trades", "transactions", "T", (n: number) => store.insertTransaction(trade(n))],
    ["deliveries", "contractDeliveries", "D", (n: number) => store.insertDelivery(delivery(n))],
  ])("12 %s at once against a slow store are all stored once it is fast again, none twice", async (_kind, collection, prefix, write) => {
    proxy.slow(1300);
    const { failed, waited } = await atOnce(TWELVE.map((n) => () => write(n)));
    expect(failed).toBeGreaterThan(0);
    expect(waited).toBeLessThan(4000);
    proxy.slow(0);
    const every = TWELVE.map((n) => `${prefix}${String(n)}`).sort();
    await until(async () => (await names(collection)).length >= 12);
    await pause(1500);
    expect(await names(collection)).toEqual(every);
    expect(store.dropped).toBe(0);
  }, 60_000);

  it("a write whose answer came too late is made again and makes no second row", async () => {
    // Four seconds there and back: the row lands, its answer is past the deadline.
    proxy.slow(2000);
    await expect(store.insertTransaction(trade(0))).rejects.toThrow("the history store is unavailable");
    // The late answer is still on its way; what follows goes fast.
    proxy.slow(0);
    await until(() => log.some((l) => l.startsWith("history: stored 1 held rows")));
    expect(await names("transactions")).toEqual(["T0"]);
  }, 60_000);

  it("12 trades at once while the store is away are all stored when it is back", async () => {
    proxy.down(true);
    const { failed, waited } = await atOnce(TWELVE.map((n) => () => store.insertTransaction(trade(n))));
    expect(failed).toBe(12);
    expect(waited).toBeLessThan(4000);
    proxy.down(false);
    await until(async () => (await names("transactions")).length >= 12);
    expect(await names("transactions")).toEqual(TWELVE.map((n) => `T${String(n)}`).sort());
  }, 60_000);
});
