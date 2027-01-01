/**
 * @file The ledger's rows (meta#474) and the store that keeps them: the rest of `ledger/` takes a `LedgerStore`, which is
 * `mongoStore.ts`, or `testSupport/memoryLedgerStore.ts` in the unit tests. Entries are only ever added: nothing changes or
 * deletes one.
 *
 * Times are milliseconds since the epoch; money and units are bigint.
 */

import type { MovementType } from ".";

/** A movement's type, or the difference a compare with the game found. */
export type EntryType = MovementType | "difference";
export type EntryClass = "work" | "investment" | "difference";

/** One ledger: what one agent of one universe was paid and paid. */
export interface LedgerRow {
  readonly id: bigint;
  readonly agentSymbol: string;
  readonly headquarters: string;
  /** The universe's reset date; null until a reconcile has read it. */
  readonly resetDate: string | null;
  /** The ledger never claims to count from before this. */
  readonly countsSince: number;
  readonly openingCredits: bigint;
  /** The game's time of the movement that opened the ledger; null when it had none. */
  readonly openerGameTime: number | null;
  /** The opening balance plus every entry's amount. */
  readonly accountedCredits: bigint;
  /** The last read of the game the ledger was compared with. */
  readonly checkedSentAt: number | null;
  readonly checkedReceivedAt: number | null;
  readonly checkedCredits: bigint | null;
  /** Set once a later universe was seen: no answer received after it belongs here. */
  readonly endedAt: number | null;
}

/** A read of the game's credits: when it was sent and received, and what it said. */
export interface CheckedRead {
  readonly sentAt: number;
  readonly receivedAt: number;
  readonly credits: bigint;
}

export type NewLedger = Pick<LedgerRow, "agentSymbol" | "headquarters" | "countsSince" | "openingCredits" | "openerGameTime">;

export interface EntryRow {
  readonly ledgerId: bigint;
  /** The identity of the movement, so that the same answer counts once. */
  readonly movementKey: string;
  readonly type: EntryType;
  readonly class: EntryClass;
  /** Signed: what the credits changed by. */
  readonly amount: bigint;
  readonly creditsAfter: bigint;
  /** The game's time, else `receivedAt`. */
  readonly occurredAt: number;
  readonly receivedAt: number;
  readonly shipSymbol: string | null;
  readonly waypointSymbol: string | null;
  /** The good, part or ship type. */
  readonly subject: string | null;
  readonly units: bigint | null;
  readonly contractId: string | null;
  readonly labelKind: string | null;
  readonly labelCycle: string | null;
  readonly labelContract: string | null;
  readonly routeFrom: string | null;
  readonly routeTo: string | null;
  readonly routeGood: string | null;
}

/** Entries received from `from` and before `to`. */
export interface TimeRange {
  readonly from: number;
  readonly to: number;
}

/** What `sums` groups by beside type, class and who; `contract` leaves out entries without one. */
export type SumKey = "none" | "ship" | "kind" | "contract";
/** `labelled`: it carries a work label. Else `byHand` when received once labels were in use, `unattributed` before. */
export type Who = "labelled" | "byHand" | "unattributed";

export interface SumQuery {
  readonly ledgerId: bigint;
  readonly by: SumKey;
  /** One group of sums per window, told apart by its index; null is the whole ledger. */
  readonly windows: readonly (TimeRange | null)[];
  /** When the first labelled entry was received; null: there is none. */
  readonly labelledSince: number | null;
  /** Only the entries of this cycle label. */
  readonly cycle?: string | undefined;
}

export interface SumRow {
  readonly window: number;
  readonly key: string | null;
  readonly type: EntryType;
  readonly class: EntryClass;
  readonly who: Who;
  readonly amount: bigint;
  /** When the first and the last of them were received. */
  readonly firstAt: number;
  readonly lastAt: number;
}

