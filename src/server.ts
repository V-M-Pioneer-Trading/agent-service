import {
  createExpressAuth,
  notFound,
  passthrough,
  secured,
  type ExpressAuth,
} from "@v-m-pioneer-trading/clerk-client";
import http from "node:http";
import express, { type ErrorRequestHandler, type Request, type Response } from "express";
import { COPY_LOCAL, EARNINGS_LOCAL, STORE_LOCAL, LOST_BOOKINGS_LOCAL, LOST_HISTORY_ROWS_LOCAL, ERROR_LOG_LOCAL, GATEWAY_LOCAL, HISTORY_LOCAL, RANK_LOCAL, RANK_READS_LOCAL, COPY_READS_LOCAL, HISTORY_READS_LOCAL, SERVICE_EARNINGS_LOCAL } from "./controllers/support";
import { Copy } from "./copy";
import { MongoCopyStore } from "./copy/mongoStore";
import type { HistoryStore } from "./db/history";
import { LedgerDatabase } from "./db/ledgerDatabase";
import { openMongo } from "./db/mongo";
import { MongoHistoryStore } from "./db/mongoHistory";
import { Ledger } from "./ledger";
import { Earnings } from "./ledger/earnings";
import { MongoLedgerStore } from "./ledger/mongoStore";
import { Rank } from "./rank";
import { MongoRankStore } from "./rank/mongoStore";
import { setUpDatabase } from "./db/setup";
import { CallerGone, GatewayClient } from "./gateway/client";
import { MAX_WAITING_COPY_READS, ReadQueue } from "./http/readQueue";
import { UnreadableAnswer, UpstreamError, writeUpstreamError } from "./gateway/errors";
import { createUniverseSource, STATUS_TIMEOUT_MS, statusUrlFrom } from "./authStatus";
import { declaring, routePolicy, type Policy, type Registrar } from "./auth";
import { ConfigError, DEFAULT_AUTOMATION_URL, loadConfig, type Config } from "./config";
import { RegisterRoutes } from "./generated/routes";
import { corsHeaders } from "./http/cors";
import { HAND_CONTROL_LOCAL, HandControlRefusal, createFetchVerdict, type VerdictSource } from "./handControl";
import { goJson, sendText, TextAnswer } from "./http/json";
import { muxCompat, terminalAnswer } from "./http/muxCompat";
import { mountSwagger } from "./swagger";

/**
 * How much of an unread request body is read, after the answer, to keep the connection (Go's maxPostHandlerReadBytes);
 * the wait for it is bounded too (UNREAD_BODY_WAIT_MS).
 */
export const UNREAD_BODY_ALLOWANCE = 256 << 10;
export const UNREAD_BODY_WAIT_MS = 1000;

/** How long a connection is read from, after its answer, before it is closed (Go: 500 ms). */
export const CLOSE_WAIT_MS = 500;

/**
 * An answer that leaves the request body unread must not make the server read it all (Node would discard any
 * amount) nor wedge the connection (the next request on it, other users' through a proxy, must still be served).
 * No listener is put on the socket, which would detach it from the HTTP parser: the request is resumed so that the
 * parser discards the body, and the bytes the socket has read are watched. Within the allowance and the wait the body
 * ends and the connection serves on; past either: Go's closeWriteAndWait, a FIN so that the answer is read, a short
 * wait (closing on unread data resets the connection and the caller loses the answer), then close.
 */
export const closeWhenBodyUnread: express.RequestHandler = (req, res, next) => {
  res.once("finish", () => {
    if (req.complete) return;
    const socket = req.socket;
    const start = socket.bytesRead;
    const t0 = Date.now();
    req.resume();
    const poll = setInterval(() => {
      if (req.complete || socket.destroyed) {
        clearInterval(poll);
        return;
      }
      if (socket.bytesRead - start <= UNREAD_BODY_ALLOWANCE && Date.now() - t0 < UNREAD_BODY_WAIT_MS) return;
      clearInterval(poll);
      socket.end();
      setTimeout(() => socket.destroy(), CLOSE_WAIT_MS).unref();
    }, 5);
    poll.unref();
  });
  next();
};

