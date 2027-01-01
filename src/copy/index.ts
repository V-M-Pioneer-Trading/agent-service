/**
 * @file The stored copy of the agent, ships and contracts (meta#297): three entry points and the status.
 *
 *  - `read`: what every reader gets. No call to the game, ever (read.ts).
 *  - `apply`: keeps the copy current from the answers of our own actions (apply.ts). Never fails the caller.
 *  - `reconcile`: compares with the game and takes the game's value (reconcile.ts). Single flight: a call while one runs joins it.
 *
 * Owner: this service (agent-service), see the plan on meta#297. Reconciles are started by automation-service's check loop and
 * the operator's button (`POST /copy/reconcile`). This service starts one by itself after a game reset (meta#415, universe.ts),
 * at its start, and after an action whose write was not stored (behind.ts).
 */

import type { Caller, GatewayClient } from "../gateway/client";
import { UnreadableAnswer, UpstreamError } from "../gateway/errors";
import { rfc3339OfMillis } from "../db/time";
import type { UniverseSource } from "../authStatus";
import type { Ledger } from "../ledger";
import { Applier, type ApplyInput } from "./apply";
import { Behind, EVERYTHING } from "./behind";
import { Mutex } from "./mutex";
import { CopyReader } from "./read";
import { reconcile } from "./reconcile";
import type { CopyStore, Difference } from "./store";
import { enterUniverse, replacementPending } from "./universe";

/** The most differences one read of `/copy/differences` holds. */
export const DIFFERENCES_PAGE = 100;
/** How often auth-service is asked for the universe's reset date, and a replacement that failed is tried again. */
export const UNIVERSE_CHECK_MS = 60_000;
/**
 * The pause between two reconciles asked for unwritten actions: none before the first, then this, doubled each time. It ends
 * when an action's write is stored again, and starts over when none was asked for for `CATCH_UP_LIMIT` times as long.
 */
export const CATCH_UP_MS = 5000;
/** In multiples of the first pause: up to 5 min while the store keeps failing, up to 1 min while the game does not answer. */
export const CATCH_UP_LIMIT = 60;
const CATCH_UP_LIMIT_GAME = 12;

export interface CopyDeps {
  readonly store: CopyStore;
  /** Where the credits an applied action moved are recorded. */
  readonly ledger: Ledger;
  readonly gateway: GatewayClient;
  /** The universe's reset date, asked by each reconcile and by the watch for a reset; unknown if not given. */
  readonly universe?: UniverseSource;
  readonly clock?: () => number;
  readonly log?: (line: string) => void;
  /** `CATCH_UP_MS`; tests shorten it. */
  readonly catchUpMs?: number;
}

export interface CopyStatus {
  readonly lastReconciledAt: string | null;
  readonly reconciling: boolean;
  /** When this process started, RFC 3339 UTC: a copy last reconciled before it is a copy no start has checked. */
  readonly startedAt: string;
  readonly latestDifferenceId: bigint;
}

export class Copy {
  readonly read: CopyReader;
  private readonly store: CopyStore;
  private readonly gateway: GatewayClient;
  private readonly clock: () => number;
  private readonly applier: Applier;
  private readonly ledger: Ledger;
  private readonly universe: UniverseSource;
  private readonly mutex = new Mutex();
  private readonly log: (line: string) => void;
  private readonly startedAt: number;
  private running: Promise<{ lastReconciledAt: string }> | null = null;
  private readonly behind = new Behind();
  private catching = false;
  private readonly catchUpMs: number;
  private pause = 0;
  private askedAt = 0;
  /** For health: why reads are still refused, while a loaded copy is being read again. */
  private why: string | null = null;
  private stopped = false;
  private wake: (() => void) | null = null;

  constructor(deps: CopyDeps) {
    this.store = deps.store;
    this.gateway = deps.gateway;
    this.catchUpMs = deps.catchUpMs ?? CATCH_UP_MS;
    this.clock = deps.clock ?? Date.now;
    this.startedAt = this.clock();
    this.ledger = deps.ledger;
    this.universe = deps.universe ?? (() => Promise.resolve(null));
    this.read = new CopyReader(deps.store, this.behind);
    this.log = deps.log ?? ((line) => { console.error(line); });
    this.applier = new Applier(deps.store, deps.ledger, this.mutex, this.clock, this.log, this.behind, () => void this.catchUp(), () => {
      this.pause = 0;
      this.wake?.();
    });
  }

  /** Resolves when what was in line for the copy by now is done, also what an `apply` no longer waits for. */
  idle(): Promise<void> {
    return this.mutex.run(() => Promise.resolve());
  }

  /** Never rejects. */
  apply(input: ApplyInput): Promise<void> {
    return this.applier.apply(input);
  }

