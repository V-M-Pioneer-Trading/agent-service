/**
 * @file The money ledger (meta#474): one entry for every movement of credits, from the answers of our own actions. It asks the
 * game nothing.
 *
 * `record` writes a movement's entry in the ledger of the answer's agent, once, in its own transaction. It never rejects: the
 * action has happened in the game, and a movement the ledger could not write shows up when the ledger is next compared with the
 * game. The caller serialises its calls (the copy's mutex): the ledger has one writer and no lock of its own.
 *
 * A ledger is opened by the first movement it sees, with the balance before it as its opening balance. An answer that happened
 * before that one is inside the balance and makes no entry.
 *
 * `compare` holds the ledger against a read of the game's credits (a reconcile's). A gap becomes one `difference` entry. The read
 * is stored, and a movement that arrives late is held against it again: what the read had already counted is taken back by an
 * opposite difference. A universe with a later reset date ends the ledger. It never rejects either.
 */

import { createHash } from "node:crypto";
import { instantOfTime, isZeroTime } from "../db/time";
import type { UnencodableTime } from "../gateway/json";
import { settle } from "./settle";
import type { CheckedRead, EntryClass, LedgerRow, LedgerStore } from "./store";
import { ANSWER_WINDOW_MS } from "./window";

/** A reconcile's read of the agent, and what it learned of the universe. */
export interface GameRead extends CheckedRead {
  readonly agentSymbol: string;
  readonly headquarters: string;
  /** The universe's reset date (RFC 3339); null: not known. */
  readonly resetDate: string | null;
  /** When the reset date was read. */
  readonly observedAt: number;
}

export type MovementType = "sale" | "cargo_purchase" | "contract_accept" | "contract_fulfil" | "ship" | "fuel" | "repair" | "scrap" | "mount" | "module" | "chart";

/** What the caller of an action says it was for. Stored as given; `classOf` reads `kind` for one thing, nothing else is interpreted. */
export interface Label {
  readonly kind: string;
  readonly cycle: string;
  readonly contract: string | null;
  /** The route of the work (meta#492): where the cargo comes from, where it goes and what it is; null where not named. */
  readonly from: string | null;
  readonly to: string | null;
  readonly good: string | null;
}

/** One action's answer, as far as it moved credits: facts only. The sign and the class are the ledger's. An empty text or 0 units means the answer has none. */
export interface Movement {
  readonly type: MovementType;
  /** As the game gave it, unsigned. */
  readonly price: bigint;
  /** The answer's agent: whose ledger, and the credits after. */
  readonly agent: { readonly symbol: string; readonly headquarters: string; readonly credits: bigint };
  readonly shipSymbol: string;
  readonly waypointSymbol: string;
  /** The good, part or ship type. */
  readonly subject: string;
  readonly units: bigint;
  /** The contract an accept or fulfil was for. */
  readonly contractId: string;
  /** The transaction's time; null where the answer has none. */
  readonly gameTime: string | UnencodableTime | null;
}

export interface Recorded extends Movement {
  /** When the answer was received, never ahead of our clock. */
  readonly receivedAt: number;
  /** `receivedAt` as the sender gave it: what tells two answers without a game time apart. */
  readonly answerStamp: number;
  /** When it is recorded, on our clock. */
  readonly recordedAt: number;
  /** null: nothing was said, the action was made by hand. */
  readonly label: Label | null;
}

const INCOME: ReadonlySet<MovementType> = new Set(["sale", "contract_accept", "contract_fulfil", "scrap", "chart"]);
const INVESTMENT: ReadonlySet<MovementType> = new Set(["ship", "repair", "scrap", "mount", "module"]);

/**
 * A mount or module bought or sold as cargo is an investment like its installation, and so is cargo bought for a construction
 * site, which only its label tells (meta#589). The class is stored with the entry: it is never worked out again.
 */
function classOf(type: MovementType, subject: string, label: Label | null): EntryClass {
  const tradedPart = (type === "sale" || type === "cargo_purchase") && /^(MOUNT|MODULE)_/.test(subject);
  const forSite = type === "cargo_purchase" && label?.kind === "construction";
  return INVESTMENT.has(type) || tradedPart || forSite ? "investment" : "work";
}

/** The game's time in milliseconds, or null when the answer has none. */
function millisOf(stamp: string | UnencodableTime | null): number | null {
  if (stamp === null) return null;
  const instant = instantOfTime(stamp);
  return isZeroTime(instant) ? null : instant.seconds * 1000 + Math.floor(instant.nanos / 1e6);
}

