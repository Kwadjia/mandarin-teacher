import { describe, expect, it } from 'vitest';
import { attributeMiss, replayReps, type ReplayRep } from '../src/index.ts';

const T0 = Date.parse('2026-01-01T09:00:00.000Z');
const MIN = 60_000;

const rep = (over: Partial<ReplayRep> & { conceptId: number; ts: number }): ReplayRep => ({
  modality: 'listen',
  grade: 'good',
  exerciseType: 'listen-commit',
  utteranceId: null,
  attributed: false,
  ...over,
});

describe('attributeMiss', () => {
  const base = { targetId: 1, sentenceConceptIds: [1, 2, 3], introducedIds: new Set([1, 2]) };

  it('charges the target when nothing is picked, as before', () => {
    const a = attributeMiss({ ...base, missedIds: [] });
    expect([...a.grades]).toEqual([[1, 'again']]);
    expect(a.attributed).toBe(false);
  });

  it('charges the picked word and moves the target on as hard', () => {
    const a = attributeMiss({ ...base, missedIds: [2] });
    expect(a.grades.get(2)).toBe('again');
    expect(a.grades.get(1)).toBe('hard');
    expect(a.attributed).toBe(true);
  });

  it('charges the target when the target is what was missed', () => {
    const a = attributeMiss({ ...base, missedIds: [1] });
    expect([...a.grades]).toEqual([[1, 'again']]);
  });

  it('does not grade a word that was never introduced', () => {
    const a = attributeMiss({ ...base, missedIds: [3] });
    expect(a.grades.has(3)).toBe(false);
    expect(a.unmetMissed).toEqual([3]);
    expect(a.grades.get(1)).toBe('hard');
  });

  it('ignores ids that are not in the sentence', () => {
    const a = attributeMiss({ ...base, missedIds: [99] });
    expect([...a.grades]).toEqual([[1, 'again']]);
    expect(a.attributed).toBe(false);
  });

  it('never rewards a miss: no grade above hard', () => {
    const a = attributeMiss({ ...base, missedIds: [2, 3] });
    for (const g of a.grades.values()) expect(['again', 'hard']).toContain(g);
  });
});

describe('replayReps', () => {
  const sentences = new Map([
    [100, [1, 2]], // 2 is never introduced below
    [101, [1, 3]],
  ]);

  it('excuses a legacy miss on a sentence with an unmet word', () => {
    const out = replayReps(
      [
        rep({ conceptId: 1, ts: T0, exerciseType: 'first-exposure' }),
        rep({ conceptId: 1, ts: T0 + MIN, grade: 'again', utteranceId: 100 }),
      ],
      sentences,
    );
    expect(out.excused).toBe(1);
    expect(out.replayed).toBe(1);
    expect(out.cards[0]!.fsrs.reps).toBe(1);
  });

  it('keeps a legacy miss when every other word had been met', () => {
    const out = replayReps(
      [
        rep({ conceptId: 3, ts: T0, exerciseType: 'first-exposure' }),
        rep({ conceptId: 1, ts: T0 + 1, exerciseType: 'first-exposure' }),
        rep({ conceptId: 1, ts: T0 + MIN, grade: 'again', utteranceId: 101 }),
      ],
      sentences,
    );
    expect(out.excused).toBe(0);
    expect(out.cards.find((c) => c.conceptId === 1)!.fsrs.reps).toBe(2);
  });

  it('replays an attributed miss exactly as graded', () => {
    const out = replayReps(
      [
        rep({ conceptId: 1, ts: T0, exerciseType: 'first-exposure' }),
        rep({ conceptId: 1, ts: T0 + MIN, grade: 'again', utteranceId: 100, attributed: true }),
      ],
      sentences,
    );
    expect(out.excused).toBe(0);
  });

  it('never excuses a success or another exercise', () => {
    const out = replayReps(
      [
        rep({ conceptId: 1, ts: T0, exerciseType: 'first-exposure' }),
        rep({ conceptId: 1, ts: T0 + MIN, grade: 'good', utteranceId: 100 }),
        rep({ conceptId: 1, ts: T0 + 2 * MIN, grade: 'again', utteranceId: 100, exerciseType: 'cloze' }),
      ],
      sentences,
    );
    expect(out.excused).toBe(0);
    expect(out.replayed).toBe(3);
  });

  it('keeps the first rep as the introduction date and sorts by time', () => {
    const out = replayReps(
      [rep({ conceptId: 1, ts: T0 + MIN }), rep({ conceptId: 1, ts: T0, exerciseType: 'first-exposure' })],
      sentences,
    );
    expect(out.cards[0]!.introducedAt).toBe(T0);
  });
});
