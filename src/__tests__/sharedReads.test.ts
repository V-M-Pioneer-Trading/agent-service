import { MAX_WAITING_READS } from "../http/readQueue";
import { KEPT_MS } from "../http/sharedReads";
import { Earnings } from "../ledger/earnings";
import { Rank } from "../rank";
import { noGateway } from "../testSupport/createTestApp";
import { MemoryLedgerStore } from "../testSupport/memoryLedgerStore";

/** A store that says when it was written to, and counts what is asked of it. */
class Counted extends MemoryLedgerStore {
  writes = 0;
  reads = 0;
  fail = false;
  version(): number {
    return this.writes;
  }
  override snapshot: MemoryLedgerStore["snapshot"] = async (fn) => {
    this.reads++;
    if (this.fail) throw new Error("away");
    return await fn(this);
  };
}

describe("identical reads share one answer", () => {
  let time = Date.parse("2026-12-13T12:00:00Z");
  let store: Counted;
  let earnings: Earnings;
  beforeEach(() => {
    store = new Counted();
    earnings = new Earnings({ store, agent: () => Promise.resolve({ symbol: "MINE", headquarters: "X1-A-1" }), clock: () => time });
  });

  it("asks the store once for reads that arrive together or within the kept time", async () => {
    await Promise.all([earnings.fleet(24), earnings.fleet(24), earnings.fleet(24)]);
    time += KEPT_MS - 1;
    await earnings.fleet(24);
    expect(store.reads).toBe(1);
    await earnings.fleet(6);
    await earnings.ships(6);
    await earnings.cycle("a");
    // Another label is another answer.
    await earnings.cycle("b");
    expect(store.reads).toBe(5);
    time += 1;
    await earnings.fleet(24);
    expect(store.reads).toBe(6);
  });

  it("drops what it kept at every write", async () => {
    await earnings.contracts();
    await earnings.routes("1h");
    store.writes++;
    await earnings.contracts();
    await earnings.routes("1h");
    expect(store.reads).toBe(4);
  });

  it("does not give a read begun before a write to one who asks after it", async () => {
    const first = earnings.kinds(6);
    store.writes++;
    await Promise.all([first, earnings.kinds(6)]);
    expect(store.reads).toBe(2);
  });

  it("counts one who waits for a shared read against the queue's limit", async () => {
    const reads = await Promise.allSettled(Array.from({ length: MAX_WAITING_READS + 3 }, () => earnings.fleet(24)));
    expect(reads.filter((r) => r.status === "rejected")).toHaveLength(2);
    expect(store.reads).toBe(1);
  });

  it("keeps nothing of a failed read", async () => {
    store.fail = true;
    await expect(earnings.fleet(24)).rejects.toThrow("away");
    store.fail = false;
    await earnings.fleet(24);
    expect(store.reads).toBe(2);
  });

  it("does the same for our rank", async () => {
    let reads = 0;
    let writes = 0;
    const rankStore = { version: () => writes, read: () => { reads++; return Promise.resolve({ ranking: null, nextResetAt: null }); } };
    const rank = new Rank({ store: rankStore as never, gateway: noGateway, ourSymbol: () => Promise.resolve(null), clock: () => time });
    await Promise.all([rank.read(), rank.read()]);
    await rank.read();
    expect(reads).toBe(1);
    writes++;
    await rank.read();
    expect(reads).toBe(2);
  });
});
