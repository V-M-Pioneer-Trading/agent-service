/**
 * @file The stored copy on a real MongoDB replica set (meta#574), when TEST_MONGODB_URI is set: the copy's scenarios, and what
 * only a real store can get wrong. In a database of its own, dropped before each test.
 */

import type { MongoClient } from "mongodb";
import { MongoCopyStore } from "../copy/mongoStore";
import type { CopyStore } from "../copy/store";
import { LedgerDatabase } from "../db/ledgerDatabase";
import { openMongo } from "../db/mongo";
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

const open: { db: LedgerDatabase; client: MongoClient }[] = [];
/** A process's way to the store: its own client, as after a restart. */
const connect = (): LedgerDatabase => {
  const c = client();
  const db = new LedgerDatabase(c, () => undefined, DB);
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
    const store = new MongoCopyStore(connect());
    return { store, stop: shut };
  });

  it("shows a reader everything of a transaction or nothing of it", async () => {
    const store = new MongoCopyStore(connect());
    const reader = new MongoCopyStore(connect());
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

  it("serves a process what another one wrote and removed since it last read", async () => {
    const reader = new MongoCopyStore(connect());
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
