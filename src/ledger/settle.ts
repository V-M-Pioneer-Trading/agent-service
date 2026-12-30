/**
 * @file Placing a read of the game's credits in the game's own chain of balances (meta#474): which of the ledger's movements the
 * read had counted, and so how far the ledger is from the game.
 *
 * Answers arrive in any order, and nothing numbers them. But each movement says the balance after it (and with its amount, the
 * balance before), so a read and the movements around it chain up:
 *
 *  1. what was received before the read was sent, and every difference, is in the read; what was received more than an answer
 *     window after the read's answer is not;
 *  2. a movement in between is in when it left the read's balance, or the balance another one that is in started from; it is out
 *     when it started from the read's balance, or from the balance another one that is out left. One that fits both is not placed;
 *  3. while one cannot be placed, nothing is written: a later answer or read may place it;
 *  4. a read without the movement that opened the ledger is from before the opening: nothing is written against it.
 */

import { createHash } from "node:crypto";
import { ANSWER_WINDOW_MS } from "./window";
import type { CheckedRead, EntryRow, LedgerRow, LedgerStore } from "./store";

/** What brought the settlement about: a read (no key), or a movement that arrived after it. */
export interface Trigger {
  readonly receivedAt: number;
  readonly key: string | null;
}

/** The movements the read had not counted, or null when one cannot be placed. */
function outOf(entries: readonly EntryRow[], read: CheckedRead): EntryRow[] | null {
  const movements = entries.filter((e) => e.type !== "difference");
  const after = (e: EntryRow): bigint => e.creditsAfter;
  const before = (e: EntryRow): bigint => e.creditsAfter - e.amount;
  const inside = movements.filter((e) => e.receivedAt <= read.sentAt);
  const outside = movements.filter((e) => e.receivedAt > read.receivedAt + ANSWER_WINDOW_MS);
  const open = new Set(movements.filter((e) => !inside.includes(e) && !outside.includes(e)));
  const inByTime = inside.length;
  const place = (into: EntryRow[], fits: (e: EntryRow) => boolean): void => {
    for (let found = true; found; ) {
      found = false;
      for (const e of open) {
        if (!fits(e)) continue;
        open.delete(e);
        into.push(e);
        found = true;
      }
    }
  };
  place(inside, (e) => after(e) === read.credits || inside.some((i) => after(e) === before(i)));
  const startsOut = (e: EntryRow): boolean => before(e) === read.credits || outside.some((o) => before(e) === after(o));
  place(outside, startsOut);
  // In by its balance, and it fits out as well.
  if (inside.slice(inByTime).some(startsOut)) return null;
  return open.size === 0 ? outside : null;
}

/** Writes the difference between the read and the ledger, if there is one. Returns its amount; null when a movement cannot be placed. */
export async function settle(tx: LedgerStore, ledger: LedgerRow, read: CheckedRead, trigger: Trigger): Promise<bigint | null> {
  // Older entries are in the read; one of them can still be what an answer under way at the read chains onto.
  const entries = await tx.entriesFrom(ledger.id, read.sentAt - ANSWER_WINDOW_MS);
  const out = outOf(entries, read);
  if (out === null) return null;
  // A ledger opened after the read was sent has its opener first here. A read without it is from before the opening.
  const [opener] = entries;
  if (ledger.countsSince > read.sentAt && opener !== undefined && out.includes(opener)) return null;
  const amount = read.credits - (ledger.accountedCredits - out.reduce((sum, e) => sum + e.amount, 0n));
  if (amount === 0n) return 0n;
  await tx.add(
    {
      ledgerId: ledger.id,
      movementKey: createHash("sha256").update(JSON.stringify(["difference", read.sentAt, trigger.key])).digest("hex"),
      type: "difference",
      class: "difference",
      amount,
      creditsAfter: read.credits,
      occurredAt: trigger.receivedAt,
      receivedAt: trigger.receivedAt,
      shipSymbol: null,
      waypointSymbol: null,
      subject: null,
      units: null,
      contractId: null,
      labelKind: null,
      labelCycle: null,
      labelContract: null,
      routeFrom: null,
      routeTo: null,
      routeGood: null,
    },
    ledger.accountedCredits + amount,
  );
  return amount;
}
