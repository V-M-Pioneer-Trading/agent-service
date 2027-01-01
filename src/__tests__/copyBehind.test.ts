/**
 * @file What guards the reads after an answered action (copy/behind.ts, meta#574), one condition each, on the memory store:
 * the integration test of the same name shows it against an unwell MongoDB.
 */

import request from "supertest";
import { Copy } from "../copy";
import type { CopyStore } from "../copy/store";
import { GatewayClient } from "../gateway/client";
import { Ledger } from "../ledger";
import { createTestApp, stubCentre } from "../testSupport/createTestApp";
import { FakeGame, ship, T0 } from "../testSupport/fakeGame";
import { MemoryCopyStore } from "../testSupport/memoryCopyStore";
import { MemoryHistoryStore } from "../testSupport/memoryHistory";
import { MemoryLedgerStore } from "../testSupport/memoryLedgerStore";

const API = "/api/agent/v1";
const WRITER = { state: "active", identity: { sub: "u", kind: "operator", scopes: ["fleet:control"] } } as const;
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface Gate {
  /** Resolves once something waits at the gate. */
  readonly reached: Promise<void>;
  release(): void;
  pass(): Promise<void>;
}
function gate(): Gate {
  let release = (): void => undefined;
  let arrived = (): void => undefined;
  const open = new Promise<void>((resolve) => { release = resolve; });
  const reached = new Promise<void>((resolve) => { arrived = resolve; });
  return { reached, release, pass: () => { arrived(); return open; } };
}

/** The memory store, with an action's write (a transaction that sets no reconcile time) and one ship read to act on. */
class Unwell {
  failWrites = false;
  /** The store takes no write at all: the probe fails too. */
  away = false;
  beforeWrite: Gate | null = null;
  readonly store: CopyStore;

  constructor(inner: MemoryCopyStore) {
    const bound = (target: object, over: Record<string, unknown>): CopyStore =>
      new Proxy(target, {
        get: (t, name) => {
          const found: unknown = over[name as string] ?? Reflect.get(t, name);
          return typeof found === "function" ? (found.bind(t) as unknown) : found;
        },
      }) as CopyStore;
    this.store = bound(inner, {
      probe: () => (this.away ? Promise.reject(new Error("the store takes no write")) : Promise.resolve()),
      transaction: <T>(fn: (tx: CopyStore) => Promise<T>) =>
        inner.transaction(async (tx) => {
          const did = { reconcile: false };
          const out = await fn(bound(tx, { setLastReconciledAt: (at: number) => { did.reconcile = true; return tx.setLastReconciledAt(at); } }));
          if (!did.reconcile) {
            await this.beforeWrite?.pass();
            if (this.failWrites) throw new Error("the store takes no write");
          }
          return out;
        }),
    });
  }
}

