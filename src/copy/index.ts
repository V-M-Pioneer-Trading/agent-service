/**
 * @file The stored copy of the agent, ships and contracts (meta#297): three entry points and the status.
 *
 *  - `read`: what every reader gets. No call to the game, ever (read.ts).
 *  - `apply`: keeps the copy current from the answers of our own actions (apply.ts). Never fails the caller.
 *  - `reconcile`: compares with the game and takes the game's value (reconcile.ts). Single flight: a call while one runs joins it.
 *
 * Owner: this service (agent-service), see the plan on meta#297. It never starts a reconcile by itself: automation-service's
 * check loop and the operator's button call `POST /copy/reconcile`.
 */

import type { Caller, GatewayClient } from "../gateway/client";
import { instantOfDate, toRfc3339 } from "../db/time";
import type { UniverseSource } from "../authStatus";
import type { Ledger } from "../ledger";
import { Applier, type ApplyInput } from "./apply";
import { Mutex } from "./mutex";
import { CopyReader } from "./read";
import { reconcile } from "./reconcile";
import type { CopyStore, Difference } from "./store";

/** The most differences one read of `/copy/differences` holds. */
export const DIFFERENCES_PAGE = 100;

export interface CopyDeps {
  readonly store: CopyStore;
  /** Where the credits an applied action moved are recorded. */
  readonly ledger: Ledger;
  readonly gateway: GatewayClient;
  /** The universe's reset date, asked once by each reconcile; unknown if not given. */
  readonly universe?: UniverseSource;
  readonly clock?: () => number;
  readonly log?: (line: string) => void;
}

export interface CopyStatus {
  readonly lastReconciledAt: string | null;
  readonly reconciling: boolean;
  /** When this process started, RFC 3339 UTC: a copy last reconciled before it is a copy no start has checked. */
  readonly startedAt: string;
  readonly latestDifferenceId: bigint;
}

const rfc3339 = (ms: number): string => toRfc3339(instantOfDate(new Date(ms)));

export class Copy {
  readonly read: CopyReader;
  private readonly store: CopyStore;
  private readonly gateway: GatewayClient;
  private readonly clock: () => number;
  private readonly applier: Applier;
  private readonly ledger: Ledger;
  private readonly universe: UniverseSource;
  private readonly mutex = new Mutex();
  private readonly startedAt: number;
  private running: Promise<{ lastReconciledAt: string }> | null = null;

  constructor(deps: CopyDeps) {
    this.store = deps.store;
    this.gateway = deps.gateway;
    this.clock = deps.clock ?? Date.now;
    this.startedAt = this.clock();
    this.ledger = deps.ledger;
    this.universe = deps.universe ?? (() => Promise.resolve(null));
    this.read = new CopyReader(deps.store);
    this.applier = new Applier(deps.store, deps.ledger, this.mutex, this.clock, deps.log ?? ((line) => { console.error(line); }));
  }

  /** Never rejects. */
  apply(input: ApplyInput): Promise<void> {
    return this.applier.apply(input);
  }

  /** Runs one reconcile, or joins the one that runs and gets its result. The caller's hanging up does not stop it: others may have joined. */
  reconcile(caller: Caller): Promise<{ lastReconciledAt: string }> {
    this.running ??= reconcile({ store: this.store, ledger: this.ledger, universe: this.universe, gateway: this.gateway, mutex: this.mutex, clock: this.clock }, { authorization: caller.authorization }).finally(() => {
      this.running = null;
    });
    return this.running;
  }

  async status(): Promise<CopyStatus> {
    const at = await this.store.lastReconciledAt();
    return { lastReconciledAt: at === null ? null : rfc3339(at), reconciling: this.running !== null, startedAt: rfc3339(this.startedAt), latestDifferenceId: await this.store.latestDifferenceId() };
  }

  differences(after: bigint): Promise<Difference[]> {
    return this.store.differences(after, DIFFERENCES_PAGE);
  }

  now(): number {
    return this.clock();
  }
}
