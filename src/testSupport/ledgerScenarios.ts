/**
 * @file The money ledger's behaviour (meta#474), as scenarios run against any `LedgerStore`: the unit tests run them on memory,
 * the integration test on a real MySQL. They drive the HTTP routes with a fake game behind a fake st-gateway and a fake clock,
 * and read the entries through the store. The stored copy is in memory in both. Tests import this; nothing else does.
 */

import request from "supertest";
import { Copy } from "../copy";
import { HistoryStore } from "../db/history";
import { GatewayClient } from "../gateway/client";
import { Ledger } from "../ledger";
import type { EntryType, EntryRow, LedgerStore } from "../ledger/store";
import { createTestApp, stubCentre } from "./createTestApp";
import { agent, contract, FakeGame, iso, ship, T0, type Json } from "./fakeGame";
import { FakeSql } from "./fakeSql";
import { MemoryCopyStore } from "./memoryCopyStore";

export interface LedgerHandle {
  readonly store: LedgerStore;
  stop(): Promise<void>;
}

const WRITER = { state: "active", identity: { sub: "u", kind: "operator", scopes: ["fleet:control"] } } as const;
const SESSION = "Bearer a-session";
const API = "/api/agent/v1";

async function harness(make: () => Promise<LedgerHandle>) {
  const game = new FakeGame();
  const url = await game.listen();
  const handle = await make();
  let broken: string | null = null;
  // The store, or a failure for the whole transaction once `fail` was called.
  const store: LedgerStore = Object.assign(Object.create(handle.store) as LedgerStore, {
    transaction: <T>(fn: (tx: LedgerStore) => Promise<T>): Promise<T> => (broken === null ? handle.store.transaction(fn) : Promise.reject(new Error(broken))),
  });
  const time = { now: T0 };
  const clock = (): number => ++time.now;
  const gateway = new GatewayClient(`${url}/proxy`);
  const log: string[] = [];
  const logLine = (l: string): void => void log.push(l);
  // What auth-service would say the universe's reset date is; null: it could not be read.
  const universe = { date: null as string | null };
  const copy = new Copy({ store: new MemoryCopyStore(), ledger: new Ledger(store, logLine), universe: () => Promise.resolve(universe.date), gateway, clock, log: logLine });
  const app = createTestApp({ gateway, copy, history: new HistoryStore(new FakeSql()), errorLog: () => undefined }, stubCentre(WRITER)).app;
  type Headers = Record<string, string>;
  const post = (path: string, body?: string, headers: Headers = {}) => {
    const r = request(app).post(`${API}${path}`).set("Authorization", SESSION).set("Content-Type", "application/json").set(headers);
    return body === undefined ? r : r.send(body);
  };
  return {
    game,
    copy,
    log,
    time,
    store: handle.store,
    universe,
    fail: (reason: string | null): void => {
      broken = reason;
    },
    post,
    get: (path: string) => request(app).get(`${API}${path}`).set("Authorization", SESSION),
    /** `POST /copy/apply`, as fleet-service sends it. */
    apply: (path: string, data: Json, { headers = {}, receivedAt = iso(clock()) }: { headers?: Headers; receivedAt?: string } = {}) =>
      post("/copy/apply", JSON.stringify({ method: "POST", path, body: null, data, receivedAt }), headers),
    /** Every entry of every ledger, in the order added. */
    entries: async (): Promise<EntryRow[]> => (await Promise.all((await handle.store.ledgers()).map((l) => handle.store.entries(l.id)))).flat(),
    stop: async () => {
      await game.close();
      await handle.stop();
    },
  };
}
type Harness = Awaited<ReturnType<typeof harness>>;

const AT = "2026-12-13T11:59:00.250Z";
const trade = (o: Json = {}): Json => ({ waypointSymbol: "X1-A-1", shipSymbol: "S-1", tradeSymbol: "IRON", type: "SELL", units: 4, pricePerUnit: 25, totalPrice: 100, timestamp: AT, ...o });
const cargo = { capacity: 40, units: 0, inventory: [] };
const sale = (credits = 1100, o: Json = {}): Json => ({ agent: agent("MINE", credits), cargo, transaction: trade(o) });