/** What Node answers a request it cannot parse, written with explicit CRLFs. */
export function clientErrorAnswer(err: NodeJS.ErrnoException): string {
  const status = err.code === "HPE_HEADER_OVERFLOW" ? "431 Request Header Fields Too Large" : "400 Bad Request";
  return "HTTP/1.1 " + status + "\r\nConnection: close\r\n\r\n";
}

/**
 * The server the process runs: reads are bounded like Go's, and a check every second makes the header timeout 10 s, not
 * 10 to 40. Like Go it closes a connection that is too slow without a word (Node would answer 408), and it never sends
 * `100 Continue` by itself: http/body.ts sends it when a handler starts reading the body, so a caller who is refused
 * (401) does not upload.
 */
export function createHttpServer(app: express.Express): http.Server {
  const server = http.createServer({ connectionsCheckingInterval: 1000, headersTimeout: 10_000, requestTimeout: 30_000, keepAliveTimeout: 120_000 }, app);
  // Every header of a request is read, whatever their number (the size cap stays): one of them decides where a read waits.
  server.maxHeadersCount = 0;
  server.on("checkContinue", (req, res) => { app(req as never, res as never); });
  server.on("clientError", (err: NodeJS.ErrnoException, socket) => {
    // Node's default: a socket that cannot be written to is closed.
    if (!socket.writable || socket.destroyed) {
      socket.destroy();
      return;
    }
    // net/http closes on a slow client; for the rest, what Node answers without a listener.
    if (err.code === "ERR_HTTP_REQUEST_TIMEOUT") socket.destroy();
    else socket.end(clientErrorAnswer(err));
  });
  return server;
}

export interface AppDeps {
  readonly corsAllowedOrigin: string;
  readonly auth: ExpressAuth;
  /** The only way out of the service: st-gateway. */
  readonly gateway: GatewayClient;
  /** The history: what the writes record and the public reads serve. */
  readonly history: HistoryStore;
  /** The stored copy of the game (meta#297). */
  readonly copy: Copy;
  /** What the money ledger says was earned (meta#475). */
  readonly earnings: Earnings;
  /** Our rank among all agents (meta#525). */
  readonly rank: Rank;
  /** Whether MongoDB answered the last thing the ledger asked of it; health says when it did not. Yes if not given. */
  readonly storeReachable?: () => boolean;
  /** Bookings the ledger has given up since the start; health tells it. None if not given. */
  readonly lostBookings?: () => number;
  /** History rows given up since the start; health tells it. None if not given. */
  readonly lostHistoryRows?: () => number;
  /** Where the autopilot gate gets its verdict (handControl.ts); automation-service on its default address if not given. */
  readonly verdictSource?: VerdictSource;
  /** Where a failed best-effort write is logged; the console's error stream if not given. */
  readonly errorLog?: (line: string) => void;
  /** Replaces the policy table (tests). */
  readonly policy?: Policy;
  /** Replaces tsoa's RegisterRoutes (tests); receives the declaring registrar and the secured app itself (for the routes tsoa cannot register, e.g. Swagger UI). */
  readonly registerRoutes?: (registrar: Registrar, app: express.Express) => void;
  /** One line per request: method and path (`logPath`); off unless given. */
  readonly log?: (line: string) => void;
}

/** The most of a path that the request log holds. */
export const MAX_LOGGED_PATH = 200;
/** What the request log holds of a request target: the path, without the query string, at most `MAX_LOGGED_PATH` characters. */
export const logPath = (url: string): string => (url.split("?", 1)[0] ?? "").slice(0, MAX_LOGGED_PATH);

