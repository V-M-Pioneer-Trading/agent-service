/**
 * @file Our rank by credits among all agents (meta#525): once an hour at most, a walk over the game's public list of agents.
 *
 * The only game read this service makes by itself. It sends no credential, so st-gateway injects the agent token and queues it
 * as background; it does not begin while any call waits in the gateway's queues. A walk that fails stores nothing and counts
 * for the hour. The read (`read`) is stored data only. The next reset time and the reset date are what the reconcile's status
 * read said (authStatus.ts); this file asks for neither.
 */

import { STAYS } from "../http/readQueue";
import { KEPT_MS, SharedReads } from "../http/sharedReads";
import type { Caller, GatewayClient } from "../gateway/client";
import { rfc3339OfMillis } from "../db/time";
import type { RankedAgent, Ranking, RankStore, UniverseStatus } from "./store";

export const WALK_EVERY_MS = 60 * 60 * 1000;
/** How often the process looks whether a walk is due. */
export const TICK_MS = 5 * 60 * 1000;
/** Not at once: a start is when the gateway and the database are busiest. */
export const FIRST_TICK_MS = 60 * 1000;
/** The most SpaceTraders lists on a page. */
export const AGENTS_PAGE_SIZE = 20;
/** The longest list walked: 1000 agents. */
export const MAX_AGENT_PAGES = 50;
const TOP = 3;

export interface RankDeps {
  readonly store: RankStore;
  readonly gateway: GatewayClient;
  /** Our agent's symbol; null while it is not known. */
  readonly ourSymbol: () => Promise<string | null>;
  readonly clock?: () => number;
  readonly log?: (line: string) => void;
}

export interface AgentRank {
  /** null: not stored yet. */
  readonly ranking: { readonly rank: number; readonly agents: number; readonly top: readonly RankedAgent[]; readonly computedAt: string } | null;
  readonly nextResetAt: string | null;
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const byCreditsThenSymbol = (a: RankedAgent, b: RankedAgent): number => {
  if (a.credits !== b.credits) return a.credits > b.credits ? -1 : 1;
  return a.symbol < b.symbol ? -1 : 1;
};

/** Equal credits share a rank: 1 + the agents with more. */
export function rankingOf(agents: readonly RankedAgent[], ourSymbol: string, computedAt: number): Ranking {
  const ours = agents.find((a) => a.symbol === ourSymbol);
  if (ours === undefined) throw new Error(`${ourSymbol} is not in the list of ${String(agents.length)} agents`);
  return {
    rank: 1 + agents.filter((a) => a.credits > ours.credits).length,
    agents: agents.length,
    top: [...agents].sort(byCreditsThenSymbol).slice(0, TOP),
    computedAt,
  };
}

/**
 * Every agent once. The list moves while it is read: one seen twice counts once; when fewer were collected than the game says
 * there are, or it says fewer than before, someone was missed and the walk fails.
 */
async function walkAgents(gateway: GatewayClient, caller: Caller): Promise<RankedAgent[]> {
  const seen = new Map<string, bigint>();
  let total = 0n;
  for (let page = 1; page <= MAX_AGENT_PAGES; page++) {
    const answer = await gateway.getAgentsPage(caller, page, AGENTS_PAGE_SIZE);
    if (answer.meta.total < total) throw new Error(`the list shrank from ${String(total)} to ${String(answer.meta.total)} during the walk`);
    total = answer.meta.total;
    if (total > BigInt(MAX_AGENT_PAGES * AGENTS_PAGE_SIZE)) throw new Error(`${String(total)} agents are more than a walk reads`);
    const before = seen.size;
    for (const agent of answer.data ?? []) seen.set(agent.symbol, agent.credits);
    if (seen.size === before || BigInt(seen.size) >= total) break;
  }
  if (BigInt(seen.size) < total) throw new Error(`collected ${String(seen.size)} of ${String(total)} agents`);
  return [...seen].map(([symbol, credits]) => ({ symbol, credits }));
}

export class Rank {
  private readonly store: RankStore;
  private readonly gateway: GatewayClient;
  private readonly ourSymbol: () => Promise<string | null>;
  private readonly clock: () => number;
  private readonly log: (line: string) => void;
  private readonly stopped = new AbortController();
  private timer: NodeJS.Timeout | undefined;

  private readonly shared: SharedReads;

  constructor(deps: RankDeps) {
    this.store = deps.store;
    this.gateway = deps.gateway;
    this.ourSymbol = deps.ourSymbol;
    this.clock = deps.clock ?? Date.now;
    this.shared = new SharedReads(this.clock);
    this.log = deps.log ?? ((line) => { console.error(line); });
  }

  /** Walks if one is due and the gateway has room. Never rejects. */
  async tick(): Promise<void> {
    try {
      const ourSymbol = await this.ourSymbol();
      // Before the claim: a walk that does not begin costs nothing of the hour.
      if (ourSymbol === null || !(await this.gateway.queuesEmpty(this.stopped.signal))) return;
      const now = this.clock();
      const generation = await this.store.claim(now, now - WALK_EVERY_MS);
      if (generation === null) return;
      const agents = await walkAgents(this.gateway, { authorization: "", signal: this.stopped.signal });
      await this.store.save(generation, rankingOf(agents, ourSymbol, this.clock()));
    } catch (err) {
      this.log(`rank: not worked out: ${messageOf(err)}`);
    }
  }

  /** What the status read said. Never rejects. */
  async observe(status: UniverseStatus): Promise<void> {
    try {
      await this.store.observe(status);
    } catch (err) {
      this.log(`rank: failed to note the universe's dates: ${messageOf(err)}`);
    }
  }

  read(): Promise<AgentRank> {
    const version = this.store.version?.();
    if (version === undefined) return this.stored();
    return this.shared.get("rank", String(version), KEPT_MS, STAYS, () => this.stored());
  }

  private async stored(): Promise<AgentRank> {
    const { ranking, nextResetAt } = await this.store.read();
    return {
      ranking: ranking === null ? null : { ...ranking, computedAt: rfc3339OfMillis(ranking.computedAt) },
      nextResetAt: nextResetAt === null ? null : rfc3339OfMillis(nextResetAt),
    };
  }

  /** Ticks until `stop`, one at a time. */
  start(): void {
    const next = (ms: number): void => {
      this.timer = setTimeout(() => {
        void this.tick().then(() => {
          if (!this.stopped.signal.aborted) next(TICK_MS);
        });
      }, ms);
      this.timer.unref();
    };
    next(FIRST_TICK_MS);
  }

  stop(): void {
    this.stopped.abort();
    clearTimeout(this.timer);
  }
}
