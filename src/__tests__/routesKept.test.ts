import { Earnings, ROUTES_KEPT_MS } from "../ledger/earnings";
import type { RoutesWindow } from "../ledger/routes";
import type { EntryRow } from "../ledger/store";
import { MemoryLedgerStore } from "../testSupport/memoryLedgerStore";

const NOW = Date.parse("2026-12-13T12:00:00Z");
const OWNER = { symbol: "MINE", headquarters: "X1-A-1" };

const entry = (ledgerId: bigint, key: string, amount: bigint, receivedAt: number): EntryRow => ({
  ledgerId, movementKey: key, type: "sale", class: "work", amount, creditsAfter: 0n, occurredAt: receivedAt, receivedAt,
  shipSymbol: "S-1", waypointSymbol: "X1-A-1", subject: "IRON", units: 1n, contractId: null,
  labelKind: null, labelCycle: null, labelContract: null, routeFrom: null, routeTo: null, routeGood: null,
});

describe("the routes answer that is kept", () => {
  let store: MemoryLedgerStore;
  let time: number;
  let owner: typeof OWNER | null;
  let earnings: Earnings;
  /** How often the ledger was folded: the fold begins with this read. */
  let folds: jest.SpyInstance;

  const open = async (at: number): Promise<bigint> => (await store.open({ agentSymbol: "MINE", headquarters: "X1-A-1", countsSince: at, openingCredits: 0n, openerGameTime: null })).id;
  const add = (id: bigint, key: string, amount: bigint): Promise<void> => store.add(entry(id, key, amount, time - 1000), 0n);
  const read = async (window: RoutesWindow = "reset"): Promise<{ end: string; total: { net: number } | null }> =>
    JSON.parse((await earnings.routes(window)).toString()) as never;

  beforeEach(async () => {
    store = new MemoryLedgerStore();
    time = NOW;
    owner = OWNER;
    earnings = new Earnings({ store, agent: () => Promise.resolve(owner), clock: () => time });
    await add(await open(NOW - 3_600_000), "a", 100n);
    folds = jest.spyOn(MemoryLedgerStore.prototype, "routeEntries");
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("folds once for ten requests of a window within the kept time, at once or one after another", async () => {
    await Promise.all(Array.from({ length: 5 }, () => read()));
    for (let i = 0; i < 5; i++) {
      time += 900;
      expect(await read()).toEqual(expect.objectContaining({ end: "2026-12-13T12:00:00Z", total: expect.objectContaining({ net: 100 }) as unknown }));
    }
    expect(folds).toHaveBeenCalledTimes(1);
  });

  it("folds again once the kept time is over, and says when", async () => {
    await read();
    time += ROUTES_KEPT_MS;
    expect((await read()).end).toBe("2026-12-13T12:00:05Z");
    expect(folds).toHaveBeenCalledTimes(2);
  });

  it("keeps each window apart, one answer each", async () => {
    for (let i = 0; i < 2; i++) for (const window of ["1h", "6h", "reset"] as const) await read(window);
    expect(folds).toHaveBeenCalledTimes(3);
  });

  it("does not keep a fold that failed", async () => {
    folds.mockRejectedValueOnce(new Error("down"));
    await expect(earnings.routes("reset")).rejects.toThrow("down");
    expect((await read()).total?.net).toBe(100);
  });

  it("does not serve the ledger that a reset has ended", async () => {
    await read();
    await store.setEndedAt(1n, time);
    expect((await read()).total).toBeNull();
  });

  it("does not serve the ledger before the new one", async () => {
    await read();
    await store.setEndedAt(1n, time);
    await add(await open(time), "b", 7n);
    expect((await read()).total?.net).toBe(7);
  });

  it("does not serve the old universe's answer once the copy has no agent, or another", async () => {
    await read();
    owner = null;
    expect((await read()).total).toBeNull();
    owner = { symbol: "OTHER", headquarters: "X1-B-1" };
    expect((await read()).total).toBeNull();
  });
});
