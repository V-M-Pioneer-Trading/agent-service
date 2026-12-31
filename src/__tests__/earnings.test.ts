import fs from "node:fs";
import path from "node:path";
import { Earnings } from "../ledger/earnings";
import { SqlLedgerStore } from "../ledger/store";
import { FakeSql } from "../testSupport/fakeSql";
import { MemoryLedgerStore } from "../testSupport/memoryLedgerStore";

describe("the earnings statements", () => {
  it("the fleet read sends the same SQL text for any number of hours, as often as it needs", async () => {
    const ledgerRow = ["1", "MINE", "X1-A-1", null, "2026-12-13 12:00:00.000", "0", "0", null, null, null, null, null];
    const sent = async (hours: number): Promise<string[]> => {
      const sql = new FakeSql().on(/FROM ledger WHERE/, [ledgerRow]);
      await new Earnings({ store: new SqlLedgerStore(sql), agent: () => Promise.resolve({ symbol: "MINE", headquarters: "X1-A-1" }) }).fleet(hours);
      return sql.statements().filter((s) => s.includes("SUM("));
    };
    const [one] = await sent(1);
    expect(one?.match(/SUM\(/g)).toHaveLength(24);
    expect([await sent(1), await sent(24), await sent(25), await sent(168)]).toEqual([[one], [one], [one, one], Array<unknown>(7).fill(one)]);
  });
});

describe("the per-ship read of any ledger", () => {
  const NOW = Date.parse("2026-12-13T12:00:00Z");
  const HOUR = 3600 * 1000;
  const TYPES = ["sale", "cargo_purchase", "fuel", "contract_accept", "contract_fulfil", "ship"] as const;

  /** 80 entries over 10 h, payments of contracts and work of three ships in 25 cycles. A seed gives the same ledger again. */
  async function ledgerOf(seed: number): Promise<MemoryLedgerStore> {
    let x = seed;
    const pick = (n: number): number => (x = (x * 48271) % 2147483647) % n;
    const store = new MemoryLedgerStore();
    const { id } = await store.open({ agentSymbol: "MINE", headquarters: "X1-A-1", countsSince: NOW - 10 * HOUR, openingCredits: 0n, openerGameTime: null });
    for (let i = 0; i < 80; i++) {
      const type = TYPES[pick(TYPES.length)] ?? "sale";
      const labelled = pick(4) > 0;
      const paysContract = type === "contract_accept" || type === "contract_fulfil";
      const amount = BigInt((paysContract || type === "sale" ? 1 : -1) * (1 + pick(1000)));
      const at = NOW - pick(10 * HOUR) - 1;
      await store.add(
        {
          ...{ ledgerId: id, movementKey: String(i), type, class: type === "ship" ? "investment" : "work", amount, creditsAfter: 0n },
          ...{ occurredAt: at, receivedAt: at, shipSymbol: paysContract ? null : `S-${String(pick(3))}`, waypointSymbol: null },
          ...{ subject: null, units: null, contractId: null, labelKind: labelled ? "contract" : null },
          ...{ labelCycle: labelled ? `c-${String(pick(25))}` : null, labelContract: null, routeFrom: null, routeTo: null, routeGood: null },
        },
        0n,
      );
    }
    return store;
  }

  it("adds up, ships and no ship, to the fleet, whatever is placed", async () => {
    let placed = 0n;
    for (let seed = 1; seed <= 200; seed++) {
      const store = await ledgerOf(seed);
      const earnings = new Earnings({ store, agent: () => Promise.resolve({ symbol: "MINE", headquarters: "X1-A-1" }), clock: () => NOW });
      const [fleet, ships] = await Promise.all([earnings.fleet(6), earnings.ships(6)]);
      const members = [...ships.ships.map((s) => s.money), ...(ships.noShip === null ? [] : [ships.noShip])];
      for (const field of ["income", "costs", "net", "investment", "byHandNet", "unattributedNet"] as const) {
        expect([seed, field, members.reduce((sum, m) => sum + m[field], 0n)]).toEqual([seed, field, fleet.total.money?.[field] ?? 0n]);
      }
      const bare = (await store.entries(1n)).filter((e) => e.shipSymbol === null && e.receivedAt >= NOW - 6 * HOUR);
      placed += bare.reduce((sum, e) => sum + e.amount, 0n) - (ships.noShip?.income ?? 0n);
    }
    // Not only ledgers with nothing to place.
    expect(placed).toBeGreaterThan(0n);
  });
});

describe("the routes read that callers share", () => {
  it("is serialised once: every caller gets the same bytes", async () => {
    const earnings = new Earnings({ store: new MemoryLedgerStore(), agent: () => Promise.resolve(null), clock: () => Date.parse("2026-12-13T12:00:00Z") });
    const [first, second] = await Promise.all([earnings.routes("1h"), earnings.routes("1h")]);
    expect(second).toBe(first);
    expect(first.toString()).toMatch(/^\{"countsSince":null,.*"rows":\[\]\}\n$/);
  });
});

describe("the earnings routes in the spec", () => {
  interface Operation {
    parameters: { name: string; required: boolean }[];
    responses: Record<string, { description: string }>;
  }
  const spec = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "..", "openapi.json"), "utf8")) as { paths: Record<string, { get?: Operation }> };
  // The reads; the report of a finished cycle (a post) waits in no queue.
  const earnings = Object.entries(spec.paths).flatMap(([p, { get }]) => (p.startsWith("/api/agent/v1/earnings") && get !== undefined ? [get] : []));

  it("say that a busy service answers 503 with Retry-After", () => {
    expect(earnings.map((o) => o.responses["503"]?.description.includes("Retry-After"))).toEqual([true, true, true, true, true, true]);
  });

  it("require the cycle and the window", () => {
    expect(spec.paths["/api/agent/v1/earnings/cycle"]?.get?.parameters).toMatchObject([{ name: "cycle", required: true }]);
    expect(spec.paths["/api/agent/v1/earnings/routes"]?.get?.parameters).toMatchObject([{ name: "window", required: true }]);
  });
});