export function ledgerScenarios(name: string, make: () => Promise<LedgerHandle>): void {
  describe(`the money ledger on ${name}`, () => {
    let h: Harness;
    beforeEach(async () => {
      h = await harness(make);
    });
    afterEach(async () => {
      await h.stop();
    });

    const answers = (target: string, data: Json): void => {
      h.game.script[`POST /proxy${target}`] = JSON.stringify({ data });
    };

    describe("one entry for every movement of credits", () => {
      it("a sale", async () => {
        answers("/my/ships/S-1/sell", sale());
        expect((await h.post("/ships/S-1/sell", '{"symbol":"IRON","units":4}')).status).toBe(200);
        expect(await h.entries()).toEqual([
          {
            ledgerId: expect.any(BigInt) as bigint,
            movementKey: expect.stringMatching(/^[0-9a-f]{64}$/) as string,
            type: "sale",
            class: "work",
            amount: 100n,
            creditsAfter: 1100n,
            occurredAt: Date.parse(AT),
            receivedAt: expect.any(Number) as number,
            shipSymbol: "S-1",
            waypointSymbol: "X1-A-1",
            subject: "IRON",
            units: 4n,
            contractId: null,
            labelKind: null,
            labelCycle: null,
            labelContract: null,
          },
        ]);
        expect(await h.store.ledgers()).toEqual([
          expect.objectContaining({ agentSymbol: "MINE", headquarters: "X1-A-1", openingCredits: 1000n, accountedCredits: 1100n, resetDate: null, endedAt: null }),
        ]);
      });
    });

    describe("the table of actions", () => {
      /** What an entry says of the movement, without its identity and times. */
      const told = async (): Promise<Partial<EntryRow>[]> =>
        (await h.entries()).map(({ ledgerId: _l, movementKey: _k, occurredAt: _o, receivedAt: _r, labelKind: _a, labelCycle: _c, labelContract: _t, ...rest }) => rest);
      const entry = (o: Partial<EntryRow>): Partial<EntryRow> => ({
        class: "work",
        shipSymbol: "S-1",
        waypointSymbol: "X1-A-1",
        subject: null,
        units: null,
        contractId: null,
        ...o,
      });
      /** A transaction without goods, as repair, scrap and chart answer it. */
      const fee = (totalPrice: number): Json => ({ waypointSymbol: "X1-A-1", shipSymbol: "S-1", totalPrice, timestamp: AT });
      const paidBy = (credits: number, transaction: Json, more: Json = {}): Json => ({ agent: agent("MINE", credits), transaction, ...more });
      const nav = { nav: ship("S-1").nav };

      /** `action`, the path under `/my/ships/S-1/`, the answer, and the one entry it makes. */
      const fleet: [string, string, Json, Partial<EntryRow>][] = [
        ["refuel", "refuel", paidBy(928, trade({ tradeSymbol: "FUEL", type: "PURCHASE", units: 1, totalPrice: 72 })), entry({ type: "fuel", amount: -72n, creditsAfter: 928n, subject: "FUEL", units: 1n })],
        ["jump", "jump", paidBy(910, trade({ tradeSymbol: "ANTIMATTER", type: "PURCHASE", units: 1, totalPrice: 90 }), nav), entry({ type: "fuel", amount: -90n, creditsAfter: 910n, subject: "ANTIMATTER", units: 1n })],
        ["repair", "repair", paidBy(800, fee(200), { ship: ship("S-1") }), entry({ type: "repair", class: "investment", amount: -200n, creditsAfter: 800n })],
        ["scrap", "scrap", paidBy(1500, fee(500)), entry({ type: "scrap", class: "investment", amount: 500n, creditsAfter: 1500n })],
        ["mount install", "mounts/install", paidBy(940, fee(60)), entry({ type: "mount", class: "investment", amount: -60n, creditsAfter: 940n })],
        ["mount remove", "mounts/remove", paidBy(930, { ...fee(70), tradeSymbol: "MOUNT_SURVEYOR_I" }), entry({ type: "mount", class: "investment", amount: -70n, creditsAfter: 930n, subject: "MOUNT_SURVEYOR_I" })],
        ["module install", "modules/install", paidBy(920, { ...fee(80), tradeSymbol: "MODULE_CARGO_HOLD_I" }), entry({ type: "module", class: "investment", amount: -80n, creditsAfter: 920n, subject: "MODULE_CARGO_HOLD_I" })],
        ["module remove", "modules/remove", paidBy(915, fee(85)), entry({ type: "module", class: "investment", amount: -85n, creditsAfter: 915n })],
        ["chart", "chart", paidBy(1234, fee(234)), entry({ type: "chart", amount: 234n, creditsAfter: 1234n })],
      ];
      it.each(fleet)("%s, sent by fleet-service", async (_name, action, data, expected) => {
        expect((await h.apply(`/my/ships/S-1/${action}`, data)).status).toBe(204);
        expect(await told()).toEqual([expected]);
        expect((await h.entries())[0]?.occurredAt).toBe(Date.parse(AT));
      });

      it("a cargo purchase", async () => {
        answers("/my/ships/S-1/purchase", sale(900, { type: "PURCHASE" }));
        expect((await h.post("/ships/S-1/purchase", '{"symbol":"IRON","units":4}')).status).toBe(200);
        expect(await told()).toEqual([entry({ type: "cargo_purchase", amount: -100n, creditsAfter: 900n, subject: "IRON", units: 4n })]);
      });

      it("a ship purchase names the new ship", async () => {
        const transaction = { waypointSymbol: "X1-A-2", shipType: "SHIP_PROBE", price: 600, agentSymbol: "MINE", timestamp: AT };
        answers("/my/ships", { agent: agent("MINE", 400), ship: ship("NEW-1"), transaction });
        expect((await h.post("/ships/purchase", '{"shipType":"SHIP_PROBE","waypointSymbol":"X1-A-2"}')).status).toBe(200);
        expect(await told()).toEqual([entry({ type: "ship", class: "investment", amount: -600n, creditsAfter: 400n, shipSymbol: "NEW-1", waypointSymbol: "X1-A-2", subject: "SHIP_PROBE" })]);
      });

      it.each([
        ["accept", "contract_accept", 1100, 100n],
        ["fulfill", "contract_fulfil", 2000, 1000n],
      ])("contract %s, with no label: its id, no ship, the time it was received", async (action, type, credits, amount) => {
        answers(`/my/contracts/C-1/${action}`, { agent: agent("MINE", credits), contract: contract("C-1", { accepted: true }) });
        expect((await h.post(`/contracts/C-1/${action}`)).status).toBe(200);
        expect(await told()).toEqual([entry({ type: type as EntryType, amount, creditsAfter: BigInt(credits), shipSymbol: null, waypointSymbol: null, contractId: "C-1" })]);
        const [only] = await h.entries();
        expect(only?.occurredAt).toBe(only?.receivedAt);
      });

      it.each(["MOUNT_SURVEYOR_I", "MODULE_CARGO_HOLD_I"])("a trade of %s is an investment", async (good) => {
        await h.apply("/my/ships/S-1/sell", sale(1100, { tradeSymbol: good }));
        await h.apply("/my/ships/S-1/purchase", sale(1000, { tradeSymbol: good, type: "PURCHASE" }));
        expect((await h.entries()).map((e) => [e.type, e.class])).toEqual([["sale", "investment"], ["cargo_purchase", "investment"]]);
      });

      it("an amount of 0 makes no entry and opens no ledger", async () => {
        await h.apply("/my/ships/S-1/refuel", paidBy(1000, trade({ tradeSymbol: "FUEL", type: "PURCHASE", totalPrice: 0 })));
        expect([await h.entries(), await h.store.ledgers()]).toEqual([[], []]);
      });

      it("an action that moves no credits makes no entry", async () => {
        await h.apply("/my/ships/S-1/navigate", { nav: ship("S-1").nav });
        await h.apply("/my/ships/S-1/negotiate/contract", { contract: contract("C-9") });
        expect(await h.store.ledgers()).toEqual([]);
      });

      it("an answer that names no agent makes no entry and is logged", async () => {
        expect((await h.apply("/my/ships/S-1/sell", { cargo: { capacity: 40, units: 1, inventory: [] }, transaction: trade() })).status).toBe(204);
        expect(await h.store.ledgers()).toEqual([]);
        expect(h.log).toContain("ledger: no entry for a sale: the answer names no agent or no headquarters");
      });

      it("an agent with no headquarters makes no entry and is logged", async () => {
        await h.apply("/my/ships/S-1/sell", { ...sale(), agent: { ...agent("MINE", 1100), headquarters: "" } });
        expect(await h.store.ledgers()).toEqual([]);
        expect(h.log).toContain("ledger: no entry for a sale: the answer names no agent or no headquarters");
      });
    });

    /** The sum holds: opening balance + amounts = accounted credits, for every ledger. */
    const books = async (): Promise<[bigint, bigint, bigint][]> =>
      await Promise.all(
        (await h.store.ledgers()).map(async (l): Promise<[bigint, bigint, bigint]> => [l.openingCredits, (await h.store.entries(l.id)).reduce((sum, e) => sum + e.amount, 0n), l.accountedCredits]),
      );
    const later = (ms: number): string => iso(Date.parse(AT) + ms);

    describe("once per movement", () => {
      it("the same answer twice makes one entry", async () => {
        const receivedAt = iso(T0 + 500);
        h.time.now = T0 + 1000;
        await h.apply("/my/ships/S-1/sell", sale(), { receivedAt });
        await h.apply("/my/ships/S-1/sell", sale(), { receivedAt: iso(T0 + 900) });
        expect(await books()).toEqual([[1000n, 100n, 1100n]]);
      });

      it("accept and fulfil count once per contract, whenever they arrive again", async () => {
        const data = { agent: agent("MINE", 1100), contract: contract("C-1", { accepted: true }) };
        await h.apply("/my/contracts/C-1/accept", data);
        await h.apply("/my/contracts/C-1/accept", { ...data, agent: agent("MINE", 9999) });
        expect(await books()).toEqual([[1000n, 100n, 1100n]]);
      });

      it("two equal trades at different times are two entries", async () => {
        await h.apply("/my/ships/S-1/sell", sale(1100));
        await h.apply("/my/ships/S-1/sell", sale(1200, { timestamp: later(1000) }));
        expect(await books()).toEqual([[1000n, 200n, 1200n]]);
      });

      it("an answer older than what the copy holds is still an entry", async () => {
        h.game.ships = [ship("S-1")];
        expect((await h.post("/copy/reconcile")).status).toBe(200);
        await h.apply("/my/ships/S-1/sell", sale(1100), { receivedAt: iso(T0 - 60_000) });
        expect(((await h.get("/copy/agent")).body as Json).credits).toBe(1000);
        expect(await books()).toEqual([[1000n, 100n, 1100n]]);
      });
    });

    describe("opening", () => {
      it("the first movement opens the ledger: the balance before it, and counting since it was received", async () => {
        await h.apply("/my/ships/S-1/sell", sale(1100));
        const [ledger] = await h.store.ledgers();
        const [first] = await h.entries();
        expect([ledger?.openingCredits, ledger?.countsSince]).toEqual([1000n, first?.receivedAt]);
      });

      it("an answer with an earlier game time is inside the opening balance", async () => {
        await h.apply("/my/ships/S-1/sell", sale(1200, { timestamp: later(1000) }));
        await h.apply("/my/ships/S-1/sell", sale(1100));
        expect(await books()).toEqual([[1100n, 100n, 1200n]]);
      });

      it("an answer with a later game time counts, also when it was received first and leaves the opening balance", async () => {
        await h.apply("/my/ships/S-1/purchase", sale(900, { type: "PURCHASE" }));
        await h.apply("/my/ships/S-1/sell", sale(1000, { timestamp: later(1000) }), { receivedAt: iso(T0 - 1000) });
        expect(await books()).toEqual([[1000n, 0n, 1000n]]);
      });

      const accepted = (credits: number): Json => ({ agent: agent("MINE", credits), contract: contract("C-1", { accepted: true }) });

      it("with no game time: an answer received earlier than the opener is inside the opening balance", async () => {
        await h.apply("/my/ships/S-1/sell", sale(1200));
        await h.apply("/my/contracts/C-1/accept", accepted(1300), { receivedAt: iso(T0 - 1000) });
        expect(await books()).toEqual([[1100n, 100n, 1200n]]);
      });

      it("with no game time: an answer that left the opening balance is inside it", async () => {
        await h.apply("/my/ships/S-1/sell", sale(1200));
        await h.apply("/my/contracts/C-1/accept", accepted(1100));
        expect(await books()).toEqual([[1100n, 100n, 1200n]]);
      });

      const DAY = 24 * 3600 * 1000;
      /** The balance came back to the opening one, or left it: the movements are real, a day later as much as seconds later. */
      describe.each([["a day later", DAY], ["within 30 s", 1000]])("%s, a movement that leaves the opening balance", (_when, wait) => {
        it("counts: a contract accepted after a purchase", async () => {
          await h.apply("/my/ships/S-1/purchase", sale(900, { type: "PURCHASE" }));
          h.time.now += wait;
          await h.apply("/my/contracts/C-1/accept", accepted(1000));
          expect(await books()).toEqual([[1000n, 0n, 1000n]]);
          expect(await h.entries()).toHaveLength(2);
        });

        it("counts: a purchase after an accept and a sale, with no game time at the opening", async () => {
          await h.apply("/my/contracts/C-1/accept", accepted(1100));
          await h.apply("/my/ships/S-1/sell", sale(1150, { totalPrice: 50 }));
          h.time.now += wait;
          await h.apply("/my/ships/S-1/purchase", sale(1000, { type: "PURCHASE", totalPrice: 150, timestamp: later(wait) }));
          expect(await books()).toEqual([[1000n, 0n, 1000n]]);
          expect(await h.entries()).toHaveLength(3);
        });
      });

      it("an opener whose game time is the time it was received still has a game time", async () => {
        const received = iso(T0 + 500);
        h.time.now = T0 + 1000;
        await h.apply("/my/ships/S-1/purchase", sale(900, { type: "PURCHASE", timestamp: received }), { receivedAt: received });
        await h.apply("/my/ships/S-1/sell", sale(1000, { timestamp: iso(T0 + 600) }), { receivedAt: iso(T0 + 700) });
        expect(await books()).toEqual([[1000n, 0n, 1000n]]);
        expect(await h.entries()).toHaveLength(2);
      });

      it("a dropped answer is logged", async () => {
        await h.apply("/my/ships/S-1/sell", sale(1200));
        await h.apply("/my/contracts/C-1/accept", accepted(1100), { receivedAt: iso(T0 - 1000) });
        expect(h.log).toContain("ledger: no entry for a contract_accept: it happened before the ledger opened");
      });

      it("concurrent answers: one ledger, and the books hold", async () => {
        const sends = [1, 2, 3, 4, 5].map((n) => h.apply("/my/ships/S-1/sell", sale(1000 + n * 100, { timestamp: later(n) })).then((r) => r.status));
        expect(await Promise.all(sends)).toEqual([204, 204, 204, 204, 204]);
        const all = await books();
        expect(all).toHaveLength(1);
        expect(all[0]?.[2]).toBe(1500n);
        expect((all[0]?.[0] ?? 0n) + (all[0]?.[1] ?? 0n)).toBe(1500n);
      });

      it("other headquarters or another agent is another ledger, and each keeps its own", async () => {
        const elsewhere = { ...agent("MINE", 5100), headquarters: "X9-Z-1" };
        await h.apply("/my/ships/S-1/sell", sale(1100));
        await h.apply("/my/ships/S-1/sell", { ...sale(), agent: elsewhere, transaction: trade({ timestamp: later(1) }) });
        await h.apply("/my/ships/S-1/sell", { ...sale(), agent: agent("OTHER", 300), transaction: trade({ timestamp: later(2) }) });
        await h.apply("/my/ships/S-1/sell", sale(1200, { timestamp: later(3) }));
        expect(await books()).toEqual([[1000n, 200n, 1200n], [5000n, 100n, 5100n], [200n, 100n, 300n]]);
      });

      it("money beyond 2^53 stays exact", async () => {
        const data = '{"method":"POST","path":"/my/ships/S-1/sell","receivedAt":"2026-12-13T12:00:00Z","data":{"agent":{"symbol":"MINE","headquarters":"X1-A-1","credits":9007199254740995},"transaction":{"shipSymbol":"S-1","totalPrice":2,"timestamp":"2026-12-13T12:00:00Z"}}}';
        expect((await h.post("/copy/apply", data)).status).toBe(204);
        expect(await books()).toEqual([[9007199254740993n, 2n, 9007199254740995n]]);
      });
    });

    describe("a member only the ledger reads that cannot be read", () => {
      const bad: [string, Json][] = [["units as text", { units: "4" }], ["a fraction of a price", { totalPrice: 10.5 }], ["a number as the good", { tradeSymbol: 5 }], ["an empty time", { timestamp: "" }]];
      const fuel = { current: 100, capacity: 100 };
      const loaded = async (): Promise<void> => {
        h.game.ships = [ship("S-1", { fuel: 40 })];
        expect((await h.post("/copy/reconcile")).status).toBe(200);
      };

      it.each(bad)("a refuel with %s: 204, the copy updated, no entry, one log line", async (_name, o) => {
        await loaded();
        const res = await h.apply("/my/ships/S-1/refuel", { agent: agent("MINE", 900), fuel, transaction: trade(o) });
        expect(res.status).toBe(204);
        expect((((await h.get("/copy/ships/S-1")).body as Json).fuel as Json).current).toBe(100);
        expect(((await h.get("/copy/agent")).body as Json).credits).toBe(900);
        expect(await h.store.ledgers()).toEqual([]);
        expect(h.log).toEqual(["copy: no ledger entry for POST /my/ships/S-1/refuel: its transaction cannot be read"]);
      });

      it("a ship purchase: the ship joins the copy, no entry", async () => {
        await loaded();
        const transaction = { waypointSymbol: "X1-A-1", shipType: "SHIP_PROBE", price: 10.5, timestamp: AT };
        expect((await h.apply("/my/ships", { agent: agent("MINE", 400), ship: ship("NEW-1"), transaction })).status).toBe(204);
        expect((await h.get("/copy/ships/NEW-1")).status).toBe(200);
        expect(await h.store.ledgers()).toEqual([]);
      });
    });

    describe("a ledger that cannot be written", () => {
      it("the action answers as before and the copy is updated; the failure is logged", async () => {
        h.game.ships = [ship("S-1")];
        expect((await h.post("/copy/reconcile")).status).toBe(200);
        h.fail("the ledger is down");
        const data = sale(1100);
        answers("/my/ships/S-1/sell", data);
        const res = await h.post("/ships/S-1/sell", '{"symbol":"IRON","units":4}');
        expect([res.status, (res.body as Json).transaction]).toEqual([200, expect.objectContaining({ totalPrice: 100 })]);
        expect(((await h.get("/copy/agent")).body as Json).credits).toBe(1100);
        expect(await h.store.ledgers()).toEqual([]);
        expect(h.log).toContain("ledger: failed to record a sale: the ledger is down");
      });
    });

    describe("the work label", () => {
      const LABEL = { "X-Work-Kind": "Trade run: A/B ~", "X-Work-Cycle": "c".repeat(64), "X-Work-Contract": "cm-Label-1" };
      const labels = async (): Promise<(string | null)[][]> => (await h.entries()).map((e) => [e.labelKind, e.labelCycle, e.labelContract, e.contractId]);
      /** The five routes of this service that move credits: the request to us and the game's answer. */
      const routes: [string, string, string | undefined, Json, string | null][] = [
        ["/ships/purchase", "/my/ships", '{"shipType":"SHIP_PROBE","waypointSymbol":"X1-A-1"}', { agent: agent("MINE", 400), ship: ship("NEW-1"), transaction: { waypointSymbol: "X1-A-1", shipType: "SHIP_PROBE", price: 600, timestamp: AT } }, "cm-Label-1"],
        ["/ships/S-1/purchase", "/my/ships/S-1/purchase", '{"symbol":"IRON","units":4}', sale(900, { type: "PURCHASE" }), "cm-Label-1"],
        ["/ships/S-1/sell", "/my/ships/S-1/sell", '{"symbol":"IRON","units":4}', sale(1100), "cm-Label-1"],
        ["/contracts/C-1/accept", "/my/contracts/C-1/accept", undefined, { agent: agent("MINE", 1100), contract: contract("C-1", { accepted: true }) }, "C-1"],
        ["/contracts/C-1/fulfill", "/my/contracts/C-1/fulfill", undefined, { agent: agent("MINE", 2000), contract: contract("C-1", { fulfilled: true }) }, "C-1"],
      ];

      it.each(routes)("%s: the entry carries it byte for byte; the action's contract wins over the label's", async (route, target, body, data, contractId) => {
        answers(target, data);
        expect((await h.post(route, body, LABEL)).status).toBe(200);
        expect(await labels()).toEqual([["Trade run: A/B ~", "c".repeat(64), "cm-Label-1", contractId]]);
      });

      it("forwarded by fleet-service in headers, with and without a contract", async () => {
        await h.apply("/my/ships/S-1/sell", sale(1100), { headers: LABEL });
        await h.apply("/my/ships/S-1/sell", sale(1200, { timestamp: later(1) }), { headers: { "X-Work-Kind": "k", "X-Work-Cycle": "1" } });
        expect(await labels()).toEqual([["Trade run: A/B ~", "c".repeat(64), "cm-Label-1", "cm-Label-1"], ["k", "1", null, null]]);
      });

      it("none: made by hand", async () => {
        answers("/my/ships/S-1/sell", sale(1100));
        expect((await h.post("/ships/S-1/sell", '{"symbol":"IRON","units":4}')).status).toBe(200);
        expect(await labels()).toEqual([[null, null, null, null]]);
      });

      const half: [string, Record<string, string>][] = [
        ["an empty kind", { "X-Work-Kind": "", "X-Work-Cycle": "1" }],
        ["a kind of 65", { "X-Work-Kind": "k".repeat(65), "X-Work-Cycle": "1" }],
        ["a cycle of 65", { "X-Work-Kind": "k", "X-Work-Cycle": "c".repeat(65) }],
        ["an empty contract", { "X-Work-Kind": "k", "X-Work-Cycle": "1", "X-Work-Contract": "" }],
        ["a character outside ASCII", { "X-Work-Kind": "erz\u00e4", "X-Work-Cycle": "1" }],
        ["a tab inside", { "X-Work-Kind": "a\tb", "X-Work-Cycle": "1" }],
        ["a kind without a cycle", { "X-Work-Kind": "k" }],
        ["a cycle without a kind", { "X-Work-Cycle": "1" }],
        ["a contract alone", { "X-Work-Contract": "C-1" }],
        ["a contract with half a label", { "X-Work-Kind": "k", "X-Work-Contract": "C-1" }],
      ];
      const everyRoute = async (headers: Record<string, string | string[]>): Promise<number[]> => {
        const out: number[] = [];
        for (const [route, , body] of routes) out.push((await h.post(route, body, headers as Record<string, string>)).status);
        out.push((await h.apply("/my/ships/S-1/sell", sale(1100), { headers: headers as Record<string, string> })).status);
        return out;
      };
      it.each(half)("%s is a 400 on all six routes, before the game is asked", async (_name, headers) => {
        expect(await everyRoute(headers)).toEqual([400, 400, 400, 400, 400, 400]);
        expect([h.game.requests, await h.entries()]).toEqual([[], []]);
      });

      it("a repeated header is a 400", async () => {
        expect(await everyRoute({ "X-Work-Kind": ["a", "b"], "X-Work-Cycle": "1" })).toEqual([400, 400, 400, 400, 400, 400]);
        expect(h.game.requests).toEqual([]);
      });

      it("never reaches st-gateway", async () => {
        answers("/my/ships/S-1/sell", sale(1100));
        await h.post("/ships/S-1/sell", '{"symbol":"IRON","units":4}', LABEL);
        expect(h.game.requests).toEqual(["POST /proxy/my/ships/S-1/sell"]);
        expect(Object.keys(h.game.headers[0] ?? {}).filter((n) => n.startsWith("x-work"))).toEqual([]);
      });
    });

    /** A sale of 100 that leaves `credits`; the more it leaves, the later the game made it. */
    const saleTo = (credits: number): Json => sale(credits, { timestamp: later(credits) });
    const send = async (data: Json): Promise<void> => {
      expect((await h.apply("/my/ships/S-1/sell", data)).status).toBe(204);
    };
    const reconcile = async (gameCredits: number): Promise<void> => {
      h.game.agent = agent("MINE", gameCredits);
      expect((await h.post("/copy/reconcile")).status).toBe(200);
    };
    /** The amounts of the entries, by type, in the order added. */
    const amounts = async (): Promise<[string, bigint][]> => (await h.entries()).map((e) => [e.type, e.amount]);
    const differences = async (): Promise<bigint[]> => (await h.entries()).filter((e) => e.type === "difference").map((e) => e.amount);
    /** Opening plus amounts, the accounted credits, and the stored agent's: all `credits`. */
    const allSay = async (credits: bigint): Promise<void> => {
      const [opening, sum, accounted] = (await books()).at(-1) ?? [0n, 0n, 0n];
      const stored = BigInt(((await h.get("/copy/agent")).body as { credits: number }).credits);
      expect({ openingPlusAmounts: opening + sum, accounted, stored }).toEqual({ openingPlusAmounts: credits, accounted: credits, stored: credits });
    };
    /** A loaded copy at 1,000 credits and a ledger opened by one sale to 1,100. */
    const started = async (): Promise<void> => {
      await reconcile(1000);
      await send(saleTo(1100));
    };

    describe("compared with the game", () => {
      it("a lost answer shows at the next reconcile as one difference: no ship, no label, neither work nor investment", async () => {
        await started();
        await reconcile(1200);
        expect(await amounts()).toEqual([["sale", 100n], ["difference", 100n]]);
        expect((await h.entries())[1]).toEqual(
          expect.objectContaining({ class: "difference", creditsAfter: 1200n, shipSymbol: null, waypointSymbol: null, subject: null, contractId: null, labelKind: null, labelCycle: null, labelContract: null }),
        );
        await allSay(1200n);
        await reconcile(1200);
        expect(await differences()).toEqual([100n]);
      });

      it("no gap, no entry; a read never opens a ledger", async () => {
        await reconcile(1000);
        expect(await h.store.ledgers()).toEqual([]);
        await send(saleTo(1100));
        await reconcile(1100);
        expect(await amounts()).toEqual([["sale", 100n]]);
      });

      it("a late answer for a movement already counted: the entry, and the opposite difference", async () => {
        await started();
        await reconcile(1200);
        await send(saleTo(1200));
        expect(await amounts()).toEqual([["sale", 100n], ["difference", 100n], ["sale", 100n], ["difference", -100n]]);
        await allSay(1200n);
        await reconcile(1200);
        expect(await differences()).toEqual([100n, -100n]);
      });

      it("two late answers over one read, the earlier first: it cannot be placed until the later one arrives", async () => {
        await started();
        await reconcile(1300);
        await send(saleTo(1200));
        expect(await differences()).toEqual([200n]);
        await send(saleTo(1300));
        expect(await differences()).toEqual([200n, -200n]);
        await allSay(1300n);
      });

      it("two late answers over one read, the later first: each is taken back as it arrives", async () => {
        await started();
        await reconcile(1300);
        await send(saleTo(1300));
        await send(saleTo(1200));
        expect(await differences()).toEqual([200n, -100n, -100n]);
        await allSay(1300n);
      });

      it("two equal amounts, one in the read and one after it", async () => {
        await started();
        await reconcile(1200);
        await send(saleTo(1300));
        expect(await differences()).toEqual([100n]);
        await allSay(1300n);
        await send(saleTo(1200));
        expect(await differences()).toEqual([100n, -100n]);
        await allSay(1300n);
      });

      it("an answer that arrives during the walk, with a real gap before it", async () => {
        await started();
        h.game.agent = agent("MINE", 1200);
        h.game.holdTarget = "/proxy/my/ships";
        const running = h.post("/copy/reconcile").then((r) => r.status);
        await h.game.held_();
        await send(saleTo(1300));
        h.game.release();
        expect(await running).toBe(200);
        expect(await differences()).toEqual([100n]);
        await allSay(1300n);
      });

      it("a late answer during the next walk", async () => {
        await started();
        await reconcile(1200);
        h.game.holdTarget = "/proxy/my/ships";
        const running = h.post("/copy/reconcile").then((r) => r.status);
        await h.game.held_();
        await send(saleTo(1200));
        h.game.release();
        expect(await running).toBe(200);
        expect(await differences()).toEqual([100n, -100n]);
        await allSay(1200n);
      });

      /** Three movements in the game's order, from 1,000 to 1,300 credits. */
      const accept = (credits: number): [string, Json] => ["/my/contracts/C-1/accept", { agent: agent("MINE", credits), contract: contract("C-1", { accepted: true }) }];
      const sold = (credits: number): [string, Json] => ["/my/ships/S-1/sell", saleTo(credits)];
      const games: [string, [string, Json][]][] = [
        ["the accept first", [accept(1100), sold(1200), sold(1300)]],
        ["the accept in the middle", [sold(1100), accept(1200), sold(1300)]],
        ["the accept last", [sold(1100), sold(1200), accept(1300)]],
      ];
      const orders = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
      const arrivals = games.flatMap(([name, game]) => orders.map((o): [string, string, [string, Json][]] => [name, o.join(""), o.flatMap((i) => game.slice(i, i + 1))]));

      it.each(arrivals)("%s, arriving %s: after a reconcile the ledger, the stored agent and the game agree", async (name, _order, sends) => {
        await reconcile(1000);
        for (const [path, data] of sends) expect((await h.apply(path, data)).status).toBe(204);
        // With the accept between two sales the answers alone settle it.
        if (name === "the accept in the middle") await allSay(1300n);
        await reconcile(1300);
        await allSay(1300n);
      });

      it("a failed ledger write shows up as a difference", async () => {
        await started();
        h.fail("the ledger is down");
        await send(saleTo(1200));
        h.fail(null);
        await reconcile(1200);
        expect(await amounts()).toEqual([["sale", 100n], ["difference", 100n]]);
        await allSay(1200n);
      });

      it("a ledger that cannot be compared does not fail the reconcile", async () => {
        await started();
        h.fail("the ledger is down");
        await reconcile(1200);
        expect(h.log).toContain("ledger: failed to compare with the game: the ledger is down");
        expect(((await h.get("/copy/agent")).body as Json).credits).toBe(1200);
      });

      it("a walk that fails compares nothing", async () => {
        await started();
        h.game.agent = agent("MINE", 5);
        h.game.failTarget = "/proxy/my/contracts";
        expect((await h.post("/copy/reconcile")).status).toBe(500);
        expect(await differences()).toEqual([]);
      });

      it("a read of another agent or other headquarters than any ledger's is not compared", async () => {
        await started();
        h.game.agent = { ...agent("MINE", 9), headquarters: "X9-Z-1" };
        expect((await h.post("/copy/reconcile")).status).toBe(200);
        h.game.agent = agent("OTHER", 9);
        expect((await h.post("/copy/reconcile")).status).toBe(200);
        expect(await differences()).toEqual([]);
      });
    });

    describe("what the last read vouches for", () => {
      const stored = async (): Promise<number> => ((await h.get("/copy/agent")).body as { credits: number }).credits;
      /** Read 1,100; a sale of 50 is lost; then +100 and -100 arrive, so the ledger is at 1,100 again and the game at 1,150. */
      it.each([["minutes later", 5 * 60_000], ["within 30 s of the read", 0]])("not the balance after a lost sale: %s", async (_when, wait) => {
        await started();
        // Past the window of the first sale, so that only the read could vouch for 1,100.
        h.time.now += 60_000;
        await reconcile(1100);
        h.time.now += wait;
        await send(saleTo(1250));
        await h.apply("/my/ships/S-1/purchase", sale(1150, { type: "PURCHASE", timestamp: later(1300) }));
        expect((await books()).at(-1)?.[2]).toBe(1100n);
        expect(await stored()).toBe(1150);
        // Neither a priced-0 answer nor the same one again settles anything, so the read vouches for neither.
        await h.apply("/my/ships/S-1/refuel", { agent: agent("MINE", 1150), transaction: trade({ totalPrice: 0 }) });
        expect(await stored()).toBe(1150);
        await h.apply("/my/ships/S-1/purchase", sale(1150, { type: "PURCHASE", timestamp: later(1300) }));
        expect(await stored()).toBe(1150);
      });

      const refuelled = async (credits: number, at: number): Promise<void> => {
        await h.apply("/my/ships/S-1/refuel", { agent: agent("MINE", credits), transaction: trade({ totalPrice: 72, timestamp: later(at) }) });
      };

      it("not the balance after a lost refuel, though an earlier sale left the ledger's", async () => {
        await started();
        // Lost: a refuel of 72, to 1,028. Then a sale of 4,000 and another refuel of 72.
        await send(sale(5028, { totalPrice: 4000, timestamp: later(2000) }));
        await refuelled(4956, 3000);
        expect((await books()).at(-1)?.[2]).toBe(5028n);
        expect(await stored()).toBe(4956);
      });

      it("an answer without a game time, after a later one: the balance that one left", async () => {
        await started();
        await send(saleTo(1300));
        await h.apply("/my/contracts/C-1/accept", { agent: agent("MINE", 1200), contract: contract("C-1", { accepted: true }) });
        expect((await books()).at(-1)?.[2]).toBe(1300n);
        expect(await stored()).toBe(1300);
      });
    });

    describe("a read that cannot be placed", () => {
      /** A sale of `price` that leaves `credits`, made `at` ms after the first. */
      const sold = async (credits: number, price: number, at: number): Promise<void> => {
        await send(sale(credits, { totalPrice: price, timestamp: later(at) }));
      };

      it("a movement that fits both in and out is not placed: nothing is written, also not at the next reconcile", async () => {
        await reconcile(1000);
        await sold(1007, 7, 1000);
        await h.apply("/my/ships/S-1/purchase", sale(957, { type: "PURCHASE", totalPrice: 50, timestamp: later(2000) }));
        await reconcile(957);
        await sold(1007, 50, 3000);
        expect(await differences()).toEqual([]);
        await reconcile(1007);
        expect(await differences()).toEqual([]);
        await allSay(1007n);
      });

      /** Starts a reconcile whose agent read says `credits` and whose walk waits; returns how to end it. */
      const walking = async (credits: number): Promise<() => Promise<void>> => {
        h.game.agent = agent("MINE", credits);
        h.game.holdTarget = "/proxy/my/ships";
        const running = h.post("/copy/reconcile").then((r) => r.status);
        await h.game.held_();
        return async () => {
          h.game.release();
          expect(await running).toBe(200);
          h.game.holdTarget = null;
        };
      };

      it("a read from before the opening, the opener a window later: no difference", async () => {
        const end = await walking(1000);
        h.time.now += 35_000;
        // A sale of 50 to 1,050, then one of 100 to 1,150: the second answers first and opens the ledger.
        await sold(1150, 100, 2000);
        await sold(1050, 50, 1000);
        await end();
        expect(await differences()).toEqual([]);
        await reconcile(1150);
        expect(await differences()).toEqual([]);
      });

      it("a read from before the opening, the opener within a window and out by its balance: no difference", async () => {
        const end = await walking(1000);
        // +50 (before the opening), +100 the opener, -150 (lost), +50: the balance is back where the read was.
        await sold(1150, 100, 2000);
        await sold(1050, 50, 3000);
        await end();
        expect(await differences()).toEqual([]);
      });

      it("a late answer that settles against a read from before the opening: no difference", async () => {
        const end = await walking(1000);
        await sold(1150, 100, 2000);
        await end();
        await sold(1050, 50, 3000);
        expect(await differences()).toEqual([]);
      });
    });

    describe("which ledger a read is held against", () => {
      const OLD = "2026-12-06T00:00:00.000Z";
      const NEW = "2026-12-13T00:00:00.000Z";
      const moved = (credits: number, symbol = "MINE"): Json => ({ ...agent(symbol, credits), headquarters: "X9-Z-1" });
      const soldThere = async (credits: number): Promise<void> => {
        await send({ ...sale(), agent: moved(credits), transaction: trade({ timestamp: later(credits) }) });
      };
      const readThere = async (credits: number): Promise<void> => {
        h.game.agent = moved(credits);
        expect((await h.post("/copy/reconcile")).status).toBe(200);
      };
      const state = async (): Promise<[string, string | null, boolean][]> => (await h.store.ledgers()).map((l) => [l.headquarters, l.resetDate, l.endedAt !== null]);

      it("the one of the read's agent and headquarters, also when a delayed answer of the old universe opened one after it", async () => {
        await reconcile(1000);
        await soldThere(500);
        await send(saleTo(1100));
        h.universe.date = NEW;
        await readThere(700);
        expect(await state()).toEqual([["X9-Z-1", NEW, false], ["X1-A-1", null, false]]);
        expect(await differences()).toEqual([200n]);
      });

      it("a later date ends the old ledger when the headquarters are new and no ledger has them yet", async () => {
        await started();
        h.universe.date = OLD;
        await reconcile(1100);
        h.universe.date = NEW;
        await readThere(175000);
        expect(await state()).toEqual([["X1-A-1", OLD, true]]);
      });

      it("a later date ends every older dated ledger, also when the new one is already open; an undated one is left alone", async () => {
        await started();
        h.universe.date = OLD;
        await reconcile(1100);
        await send({ ...sale(), agent: agent("OTHER", 300), transaction: trade({ timestamp: later(1) }) });
        await soldThere(500);
        h.universe.date = NEW;
        await readThere(500);
        expect(await state()).toEqual([["X1-A-1", OLD, true], ["X1-A-1", null, false], ["X9-Z-1", NEW, false]]);
      });
    });

    describe("a game reset", () => {
      const OLD = "2026-12-06T00:00:00.000Z";
      const NEW = "2026-12-13T00:00:00.000Z";
      const dates = async (): Promise<(string | null)[]> => (await h.store.ledgers()).map((l) => l.resetDate);
      const stored = async (): Promise<number> => ((await h.get("/copy/agent")).body as { credits: number }).credits;

      it("the first date read is filled in; the same or an older one changes nothing, and the comparison runs", async () => {
        await started();
        h.universe.date = OLD;
        await reconcile(1100);
        expect(await dates()).toEqual([OLD]);
        await reconcile(1200);
        h.universe.date = "2026-11-29T00:00:00.000Z";
        await reconcile(1300);
        expect([await dates(), await differences()]).toEqual([[OLD], [100n, 100n]]);
      });

      it("no readable date leaves the dates alone and still compares", async () => {
        await started();
        h.universe.date = OLD;
        await reconcile(1100);
        h.universe.date = null;
        await reconcile(1200);
        expect([await dates(), await differences()]).toEqual([[OLD], [100n]]);
      });

      it("a later date ends the ledger: no difference for the jump, and the next answer opens a new one the old entries never enter", async () => {
        await started();
        h.universe.date = OLD;
        await reconcile(1100);
        h.universe.date = NEW;
        await reconcile(175000);
        const [old] = await h.store.ledgers();
        expect([old?.endedAt === null, await differences()]).toEqual([false, []]);
        // Still the ended ledger's while there is no other: not compared.
        h.universe.date = null;
        await reconcile(175000);
        expect(await differences()).toEqual([]);
        await send(saleTo(175100));
        h.universe.date = NEW;
        await reconcile(175100);
        expect(await dates()).toEqual([OLD, NEW]);
        expect(await books()).toEqual([[1000n, 100n, 1100n], [175000n, 100n, 175100n]]);
        await allSay(175100n);
      });

      it("an answer received before the ledger ended still belongs to it, also after the new one opened", async () => {
        await started();
        h.universe.date = OLD;
        await reconcile(1100);
        const before = iso(h.time.now);
        h.universe.date = NEW;
        await reconcile(175000);
        await send(saleTo(175100));
        expect((await h.apply("/my/ships/S-1/sell", saleTo(1200), { receivedAt: before })).status).toBe(204);
        expect(await books()).toEqual([[1000n, 200n, 1200n], [175000n, 100n, 175100n]]);
        expect(await stored()).toBe(175100);
      });

      it("a late answer of an old ledger that never got a date leaves the row of the new headquarters alone", async () => {
        await started();
        const before = iso(h.time.now);
        h.universe.date = NEW;
        h.game.agent = { ...agent("MINE", 175000), headquarters: "X9-Z-1" };
        expect((await h.post("/copy/reconcile")).status).toBe(200);
        expect((await h.apply("/my/ships/S-1/sell", saleTo(1200), { receivedAt: before })).status).toBe(204);
        expect((await books())[0]).toEqual([1000n, 200n, 1200n]);
        expect(await stored()).toBe(175000);
      });

      it("a new universe's answer after the end: its own balance is written", async () => {
        await started();
        h.universe.date = OLD;
        await reconcile(1100);
        h.universe.date = NEW;
        await reconcile(175000);
        await send(saleTo(175100));
        expect(await stored()).toBe(175100);
      });
    });

    it("a reconcile costs the game what it did before", async () => {
      await started();
      const before = h.game.requests.length;
      await reconcile(1200);
      expect(h.game.requests.slice(before)).toEqual(["GET /proxy/my/agent", "GET /proxy/my/ships?page=1&limit=20", "GET /proxy/my/contracts?page=1&limit=20"]);
    });

    it("an action costs the game one request, its own, and a forwarded answer none", async () => {
      answers("/my/ships/S-1/sell", sale(1100));
      await h.post("/ships/S-1/sell", '{"symbol":"IRON","units":4}');
      await h.apply("/my/ships/S-1/refuel", { agent: agent("MINE", 1090), transaction: trade({ totalPrice: 10 }) });
      expect(h.game.requests).toEqual(["POST /proxy/my/ships/S-1/sell"]);
    });
  });
}
