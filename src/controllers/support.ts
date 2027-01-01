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
export const HISTORY_READS_LOCAL = "historyReads";
export const COPY_READS_LOCAL = "copyReads";
export const SERVICE_EARNINGS_LOCAL = "serviceEarnings";
export const ERROR_LOG_LOCAL = "errorLog";
export const COPY_LOCAL = "copy";
/** `() => boolean`: whether MongoDB answered the last thing the ledger asked of it. */
export const STORE_LOCAL = "store";
/** `() => number`: bookings the ledger has given up since the start. */
export const LOST_BOOKINGS_LOCAL = "lostBookings";
/** `() => number`: history rows given up since the start. */
export const LOST_HISTORY_ROWS_LOCAL = "lostHistoryRows";
export const NOT_TAKEN_OVER_LOCAL = "notTakenOver";
export const EARNINGS_LOCAL = "earnings";
export const RANK_LOCAL = "rank";
export const RANK_READS_LOCAL = "rankReads";

/** The client the app was built with (server.ts puts it in app.locals). */
export const gatewayOf = (req: Request): GatewayClient => req.app.locals[GATEWAY_LOCAL] as GatewayClient;

/** The stored copy of the game (the app was built with it). */
export const copyOf = (req: Request): Copy => req.app.locals[COPY_LOCAL] as Copy;

/** The reads of the money ledger (the app was built with them). */
export const earningsOf = (req: Request): Earnings => req.app.locals[EARNINGS_LOCAL] as Earnings;

/**
 * Whether the request came in through the edge proxy (meta#533): the edge proxy marks what it passes on with
 * `X-Forwarded-For` (an empty value counts), and the services' own calls carry none. The edge must keep setting it.
 * It decides only where a read waits, never who may read.
 */
export const isPublicRead = (req: Request): boolean => req.headers["x-forwarded-for"] !== undefined;

/** A read of the stored copy: a public one takes its turn in the copy's queue, a service's own runs at once. */
export function copyRead<T>(req: Request, read: () => Promise<T>): Promise<T> {
  return isPublicRead(req) ? (req.app.locals[COPY_READS_LOCAL] as ReadQueue).run(goneOf(req), read) : read();
}

/** The fleet's earnings (`GET /earnings`): the services' own reads queue apart from the public ones. */
export const fleetEarningsOf = (req: Request): Earnings => (isPublicRead(req) ? earningsOf(req) : (req.app.locals[SERVICE_EARNINGS_LOCAL] as Earnings));

/** Our rank among all agents (the app was built with it). */
export const rankOf = (req: Request): Rank => req.app.locals[RANK_LOCAL] as Rank;

/** The queue of `GET /rank`, its own, so that it and the other public reads do not push each other out. */
export const rankReadsOf = (req: Request): ReadQueue => req.app.locals[RANK_READS_LOCAL] as ReadQueue;

/** Whether the caller has hung up. */
export const goneOf = (req: Request) => (): boolean => req.socket.destroyed;

/** The history (the app was built with it). */
export const historyOf = (req: Request): HistoryStore => req.app.locals[HISTORY_LOCAL] as HistoryStore;

/** The queue of `GET /transactions` and the deliveries reads, its own: these and the other public reads do not push each other out. */
export const historyReadsOf = (req: Request): ReadQueue => req.app.locals[HISTORY_READS_LOCAL] as ReadQueue;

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