  /** Runs one reconcile, or joins the one that runs and gets its result. The caller's hanging up does not stop it: others may have joined. */
  reconcile(caller: Caller): Promise<{ lastReconciledAt: string }> {
    this.running ??= reconcile({ behind: this.behind, store: this.store, ledger: this.ledger, universe: this.universe, gateway: this.gateway, mutex: this.mutex, clock: this.clock }, { authorization: caller.authorization }).finally(() => {
      this.running = null;
    });
    return this.running;
  }

  /**
   * For the service's start: the last process may have ended with an action not written, so the copy's reads are refused
   * until the game has been read once. That read is started here.
   */
  start(): void {
    this.behind.failed(this.behind.mark(EVERYTHING, this.clock()));
    void this.catchUp();
  }

  /** Why copy reads are refused for longer than a write takes, or null. Fixed sentences: health is public. */
  behindReason(): string | null {
    return this.behind.anyFailed() ? this.why : null;
  }

  /** Ends the reading again; a reconcile under way goes on. */
  stop(): void {
    this.stopped = true;
    this.wake?.();
  }

  /**
   * Reconciles while a read is refused for an unwritten action, with the game's token as `checkUniverse` does, paced by
   * `CATCH_UP_MS`. The store is asked first: while it gives no answer nothing is asked of the game, and it is asked again
   * after the first pause. One at a time; never rejects.
   */
  private async catchUp(): Promise<void> {
    if (this.catching) return;
    this.catching = true;
    try {
      while (!this.stopped && this.behind.anyFailed()) {
        // Real time, as the timer is: `clock` orders answers and walks.
        if (Date.now() - this.askedAt >= CATCH_UP_LIMIT * this.catchUpMs) this.pause = 0;
        const early = this.askedAt + this.pause - Date.now();
        if (early > 0) {
          await this.sleep(early);
          continue;
        }
        let asking = "store";
        try {
          // One that runs began before the action: its end is waited for, and another one started.
          await this.running?.catch(() => undefined);
          await this.store.reachable?.();
          // Nothing to be behind: the first load is automation-service's or the operator's.
          if ((await this.store.agent()) === null) break;
          this.why ??= "the game is being read again";
          asking = "reconcile";
          this.askedAt = Date.now();
          this.pause = Math.min(Math.max(2 * this.pause, this.catchUpMs), CATCH_UP_LIMIT * this.catchUpMs);
          await this.reconcile({ authorization: "" });
        } catch (err) {
          if (err instanceof UpstreamError || err instanceof UnreadableAnswer) {
            this.why = "the game did not answer the reconcile";
            this.pause = Math.min(this.pause, CATCH_UP_LIMIT_GAME * this.catchUpMs);
          } else this.why = asking === "store" ? "the store did not answer" : "the reconcile failed";
          this.log(`copy: behind an action and not read again yet: ${err instanceof Error ? err.message : String(err)}`);
          if (asking === "store") await this.sleep(this.catchUpMs);
        }
      }
    } finally {
      if (!this.behind.anyFailed()) this.why = null;
      this.catching = false;
    }
  }

  /** Ended early by `stop`, and by a write that was stored. */
  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      timer.unref();
      this.wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }

  /**
   * Asks for the universe's reset date and, while a new universe is not stored yet, runs a reconcile with no credential of its
   * own: st-gateway injects the agent token and queues it as background. Never rejects.
   */
  async checkUniverse(): Promise<void> {
    try {
      // A copy that was never loaded has nothing to replace: auth-service is not asked.
      if ((await this.store.agent()) === null && (await this.store.universe()) === null) return;
      const seen = await this.universe();
      const pending = await this.mutex.run(() =>
        this.store.transaction(async (tx) => {
          await enterUniverse(tx, seen);
          return await replacementPending(tx);
        }),
      );
      if (pending) await this.reconcile({ authorization: "" });
    } catch (err) {
      this.log(`copy: the new universe is not stored yet: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Checks at once and then every `UNIVERSE_CHECK_MS`, whether or not the last check has ended; returns the stop. */
  watchUniverse(): () => void {
    void this.checkUniverse();
    const timer = setInterval(() => { void this.checkUniverse(); }, UNIVERSE_CHECK_MS);
    timer.unref();
    return () => { clearInterval(timer); };
  }

  async status(): Promise<CopyStatus> {
    const at = await this.store.lastReconciledAt();
    return { lastReconciledAt: at === null ? null : rfc3339OfMillis(at), reconciling: this.running !== null, startedAt: rfc3339OfMillis(this.startedAt), latestDifferenceId: await this.store.latestDifferenceId() };
  }

  differences(after: bigint): Promise<Difference[]> {
    return this.store.differences(after, DIFFERENCES_PAGE);
  }

  now(): number {
    return this.clock();
  }
}