/**
 * Builds the app. Order is load-bearing:
 *
 *  1. goJson: Go's JSON content type, also for clerk-client's rejections.
 *  2. muxCompat: 400 / 301 / decoded routing, before anything else can answer.
 *  3. CORS: constants on every response a matched route produces; a preflight
 *     is answered here, before the credential check, on every path.
 *  4. the routes, each behind its declaration (auth.ts). The app is secured():
 *     an undeclared route refuses startup, for any method.
 *  5. notFound(): 404 / 405 exactly as the Go router answers them.
 *  6. the error handler.
 *
 * No body parser is mounted and Express' query parser is off: request bodies and
 * query strings are read by the handlers that need them, with the Go decoder's
 * and net/url's semantics (http/body.ts, http/query.ts).
 */
export function createApp(deps: AppDeps) {
  const app = secured(express());
  app.locals[GATEWAY_LOCAL] = deps.gateway;
  app.locals[HISTORY_LOCAL] = deps.history;
  app.locals[HISTORY_READS_LOCAL] = new ReadQueue("history");
  app.locals[COPY_READS_LOCAL] = new ReadQueue("copy", MAX_WAITING_COPY_READS);
  app.locals[COPY_LOCAL] = deps.copy;
  app.locals[EARNINGS_LOCAL] = deps.earnings;
  app.locals[SERVICE_EARNINGS_LOCAL] = deps.earnings.apart();
  app.locals[RANK_LOCAL] = deps.rank;
  app.locals[STORE_LOCAL] = deps.storeReachable ?? (() => true);
  app.locals[LOST_BOOKINGS_LOCAL] = deps.lostBookings ?? (() => 0);
  app.locals[LOST_HISTORY_ROWS_LOCAL] = deps.lostHistoryRows ?? (() => 0);
  app.locals[RANK_READS_LOCAL] = new ReadQueue("rank");
  app.locals[HAND_CONTROL_LOCAL] = deps.verdictSource ?? createFetchVerdict(DEFAULT_AUTOMATION_URL);
  app.locals[ERROR_LOG_LOCAL] = deps.errorLog ?? ((line: string) => { console.error(line); });
  app.disable("x-powered-by");
  app.set("etag", false);
  // mux is case sensitive and tolerates no trailing slash.
  app.set("case sensitive routing", true);
  app.set("strict routing", true);
  // The query string is read by the handlers with Go's rules (http/query.ts); Express' own parser (qs) reads it
  // differently, and tsoa would validate what it produced before the handler could.
  app.set("query parser", false);

  if (deps.log !== undefined) {
    const log = deps.log;
    app.use(passthrough((req: Request, _res: Response, next: () => void) => {
      log(`${req.method} request: to ${logPath(req.url)}`);
      next();
    }, "logs the request line; never answers"));
  }
  // A response that is out while the request body is not all in closes the connection, as Go's server does after a
  // handler that did not read it (a 401 on a write route, a body over the cap): Node would read and discard the rest,
  // which an endless body turns into minutes of traffic.
  app.use(passthrough(closeWhenBodyUnread, "closes the connection after an answer that left the request body unread; never answers"));
  app.use(passthrough(goJson, "installs Go's JSON writer on the response; never answers"));
  app.use(passthrough(muxCompat, "mirrors gorilla/mux path cleaning and net/http's URL refusals; serves no resource"));
  app.use(passthrough(corsHeaders(deps.corsAllowedOrigin), "answers CORS preflights; never serves a resource"));

  const register =
    deps.registerRoutes ??
    ((r: Registrar, a: express.Express) => {
      RegisterRoutes(r as never);
      mountSwagger(a, deps.auth);
    });
  register(declaring(app as unknown as Registrar, deps.auth, deps.policy ?? routePolicy), app);

  app.use(notFound(terminalAnswer));

  const onError: ErrorRequestHandler = (err: unknown, _req, res, next) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    // The caller left; nobody is there to answer, and the gateway did nothing wrong.
    if (err instanceof CallerGone) return;
    if (err instanceof HandControlRefusal) {
      // JSON, not the usual text body: command-interface's errorMessage shows only a JSON message.
      res.status(err.status).json({ error: { code: err.code, message: err.message } });
      return;
    }
    if (err instanceof TextAnswer) {
      for (const [name, value] of Object.entries(err.headers)) res.setHeader(name, value);
      sendText(res, err.status, err.message);
      return;
    }
    if (err instanceof UpstreamError || err instanceof UnreadableAnswer) {
      writeUpstreamError(res, err);
      return;
    }
    console.error(err);
    sendText(res, 500, "Internal Server Error");
  };
  app.use(onError);
  return app;
}

