/**
 * @file The only outbound HTTP of the service: the former Go service's src/spacetraders/client.go (deleted in agent-service#38; `git show 65bb4b2:src/spacetraders/client.go`).
 *
 * Every call goes to `ST_GATEWAY_URL + /proxy + <the SpaceTraders path>` and
 * carries one header of the caller's: Authorization, verbatim, so st-gateway
 * can derive the queue priority from the session (decision 2). No SpaceTraders
 * credential exists here (decision 5).
 *
 * What Go's `http.Client` does, reproduced because the contract pins it:
 *
 *  - redirects (301, 302, 303, 307, 308 with a Location) are followed, at most
 *    ten requests in all, then "st-gateway did not answer"; 301-303 turn a POST
 *    into a GET without a body, 307/308 keep both; Authorization travels only to
 *    the same host or a subdomain of it, and once a hop has left that domain it
 *    stays off for good (Go 1.24, CVE-2024-45336), and it goes only where both Go's
 *    reading of the Location and the URL actually fetched agree it may; a redirect
 *    without a Location is the answer itself; fetch's own `redirect: "follow"` would stop at twenty
 *    and strip Authorization on any change of origin. The Location is read as
 *    Go's url.Parse reads it (location.ts);
 *  - one 30 s deadline covers every hop and the reading of the body, and a
 *    caller that hangs up cancels the call (Go's request context);
 *  - a status of 400 or more is the gateway's verdict (errors.ts), anything
 *    else is read whole and decoded (decode.ts).
 *
 * Failures are thrown: an UpstreamError (504: no answer; the gateway's own
 * status), an UnreadableAnswer (502), or CallerGone. The app's error handler
 * relays the first two.
 */

import { decode, DecodeError, type Decoded, type Schema } from "./decode";
import { gatewayDidNotAnswer, REQUEST_TIMEOUT_MS, UnreadableAnswer, UpstreamError, upstreamErrorFrom } from "./errors";
import { asciiHostname, fromHeaderValue, hostnameOf, isDomainOrSubdomain, resolveReference } from "./location";
import {
  acceptContractResponse,
  fulfillContractResponse,
  getMyAgentResponse,
  contractsPageSchema,
  getMyContractResponse,
  getMyContractsResponse,
  getMyShipResponse,
  getMyShipsResponse,
  marketTransactionResponse,
  purchaseShipResponse,
  shipsPageSchema,
  type Agent,
  type Contract,
  type ContractAndAgent,
  type MarketTransactionResult,
  type PurchaseShipResult,
  type Ship,
} from "./schema";
import { pathEscape } from "../http/muxCompat";
import { stringifyJson } from "./json";

/** Go's http.Client stops after ten requests. */
export const MAX_REQUESTS = 10;
/** The most contracts one `GET /my/contracts` page may hold: the SpaceTraders spec's maximum `limit`. */
const CONTRACTS_PAGE_SIZE = 20;
/** The most pages `getMyContracts` reads after the bare one (1000 contracts): an upstream that ignores `page` or over-reports its total cannot spend the rate budget without end. */
const MAX_CONTRACT_PAGES = 50;
const FOLLOWED = new Set([301, 302, 303, 307, 308]);

export type ShipsPage = Decoded<typeof shipsPageSchema>;
export type ContractsPage = Decoded<typeof contractsPageSchema>;

/** Who is asking: their Authorization header, and a signal that fires when they hang up (Go's request context). */
export interface Caller {
  readonly authorization: string;
  readonly signal?: AbortSignal;
}

/** The caller hung up while the gateway was being asked: nobody is left to answer, and it is not the gateway's fault. */
export class CallerGone extends Error {
  constructor() {
    super("the caller hung up");
    this.name = "CallerGone";
  }
}

export class GatewayClient {
  private readonly base: string;
  private readonly fetchImpl: typeof fetch;

  /** `proxyUrl` is ST_GATEWAY_URL with its trailing slashes trimmed and "/proxy" appended (config.ts). */
  constructor(proxyUrl: string, fetchImpl: typeof fetch = fetch) {
    this.base = proxyUrl;
    this.fetchImpl = fetchImpl;
  }

  async getMyAgent(caller: Caller): Promise<Agent> {
    return (await this.request("GET", "/my/agent", caller, getMyAgentResponse)).data;
  }

  async getMyShips(caller: Caller): Promise<Ship[] | null> {
    return (await this.request("GET", "/my/ships", caller, getMyShipsResponse)).data;
  }

  /** `symbol` is the path segment as the router decoded it: bytes, not necessarily UTF-8. */
  async getMyShip(caller: Caller, symbol: Uint8Array): Promise<Ship> {
    return (await this.request("GET", `/my/ships/${pathEscape(symbol)}`, caller, getMyShipResponse)).data;
  }

