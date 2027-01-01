/**
 * @file The stored copy on a real MongoDB replica set (meta#574), when TEST_MONGODB_URI is set: the copy's scenarios, and what
 * only a real store can get wrong. In a database of its own, dropped before each test.
 */

import { BSON, MongoClient } from "mongodb";
import { ASK_AGAIN_MS, MongoCopyStore } from "../copy/mongoStore";
import type { CopyStore } from "../copy/store";
import { DIFFERENCES } from "../db/copyCollections";
import { LedgerDatabase } from "../db/ledgerDatabase";
import { mongoTarget, openMongo } from "../db/mongo";
import { copyScenarios } from "../testSupport/copyScenarios";

const uri = process.env.TEST_MONGODB_URI;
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
const connect = (): LedgerDatabase => {
  const c = client();
  const db = new Unhurried(c, () => undefined, DB);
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
    const database = new LedgerDatabase(watched, () => undefined, DB);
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

  it("compares symbols without regard to case, and keeps the first spelling", async () => {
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

  it("only lets difference ids grow, also after a restart and a prune, and a reader paging by cursor misses and repeats none", async () => {
    // automation-service's pull (src/copyDifferences.ts there): the cursor starts at the newest id and resets when the newest is below it.
    let cursor: bigint | null = null;
    const pull = async (store: CopyStore): Promise<bigint[]> => {
      const latest = await store.latestDifferenceId();
      if (cursor === null || latest < cursor) {
        cursor = latest;
        return [];
      }
      const ids = (await store.differences(cursor, 100)).map((d) => d.id);
      cursor = ids.at(-1) ?? cursor;
      return ids;
    };
    const first = new MongoCopyStore(connect());
    await first.addDifference(difference("A", T0 - 40 * DAY));
    await pull(first);
    await first.addDifference(difference("B", T0 - 40 * DAY));
    expect(await pull(first)).toEqual([2n]);
    await first.addDifference(difference("C"));
    // The newest rows are pruned too: the next id does not start again from what is left.
    await first.pruneDifferences(T0 + 1);
    await shut();
    const second = new MongoCopyStore(connect());
    await second.addDifference(difference("D"));
    expect(await pull(second)).toEqual([4n]);
    await second.addDifference(difference("E"));
    expect(await pull(second)).toEqual([5n]);
  });
});
