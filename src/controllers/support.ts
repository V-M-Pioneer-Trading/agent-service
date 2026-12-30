/**
 * @file What the live-read controllers share: where the gateway client lives,
 * the caller, and how an answer is written.
 */

import type { Request, Response } from "express";
import type { Copy } from "../copy";
import type { HistoryStore } from "../db/history";
import type { Earnings } from "../ledger/earnings";
import type { Rank } from "../rank";
import type { Caller, GatewayClient } from "../gateway/client";
import { sendJson } from "../http/json";
import type { ReadQueue } from "../http/readQueue";

export const GATEWAY_LOCAL = "gateway";
export const HISTORY_LOCAL = "history";
export const TRANSACTION_READS_LOCAL = "transactionReads";
export const ERROR_LOG_LOCAL = "errorLog";
export const COPY_LOCAL = "copy";
export const EARNINGS_LOCAL = "earnings";
export const RANK_LOCAL = "rank";
export const RANK_READS_LOCAL = "rankReads";

/** The client the app was built with (server.ts puts it in app.locals). */
export const gatewayOf = (req: Request): GatewayClient => req.app.locals[GATEWAY_LOCAL] as GatewayClient;

/** The stored copy of the game (the app was built with it). */
export const copyOf = (req: Request): Copy => req.app.locals[COPY_LOCAL] as Copy;

/** The reads of the money ledger (the app was built with them). */
export const earningsOf = (req: Request): Earnings => req.app.locals[EARNINGS_LOCAL] as Earnings;

/** Our rank among all agents (the app was built with it). */
export const rankOf = (req: Request): Rank => req.app.locals[RANK_LOCAL] as Rank;

/** The queue of `GET /rank`, its own, so that it and the other public reads do not push each other out. */
export const rankReadsOf = (req: Request): ReadQueue => req.app.locals[RANK_READS_LOCAL] as ReadQueue;

/** Whether the caller has hung up. */
export const goneOf = (req: Request) => (): boolean => req.socket.destroyed;

/** The history tables (the app was built with them). */
export const historyOf = (req: Request): HistoryStore => req.app.locals[HISTORY_LOCAL] as HistoryStore;

/** The queue of `GET /transactions`, its own: these reads and the earnings reads do not push each other out. */
export const transactionReadsOf = (req: Request): ReadQueue => req.app.locals[TRANSACTION_READS_LOCAL] as ReadQueue;

/** Where a failed best-effort write is logged (Go's log.Printf). */
export const errorLogOf = (req: Request): ((line: string) => void) => req.app.locals[ERROR_LOG_LOCAL] as (line: string) => void;

/**
 * The caller as the gateway client wants to know them: their Authorization header, verbatim (the one
 * thing forwarded to st-gateway, invariant 2; only a route behind a declaration that has accepted it
 * reaches a controller, so there is exactly one line), and a signal that fires when they hang up
 * before the answer is out, so that the calls still to make are not made (Go's request context).
 */
export function callerOf(req: Request): Caller {
  const res = req.res as Response;
  const gone = new AbortController();
  res.once("close", () => {
    if (!res.writableFinished) gone.abort();
  });
  return { authorization: req.headers.authorization ?? "", signal: gone.signal };
}

/**
 * Writes the answer and returns it. tsoa's own writer would turn a null list
 * into an empty 204 and cannot print an int64 above 2^53, so the controllers
 * write the answer themselves; tsoa then sees the response sent and leaves it
 * alone. The returned value is typed as the spec's model: same shape, with
 * bigint where the spec says integer, which is exactly what the writer prints.
 */
export async function answer<Model>(req: Request, value: unknown): Promise<Model> {
  await sendJson(req.res as Response, value);
  return value as Model;
}