/** Accept and fulfil happen once per contract. Everything else is told apart by the ship, the time, the amount and the balance after. */
function movementKey(m: Recorded, amount: bigint): string {
  const gameTime = millisOf(m.gameTime) === null ? m.answerStamp : String(m.gameTime);
  const parts = m.contractId !== "" ? [m.type, m.contractId] : [m.type, m.shipSymbol, gameTime, String(amount), String(m.agent.credits)];
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

/**
 * Whether a movement happened before the one that opened the ledger, and so is inside its opening balance. The game's times
 * decide when both have one. Else it was received before the ledger counts, or it is an answer that was under way at the
 * opening: received within the window, left the opening balance, and does not start where the ledger stands.
 */
function isBeforeOpening(ledger: LedgerRow, m: Recorded, amount: bigint): boolean {
  const gameTime = millisOf(m.gameTime);
  if (gameTime !== null && ledger.openerGameTime !== null) return gameTime < ledger.openerGameTime;
  if (m.receivedAt < ledger.countsSince) return true;
  return m.receivedAt - ledger.countsSince <= ANSWER_WINDOW_MS && m.agent.credits === ledger.openingCredits && m.agent.credits - amount !== ledger.accountedCredits;
}

/**
 * The accounted credits of a running ledger, when a balance the game reported confirms them: the credits after of a movement
 * received in the last answer window that did not happen before this answer, or the last read's. The read confirms them only when
 * this answer's settlement placed every movement (`placed`): a balance that came back to the read's can hide a lost answer.
 */
async function vouched(tx: LedgerStore, ledger: LedgerRow, m: Recorded, placed = false): Promise<bigint | null> {
  const { accountedCredits } = ledger;
  if (ledger.endedAt !== null) return null;
  if (placed && accountedCredits === ledger.checkedCredits) return accountedCredits;
  const left = await tx.leftBalance(ledger.id, accountedCredits, m.recordedAt - ANSWER_WINDOW_MS, millisOf(m.gameTime));
  return left ? accountedCredits : null;
}

/** An answer that left the accounted balance and is itself recent confirms it: every answer that arrives in order. */
const confirmsItself = (m: Recorded, accountedCredits: bigint): boolean => m.agent.credits === accountedCredits && m.recordedAt - m.receivedAt <= ANSWER_WINDOW_MS;

const orNull = (text: string): string | null => (text === "" ? null : text);

/** The most bookings kept for a store that is away; some hours of trading. */
export const MAX_HELD_BOOKINGS = 500;
export const HELD_RETRY_MS = 5000;

const reason = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const named = (m: Recorded): string =>
  `a ${m.type} of ${String(m.price)} at ${new Date(m.receivedAt).toISOString()} (ship ${m.shipSymbol === "" ? "none" : m.shipSymbol})`;

export class Ledger {
  private readonly store: LedgerStore;
  private readonly log: (line: string) => void;
  private readonly retryMs: number;
  /** Bookings the store did not take, oldest first. Memory only: a restart loses them. */
  private readonly held: Recorded[] = [];
  private timer: NodeJS.Timeout | undefined;
  private draining = false;
  private stopped = false;
  private droppedCount = 0;

  constructor(store: LedgerStore, log: (line: string) => void, retryMs: number = HELD_RETRY_MS) {
    this.store = store;
    this.log = log;
    this.retryMs = retryMs;
  }

  /**
   * Writes the movement's entry. Resolves with the credits the ledger vouches for as the agent's latest, or null when it cannot
   * tell (then the answer's own balance is as good as any). Never rejects.
   */
  async record(movement: Recorded): Promise<bigint | null> {
    // Behind a held one it waits its turn: the order decides what opens a ledger and what came before that.
    if (this.held.length > 0) {
      this.hold(movement);
      return null;
    }
    try {
      return await this.write(movement);
    } catch (err) {
      this.log(`ledger: failed to record a ${movement.type}: ${reason(err)}`);
      if (this.store.retryable?.(err) === true) this.hold(movement);
      return null;
    }
  }

  /** Bookings the store has not taken yet. */
  get waiting(): number {
    return this.held.length;
  }

  /** Bookings given up since the start because too many were waiting; health tells it. */
  get dropped(): number {
    return this.droppedCount;
  }

  /** Ends the retries and names what is lost with them. */
  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    for (const m of this.held.splice(0)) this.log(`ledger: lost at the stop: ${named(m)}`);
  }

  /** Writing it again is safe: a movement has one key in its ledger, and one that did land is not added twice. */
  private hold(movement: Recorded): void {
    if (this.held.length >= MAX_HELD_BOOKINGS) {
      this.droppedCount++;
      this.log(`ledger: dropped, ${String(MAX_HELD_BOOKINGS)} bookings are waiting already: ${named(movement)}`);
      return;
    }
    this.held.push(movement);
    this.retryLater();
  }

  private retryLater(): void {
    if (this.stopped || this.draining || this.timer !== undefined) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.drain();
    }, this.retryMs);
    this.timer.unref();
  }

  private async drain(): Promise<void> {
    this.draining = true;
    let stored = 0;
    for (let next = this.held[0]; next !== undefined && !this.stopped; next = this.held[0]) {
      try {
        // Patient: held against the callers' limit, a store that is only slow would never get past the first one.
        await this.write(next, true);
        stored++;
      } catch (err) {
        if (this.store.retryable?.(err) === true) break;
        this.log(`ledger: failed to record a ${next.type}: ${reason(err)}`);
      }
      this.held.shift();
    }
    this.draining = false;
    if (stored > 0) this.log(`ledger: stored ${String(stored)} held bookings, ${String(this.held.length)} still waiting`);
    if (this.held.length > 0) this.retryLater();
  }

  /** Never rejects. */
  async compare(read: GameRead): Promise<void> {
    // The game's credits hold what is still waiting here: booked as a difference now, it would be counted twice.
    if (this.held.length > 0) {
      this.log(`ledger: not compared with the game, ${String(this.held.length)} bookings are still waiting`);
      return;
    }
    try {
      await this.store.transaction(async (tx) => {
        const running: LedgerRow[] = [];
        for (const l of await tx.ledgers()) {
          if (l.endedAt !== null) continue;
          // A later universe than a ledger's ends it, whoever's it is. An undated one is left alone.
          if (read.resetDate !== null && l.resetDate !== null && Date.parse(read.resetDate) > Date.parse(l.resetDate)) await tx.setEndedAt(l.id, read.observedAt);
          else running.push(l);
        }
        // There is at most one. A read never opens a ledger.
        const ledger = running.find((l) => l.agentSymbol === read.agentSymbol && l.headquarters === read.headquarters);
        if (ledger === undefined) return;
        if (read.resetDate !== null && ledger.resetDate === null) await tx.setResetDate(ledger.id, read.resetDate);
        const checked = { sentAt: read.sentAt, receivedAt: read.receivedAt, credits: read.credits };
        await tx.setChecked(ledger.id, checked);
        await settle(tx, ledger, checked, { receivedAt: read.receivedAt, key: null });
      });
    } catch (err) {
      this.log(`ledger: failed to compare with the game: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async write(m: Recorded, patient = false): Promise<bigint | null> {
    const { symbol, headquarters, credits } = m.agent;
    if (symbol === "" || headquarters === "") {
      if (m.price !== 0n) this.log(`ledger: no entry for a ${m.type}: the answer names no agent or no headquarters`);
      return null;
    }
    const amount = INCOME.has(m.type) ? m.price : -m.price;
    const key = movementKey(m, amount);
    return await this.store.transaction(async (tx) => {
      // The one that was still counting when the answer was received: an old universe's late answer stays in its ledger.
      let ledger = (await tx.ledgersOf(symbol, headquarters)).find((l) => l.endedAt === null || m.receivedAt < l.endedAt) ?? null;
      if (m.price === 0n) return ledger === null ? null : await vouched(tx, ledger, m);
      const opens = ledger === null;
      if (ledger === null) {
        ledger = await tx.open({ agentSymbol: symbol, headquarters, countsSince: m.receivedAt, openingCredits: credits - amount, openerGameTime: millisOf(m.gameTime) });
      } else {
        if (await tx.has(ledger.id, key)) return await vouched(tx, ledger, m);
        if (isBeforeOpening(ledger, m, amount)) {
          this.log(`ledger: no entry for a ${m.type}: it happened before the ledger opened`);
          return await vouched(tx, ledger, m);
        }
      }
      const accountedCredits = ledger.accountedCredits + amount;
      await tx.add(
        {
          ledgerId: ledger.id,
          movementKey: key,
          type: m.type,
          class: classOf(m.type, m.subject, m.label),
          amount,
          creditsAfter: credits,
          occurredAt: millisOf(m.gameTime) ?? m.receivedAt,
          receivedAt: m.receivedAt,
          shipSymbol: orNull(m.shipSymbol),
          waypointSymbol: orNull(m.waypointSymbol),
          subject: orNull(m.subject),
          units: m.units === 0n ? null : m.units,
          contractId: orNull(m.contractId) ?? m.label?.contract ?? null,
          labelKind: m.label?.kind ?? null,
          labelCycle: m.label?.cycle ?? null,
          labelContract: m.label?.contract ?? null,
          routeFrom: m.label?.from ?? null,
          routeTo: m.label?.to ?? null,
          routeGood: m.label?.good ?? null,
        },
        accountedCredits,
      );
      const now = { ...ledger, accountedCredits };
      const { checkedSentAt: sentAt, checkedReceivedAt: receivedAt, checkedCredits } = ledger;
      // The last read may already have counted this movement: hold the ledger against it again.
      const settles = sentAt !== null && receivedAt !== null && checkedCredits !== null && m.receivedAt <= receivedAt + ANSWER_WINDOW_MS;
      const difference = settles ? await settle(tx, now, { sentAt, receivedAt, credits: checkedCredits }, { receivedAt: m.receivedAt, key }) : null;
      // A ledger this answer opened confirms nothing but the answer itself.
      if (opens && !settles) return null;
      const settled = { ...now, accountedCredits: accountedCredits + (difference ?? 0n) };
      if (!opens && settled.endedAt === null && confirmsItself(m, settled.accountedCredits)) return settled.accountedCredits;
      return await vouched(tx, settled, m, difference !== null);
    }, patient);
  }
}