/** Startup. Every refusal exits 1 before a port is bound, like log.Fatal in Go. */
export async function main(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  let config: Config;
  try {
    // Introspection first, before the database wait: it is instant, and a missing AUTH_INTROSPECTION_*
    // must crash the container within the bootstrap script's liveness window rather than after a slow MySQL ping loop.
    config = loadConfig(env);
  } catch (err) {
    console.error(err instanceof ConfigError ? err.message : err);
    process.exit(1);
  }

  // Open the pool, wait for MySQL (15 pings, 2 s apart), migrate. All of it before any port is bound.
  let sql: Awaited<ReturnType<typeof setUpDatabase>>;
  try {
    sql = await setUpDatabase(config.mysql);
  } catch (err) {
    // One line, like log.Fatal: the pool's error says what it could not reach or run.
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  }

  // Never waited for: the service serves everything else while MongoDB is unset or unreachable (meta#573).
  const log = (line: string) => { console.log(line); };
  const mongo = openMongo(config.mongo, log);
  const history = new MongoHistoryStore(mongo, sql, log);
  const books = new LedgerDatabase(mongo, sql, log);

  let app: ReturnType<typeof createApp>;
  let rank: Rank;
  let copy: Copy;
  let ledger: Ledger;
  try {
    const gateway = new GatewayClient(config.gatewayProxyUrl);
    const ledgerStore = new MongoLedgerStore(books);
    const universe = createUniverseSource(statusUrlFrom(config.introspection.url), STATUS_TIMEOUT_MS, (dates) => rank.observe(dates));
    ledger = new Ledger(ledgerStore, (line) => { console.error(line); });
    copy = new Copy({ store: new MongoCopyStore(books), ledger, universe, gateway });
    rank = new Rank({ store: new MongoRankStore(books), gateway, ourSymbol: async () => (await copy.read.owner())?.symbol ?? null });
    app = createApp({
      corsAllowedOrigin: config.corsAllowedOrigin,
      auth: createExpressAuth(config.introspection),
      gateway,
      copy,
      rank,
      earnings: new Earnings({ store: ledgerStore, agent: () => copy.read.owner() }),
      verdictSource: createFetchVerdict(config.automationServiceUrl),
      history,
      storeReachable: () => books.reachable(),
      lostBookings: () => ledger.dropped,
      lostHistoryRows: () => history.dropped,
      log: (line) => { console.log(line); },
    });
  } catch (err) {
    console.error(err);
    process.exit(1);
  }

  // Reading is bounded like the Go server's; writing deliberately is not. connectionsCheckingInterval (default 30 s)
  // is how often Node looks for requests past headersTimeout, so it is what makes 10 s mean 10 s.
  const server = createHttpServer(app);
  rank.start();
  const stopUniverseWatch = copy.watchUniverse();
  copy.start();
  history.start();
  books.start();
  server.listen(config.port, () => { console.log(`agent-service listening on :${String(config.port)}`);
    console.log(`hand-control gate asks ${config.automationServiceUrl}`);
  });
  server.on("error", (err) => {
    console.error(err);
    process.exit(1);
  });

  const shutdown = (signal: string) => {
    console.log(`received ${signal}, shutting down`);
    rank.stop();
    stopUniverseWatch();
    copy.stop();
    server.close(() => {
      // The ledger first: the history closes the client both use.
      ledger.stop();
      void books.stop().then(() => Promise.allSettled([history.stop(), sql.close()])).then(() => process.exit(0));
    });
    server.closeIdleConnections();
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => { shutdown(signal); });
}

if (require.main === module) {
  main().catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
}