describe("the reads after an answered action", () => {
  let game: FakeGame;
  let url: string;
  let unwell: Unwell;
  let copy: Copy;
  let app: ReturnType<typeof createTestApp>["app"];
  let now: number;

  const walks = (): number => game.count("/proxy/my/agent");
  const read = () => request(app).get(`${API}/copy/ships/S-1`);
  const status = async (): Promise<string> => {
    const res = await read();
    return res.status === 200 ? (res.body as { nav: { status: string } }).nav.status : String(res.status);
  };
  const orbit = () => {
    const sent = request(app)
      .post(`${API}/copy/apply`)
      .set("Authorization", "Bearer t")
      .send(JSON.stringify({ method: "POST", path: "/my/ships/S-1/orbit", body: null, data: { nav: ship("S-1", { status: "IN_ORBIT" }).nav }, receivedAt: new Date(now).toISOString() }));
    return sent.then((res) => res.status);
  };
  /** The game takes the action, and from now on the copy cannot be read from it. */
  const gameGoesDown = (): void => { game.failTarget = "/proxy/my/agent"; };

  beforeEach(async () => {
    now = T0;
    game = new FakeGame();
    url = await game.listen();
    const gateway = new GatewayClient(`${url}/proxy`);
    unwell = new Unwell(new MemoryCopyStore());
    copy = new Copy({ store: unwell.store, ledger: new Ledger(new MemoryLedgerStore(), () => undefined), gateway, clock: () => ++now, log: () => undefined, catchUpMs: 50 });
    app = createTestApp({ copy, gateway, history: new MemoryHistoryStore(), errorLog: () => undefined }, stubCentre(WRITER)).app;
    game.ships = [ship("S-1")];
    await copy.reconcile({ authorization: "" });
  });
  afterEach(async () => {
    // A test that failed half way leaves no write waiting.
    unwell.beforeWrite?.release();
    copy.stop();
    await game.close();
  });

  it("waits for a write under way and shows what it wrote", async () => {
    const held = gate();
    unwell.beforeWrite = held;
    const applied = orbit();
    await held.reached;
    const seen = status();
    await pause(100);
    held.release();
    expect([await seen, await applied]).toEqual(["IN_ORBIT", 204]);
  });

  it("refuses from the start of the apply while the write does not end, whatever its caller waits for", async () => {
    const held = gate();
    unwell.beforeWrite = held;
    const applied = orbit();
    await held.reached;
    // fleet-service gives up after 2 s and answers its action; the apply is still under way.
    expect(await status()).toBe("503");
    held.release();
    await applied;
    expect(await status()).toBe("IN_ORBIT");
  });

  it("refuses at once after a write that failed", async () => {
    gameGoesDown();
    unwell.failWrites = true;
    await orbit();
    const started = Date.now();
    expect(await status()).toBe("503");
    expect(Date.now() - started).toBeLessThan(900);
  });

  it("is not settled by a reconcile that began before the action", async () => {
    game.holdTarget = "/proxy/my/ships";
    const reconciled = copy.reconcile({ authorization: "" });
    await game.held_();
    unwell.failWrites = true;
    await orbit();
    gameGoesDown();
    game.release();
    await reconciled;
    expect(await status()).toBe("503");
  });

  it("does not wait for an action that began after the read", async () => {
    const first = gate();
    unwell.beforeWrite = first;
    const applied = orbit();
    await first.reached;
    const seen = status();
    await pause(100);
    // A second apply, which does not end: it is behind the first in line and holds the gate once the first is through.
    const second = gate();
    const later = orbit();
    await pause(100);
    unwell.beforeWrite = second;
    first.release();
    expect(await seen).toBe("IN_ORBIT");
    second.release();
    await Promise.all([applied, later]);
  });

  it("asks the game nothing while the store takes no write, and at once when it takes one again", async () => {
    unwell.failWrites = true;
    unwell.away = true;
    await orbit();
    const before = walks();
    await pause(500);
    expect([walks() - before, await status()]).toEqual([0, "503"]);
    unwell.away = false;
    unwell.failWrites = false;
    await pause(200);
    expect([walks() - before, await status()]).toEqual([1, "DOCKED"]);
  });

  it("asks the game no more often than every third pause while writes keep failing", async () => {
    unwell.failWrites = true;
    const before = walks();
    const started = Date.now();
    for (let i = 0; i < 20; i++) {
      await orbit();
      await pause(50);
    }
    // Not one walk per action: one at once, then one each 150 ms.
    expect(walks() - before).toBeLessThanOrEqual(Math.ceil((Date.now() - started) / 150) + 1);
    expect(walks() - before).toBeLessThan(15);
  });

  it("tries a first load that failed until one is stored, and health says why meanwhile", async () => {
    const empty = new MemoryCopyStore();
    const fresh = new Copy({ store: empty, ledger: new Ledger(new MemoryLedgerStore(), () => undefined), gateway: new GatewayClient(`${url}/proxy`), clock: () => ++now, log: () => undefined, catchUpMs: 50 });
    const other = createTestApp({ copy: fresh }, stubCentre(WRITER)).app;
    const health = async (): Promise<unknown> => (await request(other).get("/health")).body as unknown;
    // A new store nobody has asked about is not behind.
    expect(await health()).toEqual({ status: "ok" });
    expect((await request(other).get(`${API}/copy/agent`)).status).toBe(503);
    expect(await health()).toEqual({ status: "ok", copyBehind: "no reconcile has stored the copy yet" });
    gameGoesDown();
    await expect(fresh.reconcile({ authorization: "" })).rejects.toThrow();
    await pause(20);
    expect(await health()).toEqual({ status: "ok", copyBehind: "the game did not answer the reconcile" });
    game.failTarget = null;
    for (let i = 0; i < 100 && (await request(other).get(`${API}/copy/agent`)).status !== 200; i++) await pause(20);
    expect((await request(other).get(`${API}/copy/agent`)).status).toBe(200);
    expect(await health()).toEqual({ status: "ok" });
    fresh.stop();
  });
});
