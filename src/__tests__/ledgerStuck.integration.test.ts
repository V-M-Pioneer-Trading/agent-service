/**
 * @file A store call the driver never ends (meta#574): with wire compression a connection that closes between the
 * compression and the write leaves the call waiting for ever. Neither the writers' line nor the one-off copy may be held by
 * it. Compression is off in the service; these tests turn it on to get the fault. With TEST_MONGODB_URI set.
 */

import os from "node:os";
import { MongoClient, type Db } from "mongodb";
import { LedgerDatabase } from "../db/ledgerDatabase";
import { openMongo } from "../db/mongo";
import { Ledger, type Recorded } from "../ledger";
import { MongoLedgerStore } from "../ledger/mongoStore";
import { FakeSql } from "../testSupport/fakeSql";
import { mongoProxy } from "../testSupport/mongoProxy";

const uri = process.env.TEST_MONGODB_URI;
const DB = "agent-stuck-test";
const T0 = Date.parse("2026-12-13T12:00:00Z");
const STUCK_MS = 2000;
const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

const client = (url: string): MongoClient => {
  const made = openMongo({ srvHost: "", uri: url }, () => undefined);
  if (made === null) throw new Error("no client");
  return made;
};
const sale = (n: number): Recorded => ({
  type: "sale", price: 10n, agent: { symbol: "MINE", headquarters: "X1-A-1", credits: 1000n + BigInt(10 * n) }, shipSymbol: "S-1", waypointSymbol: "W",
  subject: "IRON", units: 1n, contractId: "", gameTime: null, receivedAt: T0 + n, recordedAt: T0 + n, answerStamp: T0 + n, label: null,
});

/** The client as it is, but `bulkWrite` never ends the first `times` it is called. */
const neverEnds = (real: MongoClient, times: number): MongoClient => {
  let left = times;
  const db = (name: string): Db => {
    const of = real.db(name);
    return new Proxy(of, {
      get(target, prop) {
        if (prop !== "collection") {
          const other = Reflect.get(target, prop) as unknown;
          return typeof other === "function" ? (other.bind(target) as unknown) : other;
        }
        return (collection: string) =>
          new Proxy(target.collection(collection), {
            get(c, p) {
              if (p === "insertOne" && collection === "migrations" && left > 0) {
                left--;
                return () => new Promise(() => undefined);
              }
              const value = Reflect.get(c, p) as unknown;
              return typeof value === "function" ? (value.bind(c) as unknown) : value;
            },
          });
      },
    });
  };
  return new Proxy(real, {
    get(target, prop) {
      if (prop === "db") return db;
      const value = Reflect.get(target, prop) as unknown;
      return typeof value === "function" ? (value.bind(target) as unknown) : value;
    },
  });
};

