import { Copy, UNIVERSE_CHECK_MS } from "../copy";
import { GatewayClient } from "../gateway/client";
import { Ledger } from "../ledger";
import { MemoryLedgerStore } from "../testSupport/memoryLedgerStore";
import { MemoryCopyStore } from "../testSupport/memoryCopyStore";
import { copyScenarios } from "../testSupport/copyScenarios";

// The scenarios of the stored copy on the in-memory store; copyMongo.integration.test.ts runs the same ones on a real MongoDB.
copyScenarios("memory", () => Promise.resolve({ store: new MemoryCopyStore(), stop: () => Promise.resolve() }));

describe("the watch for a game reset", () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it("asks at once and then every minute, also after a read that never ends, until stopped", async () => {
    const store = new MemoryCopyStore();
    await store.putAgent({ symbol: "MINE", doc: "{}", answeredAt: 0 });
    jest.useFakeTimers();
    let asked = 0;
    const copy = new Copy({
      store,
      ledger: new Ledger(new MemoryLedgerStore(), () => undefined),
      gateway: new GatewayClient("http://127.0.0.1:1/proxy"),
      universe: () => {
        asked++;
        return new Promise<string | null>(() => undefined);
      },
    });
    const stop = copy.watchUniverse();
    await jest.advanceTimersByTimeAsync(0);
    expect(asked).toBe(1);
    await jest.advanceTimersByTimeAsync(3 * UNIVERSE_CHECK_MS);
    expect(asked).toBe(4);
    stop();
    await jest.advanceTimersByTimeAsync(3 * UNIVERSE_CHECK_MS);
    expect(asked).toBe(4);
  });
});