  /**
   * Every contract of the agent: SpaceTraders pages this route (default 10 per page), so a bare read holds only the first ten.
   * The bare read stays the first request; only when its `meta.total` says there is more, the pages are read again at the
   * largest size until as many contracts are collected as the latest page's total, or a page comes back empty. A failing
   * page is the answer, as a single read would be (no partial list). Still short of the total after MAX_CONTRACT_PAGES pages
   * is a 502, never a partial list. A later page with no data, or with no `meta` (total 0), ends the list as it stands.
   * shortcut: contracts offered between two page reads may shift one contract across a boundary, shown twice or not at all;
   * not deduplicated, because contracts with no id are separate items. Upgrade when a consumer needs each contract exactly
   * once or a duplicate is reported: then dedupe by id, keeping the empty id out of it.
   */
  async getMyContracts(caller: Caller): Promise<Contract[] | null> {
    const first = await this.request("GET", "/my/contracts", caller, getMyContractsResponse);
    if (first.data === null || first.meta.total <= BigInt(first.data.length)) return first.data;
    const all: Contract[] = [];
    let total = first.meta.total;
    for (let page = 1; BigInt(all.length) < total; page++) {
      if (page > MAX_CONTRACT_PAGES) throw new UnreadableAnswer(`contracts still short of ${String(total)} after ${String(MAX_CONTRACT_PAGES)} pages`);
      const next = await this.request("GET", `/my/contracts?page=${String(page)}&limit=${String(CONTRACTS_PAGE_SIZE)}`, caller, getMyContractsResponse);
      if (next.data === null || next.data.length === 0) break;
      all.push(...next.data);
      total = next.meta.total;
    }
    return all;
  }

  /**
   * One page of ships, for the reconcile's walk (copy/reconcile.ts) and nothing else: no page cap lives here, the walk
   * ends itself (dedupe by id, a page with nothing new, the total).
   */
  async getMyShipsPage(caller: Caller, page: number, limit: number): Promise<ShipsPage> {
    return (await this.request("GET", `/my/ships?page=${String(page)}&limit=${String(limit)}`, caller, shipsPageSchema));
  }

  /** One page of contracts, like `getMyShipsPage`. */
  async getMyContractsPage(caller: Caller, page: number, limit: number): Promise<ContractsPage> {
    return (await this.request("GET", `/my/contracts?page=${String(page)}&limit=${String(limit)}`, caller, contractsPageSchema));
  }

  async getMyContract(caller: Caller, id: Uint8Array): Promise<Contract> {
    return (await this.request("GET", `/my/contracts/${pathEscape(id)}`, caller, getMyContractResponse)).data;
  }

  /** accept-contract: no body. `id` is the path segment as the router decoded it. */
  async acceptContract(caller: Caller, id: Uint8Array): Promise<ContractAndAgent> {
    return (await this.request("POST", `/my/contracts/${pathEscape(id)}/accept`, caller, acceptContractResponse)).data;
  }

  /** fulfill-contract: no body. */
  async fulfillContract(caller: Caller, id: Uint8Array): Promise<ContractAndAgent> {
    return (await this.request("POST", `/my/contracts/${pathEscape(id)}/fulfill`, caller, fulfillContractResponse)).data;
  }

  /** purchase-ship: the body carries the two known members and nothing else of the caller's. */
  async purchaseShip(caller: Caller, shipType: string, waypointSymbol: string): Promise<PurchaseShipResult> {
    const body = stringifyJson({ shipType, waypointSymbol });
    return (await this.request("POST", "/my/ships", caller, purchaseShipResponse, body)).data;
  }

  /** purchase-cargo. `units` is an int64, written exactly. */
  async purchaseCargo(caller: Caller, shipSymbol: Uint8Array, tradeSymbol: string, units: bigint): Promise<MarketTransactionResult> {
    return await this.tradeCargo(caller, shipSymbol, "purchase", tradeSymbol, units);
  }

  /** sell-cargo. */
  async sellCargo(caller: Caller, shipSymbol: Uint8Array, tradeSymbol: string, units: bigint): Promise<MarketTransactionResult> {
    return await this.tradeCargo(caller, shipSymbol, "sell", tradeSymbol, units);
  }

  /** purchase-cargo and sell-cargo: same body and answer, a different last path segment. */
  private async tradeCargo(caller: Caller, shipSymbol: Uint8Array, action: "purchase" | "sell", tradeSymbol: string, units: bigint): Promise<MarketTransactionResult> {
    const body = stringifyJson({ symbol: tradeSymbol, units });
    return (await this.request("POST", `/my/ships/${pathEscape(shipSymbol)}/${action}`, caller, marketTransactionResponse, body)).data;
  }

