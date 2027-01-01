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
import { CopyReader, READ_WAIT_MS } from "./read";
import { reconcile } from "./reconcile";
import type { CopyStore, Difference } from "./store";
import { enterUniverse, replacementPending } from "./universe";

/** The most differences one read of `/copy/differences` holds. */
export const DIFFERENCES_PAGE = 100;
/** How often auth-service is asked for the universe's reset date, and a replacement that failed is tried again. */
export const UNIVERSE_CHECK_MS = 60_000;
const NOT_STORED = "no reconcile has stored the copy yet";
const ACTION_UNSTORED = "an answered action is not stored yet";
const STORE_SILENT = "the store did not answer";
/**
 * While something is in doubt: the store is probed with a small write this often until one lands, and the game is then read at
 * once. A reconcile that failed is tried again after this, doubled each time up to `SPACING` times it (the store's fault) or
 * `GAME_LIMIT` times it (the game's); after one that did not settle everything the next waits `SPACING` times it.
 */
export const CATCH_UP_MS = 5000;
const SPACING = 3;
const GAME_LIMIT = 12;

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
  /** No reconcile for what is in doubt before this, by real time. */
  private notBefore = 0;
  private failures = 0;
  /** A reconcile was asked for and no copy is stored yet: it is tried until one is. */
  private wanted = false;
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
    this.applier = new Applier(deps.store, deps.ledger, this.mutex, this.clock, this.log, this.behind, () => {
      this.why ??= ACTION_UNSTORED;
      void this.catchUp();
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
    this.running ??= reconcile({ behind: this.behind, store: this.store, ledger: this.ledger, universe: this.universe, gateway: this.gateway, mutex: this.mutex, clock: this.clock }, { authorization: caller.authorization })
      .then(
        (done) => {
          this.reconciled();
          return done;
        },
        (err: unknown) => {
          void this.reconcileFailed(err);
          throw err;
        },
      )
      .finally(() => {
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

  /** Why copy reads are answered 503 just now, or null. Fixed sentences: health is public. */
  behindReason(): string | null {
    // A store nobody has read or asked to fill is a new one, not one that is behind.
    if (this.read.refusedEmpty) return this.why ?? NOT_STORED;
    if (this.behind.anyFailed()) return this.why;
    return this.behind.touching().some((m) => this.clock() - m.at > READ_WAIT_MS) ? ACTION_UNSTORED : null;
  }

  /** Ends the reading again; a reconcile under way goes on. */
  stop(): void {
    this.stopped = true;
    this.wake?.();
  }

  /** What a reconcile leaves behind for the reading again: nothing after one that stored, else when to try the next. */
  private reconciled(): void {
    this.failures = 0;
    this.wanted = false;
    this.read.refusedEmpty = false;
    this.why = null;
  }

  private async reconcileFailed(err: unknown): Promise<void> {
    const game = err instanceof UpstreamError || err instanceof UnreadableAnswer;
    this.why = game ? "the game did not answer the reconcile" : "the reconcile failed";
    this.notBefore = Date.now() + Math.min(2 ** this.failures++, game ? GAME_LIMIT : SPACING) * this.catchUpMs;
    // With a copy stored, one that failed changed nothing. Without one somebody wants the first load: it is tried until one
    // is stored, also when this write lands late.
    const stored = await this.store.agent().then((agent) => agent !== null, () => false);
    if (!stored) this.wanted = true;
    void this.catchUp();
  }

  /**
   * The one state machine for what is in doubt: while a mark has failed, or a first load was asked for and is not stored, probe the store until it takes a write, then have the
   * game read, no sooner than `notBefore`. An outage costs no call to the game, and after a probe that failed the next one that
   * lands is followed at once. One at a time; never rejects.
   */
  private async catchUp(): Promise<void> {
    if (this.catching) return;
    this.catching = true;
    try {
      while (!this.stopped && (this.wanted || this.behind.anyFailed())) {
        const early = this.notBefore - Date.now();
        if (early > 0) {
          await this.sleep(Math.min(early, this.catchUpMs));
          continue;
        }
        try {
          await this.store.probe?.();
          // Nothing to be behind and nobody asked for it: the first load is automation-service's or the operator's.
          if (!this.wanted && (await this.store.agent()) === null) {
            // A copy never stored holds nothing that could be old.
            this.behind.readSince(Number.POSITIVE_INFINITY);
            this.why = null;
            break;
          }
        } catch (err) {
          this.why = STORE_SILENT;
          this.failures = 0;
          this.log(`copy: behind an action and the store takes no write yet: ${err instanceof Error ? err.message : String(err)}`);
          await this.sleep(this.catchUpMs);
          continue;
        }
        if (this.why === null || this.why === STORE_SILENT || this.why === ACTION_UNSTORED) this.why = "the game is being read again";
        // One that runs began before the action: its end is waited for, and another one started.
        await this.running?.catch(() => undefined);
        this.notBefore = Date.now() + SPACING * this.catchUpMs;
        await this.reconcile({ authorization: "" }).catch((err: unknown) => {
          this.log(`copy: behind an action and not read again yet: ${err instanceof Error ? err.message : String(err)}`);
        });
        // The failure's own handler has set when the next may start; it runs before this goes on.
      }
    } finally {
      this.catching = false;
    }
  }

  /** Ended early by `stop`. */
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
