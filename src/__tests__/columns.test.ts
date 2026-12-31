import { contractRow, deliveryRow, transactionRow } from "../db/columns";
import type { NewTransaction } from "../db/history";
import { instantOfTime } from "../db/time";

// What MySQL's columns enforced (meta#573). The contract suite pins the same through HTTP.
const at = (stamp: string) => instantOfTime(stamp);
const trade: NewTransaction = {
  type: "SELL", shipSymbol: "S", waypointSymbol: "W", shipType: null, tradeSymbol: "T", units: 1n, pricePerUnit: 1n, totalPrice: 1n, agentCredits: 1n, occurredAt: at("2026-03-04T05:06:07Z"),
};
const stored = (stamp: string): string => transactionRow({ ...trade, occurredAt: at(stamp) }).occurredAt.toISOString();

describe("a history time", () => {
  it("is kept in whole seconds, half a second rounded up", () => {
    expect(stored("2026-03-04T05:06:07.499999999Z")).toBe("2026-03-04T05:06:07.000Z");
    expect(stored("2026-03-04T05:06:07.5Z")).toBe("2026-03-04T05:06:08.000Z");
  });

  it("is within a TIMESTAMP's range", () => {
    expect(stored("1970-01-01T00:00:01Z")).toBe("1970-01-01T00:00:01.000Z");
    expect(stored("2038-01-19T03:14:07Z")).toBe("2038-01-19T03:14:07.000Z");
    for (const stamp of ["1970-01-01T00:00:00Z", "2038-01-19T03:14:07.5Z"]) {
      expect(() => stored(stamp)).toThrow("Incorrect datetime value for column 'occurred_at'");
    }
  });
});

describe("a history column", () => {
  it("counts characters, not UTF-16 units: 64 are taken, 65 refused", () => {
    expect(transactionRow({ ...trade, tradeSymbol: "\u{1F600}".repeat(64) }).tradeSymbol).toHaveLength(128);
    expect(() => transactionRow({ ...trade, shipSymbol: "L".repeat(65) })).toThrow("Data too long for column 'ship_symbol'");
    const contract = { id: "C", factionSymbol: "F", type: "T".repeat(33), accepted: true, fulfilled: false, rawJson: "{}", updatedAt: trade.occurredAt };
    expect(() => contractRow(contract)).toThrow("Data too long for column 'type'");
  });

  it("takes 32-bit units and prices and 64-bit money, and no more", () => {
    expect(transactionRow({ ...trade, units: -2147483648n, totalPrice: 9223372036854775807n }).totalPrice).toBe(9223372036854775807n);
    expect(() => transactionRow({ ...trade, pricePerUnit: 2147483648n })).toThrow("Out of range value for column 'price_per_unit'");
    expect(() => transactionRow({ ...trade, agentCredits: 9223372036854775808n })).toThrow("Out of range value for column 'agent_credits'");
    expect(() => deliveryRow({ contractId: "C", shipSymbol: "S", tradeSymbol: "T", units: 2147483648n, deliveredAt: trade.occurredAt })).toThrow("Out of range value for column 'units'");
  });
});
