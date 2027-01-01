/** @file `RankStore` in memory, for the unit tests; `ledgerMongo.integration.test.ts` runs the MongoDB one. */

import { isLaterUniverse, type Ranking, type RankStore, type StoredRank, type UniverseStatus } from "../rank/store";

/* eslint-disable @typescript-eslint/require-await -- implements a Promise-returning interface */
export class MemoryRankStore implements RankStore {
  private stored: StoredRank = { ranking: null, nextResetAt: null };
  private attemptedAt: number | null = null;
  private resetDate: string | null = null;
  private generation = 0n;

  async read(): Promise<StoredRank> {
    return this.stored;
  }

  async claim(at: number, notAfter: number): Promise<bigint | null> {
    if (this.attemptedAt !== null && this.attemptedAt > notAfter) return null;
    this.attemptedAt = at;
    return this.generation;
  }

  async save(generation: bigint, ranking: Ranking): Promise<void> {
    if (generation === this.generation) this.stored = { ...this.stored, ranking };
  }

  async observe(status: UniverseStatus): Promise<void> {
    const next = status.nextResetAt === null ? null : Date.parse(status.nextResetAt);
    if (isLaterUniverse(this.resetDate, status.resetDate)) {
      this.generation++;
      this.resetDate = status.resetDate;
      this.stored = { ranking: null, nextResetAt: next };
    } else {
      this.resetDate ??= status.resetDate;
      this.stored = { ...this.stored, nextResetAt: next ?? this.stored.nextResetAt };
    }
  }
}
/* eslint-enable @typescript-eslint/require-await -- end of the in-memory store */
