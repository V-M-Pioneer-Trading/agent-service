/**
 * @file The stored copy's behaviour, as scenarios run against any `CopyStore`: the unit tests run them on memory, the integration
 * test on a real MongoDB. They drive the HTTP routes (the seams the plan names) with a fake game behind a fake st-gateway, count what
 * reached the game, and use a fake clock that moves one millisecond per reading. Tests import this; nothing else does.
 */

import request from "supertest";
import { Copy } from "../copy";
import type { AgentRow, CopyStore, Difference, Kind, NewDifference, Row } from "../copy/store";
import { MemoryHistoryStore } from "./memoryHistory";
import { GatewayClient } from "../gateway/client";
import { Ledger } from "../ledger";
import { agent, contract, FakeGame, iso, line, ship, T0, type Json } from "./fakeGame";
import { createTestApp, stubCentre } from "./createTestApp";
import { MemoryLedgerStore } from "./memoryLedgerStore";

export interface StoreHandle {
  readonly store: CopyStore;
  stop(): Promise<void>;
}

const WRITER = { state: "active", identity: { sub: "u", kind: "operator", scopes: ["fleet:control"] } } as const;
const READER = { state: "active", identity: { sub: "u", kind: "operator", scopes: [] } } as const;
const SESSION = "Bearer a-session";
const API = "/api/agent/v1";

/** A store whose next transaction waits, once its function has run and before it commits, for `release()`: the swap is open while a test acts. */
class HoldingStore implements CopyStore {
  private next: { reached: () => void; gate: Promise<void> } | null = null;
  private readonly inner: CopyStore;

  constructor(inner: CopyStore) {
    this.inner = inner;
  }

