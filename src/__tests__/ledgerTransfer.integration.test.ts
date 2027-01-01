/**
 * @file What a read of the ledger and of the stored copy moves between the service and MongoDB (meta#574), when TEST_MONGODB_URI is set. The store
 * is far away in production and its transfer is limited, so each read is run against a week's ledger of 35,000 entries
 * through a proxy that counts the bytes on the wire. The bounds are what keeps the polled routes within the limit.
 */

import type { MongoClient } from "mongodb";
import { MongoCopyStore } from "../copy/mongoStore";
import { CYCLES, ENTRIES, LEDGERS } from "../db/ledgerCollections";
import { LedgerDatabase } from "../db/ledgerDatabase";
import { MongoHistoryStore } from "../db/mongoHistory";
import { openMongo } from "../db/mongo";
import { KEPT_MS } from "../http/sharedReads";
import { Ledger } from "../ledger";
import { Earnings } from "../ledger/earnings";
import { MongoRankStore } from "../rank/mongoStore";
import { MongoLedgerStore } from "../ledger/mongoStore";
import { FakeSql } from "../testSupport/fakeSql";
import { mongoProxy, type MongoProxy } from "../testSupport/mongoProxy";

const uri = process.env.TEST_MONGODB_URI;
const DB = "agent-transfer-test";
const HOUR = 3_600_000;
const NOW = Date.parse("2026-12-13T12:00:00Z");
const ENTRY_COUNT = 35_000;
const SHIPS = 50;
/** A cycle of eight entries: a purchase, fuel and sales of one ship on one route. */
const PER_CYCLE = 8;
const CONTRACT_COUNT = 200;

const client = (url: string): MongoClient => {
  const made = openMongo({ srvHost: "", uri: url }, () => undefined);
  if (made === null) throw new Error("no client");
  return made;
};

/** Labels and symbols of the lengths production has. */
async function seed(admin: MongoClient): Promise<void> {
  const db = admin.db(DB);
  const start = NOW - 167 * HOUR;
  const step = (167 * HOUR) / ENTRY_COUNT;
  await db.collection<{ _id: number }>(LEDGERS).insertOne({
    _id: 1, agentSymbol: "MINE", headquarters: "X1-AB12-A1", resetDate: "2026-12-06", countsSince: new Date(start - HOUR), openingCredits: 175_000n,
    accountedCredits: 900_000_000n, openerGameTime: null, checkedSentAt: null, checkedReceivedAt: null, checkedCredits: null, endedAt: null,
  } as never);
  const entries = [];
  const cycles = [];
  for (let i = 0; i < ENTRY_COUNT; i++) {
    const n = Math.floor(i / PER_CYCLE);
    const ship = `MINE-${(n % SHIPS).toString(16).toUpperCase()}`;
    const cycle = `0b9c1d2e-${String(n).padStart(6, "0")}-4f5a-9b8c-7d6e5f4a3b2c`;
    const from = `X1-AB12-B${String(n % 7)}`;
    const to = `X1-AB12-C${String(n % 11)}`;
    const at = new Date(start + Math.floor(i * step));
    const contract = n % 20 === 0 ? `cmcontract${String((n / 20) % CONTRACT_COUNT).padStart(15, "0")}` : null;
    const sale = i % 4 === 3;
    const type = sale ? "sale" : i % 4 === 0 ? "cargo_purchase" : "fuel";
    entries.push({
      _id: i + 1, ledgerId: 1, movementKey: `${String(i).padStart(8, "0")}${"a".repeat(56)}`, type, class: "work",
      // Amounts that differ, as real ones do: rows that repeat would compress better than they do in production.
      amount: BigInt(((i * 7919) % 9973) * (sale ? 17 : type === "fuel" ? -1 : -7)), creditsAfter: 1_000_000n + BigInt(i), occurredAt: at, receivedAt: at,
      shipSymbol: ship, waypointSymbol: from, subject: type === "fuel" ? "FUEL" : "IRON_ORE", units: 40n, contractId: contract,
      labelKind: contract === null ? "trade" : "contract", labelCycle: cycle, labelContract: contract, routeFrom: from, routeTo: to, routeGood: "IRON_ORE",
    });
    if (i % PER_CYCLE === 0) {
      cycles.push({ _id: n + 1, ledgerId: 1, cycle, kind: contract === null ? "trade" : "contract", from, to, good: "IRON_ORE", startedAt: at, finishedAt: new Date(at.getTime() + 60_000) });
    }
  }
  await db.collection(ENTRIES).insertMany(entries as never);
  await db.collection(CYCLES).insertMany(cycles as never);
}