(uri === undefined ? describe.skip : describe)("a store call that never ends", () => {
  jest.setTimeout(150_000);
  let admin: MongoClient;
  const open: { db: LedgerDatabase; client: MongoClient }[] = [];
  const log: string[] = [];
  const connect = (c: MongoClient, name: string = DB): LedgerDatabase => {
    const db = new LedgerDatabase(c, new FakeSql(), (l) => log.push(l), name, STUCK_MS);
    open.push({ db, client: c });
    return db;
  };
  const entries = async (): Promise<number> => await admin.db(DB).collection("ledgerEntries").countDocuments();

  beforeAll(async () => {
    // No limits of ours: a drop waits for the locks of transactions the cuts abandoned.
    admin = new MongoClient(uri ?? "", { runtimeAdapters: { os } });
    await admin.connect();
  });
  beforeEach(async () => {
    log.length = 0;
    await admin.db(DB).dropDatabase();
  });
  afterEach(async () => {
    for (const o of open.splice(0)) {
      await o.db.stop();
      // A hung call can keep close() waiting too; the connections go with the test process.
      await Promise.race([o.client.close(true), pause(1000)]);
    }
  });
  afterAll(async () => {
    await admin.close();
  });

  it("frees the writers' line, and says so", async () => {
    const db = connect(client(uri ?? ""));
    // Ready first: under load, waiting for the copy could eat the caller's 3 s before the call starts.
    await db.write(() => Promise.resolve());
    await expect(db.write(() => new Promise(() => undefined))).rejects.toThrow("no end within");
    await expect(db.write(() => Promise.resolve("next"))).resolves.toBe("next");
    expect(log.filter((l) => l.includes("no end within"))).toHaveLength(1);
  });

  it("does not hold the one-off copy: it fails, says so and is tried again", async () => {
    const db = connect(neverEnds(client(uri ?? ""), 1));
    db.start(100);
    while (!log.some((l) => l.includes("store is reachable and the ledger is copied"))) await pause(50);
    expect(log.filter((l) => l.startsWith("ledger copy: no end within"))).toHaveLength(1);
    expect(log.filter((l) => l.startsWith("ledger: not ready"))).toHaveLength(1);
  });

  it("books the next sale after connections were cut while booking, with compression on", async () => {
    const proxy = await mongoProxy(new URL(uri ?? ""));
    try {
      const db = connect(client(`${proxy.url}&compressors=zlib`));
      const ledger = new Ledger(new MongoLedgerStore(db), (l) => log.push(l), 200);
      await ledger.record(sale(0));
      let n = 1;
      for (let delay = 0; delay < 30; delay++, n++) {
        const booked = ledger.record(sale(n));
        await pause(delay);
        proxy.cutAll();
        await booked;
      }
      await ledger.record(sale(n));
      while ((await entries()) < n + 1) await pause(100);
      expect(await entries()).toBe(n + 1);
      ledger.stop();
    } finally {
      await proxy.close();
    }
  });

  it("drops shared answers for a write of money, not for one of the stored copy", async () => {
    const db = connect(client(uri ?? ""));
    const start = db.version();
    await db.write((d) => d.collection("c").insertOne({}), "copy");
    expect(db.version()).toBe(start);
    await db.write((d) => d.collection("c").insertOne({}));
    expect(db.version()).toBeGreaterThan(start);
  });

  it("says so while every connection is held by a call that never ends", async () => {
    const proxy = await mongoProxy(new URL(uri ?? ""));
    try {
      // One connection and no socket limit: the first hung call keeps it for good, as five of them would keep the pool.
      const one = new MongoClient(proxy.url, { maxPoolSize: 1, waitQueueTimeoutMS: 500, serverSelectionTimeoutMS: 2000, heartbeatFrequencyMS: 500, runtimeAdapters: { os } });
      const db = connect(one);
      const add = (): Promise<unknown> => db.write((d) => d.collection("c").insertOne({}));
      await add();
      expect(db.reachable()).toBe(true);
      proxy.holdOpen();
      await expect(add()).rejects.toThrow();
      await pause(2500);
      await expect(add()).rejects.toThrow();
      await expect(db.read((d) => d.collection("c").countDocuments())).rejects.toThrow("connection");
      expect(db.reachable()).toBe(false);
    } finally {
      await proxy.close();
    }
  });

  it("copies after connections were cut at the start, with compression on", async () => {
    const proxy = await mongoProxy(new URL(uri ?? ""));
    try {
      for (let delay = 0; delay < 12; delay++) {
        log.length = 0;
        const name = `${DB}-${String(delay)}`;
        await admin.db(name).dropDatabase();
        const db = connect(client(`${proxy.url}&compressors=zlib`), name);
        db.start(100);
        await pause(delay * 3);
        proxy.cutAll();
        while ((await admin.db(name).collection("migrations").countDocuments({ copiedAt: { $exists: true } })) === 0) await pause(100);
      }
    } finally {
      await proxy.close();
    }
  });
});

/** Every transaction here takes longer than a caller waits: the store works, only slowly (meta#574). */
(uri === undefined ? describe.skip : describe)("a store that is slow", () => {
  jest.setTimeout(150_000);
  const NAME = "agent-slow-test";
  const PACKET_MS = 700;

  it.each([["stays slow", false], ["is fast again", true]])("stores every booking once and in order while it %s", async (_when, recovers) => {
    const name = `${NAME}-${String(recovers)}`;
    const proxy = await mongoProxy(new URL(uri ?? ""));
    const own = client(proxy.url);
    const admin = new MongoClient(uri ?? "", { runtimeAdapters: { os } });
    const log: string[] = [];
    const database = new LedgerDatabase(own, new FakeSql(), (l) => log.push(l), name);
    const ledger = new Ledger(new MongoLedgerStore(database), (l) => log.push(l), 200);
    const stored = async (): Promise<number[]> =>
      (await admin.db(name).collection("ledgerEntries").find({}, { sort: { _id: 1 } }).toArray()).map((e) => Number(e.units));
    try {
      await database.read(() => Promise.resolve());
      proxy.slow(PACKET_MS);
      for (const n of [1, 2, 3, 4]) expect(await ledger.record({ ...sale(n), units: BigInt(n) })).toBeNull();
      if (recovers) proxy.slow(0);
      const end = Date.now() + (recovers ? 20_000 : 90_000);
      while (Date.now() < end && !log.some((l) => l.includes(" 0 still waiting"))) await pause(500);
      expect(await stored()).toEqual([1, 2, 3, 4]);
      proxy.slow(0);
      // Nothing is left waiting: a new booking is written directly again.
      expect(await ledger.record({ ...sale(5), units: 5n })).not.toBeNull();
      expect(await stored()).toEqual([1, 2, 3, 4, 5]);
    } finally {
      ledger.stop();
      proxy.slow(0);
      await database.stop();
      await own.close();
      await proxy.close();
      await admin.db(name).dropDatabase();
      await admin.close();
    }
  });
});
