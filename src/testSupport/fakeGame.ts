/**
 * @file A game behind a fake st-gateway, for the copy's tests: it serves `GET /proxy/my/agent`, `/my/ships` and `/my/contracts` from
 * lists a test changes, pages them like SpaceTraders, and records every request it gets (method and target), so a test can count
 * exactly what reached "the game". Anything else is answered 599 and recorded too. Tests import this; nothing else does.
 */

import http from "node:http";
import type { AddressInfo } from "node:net";

export type Json = Record<string, unknown>;

/** 2026-12-13T12:00:00Z: the fake clocks of the copy's tests start here. */
export const T0 = Date.parse("2026-12-13T12:00:00Z");
export const iso = (ms: number): string => new Date(ms).toISOString();

const waypoint = (symbol: string): Json => ({ symbol, type: "PLANET", systemSymbol: symbol.split("-").slice(0, 2).join("-"), x: 1, y: 2 });

export interface ShipOptions {
  at?: string;
  status?: string;
  flightMode?: string;
  /** The route's destination and arrival, for a ship under way. */
  to?: string;
  arrival?: string;
  units?: number;
  inventory?: { symbol: string; name: string; description: string; units: number }[];
  fuel?: number;
  morale?: number;
  condition?: number;
  /** A running cooldown: its expiration. */
  cooldownUntil?: string;
  cooldownRemaining?: number;
  mounts?: string[];
  modules?: string[];
}

/** A ship as SpaceTraders shows it, members in the order of gateway/schema.ts. */
export function ship(symbol: string, o: ShipOptions = {}): Json {
  const at = o.at ?? "X1-A-1";
  const to = o.to ?? at;
  return {
    symbol,
    registration: { name: symbol, factionSymbol: "COSMIC", role: "COMMAND" },
    nav: {
      systemSymbol: "X1-A",
      waypointSymbol: at,
      route: { destination: waypoint(to), origin: waypoint(at), departureTime: "2026-12-13T11:00:00Z", arrival: o.arrival ?? "2026-12-13T11:00:00Z" },
      status: o.status ?? "DOCKED",
      flightMode: o.flightMode ?? "CRUISE",
    },
    crew: { current: 5, required: 5, capacity: 10, rotation: "STRICT", morale: o.morale ?? 100, wages: 0 },
    frame: { symbol: "FRAME_FRIGATE", name: "Frigate", description: "d", condition: o.condition ?? 1, integrity: o.condition ?? 1, moduleSlots: 8, mountingPoints: 5, fuelCapacity: 100, requirements: { power: 1, crew: 1, slots: 0 } },
    reactor: { symbol: "REACTOR_FISSION_I", name: "Fission", description: "d", condition: 1, integrity: 1, powerOutput: 31, requirements: { power: 0, crew: 8, slots: 0 } },
    engine: { symbol: "ENGINE_ION_DRIVE_II", name: "Ion", description: "d", condition: 1, integrity: 1, speed: 30, requirements: { power: 6, crew: 8, slots: 0 } },
    cooldown:
      o.cooldownUntil === undefined
        ? { shipSymbol: symbol, totalSeconds: 0, remainingSeconds: 0 }
        : { shipSymbol: symbol, totalSeconds: 80, remainingSeconds: o.cooldownRemaining ?? 80, expiration: o.cooldownUntil },
    modules: (o.modules ?? []).map((s) => ({ symbol: s, capacity: 0, range: 0, name: s, description: "d", requirements: { power: 1, crew: 0, slots: 1 } })),
    mounts: (o.mounts ?? []).map((s) => ({ symbol: s, name: s, description: "d", strength: 10, deposits: [], requirements: { power: 1, crew: 0, slots: 1 } })),
    cargo: { capacity: 40, units: o.units ?? (o.inventory ?? []).reduce((n, l) => n + l.units, 0), inventory: o.inventory ?? [] },
    fuel: { current: o.fuel ?? 100, capacity: 100, consumed: { amount: 0, timestamp: "2026-12-13T11:00:00Z" } },
  };
}

export const line = (symbol: string, units: number): { symbol: string; name: string; description: string; units: number } => ({ symbol, name: `${symbol} name`, description: `${symbol} description`, units });

export interface ContractOptions {
  accepted?: boolean;
  fulfilled?: boolean;
  fulfilledUnits?: number;
  deadlineToAccept?: string;
}

