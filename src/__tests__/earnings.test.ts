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