  /** One call through st-gateway, its 2xx body decoded into `schema`. */
  private async request<S extends Schema>(method: string, endpoint: string, caller: Caller, schema: S, body?: string): Promise<Decoded<S>> {
    const answer = await this.send(method, endpoint, caller.authorization, body, caller.signal);
    try {
      return decode(schema, answer);
    } catch (err) {
      if (err instanceof DecodeError) throw new UnreadableAnswer(err.message);
      throw err;
    }
  }

  /** The body of the final non-error answer, after redirects. */
  private async send(method: string, endpoint: string, authorization: string, body?: string, callerGone?: AbortSignal): Promise<Uint8Array> {
    // One deadline for every hop and the body; cleared when the call is over, not left to fire later.
    const deadline = new AbortController();
    const timer = setTimeout(() => { deadline.abort(); }, REQUEST_TIMEOUT_MS);
    const onGone = (): void => { deadline.abort(); };
    callerGone?.addEventListener("abort", onGone, { once: true });
    if (callerGone?.aborted === true) deadline.abort();
    try {
      return await this.follow(method, endpoint, authorization, body, deadline.signal, callerGone);
    } finally {
      clearTimeout(timer);
      callerGone?.removeEventListener("abort", onGone);
    }
  }

  private async follow(method: string, endpoint: string, authorization: string, body: string | undefined, signal: AbortSignal, callerGone?: AbortSignal): Promise<Uint8Array> {
    // Not hearing back is the gateway's fault, unless the caller left first.
    const noAnswer = (cause: unknown): Error => (callerGone?.aborted === true ? new CallerGone() : gatewayDidNotAnswer(method, endpoint, cause));

    const first = resolveReference(null, this.base + endpoint);
    if (first === null) {
      // A gateway address that is no URL: Go's NewRequest fails, and the caller gets a 502.
      throw new UpstreamError(502, "st-gateway address is not a usable URL", `${method} ${endpoint}`);
    }
    const firstName = asciiHostname(hostnameOf(first.host));
    // A single-label name ("st-gateway") or an IP literal has no subdomains worth the name: a DNS search domain
    // would make "x.st-gateway" something else. Stricter than Go: only the exact host gets Authorization.
    const exactOnly = !firstName.includes(".") || /^[\d.]+$/.test(firstName) || firstName.includes(":");
    const sameDomain = (name: string, parent: string): boolean => (exactOnly ? name === parent : isDomainOrSubdomain(name, parent));
    let target = first;
    let verb = method;
    let payload = body;
    // Go sets Content-Type once, on the request that has a body, and copies every header to the requests a redirect
    // makes: so a GET that follows a 301/302/303 of a POST still carries it, although the body is gone.
    const contentType = body !== undefined;
    // Once a hop has left the original host's domain Authorization stays off, also if a later hop comes back (Go 1.24).
    let stripped = false;
    let res: globalThis.Response;
    for (let requests = 1; ; requests++) {
      const headers: Record<string, string> = {};
      // Go sends the header when the caller's is non-empty, and only then.
      if (authorization !== "" && !stripped) headers.Authorization = authorization;
      if (contentType) headers["Content-Type"] = "application/json";
      try {
        res = await this.fetchImpl(target.url, { method: verb, headers, ...(payload !== undefined ? { body: payload } : {}), redirect: "manual", signal });
      } catch (err) {
        throw noAnswer(err);
      }
      // fetch joins repeated Location headers with ", "; Go reads the first.
      const location = (res.headers.get("Location") ?? "").split(", ", 1)[0] ?? "";
      if (!FOLLOWED.has(res.status) || location === "") break;
      await res.body?.cancel().catch(() => undefined);
      const next = resolveReference(target, fromHeaderValue(location));
      if (next === null) throw noAnswer(new Error("failed to parse Location header"));
      if (requests >= MAX_REQUESTS) throw noAnswer(new Error(`stopped after ${String(MAX_REQUESTS)} redirects`));
      // Authorization stays only where BOTH views agree it may go: Go's (the host as written, compared byte for byte)
      // and the one of the URL that is actually fetched.
      const goSame = next.host === first.host || sameDomain(asciiHostname(hostnameOf(next.host)), firstName);
      const fetchedSame = sameDomain(next.url.hostname, first.url.hostname);
      // Also stricter than Go: a hop from https to http is a downgrade, whichever host it names.
      const downgrade = target.url.protocol === "https:" && next.url.protocol === "http:";
      if (!goSame || !fetchedSame || downgrade) stripped = true;
      target = next;
      if (res.status <= 303 && verb !== "GET" && verb !== "HEAD") verb = "GET";
      if (res.status <= 303) payload = undefined;
    }

    if (res.status >= 400) throw await upstreamErrorFrom(res, method, endpoint);
    try {
      return new Uint8Array(await res.arrayBuffer());
    } catch (err) {
      // The body died mid-read: the answer never arrived.
      throw noAnswer(err);
    }
  }
}
