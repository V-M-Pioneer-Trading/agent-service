/**
 * @file A store without the markers of the copies from MySQL (meta#574), when TEST_MONGODB_URI is set: the service starts, says
 * once in the log which are missing, and health says so. In a database of its own.
 */

import { MongoClient } from "mongodb";
import os from "node:os";
import request from "supertest";
import { LedgerDatabase } from "../db/ledgerDatabase";
import { openMongo } from "../db/mongo";
import { createTestApp } from "../testSupport/createTestApp";

const uri = process.env.TEST_MONGODB_URI;
const DB = "agent-taken-over-test";

(uri === undefined ? describe.skip : describe)("a store that never got a copy from MySQL", () => {
  const clients: MongoClient[] = [];

  const started = async () => {
    const client = openMongo({ srvHost: "", uri: uri ?? "" }, () => undefined);
    if (client === null) throw new Error("no client");
    clients.push(client);
    const lines: string[] = [];
    const store = new LedgerDatabase(client, (line) => lines.push(line), DB);
    const app = createTestApp({ notTakenOver: () => store.notTakenOver() }).app;
    await store.read(() => Promise.resolve());
    return { lines, health: async (): Promise<unknown> => (await request(app).get("/health")).body as unknown };
  };

  beforeEach(async () => {
    const admin = new MongoClient(uri ?? "", { runtimeAdapters: { os } });
    clients.push(admin);
    await admin.db(DB).dropDatabase();
  });
  afterEach(async () => {
    for (const client of clients.splice(0)) await client.close();
  });

  it("starts when it is empty, and names all three in one log line and in health", async () => {
    const { lines, health } = await started();
    expect(lines).toEqual([expect.stringMatching(/history.*ledger.*differences/)]);
    expect(await health()).toEqual({ status: "ok", notTakenOver: ["history", "ledger", "differences"] });
  });

  it("names only what has no finished copy", async () => {
    const admin = new MongoClient(uri ?? "", { runtimeAdapters: { os } });
    clients.push(admin);
    const markers = admin.db(DB).collection<{ _id: string; startedAt?: Date; copiedAt?: Date }>("migrations");
    await markers.insertMany([{ _id: "history-from-mysql", copiedAt: new Date() }, { _id: "ledger-from-mysql", startedAt: new Date() }]);
    const { health } = await started();
    expect(await health()).toEqual({ status: "ok", notTakenOver: ["ledger", "differences"] });
  });

  it("says nothing once all three are there", async () => {
    const admin = new MongoClient(uri ?? "", { runtimeAdapters: { os } });
    clients.push(admin);
    const markers = admin.db(DB).collection<{ _id: string; copiedAt: Date }>("migrations");
    await markers.insertMany(["history", "ledger", "copy-differences"].map((name) => ({ _id: `${name}-from-mysql`, copiedAt: new Date() })));
    const { lines, health } = await started();
    expect([lines, await health()]).toEqual([[], { status: "ok" }]);
  });
});
