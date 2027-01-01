/**
 * @file The stored copy on a real MongoDB replica set (meta#574), when TEST_MONGODB_URI is set: the copy's scenarios, and what
 * MongoDB can get wrong that MySQL did not. With TEST_MYSQL_HOST too: the same answers byte for byte as on MySQL, and the
 * difference ids across the move, as automation-service pages them. In a database of its own, dropped before each test.
 */

import { BSON, MongoClient } from "mongodb";
import request from "supertest";
import { Copy } from "../copy";
import { ASK_AGAIN_MS, MongoCopyStore } from "../copy/mongoStore";
import { SqlCopyStore, type CopyStore } from "../copy/store";
import { DIFFERENCES } from "../db/copyCollections";
import { LedgerDatabase } from "../db/ledgerDatabase";
import { migrate } from "../db/migrate";
import { mongoTarget, openMongo } from "../db/mongo";
import { MysqlSql, type Sql } from "../db/sql";
import { Ledger } from "../ledger";
import { copyScenarios } from "../testSupport/copyScenarios";
import { createTestApp, noGateway } from "../testSupport/createTestApp";
import { agent, contract, ship } from "../testSupport/fakeGame";
import { FakeSql } from "../testSupport/fakeSql";
import { MemoryLedgerStore } from "../testSupport/memoryLedgerStore";

const uri = process.env.TEST_MONGODB_URI;
const host = process.env.TEST_MYSQL_HOST;
const DB = "agent-copy-test";
const T0 = Date.parse("2026-12-13T12:00:00.123Z");
const DAY = 86_400_000;

const client = (): MongoClient => {
  const made = openMongo({ srvHost: "", uri: uri ?? "" }, () => undefined);
  if (made === null) throw new Error("no client");
  return made;
};

/**
 * The other test files load the same server, and a reconcile's write can then take longer than the 3 s a caller is given. What
 * is tested here is what is written and read, not that limit: these writes are the patient ones.
 */
class Unhurried extends LedgerDatabase {
  override transaction<T>(kind: "read" | "write", fn: Parameters<LedgerDatabase["transaction"]>[1], what?: string): Promise<T> {
    return super.transaction(kind, fn, what, true) as Promise<T>;
  }
}

const open: { db: LedgerDatabase; client: MongoClient }[] = [];
/** A process's way to the store: its own client, as after a restart. */
const connect = (sql: Sql = new FakeSql(), log: (line: string) => void = () => undefined): LedgerDatabase => {
  const c = client();
  const db = new Unhurried(c, sql, log, DB);
  open.push({ db, client: c });
  return db;
};
const shut = async (): Promise<void> => {
  for (const o of open.splice(0)) {
    await o.db.stop();
    await o.client.close();
  }
};

async function emptied(): Promise<void> {
  const admin = client();
  await admin.connect();
  await admin.db(DB).dropDatabase();
  await admin.close();
}

const difference = (subject: string, detectedAt = T0): Parameters<CopyStore["addDifference"]>[0] => ({ detectedAt, kind: "ship", subject, fields: ["cargo", "fuel"] });
const row = (key: string, position: number, doc = "{}"): Parameters<CopyStore["put"]>[1] => ({ key, position, doc, answeredAt: T0 });

