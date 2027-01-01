/**
 * @file Which parts of the stored copy may be behind an action the game answered (meta#574). A mark is taken for every
 * answered action before its writes, and goes when the copy's write is stored, or when a reconcile whose walk began after the
 * mark has stored what the game says. A mark in doubt (its write failed, or the caller stopped waiting for it) makes the
 * reads of what it touches answer 503: never the state from before an answered action.
 *
 * Memory only. A new process cannot know what the last one left unwritten, so it starts with everything in doubt until its
 * first reconcile (`Copy.start`).
 */

import { TextAnswer } from "../http/json";

export interface Touched {
  readonly agent: boolean;
  /** Folded ship symbols, or every ship. */
  readonly ships: readonly string[] | "all";
  readonly contracts: boolean;
}

export const EVERYTHING: Touched = { agent: true, ships: "all", contracts: true };

export interface Mark {
  readonly touched: Touched;
  /** By our clock, after the game's answer: a walk that begins later has read what the action did. */
  readonly at: number;
  doubted: boolean;
}

export class CopyBehind extends TextAnswer {
  constructor(retryAfterSeconds: number) {
    super(503, "the copy of the game is behind an answered action: it is read again from the game", { "Retry-After": String(retryAfterSeconds) });
    this.name = "CopyBehind";
  }
}

/** Symbols as the store compares them. */
export const foldSymbol = (symbol: string): string => symbol.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

export class Behind {
  private readonly marks = new Set<Mark>();

  mark(touched: Touched, at: number): Mark {
    const made = { touched, at, doubted: false };
    this.marks.add(made);
    return made;
  }

  stored(mark: Mark): void {
    this.marks.delete(mark);
  }

  /** A reconcile stored what it read of the game from `walkStartedAt` on. */
  readSince(walkStartedAt: number): void {
    for (const mark of this.marks) if (mark.at < walkStartedAt) this.marks.delete(mark);
  }

  /** Whether a mark in doubt touches what `of` names; with no argument, whether there is one at all. */
  doubted(of: (touched: Touched) => boolean = () => true): boolean {
    for (const mark of this.marks) if (mark.doubted && of(mark.touched)) return true;
    return false;
  }
}
