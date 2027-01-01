/**
 * @file A change of the store's primary, or its shutdown, can pass (meta#631): the server puts no label on an interrupted
 * `createIndexes`, so its code has to say it. The store is a double that answers as the server does. Needs no container.
 */

import { MongoServerError, type MongoClient } from "mongodb";
import type { NewTransaction } from "../db/history";
import { LedgerDatabase, storeAway } from "../db/ledgerDatabase";
import { MongoHistoryStore } from "../db/mongoHistory";
import { instantOfTime } from "../db/time";
import { FakeSql } from "../testSupport/fakeSql";

const trade: NewTransaction = {
  type: "SELL", shipSymbol: "S-1", waypointSymbol: "W", shipType: null, tradeSymbol: "T", units: 1n, pricePerUnit: 2n,
  totalPrice: 2n, agentCredits: 5n, occurredAt: instantOfTime("2026-03-04T05:06:07Z"),
};
/** Not primary, stepped down, recovering, shutting down, and interrupted by these. */
const STATE_CHANGES = [91, 189, 10058, 10107, 11600, 11602, 13435, 13436];
const serverError = (code: number): MongoServerError => new MongoServerError({ message: `code ${String(code)}`, code });

/** A client whose `step` fails with `code`, `times` times. */
function failing(step: "createIndexes" | "insertOne", code: number, times = 1) {
  let left = times;
  const inserted: unknown[] = [];
  const call = (name: string, doc?: unknown): Promise<void> => {
    if (name === step && left > 0) {
      left--;
      return Promise.reject(serverError(code));
    }
    if (name === "insertOne") inserted.push(doc);
    return Promise.resolve();
  };
  const collection = { createIndexes: () => call("createIndexes"), insertOne: (doc: unknown) => call("insertOne", doc) };
  const client = { connect: () => Promise.resolve(), close: () => Promise.resolve(), db: () => ({ collection: () => collection }) };
  return { client: client as unknown as MongoClient, inserted };
}

async function recordOnce(step: "createIndexes" | "insertOne", code: number) {
  const { client, inserted } = failing(step, code);
  const log: string[] = [];
  const store = new MongoHistoryStore(client, new FakeSql(), (l) => log.push(l), "unused", 10);
  await expect(store.insertTransaction(trade)).rejects.toThrow("the history store is unavailable");
  await new Promise((done) => setTimeout(done, 100));
  await store.stop();
  return { inserted, dropped: store.dropped };
}

describe.each(["createIndexes", "insertOne"] as const)("a state change of the store during %s", (step) => {
  it.each(STATE_CHANGES)("code %i keeps the row and stores it", async (code) => {
    const { inserted, dropped } = await recordOnce(step, code);
    expect([inserted.length, dropped]).toEqual([1, 0]);
  });

  it("a failed sign-in still drops it", async () => {
    const { inserted, dropped } = await recordOnce(step, 18);
    expect([inserted.length, dropped]).toEqual([0, 1]);
  });
});

// The ledger's writes wait for its setup to succeed, so what failed there never reaches them: no code to tell.
it("a booking whose setup meets a state change is still worth making again", async () => {
  const { client } = failing("createIndexes", 10107, Infinity);
  const books = new LedgerDatabase(client, new FakeSql(), () => undefined);
  const failure: unknown = await books.write(() => Promise.resolve()).catch((err: unknown) => err);
  await books.stop();
  expect(storeAway(failure)).toBe(true);
}, 20_000);
