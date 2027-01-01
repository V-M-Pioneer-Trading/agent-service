import { BSON } from "mongodb";
import { byBytes, COMMAND_BYTES } from "../db/byBytes";

const doc = (n: number, bytes: number) => ({ n, amount: 9007199254740993n, text: "x".repeat(bytes) });

describe("commands by their size", () => {
  it("keeps every run below the limit, and the order", () => {
    const docs = Array.from({ length: 500 }, (_, n) => doc(n, 400));
    const runs = byBytes(docs);
    expect(runs.length).toBeGreaterThan(1);
    for (const run of runs) expect(BSON.calculateObjectSize({ run })).toBeLessThan(COMMAND_BYTES + 1024);
    expect(runs.flat()).toEqual(docs);
  });

  it("sends one that is larger than the limit by itself", () => {
    expect(byBytes([doc(1, 10), doc(2, 70_000), doc(3, 10)]).map((run) => run.map((d) => d.n))).toEqual([[1], [2], [3]]);
    expect(byBytes([])).toEqual([]);
  });
});