/** What the routes read needs of a work entry. */
export interface RouteEntry {
  /** Its place in the order the entries were added. */
  readonly id: number;
  readonly amount: bigint;
  readonly receivedAt: number;
  /** The good of a sale; null for every other entry. */
  readonly sold: string | null;
  readonly kind: string | null;
  readonly cycle: string | null;
  readonly from: string | null;
  readonly to: string | null;
  readonly good: string | null;
}

/** A contract payment with no ship of its own, and one ship with an entry under its cycle label. */
export interface PaymentShip {
  /** The payment entry's place in the order the entries were added. */
  readonly id: number;
  readonly type: EntryType;
  readonly amount: bigint;
  readonly shipSymbol: string;
}

/** A finished work cycle, as it was reported. */
export interface RouteCycle {
  readonly cycle: string;
  readonly kind: string;
  readonly from: string | null;
  readonly to: string | null;
  readonly good: string | null;
  readonly startedAt: number;
  readonly finishedAt: number;
}

export interface LedgerStore {
  /** Rises with every write, so that an answer read before one is not given after it. Absent: nothing is kept. */
  version?(): number;
  /** Whether a failed write is worth making again: the store did not take it. Absent: never. */
  retryable?(err: unknown): boolean;
  /**
   * One ledger's work entries received in `range`, and every work entry of a cycle label that has one received in it or
   * finished in it; null is all of them.
   */
  routeEntries(ledgerId: bigint, range: TimeRange | null): Promise<RouteEntry[]>;
  /** The finished cycles of the cycle labels `routeEntries` of the same range looks at; null is all of them. */
  routeCycles(ledgerId: bigint, range: TimeRange | null): Promise<RouteCycle[]>;
  /** Adds a finished cycle; a cycle label its ledger already has stays as it is. */
  addCycle(ledgerId: bigint, cycle: RouteCycle): Promise<void>;
  /** The sums of one ledger's entries, one row per window, key, type, class and who that has any. */
  sums(query: SumQuery): Promise<SumRow[]>;
  /**
   * The contract payments received in `range`, one row per ship with an entry under the payment's cycle label (whenever
   * received, in the same ledger): none without a label or such a ship, several when several ships share the label.
   */
  paymentShips(ledgerId: bigint, range: TimeRange): Promise<PaymentShip[]>;
  /** When the labelled entry added first, in any ledger, was received; null while there is none. */
  firstLabelledAt(): Promise<number | null>;
  /** Every ledger, oldest first. */
  ledgers(): Promise<LedgerRow[]>;
  /** The ledgers of an agent with these headquarters, oldest first. */
  ledgersOf(agentSymbol: string, headquarters: string): Promise<LedgerRow[]>;
  open(ledger: NewLedger): Promise<LedgerRow>;
  /** A ledger's entries, in the order they were added. */
  entries(ledgerId: bigint): Promise<EntryRow[]>;
  /** Those received at `from` or later. */
  entriesFrom(ledgerId: bigint, from: number): Promise<EntryRow[]>;
  /** Whether a movement received at `from` or later left `credits` and happened at `occurredFrom` or later (null: whenever). */
  leftBalance(ledgerId: bigint, credits: bigint, from: number, occurredFrom: number | null): Promise<boolean>;
  has(ledgerId: bigint, movementKey: string): Promise<boolean>;
  /** Adds the entry and sets its ledger's accounted credits; call it inside `transaction`. */
  add(entry: EntryRow, accountedCredits: bigint): Promise<void>;
  setChecked(ledgerId: bigint, read: CheckedRead): Promise<void>;
  setResetDate(ledgerId: bigint, resetDate: string): Promise<void>;
  setEndedAt(ledgerId: bigint, at: number): Promise<void>;
  /**
   * `fn` sees one consistent state, committed when it resolves and dropped when it rejects. It may run more than once.
   * `patient`: no caller is waiting, so a slow store gets the time it takes.
   */
  transaction<T>(fn: (tx: LedgerStore) => Promise<T>, patient?: boolean): Promise<T>;
  /** `transaction` for a `fn` that only reads: it stands in no writer's line. */
  snapshot<T>(fn: (tx: LedgerStore) => Promise<T>): Promise<T>;
}