  arm(): { reached: Promise<void>; release: () => void } {
    let reached = (): void => undefined;
    let release = (): void => undefined;
    const seen = new Promise<void>((resolve) => { reached = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    this.next = { reached, gate };
    return { reached: seen, release };
  }

  async transaction<T>(fn: (tx: CopyStore) => Promise<T>, patient?: boolean): Promise<T> {
    const hold = this.next;
    this.next = null;
    return await this.inner.transaction(async (tx) => {
      const out = await fn(tx);
      if (hold !== null) {
        hold.reached();
        await hold.gate;
      }
      return out;
    }, patient);
  }

  rows(kind: Kind): Promise<Row[]> { return this.inner.rows(kind); }
  row(kind: Kind, key: string): Promise<Row | null> { return this.inner.row(kind, key); }
  put(kind: Kind, row: Row): Promise<void> { return this.inner.put(kind, row); }
  remove(kind: Kind, key: string): Promise<void> { return this.inner.remove(kind, key); }
  agent(): Promise<AgentRow | null> { return this.inner.agent(); }
  putAgent(row: AgentRow): Promise<void> { return this.inner.putAgent(row); }
  clear(): Promise<void> { return this.inner.clear(); }
  lastReconciledAt(): Promise<number | null> { return this.inner.lastReconciledAt(); }
  setLastReconciledAt(at: number): Promise<void> { return this.inner.setLastReconciledAt(at); }
  addDifference(d: NewDifference): Promise<void> { return this.inner.addDifference(d); }
  pruneDifferences(before: number): Promise<void> { return this.inner.pruneDifferences(before); }
  differences(after: bigint, limit: number): Promise<Difference[]> { return this.inner.differences(after, limit); }
  latestDifferenceId(): Promise<bigint> { return this.inner.latestDifferenceId(); }
  answered(money: boolean): void { this.inner.answered?.(money); }
  async probe(): Promise<void> { await this.inner.probe?.(); }
  universe(): Promise<string | null> { return this.inner.universe(); }
  setUniverse(resetDate: string): Promise<void> { return this.inner.setUniverse(resetDate); }
}

async function harness(make: () => Promise<StoreHandle>) {
  const game = new FakeGame();
  const url = await game.listen();
  const handle = await make();
  const store = new HoldingStore(handle.store);
  const time = { now: T0 };
  const clock = (): number => ++time.now;
  const gateway = new GatewayClient(`${url}/proxy`);
  const log: string[] = [];
  const ledgerStore = new MemoryLedgerStore();
  const universe: { date: string | null; asked: number } = { date: null, asked: 0 };
  const readDate = (): Promise<string | null> => {
    universe.asked++;
    return Promise.resolve(universe.date);
  };
  /** A new process on the same database. */
  const restart = (): Copy => new Copy({ store, ledger: new Ledger(ledgerStore, (l) => void log.push(l)), gateway, universe: readDate, clock, log: (l) => void log.push(l) });
  const copy = restart();
  const deps = { gateway, copy, history: new MemoryHistoryStore(), errorLog: () => undefined };
  const writer = createTestApp(deps, stubCentre(WRITER)).app;
  const reader = createTestApp(deps, stubCentre(READER)).app;
  const get = (path: string, app = writer) => request(app).get(`${API}${path}`).set("Authorization", SESSION);
  const post = (path: string, body?: string, app = writer) => {
    const r = request(app).post(`${API}${path}`).set("Authorization", SESSION).set("Content-Type", "application/json");
    return body === undefined ? r : r.send(body);
  };
  const stamp = (): string => iso(time.now);
  return {
    game,
    copy,
    log,
    time,
    get,
    post,
    stamp,
    reader,
    ledgerStore,
    store,
    universe,
    restart,
    advance: (ms: number): void => { time.now += ms; },
    reconcile: () => post("/copy/reconcile"),
    apply: (method: "POST" | "PATCH", path: string, data: Json, body: Json | null = null, receivedAt: string = stamp()) =>
      post("/copy/apply", JSON.stringify({ method, path, body, data, receivedAt })),
    ship: async (symbol: string): Promise<Json> => (await get(`/copy/ships/${symbol}`)).body as Json,
    stop: async () => {
      await game.close();
      await handle.stop();
    },
  };
}
type Harness = Awaited<ReturnType<typeof harness>>;

const names = (n: number): string[] => Array.from({ length: n }, (_, i) => `S-${String(i + 1).padStart(2, "0")}`);
const cargo = (units: number, inventory: Json[] = []): Json => ({ capacity: 40, units, inventory });
const fuel = (current: number): Json => ({ current, capacity: 100, consumed: { amount: 10, timestamp: "2026-12-13T12:00:00Z" } });
const tx = { waypointSymbol: "X1-A-1", shipSymbol: "S-1", tradeSymbol: "IRON", type: "SELL", units: 4, pricePerUnit: 25, totalPrice: 100, timestamp: "2026-12-13T12:00:00Z" };

export function copyScenarios(name: string, make: () => Promise<StoreHandle>): void {
  describe(`the stored copy on ${name}`, () => {
    let h: Harness;
    beforeEach(async () => {
      h = await harness(make);
    });
    afterEach(async () => {
      await h.stop();
    });

    /** The fleet and contracts the game has, then a reconcile that must succeed. */
    const load = async (ships: Json[], contracts: Json[] = []): Promise<void> => {
      h.game.ships = ships;
      h.game.contracts = contracts;
      expect((await h.reconcile()).status).toBe(200);
    };
    const differences = async (after = 0): Promise<Json[]> => (await h.get(`/copy/differences?after=${String(after)}`)).body as Json[];
    const gameRequests = (): number => h.game.requests.length;

    describe("before the first reconcile", () => {
      it("every read is a 503 with Retry-After and never an empty list; the status says never", async () => {
        for (const path of ["/copy/agent", "/copy/ships", "/copy/ships/S-1", "/copy/contracts"]) {
          const res = await h.get(path);
          expect([path, res.status, res.headers["retry-after"], res.headers["content-type"]]).toEqual([path, 503, "10", "text/plain; charset=utf-8"]);
        }
        const status = await h.get("/copy");
        expect(status.body).toEqual({ lastReconciledAt: null, reconciling: false, startedAt: iso(T0 + 1), latestDifferenceId: 0 });
        expect(gameRequests()).toBe(0);
      });

      it("an action's answer is not applied to a copy that is not loaded", async () => {
        const res = await h.apply("POST", "/my/ships/S-1/orbit", { nav: ship("S-1").nav });
        expect(res.status).toBe(204);
        expect((await h.get("/copy/ships")).status).toBe(503);
      });
    });

    describe("a reconcile", () => {
      it("60 ships and 250 contracts cost 17 requests; both reads then answer whole with none", async () => {
        await load(names(60).map((s) => ship(s)), Array.from({ length: 250 }, (_, i) => contract(`C-${String(i + 1)}`)));
        expect(h.game.requests).toEqual([
          "GET /proxy/my/agent",
          ...[1, 2, 3].map((p) => `GET /proxy/my/ships?page=${String(p)}&limit=20`),
          ...Array.from({ length: 13 }, (_, i) => `GET /proxy/my/contracts?page=${String(i + 1)}&limit=20`),
        ]);

        expect(((await h.get("/copy/ships")).body as Json[]).map((s) => s.symbol)).toEqual(names(60));
        expect(((await h.get("/copy/contracts")).body as Json[]).length).toBe(250);
      });

      // Reads never look at the clock, so one minute of polls proves what ten did, and the whole-size read is the test above. Ten minutes at 60 ships and 250 contracts in one test cost 1.9 s idle and over 5 s under load (meta#333).
      it("dashboard polls over one minute against a small fleet cost no game request", async () => {
        await load(names(8).map((s) => ship(s)), Array.from({ length: 10 }, (_, i) => contract(`C-${String(i + 1)}`)));
        const before = gameRequests();
        const counts = { agent: 0, ships: 0, contracts: 0, ship: 0 };
        // The dashboard's intervals: agent 20 s, ships 12 s, contracts 30 s, one ship 5 s, for one minute.
        for (let second = 0; second < 60; second++) {
          if (second % 20 === 0) {
            expect((await h.get("/copy/agent")).status).toBe(200);
            counts.agent++;
          }
          if (second % 12 === 0) {
            expect(((await h.get("/copy/ships")).body as Json[]).length).toBe(8);
            counts.ships++;
          }
          if (second % 30 === 0) {
            expect(((await h.get("/copy/contracts")).body as Json[]).length).toBe(10);
            counts.contracts++;
          }
          if (second % 5 === 0) {
            expect((await h.get("/copy/ships/S-07")).status).toBe(200);
            counts.ship++;
          }
          h.advance(1000);
        }
        expect(counts).toEqual({ agent: 3, ships: 5, contracts: 2, ship: 12 });
        expect(gameRequests() - before).toBe(0);
        const order = ((await h.get("/copy/ships")).body as Json[]).map((s) => s.symbol);
        expect(order).toEqual(names(8));
      });

      it("1,100 contracts and no ships complete: past any cap, an empty fleet is [] and not an error", async () => {
        await load([], Array.from({ length: 1100 }, (_, i) => contract(`C-${String(i + 1)}`)));
        expect(h.game.requests).toHaveLength(1 + 1 + 55);
        expect((await h.get("/copy/ships")).text).toBe("[]\n");
        expect(((await h.get("/copy/contracts")).body as Json[]).length).toBe(1100);
      });

      it("int64 stays exact through the copy", async () => {
        h.game.script["GET /proxy/my/agent"] = JSON.stringify({ data: agent("MINE", 1) }).replace('"credits":1', '"credits":9007199254740993');
        await load([ship("S-1")]);
        expect((await h.get("/copy/agent")).text).toContain('"credits":9007199254740993');
      });

      it("an upstream that ignores page is read twice and then the reconcile fails, writing nothing", async () => {
        h.game.ships = names(60).map((s) => ship(s));
        h.game.ignorePage = true;
        const res = await h.reconcile();
        expect(res.status).toBe(502);
        expect(h.game.requests).toEqual(["GET /proxy/my/agent", "GET /proxy/my/ships?page=1&limit=20", "GET /proxy/my/ships?page=2&limit=20"]);
        expect((await h.get("/copy")).body).toMatchObject({ lastReconciledAt: null });
        expect((await h.get("/copy/ships")).status).toBe(503);
      });

      it("a ship that shifts across a page boundary is never removed: the walk falls short of the total, fails, and the copy stays as it was", async () => {
        await load(names(40).map((s) => ship(s)));
        const loaded = ((await h.get("/copy")).body as Json).lastReconciledAt;
        h.game.ships = [ship("S-00"), ...h.game.ships];
        let shifted = false;
        h.game.afterShipsPage = (page) => {
          if (page === 1 && !shifted) {
            shifted = true;
            h.game.ships = [ship("S-NEW"), ...h.game.ships];
          }
        };
        expect((await h.reconcile()).status).toBe(502);
        expect(((await h.get("/copy/ships")).body as Json[]).map((s) => s.symbol)).toEqual(names(40));
        expect(((await h.get("/copy")).body as Json).lastReconciledAt).toBe(loaded);
        h.game.afterShipsPage = null;
        expect((await h.reconcile()).status).toBe(200);
        expect(((await h.get("/copy/ships")).body as Json[]).length).toBe(42);
      });

      it("a list that shrinks while it is read fails the walk: no row is deleted for want of a page, no false difference", async () => {
        await load(names(41).map((s) => ship(s)));
        const loaded = ((await h.get("/copy")).body as Json).lastReconciledAt;
        h.game.afterShipsPage = (page) => {
          if (page === 1) h.game.ships = h.game.ships.slice(1);
        };
        const before = gameRequests();
        expect((await h.reconcile()).status).toBe(502);
        expect(gameRequests() - before).toBe(3);
        h.game.afterShipsPage = null;
        expect(((await h.get("/copy/ships")).body as Json[]).map((s) => s.symbol)).toEqual(names(41));
        expect(await differences()).toEqual([]);
        expect(((await h.get("/copy")).body as Json).lastReconciledAt).toBe(loaded);
      });

      it("a failing upstream is relayed and changes nothing: not the copy, not lastReconciledAt", async () => {
        await load([ship("S-1")], [contract("C-1")]);
        const status = (await h.get("/copy")).body as Json;
        h.game.ships = [ship("S-1", { units: 9, inventory: [line("IRON", 9)] })];
        h.game.failTarget = "/proxy/my/contracts";
        const res = await h.reconcile();
        expect([res.status, res.text]).toEqual([500, "the game is down\n"]);
        expect(((await h.get("/copy/ships/S-1")).body as Json).cargo).toMatchObject({ units: 0 });
        expect((await h.get("/copy")).body).toEqual(status);
        expect(await differences()).toEqual([]);
      });

      it("two calls at once make one walk and get the same answer; a reader without fleet:control is refused before anything is asked", async () => {
        h.game.ships = names(3).map((s) => ship(s));
        h.game.holdTarget = "/proxy/my/ships";
        const first = h.reconcile().then((r) => r);
        await h.game.held_();
        expect(((await h.get("/copy")).body as Json).reconciling).toBe(true);
        const second = h.reconcile().then((r) => r);
        await new Promise((r) => setTimeout(r, 20));
        h.game.release();
        const [a, b] = await Promise.all([first, second]);
        expect([a.status, b.status]).toEqual([200, 200]);
        expect(a.body).toEqual(b.body);
        expect(h.game.requests.filter((r) => r.startsWith("GET /proxy/my/agent"))).toHaveLength(1);
        expect(((await h.get("/copy")).body as Json).reconciling).toBe(false);

        const before = gameRequests();
        expect((await h.post("/copy/reconcile", undefined, h.reader)).status).toBe(403);
        expect(gameRequests()).toBe(before);
      });

      it("a list read while a reconcile runs answers the copy as it stands, whole, never old and new rows mixed", async () => {
        await load(names(25).map((s) => ship(s)));
        h.game.ships = names(25).map((s) => ship(s, { units: 3, inventory: [line("IRON", 3)] }));
        h.game.holdTarget = "/proxy/my/contracts";
        const running = h.reconcile().then((r) => r);
        await h.game.held_();
        const during = (await h.get("/copy/ships")).body as { cargo: { units: number } }[];
        expect(new Set(during.map((s) => s.cargo.units))).toEqual(new Set([0]));
        h.game.release();
        expect((await running).status).toBe(200);
        const after = (await h.get("/copy/ships")).body as { cargo: { units: number } }[];
        expect(new Set(after.map((s) => s.cargo.units))).toEqual(new Set([3]));
      });
    });

    describe("a game reset (meta#415)", () => {
      const OLD = "2026-12-13T00:00:00.000Z";
      const NEW = "2026-12-27T00:00:00.000Z";
      const symbols = async (path: string, key: string): Promise<unknown[]> => ((await h.get(path)).body as Json[]).map((r) => r[key]);
      /** A copy loaded in the old universe, then the game wiped and the same agent registered again. */
      const wipe = async (): Promise<void> => {
        h.universe.date = OLD;
        await load([ship("S-1"), ship("S-2")], [contract("C-1", { accepted: true })]);
        h.universe.date = NEW;
        h.game.ships = [ship("S-1", { units: 5, inventory: [line("IRON", 5)] }), ship("S-9")];
        h.game.contracts = [contract("C-9", { accepted: true })];
      };
      const expectReplaced = async (): Promise<void> => {
        expect(await symbols("/copy/ships", "symbol")).toEqual(["S-1", "S-9"]);
        expect(await symbols("/copy/contracts", "id")).toEqual(["C-9"]);
        expect(await differences()).toEqual([]);
      };
      const expectNotStored = async (): Promise<void> => {
        for (const path of ["/copy/agent", "/copy/ships", "/copy/ships/S-1", "/copy/contracts"]) expect([path, (await h.get(path)).status]).toEqual([path, 503]);
        expect(((await h.get("/copy")).body as Json).lastReconciledAt).toBeNull();
      };

      it("a later date starts one reconcile that replaces the copy without a difference; the next one records them again", async () => {
        await wipe();
        const before = gameRequests();
        await h.copy.checkUniverse();
        expect(h.game.requests.slice(before)).toEqual(["GET /proxy/my/agent", "GET /proxy/my/ships?page=1&limit=20", "GET /proxy/my/contracts?page=1&limit=20"]);
        expect(h.game.headers[before]?.authorization).toBeUndefined();
        await expectReplaced();
        await h.copy.checkUniverse();
        expect(gameRequests() - before).toBe(3);
        h.game.ships = [ship("S-1"), ship("S-9")];
        expect((await h.reconcile()).status).toBe(200);
        expect(await differences()).toEqual([expect.objectContaining({ subject: "S-1", fields: ["cargo"] })]);
      });

      it("the same date, an older one and an unreadable one start nothing", async () => {
        h.universe.date = NEW;
        await load([ship("S-1")]);
        const before = gameRequests();
        for (const date of [NEW, OLD, null]) {
          h.universe.date = date;
          await h.copy.checkUniverse();
        }
        expect(gameRequests()).toBe(before);
        expect(await symbols("/copy/ships", "symbol")).toEqual(["S-1"]);
      });

      it("a copy that was never loaded is not loaded by the check, and auth-service is not asked", async () => {
        h.universe.date = OLD;
        await h.copy.checkUniverse();
        h.universe.date = NEW;
        await h.copy.checkUniverse();
        expect(gameRequests()).toBe(0);
        expect(h.universe.asked).toBe(0);
      });

      it("the copy reads answer 'not stored yet' while the replacing reconcile runs, and an action's answer is not applied", async () => {
        await wipe();
        h.game.holdTarget = "/proxy/my/ships";
        const running = h.copy.checkUniverse();
        await h.game.held_();
        await expectNotStored();
        expect(((await h.get("/copy")).body as Json).reconciling).toBe(true);
        expect((await h.apply("POST", "/my/ships/S-1/orbit", { nav: ship("S-1").nav })).status).toBe(204);
        expect((await h.apply("POST", "/my/contracts/C-1/accept", { contract: contract("C-1", { accepted: true }), agent: agent() })).status).toBe(204);
        await expectNotStored();
        h.game.release();
        await running;
        await expectReplaced();
      });

      it("a replacing reconcile that fails halfway leaves nothing stored, and the next check walks again", async () => {
        await wipe();
        h.game.failTarget = "/proxy/my/contracts";
        await h.copy.checkUniverse();
        await expectNotStored();
        h.game.failTarget = null;
        await h.copy.checkUniverse();
        await expectReplaced();
      });

      it("the new agent is not registered yet: the refusal is not stored, and a later check succeeds", async () => {
        await wipe();
        h.game.failTarget = "/proxy/my/agent";
        await h.copy.checkUniverse();
        await expectNotStored();
        h.game.failTarget = null;
        await h.copy.checkUniverse();
        await expectReplaced();
      });

      it("a restart in the middle: the new process still answers 'not stored yet' and finishes the replacement", async () => {
        await wipe();
        h.game.failTarget = "/proxy/my/ships";
        await h.copy.checkUniverse();
        h.game.failTarget = null;
        const next = h.restart();
        await expectNotStored();
        await next.checkUniverse();
        await expectReplaced();
      });

      it("a service that was down over the reset replaces the copy at its first check", async () => {
        await wipe();
        await h.restart().checkUniverse();
        await expectReplaced();
      });

      it("a reconcile that was already running when the reset is seen stores nothing of its walk and walks again", async () => {
        h.universe.date = OLD;
        await load([ship("S-1"), ship("S-2")], [contract("C-1", { accepted: true })]);
        h.game.holdTarget = "/proxy/my/contracts";
        const running = h.reconcile().then((r) => r);
        await h.game.held_();
        h.universe.date = NEW;
        const check = h.copy.checkUniverse();
        // Until the check has emptied the copy, however long the store takes for it.
        for (let i = 0; i < 500 && (await h.get("/copy/agent")).status !== 503; i++) await new Promise((r) => setTimeout(r, 10));
        await expectNotStored();
        h.game.ships = [ship("S-1", { units: 5, inventory: [line("IRON", 5)] }), ship("S-9")];
        h.game.contracts = [contract("C-9", { accepted: true })];
        h.game.release();
        expect((await running).status).toBe(200);
        await check;
        await expectReplaced();
      });

      it("a reconcile that reads the new date before the check does replaces the copy the same way", async () => {
        await wipe();
        expect((await h.reconcile()).status).toBe(200);
        await expectReplaced();
      });
    });

    describe("what a reconcile finds different", () => {
      it("cargo changed behind our back: the copy takes the game's value and one difference names the ship and cargo; the next reconcile finds none", async () => {
        await load([ship("S-1"), ship("S-2")]);
        expect(await differences()).toEqual([]);
        h.game.ships = [ship("S-1", { units: 5, inventory: [line("IRON", 5)] }), ship("S-2")];
        expect((await h.reconcile()).status).toBe(200);
        expect(((await h.get("/copy/ships/S-1")).body as Json).cargo).toMatchObject({ units: 5 });
        expect(await differences()).toEqual([expect.objectContaining({ id: 1, kind: "ship", subject: "S-1", fields: ["cargo"], detectedAt: expect.any(String) as string })]);
        expect((await h.reconcile()).status).toBe(200);
        expect(await differences()).toHaveLength(1);
        expect(((await h.get("/copy")).body as Json).latestDifferenceId).toBe(1);
      });

      it("a ship that merely arrived raises none, and a reader sees the arrival before any reconcile", async () => {
        const arrival = iso(T0 + 60_000);
        await load([ship("S-1", { status: "IN_TRANSIT", at: "X1-A-1", to: "X1-A-9", arrival })]);
        expect(((await h.ship("S-1")).nav as Json).status).toBe("IN_TRANSIT");
        h.advance(120_000);
        const seen = (await h.ship("S-1")).nav as { status: string; waypointSymbol: string; systemSymbol: string };
        expect([seen.status, seen.waypointSymbol, seen.systemSymbol]).toEqual(["IN_ORBIT", "X1-A-9", "X1-A"]);
        h.game.ships = [ship("S-1", { status: "IN_ORBIT", at: "X1-A-9", arrival })];
        expect((await h.reconcile()).status).toBe(200);
        expect(await differences()).toEqual([]);
      });

      it("a cooldown counts down when read, and one that ran out raises none", async () => {
        await load([ship("S-1", { cooldownUntil: iso(T0 + 80_000) })]);
        h.advance(30_000);
        expect(((await h.ship("S-1")).cooldown as Json).remainingSeconds).toBe(50);
        h.advance(100_000);
        expect(((await h.ship("S-1")).cooldown as Json).remainingSeconds).toBe(0);
        h.game.ships = [ship("S-1")];
        expect((await h.reconcile()).status).toBe(200);
        expect(await differences()).toEqual([]);
      });

      it("wear and morale are taken from the game without a difference; fuel otherwise, nav, mounts, modules and a cooldown the copy lacks are differences", async () => {
        await load([ship("W-1"), ship("W-2"), ship("W-3"), ship("W-4"), ship("W-5"), ship("W-6")]);
        h.game.ships = [
          ship("W-1", { morale: 80, condition: 0.9 }),
          ship("W-2", { fuel: 60 }),
          ship("W-3", { at: "X1-A-5", status: "IN_ORBIT" }),
          ship("W-4", { mounts: ["MOUNT_GAS_SIPHON_I"] }),
          ship("W-5", { modules: ["MODULE_CARGO_HOLD_I"] }),
          ship("W-6", { cooldownUntil: iso(T0 + 999_000), cooldownRemaining: 500 }),
        ];
        expect((await h.reconcile()).status).toBe(200);
        expect((await differences()).map((d) => [d.subject, d.fields])).toEqual([
          ["W-2", ["fuel"]],
          ["W-3", ["nav"]],
          ["W-4", ["mounts"]],
          ["W-5", ["modules"]],
          ["W-6", ["cooldown"]],
        ]);
        const w1 = await h.ship("W-1");
        expect([(w1.crew as Json).morale, (w1.frame as Json).condition]).toEqual([80, 0.9]);
      });

      it("a ship the game added or removed is a difference; the agent's credits too", async () => {
        await load([ship("S-1"), ship("S-2")]);
        h.game.ships = [ship("S-1"), ship("S-3")];
        h.game.agent = agent("MINE", 5);
        expect((await h.reconcile()).status).toBe(200);
        expect((await differences()).map((d) => [d.kind, d.subject, d.fields])).toEqual([
          ["agent", "MINE", ["credits"]],
          ["ship", "S-3", ["added"]],
          ["ship", "S-2", ["removed"]],
        ]);
        expect(((await h.get("/copy/ships")).body as Json[]).map((s) => s.symbol)).toEqual(["S-1", "S-3"]);
        expect(((await h.get("/copy/agent")).body as Json).credits).toBe(5);
      });

      it("contracts: accepted, fulfilled and delivered units are differences; an offered contract is added silently, an unaccepted one past its deadline removed silently", async () => {
        const past = iso(T0 + 1000);
        await load([ship("S-1")], [contract("C-1"), contract("C-2", { accepted: true }), contract("C-3", { accepted: true }), contract("C-4", { deadlineToAccept: past }), contract("C-5", { accepted: true })]);
        h.advance(5000);
        h.game.contracts = [contract("C-1", { accepted: true }), contract("C-2", { accepted: true, fulfilled: true }), contract("C-3", { accepted: true, fulfilledUnits: 7 }), contract("C-6"), contract("C-7", { accepted: true })];
        expect((await h.reconcile()).status).toBe(200);
        expect((await differences()).map((d) => [d.kind, d.subject, d.fields])).toEqual([
          ["contract", "C-1", ["accepted"]],
          ["contract", "C-2", ["fulfilled"]],
          ["contract", "C-3", ["deliver"]],
          ["contract", "C-7", ["added"]],
          ["contract", "C-5", ["removed"]],
        ]);
        expect(((await h.get("/copy/contracts")).body as Json[]).map((c) => c.id)).toEqual(["C-1", "C-2", "C-3", "C-6", "C-7"]);
      });

      it("another agent symbol replaces the whole copy and raises nothing", async () => {
        await load([ship("S-1"), ship("S-2")], [contract("C-1")]);
        h.game.agent = agent("OTHER", 7);
        h.game.ships = [ship("N-1", { units: 2, inventory: [line("IRON", 2)] })];
        h.game.contracts = [];
        expect((await h.reconcile()).status).toBe(200);
        expect(await differences()).toEqual([]);
        expect(((await h.get("/copy/ships")).body as Json[]).map((s) => s.symbol)).toEqual(["N-1"]);
        expect((await h.get("/copy/contracts")).text).toBe("[]\n");
        expect(((await h.get("/copy/agent")).body as Json).symbol).toBe("OTHER");
      });

      it("the differences read pages at 100 by id, rejects a bad after, and forgets what is 30 days old", async () => {
        await load(names(120).map((s) => ship(s)));
        h.game.ships = names(120).map((s) => ship(s, { fuel: 1 }));
        expect((await h.reconcile()).status).toBe(200);
        const first = await differences();
        expect(first).toHaveLength(100);
        expect(first.map((d) => d.id)).toEqual(Array.from({ length: 100 }, (_, i) => i + 1));
        expect(await differences(100)).toHaveLength(20);
        expect(await differences(120)).toEqual([]);
        for (const bad of ["abc", "-1", "1.5"]) expect([bad, (await h.get(`/copy/differences?after=${bad}`)).status]).toEqual([bad, 400]);
        expect((await h.get("/copy/differences")).status).toBe(200);
        h.advance(31 * 24 * 3600 * 1000);
        expect((await h.reconcile()).status).toBe(200);
        expect(await differences()).toEqual([]);
      });
    });

    describe("an action's answer changes the copy, with no read of the game", () => {
      /** A loaded copy of two ships and two contracts, and the count of requests so far. */
      const loaded = async (): Promise<number> => {
        await load(
          [ship("S-1", { units: 10, inventory: [line("IRON", 10)], fuel: 50 }), ship("S-2")],
          [contract("C-1", { accepted: true }), contract("C-2")],
        );
        return gameRequests();
      };

      it("flight: navigate gives nav and fuel, and the arrival is worked out at read; orbit, dock and the flight mode follow", async () => {
        const before = await loaded();
        const route = ship("S-1", { status: "IN_TRANSIT", at: "X1-A-1", to: "X1-A-9", arrival: iso(h.time.now + 60_000) }).nav as Json;
        expect((await h.apply("POST", "/my/ships/S-1/navigate", { nav: route, fuel: fuel(40) })).status).toBe(204);
        let s = await h.ship("S-1");
        expect([(s.nav as Json).status, (s.fuel as Json).current]).toEqual(["IN_TRANSIT", 40]);
        h.advance(61_000);
        s = await h.ship("S-1");
        expect([(s.nav as Json).status, (s.nav as Json).waypointSymbol]).toEqual(["IN_ORBIT", "X1-A-9"]);

        await h.apply("POST", "/my/ships/S-1/dock", { nav: ship("S-1", { status: "DOCKED", at: "X1-A-9" }).nav });
        expect(((await h.ship("S-1")).nav as Json).status).toBe("DOCKED");
        await h.apply("POST", "/my/ships/S-1/orbit", { nav: ship("S-1", { status: "IN_ORBIT", at: "X1-A-9" }).nav });
        expect(((await h.ship("S-1")).nav as Json).status).toBe("IN_ORBIT");
        await h.apply("PATCH", "/my/ships/S-1/nav", { nav: ship("S-1", { status: "IN_ORBIT", at: "X1-A-9", flightMode: "DRIFT" }).nav, fuel: fuel(40) });
        expect(((await h.ship("S-1")).nav as Json).flightMode).toBe("DRIFT");
        expect(gameRequests()).toBe(before);
      });

      it("jump gives the new system's nav, the cooldown and the agent; warp gives nav and fuel; neither reads the game", async () => {
        const before = await loaded();
        const inSystem = (at: string, system: string, status = "IN_ORBIT"): Json => ({ ...(ship("S-1", { status, at }).nav as Json), systemSymbol: system });
        const jumpTx = { ...tx, waypointSymbol: "X1-A-1", tradeSymbol: "ANTIMATTER", type: "PURCHASE", totalPrice: 90 };
        const cooldown = { shipSymbol: "S-1", totalSeconds: 60, remainingSeconds: 60, expiration: iso(h.time.now + 60_000) };
        expect((await h.apply("POST", "/my/ships/S-1/jump", { nav: inSystem("X1-B-I1", "X1-B"), cooldown, transaction: jumpTx, agent: agent("MINE", 910) })).status).toBe(204);
        let s = await h.ship("S-1");
        expect([(s.nav as Json).systemSymbol, (s.nav as Json).waypointSymbol, (s.cooldown as Json).remainingSeconds]).toEqual(["X1-B", "X1-B-I1", 60]);
        expect(((await h.get("/copy/agent")).body as Json).credits).toBe(910);

        expect((await h.apply("POST", "/my/ships/S-1/warp", { nav: inSystem("X1-C-A1", "X1-C"), fuel: fuel(12) })).status).toBe(204);
        s = await h.ship("S-1");
        expect([(s.nav as Json).systemSymbol, (s.fuel as Json).current, (s.cooldown as Json).remainingSeconds]).toEqual(["X1-C", 12, 60]);
        expect(gameRequests()).toBe(before);
      });

      it("a jump answer whose cooldown or transaction names another ship writes nothing", async () => {
        await loaded();
        const nav = { ...(ship("S-1", { status: "IN_ORBIT", at: "X1-B-I1" }).nav as Json), systemSymbol: "X1-B" };
        const cooldown = (symbol: string): Json => ({ shipSymbol: symbol, totalSeconds: 60, remainingSeconds: 60, expiration: iso(h.time.now + 60_000) });
        await h.apply("POST", "/my/ships/S-1/jump", { nav, cooldown: cooldown("S-2"), transaction: tx, agent: agent("MINE", 5) });
        await h.apply("POST", "/my/ships/S-1/jump", { nav, cooldown: cooldown("S-1"), transaction: { ...tx, shipSymbol: "S-2" }, agent: agent("MINE", 5) });
        expect(((await h.ship("S-1")).nav as Json).systemSymbol).toBe("X1-A");
        expect(((await h.get("/copy/agent")).body as Json).credits).toBe(1000);
        expect(h.log.filter((l) => l.includes("another ship or contract"))).toHaveLength(2);
      });

      it("refuel gives fuel, agent and cargo", async () => {
        const before = await loaded();
        await h.apply("POST", "/my/ships/S-1/refuel", { agent: agent("MINE", 900), fuel: fuel(100), cargo: cargo(8, [line("IRON", 8)]), transaction: tx });
        const s = await h.ship("S-1");
        expect([(s.fuel as Json).current, (s.cargo as Json).units]).toEqual([100, 8]);
        expect(((await h.get("/copy/agent")).body as Json).credits).toBe(900);
        expect(gameRequests()).toBe(before);
      });

      it("extraction: extract, extract with a survey and survey give cargo and cooldown", async () => {
        const before = await loaded();
        const cooldownOf = (symbol: string): Json => ({ shipSymbol: symbol, totalSeconds: 80, remainingSeconds: 80, expiration: iso(h.time.now + 80_000) });
        const cooldown = cooldownOf("S-1");
        await h.apply("POST", "/my/ships/S-1/extract", { cooldown, extraction: {}, cargo: cargo(13, [line("IRON", 10), line("COPPER", 3)]) });
        let s = await h.ship("S-1");
        expect(((s.cargo as Json).inventory as Json[]).map((l) => l.symbol)).toEqual(["IRON", "COPPER"]);
        expect((s.cooldown as Json).remainingSeconds).toBe(80);
        await h.apply("POST", "/my/ships/S-2/extract/survey", { cooldown: cooldownOf("S-2"), surveys: [], cargo: cargo(4, [line("ICE", 4)]) });
        expect(((await h.ship("S-2")).cargo as Json).units).toBe(4);
        h.advance(90_000);
        await h.apply("POST", "/my/ships/S-1/survey", { cooldown: { ...cooldown, expiration: iso(h.time.now + 20_000), totalSeconds: 20, remainingSeconds: 20 }, surveys: [] });
        s = await h.ship("S-1");
        expect([(s.cooldown as Json).totalSeconds, (s.cooldown as Json).remainingSeconds, (s.cargo as Json).units]).toEqual([20, 20, 13]);
        expect(gameRequests()).toBe(before);
      });

      describe("the second hand actions (meta#344)", () => {
        const cooldownOf = (symbol: string): Json => ({ shipSymbol: symbol, totalSeconds: 70, remainingSeconds: 70, expiration: iso(h.time.now + 70_000) });
        const txOf = (symbol: string): Json => ({ ...tx, shipSymbol: symbol, tradeSymbol: "", type: "REPAIR" });
        const noShip = async (symbol: string): Promise<boolean> => (await h.get(`/copy/ships/${symbol}`)).status === 404;

        it("siphon and refine give cargo and cooldown; no game read follows", async () => {
          const before = await loaded();
          await h.apply("POST", "/my/ships/S-1/siphon", { siphon: {}, cooldown: cooldownOf("S-1"), cargo: cargo(14, [line("IRON", 10), line("HYDROCARBON", 4)]), events: [] });
          let s = await h.ship("S-1");
          expect([((s.cargo as Json).inventory as Json[]).map((l) => l.symbol), (s.cooldown as Json).remainingSeconds]).toEqual([["IRON", "HYDROCARBON"], 70]);
          await h.apply("POST", "/my/ships/S-1/refine", { cargo: cargo(10, [line("IRON", 10)]), cooldown: cooldownOf("S-1"), produced: [], consumed: [] });
          s = await h.ship("S-1");
          expect(((s.cargo as Json).units)).toBe(10);
          expect(gameRequests()).toBe(before);
        });

        it("scan systems, waypoints and ships each give the cooldown only", async () => {
          const before = await loaded();
          for (const kind of ["systems", "waypoints", "ships"]) {
            h.advance(100_000);
            await h.apply("POST", `/my/ships/S-1/scan/${kind}`, { cooldown: { ...cooldownOf("S-1"), totalSeconds: kind.length, remainingSeconds: kind.length }, [kind]: [] });
            const s = await h.ship("S-1");
            expect([(s.cooldown as Json).totalSeconds, (s.cargo as Json).units]).toEqual([kind.length, 10]);
          }
          expect(gameRequests()).toBe(before);
        });

        it("a scan or siphon whose cooldown names another ship writes nothing", async () => {
          await loaded();
          await h.apply("POST", "/my/ships/S-1/scan/ships", { cooldown: cooldownOf("S-2"), ships: [] });
          await h.apply("POST", "/my/ships/S-1/siphon", { cooldown: cooldownOf("S-2"), cargo: cargo(99) });
          const s = await h.ship("S-1");
          expect([(s.cooldown as Json).remainingSeconds, (s.cargo as Json).units]).toEqual([0, 10]);
        });

        it("chart gives the agent the reward and leaves the ship alone", async () => {
          const before = await loaded();
          await h.apply("POST", "/my/ships/S-1/chart", { chart: {}, waypoint: {}, transaction: txOf("S-1"), agent: agent("MINE", 1234) });
          expect(((await h.get("/copy/agent")).body as Json).credits).toBe(1234);
          expect(((await h.ship("S-1")).cargo as Json).units).toBe(10);
          await h.apply("POST", "/my/ships/S-1/chart", { transaction: txOf("S-2"), agent: agent("MINE", 5) });
          expect(((await h.get("/copy/agent")).body as Json).credits).toBe(1234);
          expect(gameRequests()).toBe(before);
        });

        it("repair replaces the whole ship and updates the agent", async () => {
          const before = await loaded();
          await h.apply("POST", "/my/ships/S-1/repair", { agent: agent("MINE", 800), ship: ship("S-1", { condition: 0.5, units: 3, inventory: [line("IRON", 3)] }), transaction: txOf("S-1") });
          const s = await h.ship("S-1");
          expect([(s.frame as Json).condition, (s.cargo as Json).units]).toEqual([0.5, 3]);
          expect(((await h.get("/copy/agent")).body as Json).credits).toBe(800);
          expect(gameRequests()).toBe(before);
        });

        it("repair writes nothing without a transaction, with a mismatching symbol, and for a ship the copy lacks", async () => {
          await loaded();
          const whole = ship("S-1", { condition: 0.5 });
          await h.apply("POST", "/my/ships/S-1/repair", { agent: agent("MINE", 1), ship: whole });
          await h.apply("POST", "/my/ships/S-1/repair", { agent: agent("MINE", 1), ship: whole, transaction: txOf("S-2") });
          await h.apply("POST", "/my/ships/S-1/repair", { agent: agent("MINE", 1), ship: ship("S-2"), transaction: txOf("S-1") });
          expect(((await h.ship("S-1")).frame as Json).condition).toBe(1);
          expect(((await h.get("/copy/agent")).body as Json).credits).toBe(1000);
          // the game did charge for a repair of a ship we lack: the agent follows, no ship row appears
          await h.apply("POST", "/my/ships/GHOST/repair", { agent: agent("MINE", 900), ship: ship("GHOST"), transaction: txOf("GHOST") });
          expect(((await h.get("/copy/agent")).body as Json).credits).toBe(900);
          expect(await noShip("GHOST")).toBe(true);
          expect(((await h.get("/copy/ships")).body as Json[]).map((r) => r.symbol)).toEqual(["S-1", "S-2"]);
        });

        it("scrap deletes the ship row and updates the agent, with no game read", async () => {
          const before = await loaded();
          await h.apply("POST", "/my/ships/S-1/scrap", { agent: agent("MINE", 1500), transaction: { ...txOf("S-1"), type: "SCRAP" } });
          expect(await noShip("S-1")).toBe(true);
          expect(((await h.get("/copy/ships")).body as Json[]).map((r) => r.symbol)).toEqual(["S-2"]);
          expect(((await h.get("/copy/agent")).body as Json).credits).toBe(1500);
          expect(gameRequests()).toBe(before);
        });

        it("scrap writes nothing without a transaction or with another ship's, and not over a newer row", async () => {
          await loaded();
          await h.apply("POST", "/my/ships/S-1/scrap", { agent: agent("MINE", 1) });
          await h.apply("POST", "/my/ships/S-1/scrap", { agent: agent("MINE", 1), transaction: txOf("S-2") });
          await h.apply("POST", "/my/ships/S-1/scrap", { agent: agent("MINE", 1), transaction: txOf("S-1") }, null, iso(T0 + 1));
          expect(await noShip("S-1")).toBe(false);
          expect(await noShip("S-2")).toBe(false);
          expect(((await h.get("/copy/agent")).body as Json).credits).toBe(1000);
        });

        it("after a scrap a later patch for that ship writes nothing", async () => {
          await loaded();
          await h.apply("POST", "/my/ships/S-1/scrap", { agent: agent("MINE", 1500), transaction: txOf("S-1") });
          await h.apply("POST", "/my/ships/S-1/orbit", { nav: ship("S-1", { status: "IN_ORBIT" }).nav });
          await h.apply("POST", "/my/ships/S-1/repair", { agent: agent("MINE", 1), ship: ship("S-1"), transaction: txOf("S-1") });
          expect(await noShip("S-1")).toBe(true);
        });
      });

      it("trade: a sale and a purchase through our own routes change cargo and agent", async () => {
        const before = await loaded();
        const answer = (units: number, credits: number): string => JSON.stringify({ data: { agent: agent("MINE", credits), cargo: cargo(units, [line("IRON", units)]), transaction: tx } });
        h.game.script["POST /proxy/my/ships/S-1/sell"] = answer(6, 1100);
        h.game.script["POST /proxy/my/ships/S-1/purchase"] = answer(9, 1050);
        expect((await h.post("/ships/S-1/sell", '{"symbol":"IRON","units":4}')).status).toBe(200);
        expect(((await h.ship("S-1")).cargo as Json).units).toBe(6);
        expect(((await h.get("/copy/agent")).body as Json).credits).toBe(1100);
        expect((await h.post("/ships/S-1/purchase", '{"symbol":"IRON","units":3}')).status).toBe(200);
        expect(((await h.ship("S-1")).cargo as Json).units).toBe(9);
        expect(((await h.get("/copy/agent")).body as Json).credits).toBe(1050);
        expect(gameRequests() - before).toBe(2);
      });

      it("contracts: accept and fulfil through our own routes, deliver through apply", async () => {
        const before = await loaded();
        h.game.script["POST /proxy/my/contracts/C-2/accept"] = JSON.stringify({ data: { agent: agent("MINE", 1100), contract: contract("C-2", { accepted: true }) } });
        h.game.script["POST /proxy/my/contracts/C-1/fulfill"] = JSON.stringify({ data: { agent: agent("MINE", 2000), contract: contract("C-1", { accepted: true, fulfilled: true }) } });
        expect((await h.post("/contracts/C-2/accept")).status).toBe(200);
        expect((await h.post("/contracts/C-1/fulfill")).status).toBe(200);
        let contracts = (await h.get("/copy/contracts")).body as { id: string; accepted: boolean; fulfilled: boolean; terms: { deliver: { unitsFulfilled: number }[] } }[];
        expect(contracts.map((c) => [c.id, c.accepted, c.fulfilled])).toEqual([["C-1", true, true], ["C-2", true, false]]);
        expect(((await h.get("/copy/agent")).body as Json).credits).toBe(2000);

        await h.apply("POST", "/my/contracts/C-2/deliver", { contract: contract("C-2", { accepted: true, fulfilledUnits: 5 }), cargo: cargo(5, [line("IRON", 5)]) }, { shipSymbol: "S-1", tradeSymbol: "IRON_ORE", units: 5 });
        contracts = (await h.get("/copy/contracts")).body as typeof contracts;
        expect(contracts[1]?.terms.deliver[0]?.unitsFulfilled).toBe(5);
        expect(((await h.ship("S-1")).cargo as Json).units).toBe(5);
        expect(gameRequests() - before).toBe(2);
      });

      it("shipyard: a purchased ship joins the copy, last, with the agent", async () => {
        const before = await loaded();
        h.game.script["POST /proxy/my/ships"] = JSON.stringify({
          data: { agent: agent("MINE", 400), ship: ship("NEW-1"), transaction: { waypointSymbol: "X1-A-1", shipType: "SHIP_PROBE", price: 600, agentSymbol: "MINE", timestamp: "2026-12-13T12:00:00Z" } },
        });
        expect((await h.post("/ships/purchase", '{"shipType":"SHIP_PROBE","waypointSymbol":"X1-A-1"}')).status).toBe(200);
        expect(((await h.get("/copy/ships")).body as Json[]).map((s) => s.symbol)).toEqual(["S-1", "S-2", "NEW-1"]);
        expect(((await h.get("/copy/agent")).body as Json).credits).toBe(400);
        expect(gameRequests() - before).toBe(1);
      });

      it("outfitting: installing and removing a mount or a module gives the list, cargo and agent", async () => {
        const before = await loaded();
        const mounts = ship("S-1", { mounts: ["MOUNT_GAS_SIPHON_I"] }).mounts as Json[];
        await h.apply("POST", "/my/ships/S-1/mounts/install", { agent: agent("MINE", 800), mounts, cargo: cargo(9, [line("IRON", 9)]), transaction: tx });
        expect(((await h.ship("S-1")).mounts as Json[]).map((m) => m.symbol)).toEqual(["MOUNT_GAS_SIPHON_I"]);
        await h.apply("POST", "/my/ships/S-1/mounts/remove", { agent: agent("MINE", 810), mounts: [], cargo: cargo(9, [line("IRON", 9)]), transaction: tx });
        expect((await h.ship("S-1")).mounts).toEqual([]);
        const modules = ship("S-1", { modules: ["MODULE_CARGO_HOLD_I"] }).modules as Json[];
        await h.apply("POST", "/my/ships/S-1/modules/install", { agent: agent("MINE", 700), modules, cargo: cargo(9, [line("IRON", 9)]), transaction: tx });
        expect(((await h.ship("S-1")).modules as Json[]).map((m) => m.symbol)).toEqual(["MODULE_CARGO_HOLD_I"]);
        await h.apply("POST", "/my/ships/S-1/modules/remove", { agent: agent("MINE", 710), modules: [], cargo: cargo(9, [line("IRON", 9)]), transaction: tx });
        expect((await h.ship("S-1")).modules).toEqual([]);
        expect(((await h.get("/copy/agent")).body as Json).credits).toBe(710);
        expect(gameRequests()).toBe(before);
      });

      it("transfer: the sender's cargo from the answer, the receiver gains what the request says, named from the sender's stored line", async () => {
        const before = await loaded();
        const body = { shipSymbol: "S-2", tradeSymbol: "IRON", units: 3 };
        await h.apply("POST", "/my/ships/S-1/transfer", { cargo: cargo(7, [line("IRON", 7)]) }, body);
        expect(((await h.ship("S-1")).cargo as Json).units).toBe(7);
        expect((await h.ship("S-2")).cargo).toEqual({ capacity: 40, units: 3, inventory: [line("IRON", 3)] });
        await h.apply("POST", "/my/ships/S-1/transfer", { cargo: cargo(5, [line("IRON", 5)]) }, { ...body, units: 2 });
        expect((await h.ship("S-2")).cargo).toEqual({ capacity: 40, units: 5, inventory: [line("IRON", 5)] });
        expect(gameRequests()).toBe(before);
      });

      it("jettison: part of a stack leaves the rest, all of it leaves an empty hold, and no game read follows", async () => {
        const before = await loaded();
        await h.apply("POST", "/my/ships/S-1/jettison", { cargo: cargo(4, [line("IRON", 4)]) }, { symbol: "IRON", units: 6 });
        expect((await h.ship("S-1")).cargo).toEqual(cargo(4, [line("IRON", 4)]));
        await h.apply("POST", "/my/ships/S-1/jettison", { cargo: cargo(0) }, { symbol: "IRON", units: 4 });
        expect((await h.ship("S-1")).cargo).toEqual(cargo(0));
        expect(gameRequests()).toBe(before);
      });

      it("jettison for a ship the copy lacks, or an answer older than the row, writes nothing", async () => {
        await loaded();
        await h.apply("POST", "/my/ships/GHOST/jettison", { cargo: cargo(0) }, { symbol: "IRON", units: 1 });
        expect((await h.get("/copy/ships/GHOST")).status).toBe(404);
        await h.apply("POST", "/my/ships/S-1/jettison", { cargo: cargo(0) }, { symbol: "IRON", units: 10 }, iso(T0 + 1));
        expect(((await h.ship("S-1")).cargo as Json).units).toBe(10);
      });

      const SUPPLY = "/systems/X1-A/waypoints/X1-A-I1/construction/supply";
      const supplied = (units: number, waypoint = "X1-A-I1"): Json => ({ construction: { symbol: waypoint, isComplete: false, materials: [] }, cargo: cargo(units, units === 0 ? [] : [line("IRON", units)]) });
      const supply = { shipSymbol: "S-1", tradeSymbol: "IRON", units: 6 };
      const entryCount = async (): Promise<number> => (await Promise.all((await h.ledgerStore.ledgers()).map((l) => h.ledgerStore.entries(l.id)))).flat().length;

      it("construction supply: the hold of the body's ship is the answer's, with no ledger entry, no other ship touched and no game read", async () => {
        const before = await loaded();
        const other = await h.ship("S-2");
        const entries = await entryCount();
        expect((await h.apply("POST", SUPPLY, supplied(4), supply)).status).toBe(204);
        expect((await h.ship("S-1")).cargo).toEqual(cargo(4, [line("IRON", 4)]));
        expect(await h.ship("S-2")).toEqual(other);
        expect(await entryCount()).toBe(entries);
        expect(gameRequests()).toBe(before);
      });

      it("construction supply: another waypoint's site, no ship in the body, a ship the copy lacks or an older answer writes nothing", async () => {
        await loaded();
        await h.apply("POST", SUPPLY, supplied(4, "X1-A-I2"), supply);
        await h.apply("POST", SUPPLY, supplied(4), { ...supply, shipSymbol: "" });
        await h.apply("POST", SUPPLY, supplied(4), { ...supply, shipSymbol: "GHOST" });
        await h.apply("POST", SUPPLY, supplied(4), supply, iso(T0 + 1));
        expect(((await h.ship("S-1")).cargo as Json).units).toBe(10);
        expect((await h.get("/copy/ships/GHOST")).status).toBe(404);
      });

      it("negotiate: the new offer joins the contracts, last, stamped, with no game read", async () => {
        const before = await loaded();
        await h.apply("POST", "/my/ships/S-1/negotiate/contract", { contract: contract("C-3") });
        const contracts = (await h.get("/copy/contracts")).body as { id: string; accepted: boolean }[];
        expect(contracts.map((c) => [c.id, c.accepted])).toEqual([["C-1", true], ["C-2", false], ["C-3", false]]);
        expect(await differences()).toEqual([]);
        expect(gameRequests()).toBe(before);
      });

      it("negotiate is insert-only: an id the copy has, an accepted or fulfilled contract, and an empty id change nothing", async () => {
        await loaded();
        const path = "/my/ships/S-1/negotiate/contract";
        await h.apply("POST", path, { contract: contract("C-1", { accepted: false }) });
        await h.apply("POST", path, { contract: contract("C-2", { accepted: true }) });
        await h.apply("POST", path, { contract: contract("C-4", { accepted: true }) });
        await h.apply("POST", path, { contract: contract("C-5", { accepted: true, fulfilled: true }) });
        await h.apply("POST", path, { contract: contract("") });
        const contracts = (await h.get("/copy/contracts")).body as { id: string; accepted: boolean; fulfilled: boolean }[];
        expect(contracts.map((c) => [c.id, c.accepted, c.fulfilled])).toEqual([["C-1", true, false], ["C-2", false, false]]);
      });

      it("a negotiated offer that lands while a reconcile runs survives it, with no difference", async () => {
        await loaded();
        h.game.holdTarget = "/proxy/my/contracts";
        const running = h.reconcile().then((r) => r);
        await h.game.held_();
        await h.apply("POST", "/my/ships/S-1/negotiate/contract", { contract: contract("C-3") });
        h.game.release();
        expect((await running).status).toBe(200);
        expect(((await h.get("/copy/contracts")).body as { id: string }[]).map((c) => c.id)).toEqual(["C-1", "C-2", "C-3"]);
        expect(await differences()).toEqual([]);
      });

      it("an answer older than the row is dropped; a path of no family of ours is accepted and ignored with a log line", async () => {
        await loaded();
        const old = iso(T0 + 1);
        expect((await h.apply("POST", "/my/ships/S-1/orbit", { nav: ship("S-1", { status: "IN_ORBIT" }).nav }, null, old)).status).toBe(204);
        expect(((await h.ship("S-1")).nav as Json).status).toBe("DOCKED");
        expect((await h.apply("POST", "/my/ships/S-1/frobnicate", { cargo: cargo(0) })).status).toBe(204);
        expect(h.log.some((l) => l.includes("/my/ships/S-1/frobnicate"))).toBe(true);
        expect(((await h.ship("S-1")).cargo as Json).units).toBe(10);
      });

      it("an answer that names another contract or ship than its path writes nothing", async () => {
        await loaded();
        const ok = async (path: string, data: Json, body: Json | null = null): Promise<void> => {
          expect((await h.apply("POST", path, data, body)).status).toBe(204);
        };
        await ok("/my/contracts/C-2/accept", { agent: agent("MINE", 5), contract: contract("C-9", { accepted: true }) });
        await ok("/my/contracts/C-1/fulfill", { agent: agent("MINE", 5), contract: contract("C-9", { accepted: true, fulfilled: true }) });
        await ok("/my/contracts/C-2/deliver", { contract: contract("C-9", { accepted: true }), cargo: cargo(1) }, { shipSymbol: "S-1", tradeSymbol: "IRON_ORE", units: 1 });
        await ok("/my/ships/S-1/extract", { cooldown: { shipSymbol: "S-2", totalSeconds: 80, remainingSeconds: 80, expiration: iso(h.time.now + 80_000) }, cargo: cargo(99) });
        await ok("/my/ships/S-1/sell", { agent: agent("MINE", 5), cargo: cargo(99), transaction: { ...tx, shipSymbol: "S-2" } });
        const contracts = (await h.get("/copy/contracts")).body as { id: string; accepted: boolean; fulfilled: boolean }[];
        expect(contracts.map((c) => [c.id, c.accepted, c.fulfilled])).toEqual([["C-1", true, false], ["C-2", false, false]]);
        expect(((await h.ship("S-1")).cargo as Json).units).toBe(10);
        expect(((await h.get("/copy/agent")).body as Json).credits).toBe(1000);
        expect(await differences()).toEqual([]);
        expect(h.log.filter((l) => l.includes("another ship or contract"))).toHaveLength(5);
      });

      it("a stale contract answer and a stale agent answer are dropped", async () => {
        await loaded();
        const old = iso(T0 + 1);
        await h.apply("POST", "/my/contracts/C-2/accept", { agent: agent("MINE", 5), contract: contract("C-2", { accepted: true }) }, null, old);
        const contracts = (await h.get("/copy/contracts")).body as { id: string; accepted: boolean }[];
        expect(contracts.map((c) => [c.id, c.accepted])).toEqual([["C-1", true], ["C-2", false]]);
        await h.apply("POST", "/my/ships/S-1/sell", { agent: agent("MINE", 9999), cargo: cargo(6, [line("IRON", 6)]), transaction: tx }, null, old);
        expect(((await h.get("/copy/agent")).body as Json).credits).toBe(1000);
        expect(((await h.ship("S-1")).cargo as Json).units).toBe(10);
      });

      it("a ship bought while the walk runs is kept, last, with no difference", async () => {
        await loaded();
        h.game.holdTarget = "/proxy/my/contracts";
        const running = h.reconcile().then((r) => r);
        await h.game.held_();
        await h.apply("POST", "/my/ships", { agent: agent("MINE", 400), ship: ship("NEW-1") });
        h.game.release();
        expect((await running).status).toBe(200);
        expect(((await h.get("/copy/ships")).body as Json[]).map((s) => s.symbol)).toEqual(["S-1", "S-2", "NEW-1"]);
        expect(await differences()).toEqual([]);
      });

      it("the swap and an answer take turns: an answer that arrives while the swap is open stands after it", async () => {
        await loaded();
        const hold = h.store.arm();
        const running = h.reconcile().then((r) => r);
        await hold.reached;
        const applying = h.apply("POST", "/my/ships/S-1/sell", { agent: agent("MINE", 1100), cargo: cargo(6, [line("IRON", 6)]), transaction: tx }).then((r) => r);
        await new Promise((r) => setTimeout(r, 50));
        hold.release();
        expect([(await running).status, (await applying).status]).toEqual([200, 204]);
        expect(((await h.ship("S-1")).cargo as Json).units).toBe(6);
        expect(((await h.get("/copy/agent")).body as Json).credits).toBe(1100);
        expect(await differences()).toEqual([]);
      });

      it("a part for a ship the copy does not have is ignored", async () => {
        await loaded();
        await h.apply("POST", "/my/ships/GHOST/orbit", { nav: ship("GHOST", { status: "IN_ORBIT" }).nav });
        expect((await h.get("/copy/ships/GHOST")).status).toBe(404);
      });

      it("an answer that lands while a reconcile runs survives it, with no difference", async () => {
        await loaded();
        h.game.holdTarget = "/proxy/my/contracts";
        const running = h.reconcile().then((r) => r);
        await h.game.held_();
        // The ships page is already read and says cargo 10; then the action answers.
        await h.apply("POST", "/my/ships/S-1/sell", { agent: agent("MINE", 1100), cargo: cargo(6, [line("IRON", 6)]), transaction: tx });
        h.game.release();
        expect((await running).status).toBe(200);
        expect(((await h.ship("S-1")).cargo as Json).units).toBe(6);
        expect(((await h.get("/copy/agent")).body as Json).credits).toBe(1100);
        expect(await differences()).toEqual([]);
      });

      it("malformed apply requests are 400, and a reader without fleet:control is refused", async () => {
        await loaded();
        const body = { method: "POST", path: "/my/ships/S-1/orbit", body: null, data: {}, receivedAt: h.stamp() };
        const send = (b: unknown) => h.post("/copy/apply", typeof b === "string" ? b : JSON.stringify(b));
        for (const bad of [
          "{",
          { ...body, method: "GET" },
          { ...body, path: "/ships/S-1/orbit" },
          { ...body, path: "/systems/X1-A/waypoints/X1-A-I1/construction" },
          { ...body, method: "PATCH", path: "/systems/X1-A/waypoints/X1-A-I1/construction/supply" },
          { ...body, receivedAt: "yesterday" },
          { method: "POST", path: "/my/ships/S-1/orbit", data: {} },
          { ...body, data: "no" },
        ]) {
          expect([JSON.stringify(bad), (await send(bad)).status]).toEqual([JSON.stringify(bad), 400]);
        }
        expect((await h.post("/copy/apply", JSON.stringify(body), h.reader)).status).toBe(403);
      });
    });
  });
}
