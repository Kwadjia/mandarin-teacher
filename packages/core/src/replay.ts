/**
 * Rebuilding scheduler state from the event log.
 *
 * `card` is a cache and `event` is the truth (docs/design.md §2.1). This is the pure
 * half of that promise: given the graded reps in order, produce the cards. It lives in
 * core so the rule it applies can be tested without a database.
 */

import { newCard, review } from './scheduling.ts';
import type { Card, Grade, Modality } from './types.ts';

export interface ReplayRep {
  conceptId: number;
  modality: Modality;
  grade: Grade;
  ts: number;
  exerciseType: string | null;
  utteranceId: number | null;
  /**
   * True when the event records what the miss was charged to — any Listen & Commit rep
   * logged since attribution existed. Those are replayed exactly as graded.
   */
  attributed: boolean;
}

export interface ReplayResult {
  cards: Card[];
  replayed: number;
  /** Legacy sentence misses not held against the target. */
  excused: number;
}

/**
 * Replay reps in timestamp order.
 *
 * One rule beyond "apply each grade": a Listen & Commit `again` from before misses were
 * attributed is skipped when the sentence contained a word the learner had not yet met.
 * There is no record of which word was lost, but a sentence with an untaught word in it
 * was not a fair test of the target, and those were most of the failures — the miss
 * rate was 37% on fully-known sentences against 60–82% on the rest. A legacy miss on a
 * fully-known sentence still counts: something in it was forgotten, and the target is
 * the only candidate on record.
 *
 * "Met" is judged from the replay's own state at that moment, so the rule sees the same
 * vocabulary the learner had when the rep happened.
 */
export function replayReps(
  reps: ReplayRep[],
  utteranceConcepts: ReadonlyMap<number, number[]>,
): ReplayResult {
  const cards = new Map<string, Card>();
  const key = (conceptId: number, modality: Modality) => `${conceptId}:${modality}`;
  let replayed = 0;
  let excused = 0;

  for (const r of [...reps].sort((a, b) => a.ts - b.ts)) {
    const k = key(r.conceptId, r.modality);
    const existing = cards.get(k);

    const legacyMiss =
      r.exerciseType === 'listen-commit' && r.grade === 'again' && !r.attributed;
    if (legacyMiss && existing && r.utteranceId !== null) {
      const others = utteranceConcepts.get(r.utteranceId) ?? [];
      const unmet = others.some(
        (id) => id !== r.conceptId && !cards.has(key(id, r.modality)),
      );
      if (unmet) {
        excused++;
        continue;
      }
    }

    const at = new Date(r.ts);
    const before = existing ?? newCard(r.conceptId, r.modality, at);
    const after = review(before, r.grade, at).card;
    cards.set(k, { ...after, introducedAt: before.introducedAt ?? r.ts });
    replayed++;
  }

  return { cards: [...cards.values()], replayed, excused };
}
