import request from "supertest";
import { Copy } from "../copy";
import { Ledger, MAX_HELD_BOOKINGS, type Recorded } from "../ledger";
import { createTestApp, noGateway } from "../testSupport/createTestApp";
import { agent } from "../testSupport/fakeGame";
import { MemoryCopyStore } from "../testSupport/memoryCopyStore";
import { MemoryLedgerStore } from "../testSupport/memoryLedgerStore";

const T0 = Date.parse("2026-12-13T12:00:00Z");
const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const sale = (n: number): Recorded => ({
  type: "sale", price: 10n, agent: { symbol: "MINE", headquarters: "X1-A-1", credits: 1000n + BigInt(10 * n) }, shipSymbol: "S-1", waypointSymbol: "W",
  subject: "IRON", units: BigInt(n + 1), contractId: "", gameTime: null, receivedAt: T0 + n, recordedAt: T0 + n, answerStamp: T0 + n, label: null,
});

/** A ledger store that is away: its transactions fail, or never end. */
class Away extends MemoryLedgerStore {
  away: "no" | "fails" | "hangs" = "no";
  retryable(): boolean {
    return true;
  }
  override async transaction<T>(fn: Parameters<MemoryLedgerStore["transaction"]>[0]): Promise<T> {
    if (this.away === "fails") throw new Error("the store is away");
    if (this.away === "hangs") return await new Promise<T>(() => undefined);
    return (await super.transaction(fn)) as T;
  }
}

const units = async (store: MemoryLedgerStore): Promise<number[]> => (await store.entries(1n)).map((e) => Number(e.units));

describe("bookings while the ledger store is away", () => {
  const log: string[] = [];
  beforeEach(() => { log.length = 0; });

  it("are kept and stored in the order they came, once, when it is back", async () => {
    const store = new Away();
    const ledger = new Ledger(store, (l) => log.push(l), 20);
    await ledger.record(sale(0));
    store.away = "fails";
    for (const n of [1, 2, 3]) expect(await ledger.record(sale(n))).toBeNull();
    await ledger.record(sale(2));
    await pause(60);
    expect(await units(store)).toEqual([1]);
    store.away = "no";
    // One that comes before they are stored waits behind them.
    expect(await ledger.record(sale(4))).toBeNull();
    await pause(100);
    expect(await units(store)).toEqual([1, 2, 3, 4, 5]);
    // A new one is written directly again.
    expect(await ledger.record(sale(5))).toBe(1050n);
    ledger.stop();
  });

  it("are bounded: one more than fits is dropped and said", async () => {
    const store = new Away();
    const ledger = new Ledger(store, (l) => log.push(l), 20);
    store.away = "fails";
    for (let n = 0; n <= MAX_HELD_BOOKINGS; n++) await ledger.record(sale(n));
    expect(log.filter((l) => l.includes("dropped"))).toHaveLength(1);
    // Health says so too, and goes on saying it once the store is back.
    const { app } = createTestApp({ lostBookings: () => ledger.dropped });
    expect((await request(app).get("/api/agent/health")).body).toEqual({ status: "ok", lostBookings: 1 });
    store.away = "no";
    await pause(200);
    expect(await units(store)).toHaveLength(MAX_HELD_BOOKINGS);
    ledger.stop();
  });

  it("keep a reconcile from booking them a second time as a difference", async () => {
    const store = new Away();
    const ledger = new Ledger(store, (l) => log.push(l), 20);
    await ledger.record(sale(0));
    store.away = "fails";
    await ledger.record(sale(1));
    // The store is back, the held sale not yet stored; the game's credits hold it already.
    store.away = "no";
    const read = { agentSymbol: "MINE", headquarters: "X1-A-1", credits: 1010n, resetDate: null, sentAt: T0 + 100, receivedAt: T0 + 101, observedAt: T0 + 101 };
    await ledger.compare(read);
    await pause(100);
    expect((await store.entries(1n)).map((e) => e.type)).toEqual(["sale", "sale"]);
    expect(log.filter((l) => l.includes("not compared"))).toHaveLength(1);
    ledger.stop();
  });

  it("are named when the service stops with them", async () => {
    const store = new Away();
    const ledger = new Ledger(store, (l) => log.push(l), 60_000);
    store.away = "fails";
    await ledger.record(sale(0));
    await ledger.record(sale(1));
    ledger.stop();
    expect(log.filter((l) => l.startsWith("ledger: lost at the stop: a sale of 10"))).toHaveLength(2);
  });

  it("keep no caller of several at once waiting longer than one limit", async () => {
    const store = new Away();
    const copyStore = new MemoryCopyStore();
    const copy = new Copy({ store: copyStore, ledger: new Ledger(store, (l) => log.push(l), 60_000), gateway: noGateway, log: (l) => log.push(l) });
    store.away = "hangs";
    const answer = (n: number) => ({
      method: "POST", path: "/my/ships/S-1/sell", body: null, receivedAt: new Date(T0 + n),
      data: { agent: agent("MINE", 1000 + n), cargo: { capacity: 40, units: 0, inventory: [] }, transaction: { shipSymbol: "S-1", waypointSymbol: "W", tradeSymbol: "IRON", type: "SELL", units: 1, pricePerUnit: 10, totalPrice: 10, timestamp: "2026-12-13T12:00:00Z" } },
    });
    const started = Date.now();
    const took = await Promise.all([0, 1, 2, 3, 4, 5].map(async (n) => { await copy.apply(answer(n)); return Date.now() - started; }));
    expect(Math.max(...took)).toBeLessThan(4500);
  }, 30_000);
});
