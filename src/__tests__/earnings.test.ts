import { Earnings } from "../ledger/earnings";
import { SqlLedgerStore } from "../ledger/store";
import { FakeSql } from "../testSupport/fakeSql";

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
