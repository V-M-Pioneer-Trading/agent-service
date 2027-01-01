/**
 * @file The bound on the history rows kept for a store that is away (meta#631). Needs no container.
 */

import request from "supertest";
import type { NewTransaction } from "../db/history";
import { MAX_HELD } from "../db/heldQueue";
import { openMongo } from "../db/mongo";
import { MongoHistoryStore } from "../db/mongoHistory";
import { instantOfTime } from "../db/time";
import { createTestApp } from "../testSupport/createTestApp";
import { FakeSql } from "../testSupport/fakeSql";

const trade = (n: number): NewTransaction => ({
  type: "SELL", shipSymbol: "S-1", waypointSymbol: "W", shipType: null, tradeSymbol: `T${String(n)}`, units: 1n, pricePerUnit: 2n,
  totalPrice: 2n, agentCredits: 5n, occurredAt: instantOfTime("2026-03-04T05:06:07Z"),
});

it("keeps rows up to the limit; above it each one is logged as dropped, health tells it, and a stop names what is lost", async () => {
  const log: string[] = [];
  const store = new MongoHistoryStore(openMongo({ srvHost: "", uri: "mongodb://127.0.0.1:1/" }, () => undefined), new FakeSql(), (l) => log.push(l));
  const { app } = createTestApp({ history: store, lostHistoryRows: () => store.dropped });
  const record = (n: number) => expect(store.insertTransaction(trade(n))).rejects.toThrow("the history store is unavailable");
  try {
    await record(0);
    expect((await request(app).get("/api/agent/health")).body).toEqual({ status: "ok" });
    const started = Date.now();
    for (let n = 1; n < MAX_HELD + 2; n++) await record(n);
    // Behind a held one nothing is tried: the caller does not wait.
    expect(Date.now() - started).toBeLessThan(2000);
    const dropped = log.filter((l) => l.startsWith("history: dropped"));
    expect(dropped).toHaveLength(2);
    expect(dropped[0]).toContain(`"tradeSymbol":"T${String(MAX_HELD)}"`);
    expect((await request(app).get("/api/agent/health")).body).toEqual({ status: "ok", lostHistoryRows: 2 });
  } finally {
    await store.stop();
  }
  const lost = log.filter((l) => l.startsWith("history: lost at the stop"));
  expect(lost).toHaveLength(MAX_HELD);
  expect(lost[0]).toContain('"tradeSymbol":"T0"');
}, 30_000);

it("keeps a row while the store's address cannot be looked up", async () => {
  const log: string[] = [];
  // A name under .invalid never resolves.
  const store = new MongoHistoryStore(openMongo({ srvHost: "cluster0.example.invalid", uri: "" }, () => undefined), new FakeSql(), (l) => log.push(l));
  await expect(store.insertTransaction(trade(0))).rejects.toThrow("the history store is unavailable");
  await store.stop();
  expect(store.dropped).toBe(0);
  expect(log.filter((l) => l.startsWith("history: lost at the stop"))).toHaveLength(1);
}, 30_000);
