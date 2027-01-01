/**
 * @file Which parts of the stored copy may be behind an action the game answered (meta#574). A mark is taken when the apply of
 * an answer begins, before anything is written, and goes when the copy's write is stored, or when a reconcile whose walk began
 * after the mark has stored what the game says. While a mark is there, what it touches is not read: a read waits for a write
 * under way and answers 503 when that does not end in time, or has failed. It looks only at the marks there when it began. No caller's time limit matters then: fleet-service
 * gives up on `/copy/apply` after 2 s (its `COPY_APPLY_TIMEOUT_MS`) and answers its action.
 *
 * Memory only. A new process cannot know what the last one left unwritten, so it starts with everything marked as failed
 * until its first reconcile (`Copy.start`).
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
  /** No write of it is under way any more, and none stored it: only the game can settle it. */
  failed: boolean;
  /** Resolves when the write has ended, either way. */
  readonly written: Promise<void>;
  end(): void;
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
    let end = (): void => undefined;
    const written = new Promise<void>((resolve) => {
      end = resolve;
    });
    const made = { touched, at, failed: false, written, end };
    this.marks.add(made);
    return made;
  }

  stored(mark: Mark): void {
    this.marks.delete(mark);
    mark.end();
  }

  failed(mark: Mark): void {
    mark.failed = true;
    mark.end();
  }

  /** A reconcile stored what it read of the game from `walkStartedAt` on. */
  readSince(walkStartedAt: number): void {
    for (const mark of this.marks) if (mark.at < walkStartedAt) this.stored(mark);
  }

  /** Whether the mark is still there: nothing stored what it stands for. */
  has(mark: Mark): boolean {
    return this.marks.has(mark);
  }

  /** The marks that touch what `of` names; with no argument, all of them. */
  touching(of: (touched: Touched) => boolean = () => true): Mark[] {
    return [...this.marks].filter((mark) => of(mark.touched));
  }

  /** Whether there is a mark only the game can settle. */
  anyFailed(): boolean {
    return this.touching().some((mark) => mark.failed);
  }
}