export function contract(id: string, o: ContractOptions = {}): Json {
  return {
    id,
    factionSymbol: "COSMIC",
    type: "PROCUREMENT",
    terms: {
      deadline: "2027-01-13T12:00:00Z",
      payment: { onAccepted: 100, onFulfilled: 1000 },
      deliver: [{ tradeSymbol: "IRON_ORE", destinationSymbol: "X1-A-1", unitsRequired: 50, unitsFulfilled: o.fulfilledUnits ?? 0 }],
    },
    accepted: o.accepted ?? false,
    fulfilled: o.fulfilled ?? false,
    expiration: "2027-01-13T12:00:00Z",
    deadlineToAccept: o.deadlineToAccept ?? "2027-01-13T12:00:00Z",
  };
}

export const agent = (symbol = "MINE", credits = 1000): Json => ({ accountId: "acc", symbol, headquarters: "X1-A-1", credits, startingFaction: "COSMIC", shipCount: 1 });

export class FakeGame {
  agent: Json = agent();
  ships: Json[] = [];
  contracts: Json[] = [];
  /** The public list of agents. */
  agents: Json[] = [];
  /** Calls waiting in st-gateway's queues, as `/metrics` says. */
  queued = { interactive: 0, background: 0 };
  /** Called with the (1-based) page number after an agents page has been answered. */
  afterAgentsPage: ((page: number) => void) | null = null;
  /** `METHOD target`, every request in the order it came. */
  readonly requests: string[] = [];
  /** The headers of each request, in the same order. */
  readonly headers: http.IncomingHttpHeaders[] = [];
  /** Answers every page as page 1, as an upstream that ignores `page` would. */
  ignorePage = false;
  /** Called with the (1-based) page number after a ships page has been answered. */
  afterShipsPage: ((page: number) => void) | null = null;
  /** A request whose target starts with this waits for `release()` before it is answered. */
  holdTarget: string | null = null;
  /** Targets that start with this are answered 500. */
  failTarget: string | null = null;
  /** `METHOD target` to the answer's body: how an action is answered. */
  readonly script: Record<string, string> = {};
  private held: (() => void)[] = [];
  private waiting: (() => void)[] = [];
  private server: http.Server | null = null;

  /** The requests whose target starts with `prefix`. */
  count(prefix: string): number {
    return this.requests.filter((r) => r.includes(` ${prefix}`)).length;
  }

  /** Resolves once a request is being held. */
  held_(): Promise<void> {
    return this.held.length > 0 ? Promise.resolve() : new Promise((resolve) => this.waiting.push(resolve));
  }

  release(): void {
    this.holdTarget = null;
    for (const r of this.held.splice(0)) r();
  }

  async listen(): Promise<string> {
    const server = http.createServer((req, res) => {
      const target = req.url ?? "";
      this.requests.push(`${req.method ?? ""} ${target}`);
      this.headers.push(req.headers);
      req.resume();
      const answer = (): void => {
        const url = new URL(target, "http://x");
        const list = url.pathname === "/proxy/my/ships" ? this.ships : url.pathname === "/proxy/my/contracts" ? this.contracts : url.pathname === "/proxy/agents" ? this.agents : null;
        const scripted = this.script[`${req.method ?? ""} ${target}`];
        if (scripted !== undefined) {
          res.end(scripted);
        } else if (this.failTarget !== null && target.startsWith(this.failTarget)) {
          res.statusCode = 500;
          res.end('{"error":{"message":"the game is down"}}');
        } else if (req.method === "GET" && url.pathname === "/metrics") {
          res.end(JSON.stringify({ queues: { interactive: { depth: this.queued.interactive }, background: { depth: this.queued.background } } }));
        } else if (req.method === "GET" && url.pathname === "/proxy/my/agent") {
          res.end(JSON.stringify({ data: this.agent }));
        } else if (req.method === "GET" && list !== null) {
          const limit = Number(url.searchParams.get("limit") ?? 10);
          const page = this.ignorePage ? 1 : Number(url.searchParams.get("page") ?? 1);
          res.end(JSON.stringify({ data: list.slice((page - 1) * limit, page * limit), meta: { total: list.length, page, limit } }));
          if (list === this.ships) this.afterShipsPage?.(page);
          if (list === this.agents) this.afterAgentsPage?.(page);
        } else {
          res.statusCode = 599;
          res.end("nothing scripted");
        }
      };
      if (this.holdTarget !== null && target.startsWith(this.holdTarget)) {
        this.held.push(answer);
        for (const w of this.waiting.splice(0)) w();
      } else answer();
    });
    this.server = server;
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  }

  async close(): Promise<void> {
    this.release();
    this.server?.closeAllConnections();
    await new Promise((resolve) => this.server?.close(resolve));
  }
}
