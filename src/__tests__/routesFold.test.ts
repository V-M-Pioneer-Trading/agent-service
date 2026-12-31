import { createHash } from "node:crypto";
import { stringifyJson } from "../gateway/json";
import { routesInSteps, routesOf, type RoutesInput, type RoutesWindow } from "../ledger/routes";
import { STEP_ITEMS } from "../ledger/steps";
import type { RouteCycle, RouteEntry } from "../ledger/store";

const NOW = Date.parse("2026-12-13T12:00:00Z");
const DAYS = 24 * 3600 * 1000;

/** A ledger of a few thousand entries, the same on every run: every kind of row, cycles that change their route on the way. */
function randomLedger(): { entries: RouteEntry[]; cycles: RouteCycle[] } {
  let seed = 524;
  const rnd = (n: number): number => (seed = (seed * 48271) % 2147483647) % n;
  const name = (prefix: string): string | null => (rnd(5) === 0 ? null : `${prefix}${String(rnd(4))}`);
  const entries: RouteEntry[] = [];
  const cycles: RouteCycle[] = [];
  for (let i = 0; i < 5000; i++) {
    const receivedAt = NOW - 2 * DAYS + Math.floor((i / 5000) * 2 * DAYS);
    const cycle = rnd(10) === 0 ? null : `c-${String(Math.floor(i / 7) + rnd(2))}`;
    const kind = cycle === null ? null : ["mining", "trade", "contract"][rnd(3)] ?? null;
    const amount = BigInt(rnd(3000) - 1000) * (rnd(200) === 0 ? 10n ** 15n : 1n);
    entries.push({ id: i + 1, amount, receivedAt, sold: rnd(2) === 0 ? name("G") : null, kind, cycle, from: name("F"), to: name("T"), good: name("G") });
    if (rnd(8) === 0 && cycle !== null && !cycles.some((c) => c.cycle === cycle)) {
      cycles.push({ cycle, kind: "mining", from: name("F"), to: name("T"), good: name("G"), startedAt: receivedAt - rnd(900_000), finishedAt: receivedAt + rnd(900_000) });
    }
  }
  return { entries, cycles };
}

const input = (window: RoutesWindow): RoutesInput => ({ window, now: NOW, countsSince: NOW - 2 * DAYS, labelledSince: NOW - DAYS, ...randomLedger() });
const hashOf = (value: unknown): string => createHash("sha256").update(stringifyJson(value)).digest("hex");

/** The answers of the fold as it was before it ran in steps (647337e), for this ledger. */
const BEFORE: Readonly<Record<RoutesWindow, string>> = {
  "1h": "419249316f662562b27938c29d263ddeb5fcb0169f3441a109e336832b77d376",
  "6h": "a141a657ec1b8ad3e0ca46a2d7162a8103ab2d654da39df2175ea850292d18db",
  reset: "f1eadd31ff4aa813342d37983657d289c85c30edb2b0f905e0301b89047527ee",
};

describe("the routes fold", () => {
  it.each(["1h", "6h", "reset"] as const)("%s: answers as before, to the byte", (window) => {
    expect(hashOf(routesOf(input(window)))).toBe(BEFORE[window]);
  });
});

describe("the routes fold in steps", () => {
  it.each(["1h", "6h", "reset"] as const)("%s: the same answer, to the byte", async (window) => {
    expect(hashOf(await routesInSteps(input(window)))).toBe(BEFORE[window]);
  });

  it("lets others run while it folds", async () => {
    let turns = 0;
    let folding = true;
    const other = (): void => {
      turns++;
      if (folding) setImmediate(other);
    };
    setImmediate(other);
    await routesInSteps(input("reset"));
    folding = false;
    // 5000 entries are read twice, and there are STEP_ITEMS of them to a step.
    expect(turns).toBeGreaterThanOrEqual(10000 / STEP_ITEMS);
  });
});
