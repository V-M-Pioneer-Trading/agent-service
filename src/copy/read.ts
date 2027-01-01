/**
 * @file The copy's read side: what every reader of ships, contracts and the agent gets. No call to the game is made here, ever.
 *
 * Values that move with time are worked out when read, as the game would show them (spec gate item 4): a ship whose route has
 * arrived is in orbit at its destination, a cooldown counts down to 0. Stored rows are never rewritten for it.
 */

import { decode, type Decoded } from "../gateway/decode";
import { agentSchema, contractSchema, shipSchema, type Agent, type Contract, type Ship } from "../gateway/schema";
import { instantOfTime, isZeroTime } from "../db/time";
import { TextAnswer } from "../http/json";
import type { CopyStore, Row } from "./store";
import { Behind, CopyBehind, foldSymbol, type Touched } from "./behind";

/** The longest a read waits for the write of an answered action: a quick store writes in some ten milliseconds. */
export const READ_WAIT_MS = 1000;
/** How long a reader is told to wait before asking again when there is no copy yet. */
export const RETRY_AFTER_SECONDS = 10;

/** No first reconcile has finished: 503, never an empty list (an empty list would say "no ships"). */
export class NoCopyYet extends TextAnswer {
  constructor() {
    super(503, "the copy of the game is not loaded yet: the first reconcile has not finished", { "Retry-After": String(RETRY_AFTER_SECONDS) });
    this.name = "NoCopyYet";
  }
}

/** An instant in milliseconds. A zone offset of a day or more is read like any other (instantOfTime). */
const millis = (t: Decoded<typeof shipSchema>["nav"]["route"]["arrival"]): { ms: number; zero: boolean } => {
  const i = instantOfTime(t);
  return { ms: i.seconds * 1000 + Math.floor(i.nanos / 1e6), zero: isZeroTime(i) };
};

/** The ship as the game would show it at `now` (ms): arrived is in orbit at the destination, the cooldown counted down. */
export function shipAt(ship: Ship, now: number): Ship {
  let out = ship;
  const arrival = millis(ship.nav.route.arrival);
  if (ship.nav.status === "IN_TRANSIT" && !arrival.zero && arrival.ms <= now) {
    const destination = ship.nav.route.destination;
    out = { ...out, nav: { ...ship.nav, systemSymbol: destination.systemSymbol, waypointSymbol: destination.symbol, status: "IN_ORBIT" } };
  }
  const expiration = millis(ship.cooldown.expiration);
  if (!expiration.zero) {
    const remaining = Math.max(0, Math.ceil((expiration.ms - now) / 1000));
    if (BigInt(remaining) !== ship.cooldown.remainingSeconds) out = { ...out, cooldown: { ...ship.cooldown, remainingSeconds: BigInt(remaining) } };
  }
  return out;
}

export const decodeShip = (row: Row): Ship => decode(shipSchema, Buffer.from(row.doc, "utf8"));
export const decodeContract = (row: Row): Contract => decode(contractSchema, Buffer.from(row.doc, "utf8"));
export const decodeAgent = (doc: string): Agent => decode(agentSchema, Buffer.from(doc, "utf8"));

export class CopyReader {
  private readonly store: CopyStore;
  /** The last read that looked found no copy and was refused: health says so. */
  refusedEmpty = false;

  constructor(
    store: CopyStore,
    private readonly behind: Behind = new Behind(),
  ) {
    this.store = store;
  }

  /**
   * `read`, unless an action whose apply began before it is not written: a write under way is waited for, up to
   * `READ_WAIT_MS`; a failed one, or the end of the wait, is a 503. An apply that begins later is not waited for: its action is
   * answered after this read was asked.
   */
  private async current<T>(of: (touched: Touched) => boolean, read: () => Promise<T>): Promise<T> {
    const marks = this.behind.touching(of);
    await this.loaded();
    if (marks.length > 0) {
      if (!marks.some((m) => m.failed)) await this.within(Promise.all(marks.map((m) => m.written)));
      if (marks.some((m) => this.behind.has(m))) throw new CopyBehind(RETRY_AFTER_SECONDS);
    }
    return await read();
  }

  /** Until `work` ends, or `READ_WAIT_MS`. */
  private async within(work: Promise<unknown>): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, READ_WAIT_MS);
    });
    try {
      await Promise.race([work, limit]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async loaded(): Promise<void> {
    this.refusedEmpty = (await this.store.agent()) === null;
    if (this.refusedEmpty) throw new NoCopyYet();
  }

  async agent(): Promise<Agent> {
    return await this.current((t) => t.agent, async () => {
      const row = await this.store.agent();
      if (row === null) throw new NoCopyYet();
      return decodeAgent(row.doc);
    });
  }

  /** Whose game the copy is: the agent's symbol and headquarters; null while there is no copy. */
  async owner(): Promise<{ symbol: string; headquarters: string } | null> {
    const row = await this.store.agent();
    if (row === null) return null;
    const { symbol, headquarters } = decodeAgent(row.doc);
    return { symbol, headquarters };
  }

  /** Every ship, in the game's order; `[]` only when the game has none. */
  async ships(now: number): Promise<Ship[]> {
    return await this.current((t) => t.ships === "all" || t.ships.length > 0, async () => (await this.store.rows("ship")).map((row) => shipAt(decodeShip(row), now)));
  }

  /** One ship; `null` when the copy has no such ship (the route's 404). */
  async ship(symbol: string, now: number): Promise<Ship | null> {
    const key = foldSymbol(symbol);
    return await this.current((t) => t.ships === "all" || t.ships.includes(key), async () => {
      const row = await this.store.row("ship", symbol);
      return row === null ? null : shipAt(decodeShip(row), now);
    });
  }

  async contracts(): Promise<Contract[]> {
    return await this.current((t) => t.contracts, async () => (await this.store.rows("contract")).map(decodeContract));
  }
}
