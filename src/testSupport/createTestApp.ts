/**
 * @file `createApp` with a centre that fails loudly if it is ever asked, and
 * the helpers the unit tests share. Tests import this; nothing else does.
 */

import { createExpressAuth, type CenterAnswer, type Introspector } from "@v-m-pioneer-trading/clerk-client";
import { Copy } from "../copy";
import { HistoryStore } from "../db/history";
import type { Sql } from "../db/sql";
import { GatewayClient } from "../gateway/client";
import type { Verdict } from "../handControl";
import { Ledger } from "../ledger";
import { Earnings } from "../ledger/earnings";
import { Rank } from "../rank";
import { createApp, type AppDeps } from "../server";
import { MemoryCopyStore } from "./memoryCopyStore";
import { MemoryLedgerStore } from "./memoryLedgerStore";
import { MemoryRankStore } from "./memoryRankStore";

export const TEST_ORIGIN = "https://contract.example.test";

/** An introspector that records the tokens it was asked about and answers `answer`. */
/* eslint-disable @typescript-eslint/require-await -- these implement Promise-returning interfaces; async keeps a throw a rejection, as in the real implementations */
/** A gateway client that fails loudly if it is ever used. */
export const noGateway = new GatewayClient("http://gateway.invalid/proxy", async () => {
  throw new Error("the test app has no st-gateway");
});

/** A history that fails loudly if it is ever used. */
export const noHistory = new HistoryStore({
  execute: async () => {
    throw new Error("the test app has no database");
  },
  transaction: async () => {
    throw new Error("the test app has no database");
  },
  ping: async () => undefined,
  close: async () => undefined,
} satisfies Sql);

/** A copy with nothing in it and no game behind it: reads answer 503, applies do nothing. */
export const noCopy = new Copy({ store: new MemoryCopyStore(), ledger: new Ledger(new MemoryLedgerStore(), () => undefined), gateway: noGateway, log: () => undefined });

export const noEarnings = new Earnings({ store: new MemoryLedgerStore(), agent: () => noCopy.read.owner() });

export const noRank = new Rank({ store: new MemoryRankStore(), gateway: noGateway, ourSymbol: () => Promise.resolve(null) });

export function stubCentre(answer: CenterAnswer = { state: "unavailable" }) {
  const asked: string[] = [];
  const introspector: Introspector = {
    introspect: async (token) => {
      asked.push(token);
      return answer;
    },
  };
  return { asked, introspector };
}

/* eslint-enable @typescript-eslint/require-await -- end of the Promise-returning doubles */
/** Every ship is hand-controllable unless a test passes its own verdict source. */
const allowAll = (): Promise<Verdict> => Promise.resolve({ kind: "verdict", allowed: true, reason: "" });

export function createTestApp(overrides: Partial<AppDeps> = {}, centre = stubCentre()) {
  const app = createApp({
    corsAllowedOrigin: TEST_ORIGIN,
    auth: createExpressAuth(centre.introspector),
    gateway: noGateway,
    history: noHistory,
    copy: noCopy,
    earnings: noEarnings,
    rank: noRank,
    verdictSource: allowAll,
    ...overrides,
  });
  return { app, centre };
}