(uri === undefined ? describe.skip : describe)("what a ledger read transfers at 35,000 entries", () => {
  jest.setTimeout(180_000);
  let admin: MongoClient;
  let proxy: MongoProxy;
  let own: MongoClient;
  let database: LedgerDatabase;
  let store: MongoLedgerStore;
  let earnings: Earnings;
  let now = NOW;
  const measured: string[] = [];

  beforeAll(async () => {
    admin = client(uri ?? "");
    await admin.connect();
    await admin.db(DB).dropDatabase();
    proxy = await mongoProxy(new URL(uri ?? ""));
    own = client(proxy.url);
    database = new LedgerDatabase(own, new FakeSql(), () => undefined, DB);
    store = new MongoLedgerStore(database);
    // The copy of an empty MySQL, then the week.
    await store.ledgers();
    database.start();
    await store.open({ agentSymbol: "OLD", headquarters: "X1-AB12-A1", countsSince: 0, openingCredits: 0n, openerGameTime: null });
    await admin.db(DB).collection(LEDGERS).deleteMany({});
    await seed(admin);
    earnings = new Earnings({ store, agent: () => Promise.resolve({ symbol: "MINE", headquarters: "X1-AB12-A1" }), clock: () => now });
  });
  afterAll(async () => {
    process.stdout.write(`${measured.join("\n")}\n`);
    await database.stop();
    await own.close();
    await proxy.close();
    await admin.db(DB).dropDatabase();
    await admin.close();
  });

  /** The bytes of one read, once the process is warm: the second of two, past the time an answer is kept. */
  async function transfer(name: string, read: () => Promise<unknown>): Promise<number> {
    let before = proxy.bytes();
    await read();
    const first = proxy.bytes() - before;
    now += KEPT_MS;
    before = proxy.bytes();
    await read();
    const again = proxy.bytes() - before;
    measured.push(`${name}: first ${String(first)} B, then ${String(again)} B`);
    return again;
  }

  it.each([
    ["earnings?hours=24 (site)", () => earnings.fleet(24), 30_000],
    ["earnings?hours=6 (automation)", () => earnings.fleet(6), 20_000],
    ["earnings?hours=168", () => earnings.fleet(168), 180_000],
    ["earnings/ships?hours=6 (site)", () => earnings.ships(6), 30_000],
    ["earnings/kinds?hours=168", () => earnings.kinds(168), 5_000],
    ["earnings/contracts (site)", () => earnings.contracts(), 120_000],
    ["earnings/routes?window=1h (site)", () => earnings.routes("1h"), 8_000],
    ["earnings/routes?window=6h (site)", () => earnings.routes("6h"), 8_000],
    ["earnings/routes?window=reset (site)", () => earnings.routes("reset"), 8_000],
    ["earnings/cycle", () => earnings.cycle("0b9c1d2e-000001-4f5a-9b8c-7d6e5f4a3b2c"), 4_000],
  ])("%s", async (name, read, most) => {
    expect(await transfer(name, read)).toBeLessThan(most);
  });

  it("the stored copy is asked every few seconds: unchanged, a read moves next to nothing", async () => {
    const copy = new MongoCopyStore(database);
    // Ships of the size the game's are, no two alike.
    const doc = (i: number, fuel: number): string =>
      JSON.stringify({ symbol: `MINE-${String(i)}`, fuel, modules: Array.from({ length: 24 }, (_, m) => ({ symbol: `MODULE_${String((i * 31 + m) % 97)}`, name: `Module ${String(i * m)}`, description: `A module of the ship, number ${String((i * 7919 + m * 101) % 9973)}.`, capacity: (i + m) % 40 })) });
    await copy.transaction(async (tx) => {
      await tx.putAgent({ symbol: "MINE", doc: JSON.stringify({ symbol: "MINE", credits: 900_000_000 }), answeredAt: NOW });
      for (let i = 0; i < SHIPS; i++) await tx.put("ship", { key: `MINE-${String(i)}`, position: i, doc: doc(i, 100), answeredAt: NOW });
      await tx.setLastReconciledAt(NOW);
    });
    measured.push(`one ship's doc: ${String(doc(1, 100).length)} characters`);
    let fuel = 100;
    const action = (): Promise<unknown> =>
      copy.transaction(async (tx) => {
        await tx.row("ship", "MINE-1");
        await tx.put("ship", { key: "MINE-1", position: 1, doc: doc(1, --fuel), answeredAt: now });
      });
    const reads = {
      ships: await transfer("copy/ships (site, automation)", () => copy.rows("ship")),
      agent: await transfer("copy/agent", () => copy.agent()),
      status: await transfer("copy status (automation)", async () => [await copy.lastReconciledAt(), await copy.latestDifferenceId()]),
      contracts: await transfer("copy/contracts", () => copy.rows("contract")),
      differences: await transfer("copy/differences", () => copy.differences(0n, 100)),
    };
    const applied = await transfer("applying one action to the copy", action);
    const after = await transfer("copy/ships after an action", async () => {
      await action();
      return await copy.rows("ship");
    });
    const reconciled = await transfer("a reconcile that changes nothing", () =>
      copy.transaction(async (tx) => {
        await tx.rows("ship");
        await tx.setLastReconciledAt(now);
      }),
    );
    // Nothing was written in between: nothing is asked.
    for (const bytes of Object.values(reads)) expect(bytes).toBe(0);
    expect(applied).toBeLessThan(15_000);
    expect(after).toBeLessThan(15_000);
    expect(reconciled).toBeLessThan(15_000);
  });

  it("booking, comparing, the rank and the history stay small too", async () => {
    const ledger = new Ledger(store, () => undefined);
    let sold = 0;
    // A sale as the game answered it, and the read a reconcile compares with.
    const book = (): Promise<unknown> => {
      sold++;
      return ledger.record({
        type: "sale", price: 100n, shipSymbol: "MINE-1", waypointSymbol: "X1-AB12-B1", subject: "IRON_ORE", units: 1n, contractId: "", gameTime: null,
        agent: { symbol: "MINE", headquarters: "X1-AB12-A1", credits: 900_000_000n + BigInt(sold) * 100n },
        receivedAt: now, answerStamp: now, recordedAt: now, label: null,
      });
    };
    const compare = (): Promise<unknown> =>
      ledger.compare({ agentSymbol: "MINE", headquarters: "X1-AB12-A1", resetDate: "2026-12-06", observedAt: now, sentAt: now - 1000, receivedAt: now, credits: 900_000_000n + BigInt(sold) * 100n });
    const booked = await transfer("booking one sale", book);
    const compared = await transfer("comparing with a read (reconcile)", compare);
    const ranked = await transfer("rank (site)", () => new MongoRankStore(database).read());
    const history = new MongoHistoryStore(own, new FakeSql(), () => undefined, DB);
    history.start();
    const at = { seconds: NOW / 1000, nanos: 0, offsetSeconds: 0 };
    for (let i = 0; i < 100; i++) {
      await history.insertTransaction({ type: "SELL", shipSymbol: "MINE-1", waypointSymbol: "X1-AB12-B1", shipType: null, tradeSymbol: "IRON_ORE", units: 40n, pricePerUnit: BigInt((i * 7919) % 997), totalPrice: BigInt((i * 7919) % 9973), agentCredits: 900_000_000n + BigInt(i * 7919), occurredAt: at });
    }
    for (let i = 0; i < 10; i++) await history.insertDelivery({ contractId: "cmcontract000000000000001", shipSymbol: "MINE-1", tradeSymbol: "IRON_ORE", units: 40n, deliveredAt: at });
    const listed = await transfer("GET /transactions (100 rows)", () => history.listTransactions({ shipSymbol: "", type: null, limit: 100 }));
    const delivered = await transfer("GET /contracts/{id}/deliveries (10 rows)", () => history.deliveriesForContract("cmcontract000000000000001"));
    for (const [bytes, most] of [[booked, 8_000], [compared, 8_000], [ranked, 2_000], [listed, 30_000], [delivered, 3_000]] as const) expect(bytes).toBeLessThan(most);
  });

  /**
   * Ten minutes of the dashboard's polls of the ledger reads, its tabs opened 3 s apart, with a booking every 17 s (5,000 a
   * day). The bytes of the reads alone, as MB a day.
   */
  async function polled(tabs: number): Promise<number> {
    const ledger = new Ledger(store, () => undefined);
    const site = new Earnings({ store, agent: () => Promise.resolve({ symbol: "MINE", headquarters: "X1-AB12-A1" }), clock: () => now });
    // The routes mirror is filled once a process, not once a day.
    await site.routes("reset");
    const start = (now += 100_000);
    let bytes = 0;
    for (let second = 0; second < 600; second++) {
      now = start + second * 1000;
      if (second % 17 === 0) {
        await ledger.record({
          type: "fuel", price: 1n, shipSymbol: "MINE-1", waypointSymbol: "X1-AB12-B1", subject: "FUEL", units: 1n, contractId: "", gameTime: null,
          agent: { symbol: "MINE", headquarters: "X1-AB12-A1", credits: 1_000_000n }, receivedAt: now, answerStamp: now, recordedAt: now, label: null,
        });
      }
      for (let tab = 0; tab < tabs; tab++) {
        const since = second - tab * 3;
        if (since < 0) continue;
        const due = [
          ...(since % 15 === 0 ? [() => site.fleet(24), () => site.routes("reset")] : []),
          ...(since % 30 === 0 ? [() => site.ships(6), () => site.contracts()] : []),
        ];
        for (const read of due) {
          const before = proxy.bytes();
          await read();
          bytes += proxy.bytes() - before;
        }
      }
    }
    return (bytes * 144) / 1e6;
  }

  it("more open tabs share the reads", async () => {
    const one = await polled(1);
    const five = await polled(5);
    measured.push(`site polls of the ledger reads: 1 tab ${one.toFixed(0)} MB a day, 5 tabs ${five.toFixed(0)} MB a day`);
    // Not five times: a read is made once in KEPT_MS at most, however many ask.
    expect(five).toBeLessThan(3 * one);
  });
});
