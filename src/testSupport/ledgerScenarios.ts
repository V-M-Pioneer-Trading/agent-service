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
  const copy = new Copy({ store: new MemoryCopyStore(), ledger: new Ledger(store, logLine), gateway, clock, log: logLine });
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
    fail: (reason: string): void => {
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

    it("an action costs the game one request, its own, and a forwarded answer none", async () => {
      answers("/my/ships/S-1/sell", sale(1100));
      await h.post("/ships/S-1/sell", '{"symbol":"IRON","units":4}');
      await h.apply("/my/ships/S-1/refuel", { agent: agent("MINE", 1090), transaction: trade({ totalPrice: 10 }) });
      expect(h.game.requests).toEqual(["POST /proxy/my/ships/S-1/sell"]);
    });
  });
}