(uri === undefined ? describe.skip : describe)("the stored copy on MongoDB", () => {
  jest.setTimeout(60_000);
  beforeEach(emptied);
  afterEach(shut);

  copyScenarios("MongoDB", async () => {
    await emptied();
    const database = connect();
    // The first connect makes the indexes: a first write would wait for that within its own 3 s.
    await database.read(() => Promise.resolve());
    return { store: new MongoCopyStore(database), stop: shut };
  });

  it("shows a reader everything of a transaction or nothing of it", async () => {
    const database = connect();
    const store = new MongoCopyStore(database);
    // The same process, as in the service: the write's start and end both make it ask.
    const reader = new MongoCopyStore(database);
    await database.read(() => Promise.resolve());
    await store.transaction(async (tx) => {
      await tx.put("ship", row("S-1", 0, "old"));
      await tx.put("ship", row("S-2", 1, "old"));
      await tx.setLastReconciledAt(T0);
    });
    const seen = async (): Promise<unknown> => [(await reader.rows("ship")).map((r) => `${r.key}:${r.doc}`), await reader.lastReconciledAt(), Number(await reader.latestDifferenceId())];
    const before = [["S-1:old", "S-2:old"], T0, 0];
    expect(await seen()).toEqual(before);
    await store.transaction(async (tx) => {
      await tx.put("ship", row("S-1", 0, "new"));
      await tx.remove("ship", "S-2");
      await tx.addDifference(difference("S-2"));
      await tx.setLastReconciledAt(T0 + 1);
      expect(await seen()).toEqual(before);
      // Its own reads see what it wrote.
      expect((await tx.rows("ship")).map((r) => r.doc)).toEqual(["new"]);
    });
    expect(await seen()).toEqual([["S-1:new"], T0 + 1, 1]);
  });

  it("writes a large fleet and many differences in commands far below 64 KB, which could hang for ever", async () => {
    const sizes: number[] = [];
    const target = mongoTarget({ srvHost: "", uri: uri ?? "" });
    const watched = new MongoClient(target?.url ?? "", { ...target?.options, monitorCommands: true });
    watched.on("commandStarted", (e) => sizes.push(BSON.calculateObjectSize(e.command)));
    const database = new LedgerDatabase(watched, new FakeSql(), () => undefined, DB);
    try {
      const store = new MongoCopyStore(database);
      await store.transaction(async (tx) => {
        for (let i = 0; i < 100; i++) await tx.put("ship", { ...row(`S-${String(i)}`, i), doc: "x".repeat(2600) });
        for (let i = 0; i < 1000; i++) await tx.addDifference(difference(`S-${String(i)}`));
      });
      expect((await store.rows("ship")).length).toBe(100);
      expect(await store.latestDifferenceId()).toBe(1000n);
    } finally {
      await database.stop();
      await watched.close();
    }
    expect(Math.max(...sizes)).toBeLessThan(48 * 1024);
  });

  it("takes a difference's number inside its transaction: one that fails uses none up", async () => {
    const store = new MongoCopyStore(connect());
    await store.addDifference(difference("A"));
    const admin = client();
    try {
      // The next number is taken already, so the insert fails after the counter was raised.
      await admin.db(DB).collection<{ _id: number }>(DIFFERENCES).insertOne({ _id: 2 });
      await expect(store.addDifference(difference("B"))).rejects.toThrow("E11000");
      await admin.db(DB).collection<{ _id: number }>(DIFFERENCES).deleteOne({ _id: 2 });
    } finally {
      await admin.close();
    }
    await store.addDifference(difference("C"));
    expect((await store.differences(0n, 10)).map((d) => [d.id, d.subject])).toEqual([[1n, "A"], [2n, "C"]]);
  });

  it("serves nothing it held from before an answered action, also when no write of it was seen", async () => {
    const database = connect();
    const reader = new MongoCopyStore(database);
    await reader.put("ship", row("S-1", 0, "old"));
    expect((await reader.row("ship", "S-1"))?.doc).toBe("old");
    // Behind the reader's back: stands for a write whose end this process never heard of.
    await new MongoCopyStore(connect()).put("ship", row("S-1", 0, "new"));
    expect((await reader.row("ship", "S-1"))?.doc).toBe("old");
    const version = database.version();
    // No money moved: the shared earnings answers, which go by this one, stay.
    reader.answered(false);
    expect((await reader.row("ship", "S-1"))?.doc).toBe("new");
    expect(database.version()).toBe(version);
    reader.answered(true);
    expect(database.version()).toBeGreaterThan(version);
  });

  it("leaves nothing of a transaction that fails", async () => {
    const store = new MongoCopyStore(connect());
    await store.put("ship", row("S-1", 0, "old"));
    await expect(
      store.transaction(async (tx) => {
        await tx.put("ship", row("S-1", 0, "new"));
        await tx.addDifference(difference("S-1"));
        throw new Error("broke off");
      }),
    ).rejects.toThrow("broke off");
    expect([(await store.row("ship", "S-1"))?.doc, await store.latestDifferenceId()]).toEqual(["old", 0n]);
  });

  it("compares symbols without regard to case, as MySQL did, and keeps the first spelling", async () => {
    const store = new MongoCopyStore(connect());
    await store.put("ship", row("Ship-1", 0, "a"));
    await store.put("ship", row("SHIP-1", 0, "b"));
    expect(await store.rows("ship")).toEqual([row("Ship-1", 0, "b")]);
    expect((await store.row("ship", "ship-1"))?.doc).toBe("b");
  });

  it("asks the store nothing between two writes, and again at the latest after a minute", async () => {
    let now = T0;
    const database = connect();
    const store = new MongoCopyStore(database, () => now);
    await store.put("ship", row("S-1", 0, "old"));
    await store.putAgent({ symbol: "MINE", doc: "{}", answeredAt: T0 });
    const seen = async (): Promise<unknown> => [(await store.row("ship", "S-1"))?.doc, await store.latestDifferenceId(), (await store.differences(0n, 10)).length];
    expect(await seen()).toEqual(["old", 0n, 0]);
    const read = jest.spyOn(database, "read");
    const transaction = jest.spyOn(database, "transaction");
    await Promise.all([seen(), seen(), store.agent(), store.rows("ship"), store.lastReconciledAt()]);
    expect([read.mock.calls.length, transaction.mock.calls.length]).toEqual([0, 0]);

    await store.transaction(async (tx) => {
      await tx.put("ship", row("S-1", 0, "new"));
      await tx.addDifference(difference("S-1"));
    });
    expect(await seen()).toEqual(["new", 1n, 1]);

    read.mockClear();
    now += ASK_AGAIN_MS;
    await store.agent();
    expect(read).toHaveBeenCalled();
  });

  it("serves a process what another one wrote and removed, once it asks again", async () => {
    let now = T0;
    const reader = new MongoCopyStore(connect(), () => (now += ASK_AGAIN_MS));
    const writer = new MongoCopyStore(connect());
    await writer.put("ship", row("S-1", 0));
    await writer.put("contract", row("c1", 0));
    await writer.putAgent({ symbol: "MINE", doc: "{}", answeredAt: T0 });
    expect([(await reader.rows("ship")).length, (await reader.rows("contract")).length, (await reader.agent())?.symbol]).toEqual([1, 1, "MINE"]);
    await writer.put("ship", row("S-2", 1));
    expect((await reader.rows("ship")).map((r) => r.key)).toEqual(["S-1", "S-2"]);
    await writer.remove("ship", "S-1");
    expect((await reader.rows("ship")).map((r) => r.key)).toEqual(["S-2"]);
    await writer.clear();
    expect([await reader.rows("ship"), await reader.rows("contract"), await reader.agent()]).toEqual([[], [], null]);
  });

  (host === undefined ? describe.skip : describe)("against MySQL", () => {
    const config = {
      host: host ?? "",
      port: process.env.TEST_MYSQL_PORT ?? "3306",
      user: "root",
      password: process.env.TEST_MYSQL_PASSWORD ?? "example",
      database: `${process.env.TEST_MYSQL_DATABASE ?? "vnm-agent-db"}-copymove`,
    };
    let sql: MysqlSql;
    beforeAll(async () => {
      const server = new MysqlSql({ ...config, database: "mysql" });
      await server.execute(`CREATE DATABASE IF NOT EXISTS \`${config.database}\``);
      await server.close();
      sql = new MysqlSql(config);
      await migrate(sql, () => undefined);
    });
    beforeEach(async () => {
      for (const table of ["copy_ship", "copy_contract", "copy_agent", "copy_state", "copy_difference"]) await sql.execute(`TRUNCATE TABLE ${table}`);
    });
    afterAll(async () => {
      await sql.close();
    });

    async function fill(store: CopyStore): Promise<void> {
      await store.transaction(async (tx) => {
        await tx.putAgent({ symbol: "MINE", doc: JSON.stringify(agent("MINE", 5000)), answeredAt: T0 });
        for (const [i, symbol] of ["S-1", "S-2", "S-3"].entries()) await tx.put("ship", { key: symbol, position: 2 - i, doc: JSON.stringify(ship(symbol)), answeredAt: T0 });
        await tx.put("contract", { key: "c1", position: 0, doc: JSON.stringify(contract("c1")), answeredAt: T0 });
        await tx.setLastReconciledAt(T0);
        await tx.addDifference(difference("S-1"));
        await tx.addDifference({ detectedAt: T0 + 7, kind: "contract", subject: "c1", fields: ["deliver"] });
      });
    }

    it("answers every copy route byte for byte as on MySQL", async () => {
      const answers = async (store: CopyStore): Promise<unknown[]> => {
        const copy = new Copy({ store, ledger: new Ledger(new MemoryLedgerStore(), () => undefined), gateway: noGateway, clock: () => T0 + 1000 });
        const app = createTestApp({ copy }).app;
        const paths = ["copy", "copy/agent", "copy/ships", "copy/ships/S-2", "copy/ships/s-2", "copy/ships/NONE", "copy/contracts", "copy/differences", "copy/differences?after=1"];
        const found = [];
        for (const path of paths) {
          const res = await request(app).get(`/api/agent/v1/${path}`);
          found.push([path, res.status, res.text]);
        }
        return found;
      };
      const old = new SqlCopyStore(sql);
      const store = new MongoCopyStore(connect());
      await fill(old);
      await fill(store);
      const expected = await answers(old);
      expect(expected.map((a) => (a as unknown[])[1])).toEqual([200, 200, 200, 200, 200, 404, 200, 200, 200]);
      expect(await answers(store)).toEqual(expected);
    });

    /** automation-service's pull (src/copyDifferences.ts there): the cursor starts at the newest id and resets when the newest is below it. */
    function puller(): (store: CopyStore) => Promise<bigint[]> {
      let cursor: bigint | null = null;
      return async (store) => {
        const latest = await store.latestDifferenceId();
        if (cursor === null || latest < cursor) {
          cursor = latest;
          return [];
        }
        const ids = (await store.differences(cursor, 100)).map((d) => d.id);
        cursor = ids.at(-1) ?? cursor;
        return ids;
      };
    }

    it("misses and repeats no difference across the move", async () => {
      const pull = puller();
      const old = new SqlCopyStore(sql);
      await old.addDifference(difference("A"));
      await pull(old);
      await old.addDifference(difference("B"));
      expect(await pull(old)).toEqual([2n]);
      // Found after the last pull, before the deploy.
      await old.addDifference(difference("C"));
      await old.addDifference(difference("D"));
      const log: string[] = [];
      const store = new MongoCopyStore(connect(sql, (line) => log.push(line)));
      expect(await pull(store)).toEqual([3n, 4n]);
      await store.addDifference(difference("E"));
      expect(await pull(store)).toEqual([5n]);
      expect(log.filter((l) => l.startsWith("copy differences"))).toEqual(["copy differences copied from MySQL: mysql=4 mongodb=4, ids go on after 4"]);
    });

    it("goes on after MySQL's highest id also after a restart, and takes the rows over once", async () => {
      const old = new SqlCopyStore(sql);
      await old.addDifference(difference("A", T0 - 40 * DAY));
      await old.addDifference(difference("B"));
      const first = new MongoCopyStore(connect(sql));
      await first.pruneDifferences(T0 - 30 * DAY);
      await shut();
      const second = new MongoCopyStore(connect(sql));
      await second.addDifference(difference("C"));
      expect((await second.differences(0n, 100)).map((d) => [d.id, d.subject])).toEqual([[2n, "B"], [3n, "C"]]);
    });
  });
});
