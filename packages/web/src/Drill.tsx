import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type NextResponse, type AnswerResponse } from './api.ts';
import { pickClip, useAudio, voiceLabel } from './useAudio.ts';

/**
 * The core loop: Listen & Commit, plus First Exposure when the scheduler offers a
 * word for the first time.
 *
 * The reveal gate is the important part (docs/design.md §2.9). There is no button
 * to show the answer until a commitment has been made, and no keyboard path to one
 * either — hindsight bias would otherwise poison every grade in the log.
 */

type Phase = 'listening' | 'revealed' | 'introducing';

interface Props {
  sessionId: number | null;
  onAnswered?: () => void;
}

export function Drill({ sessionId, onAnswered }: Props) {
  const [item, setItem] = useState<NextResponse | null>(null);
  const [phase, setPhase] = useState<Phase>('listening');
  const [result, setResult] = useState<AnswerResponse | null>(null);
  const [gotIt, setGotIt] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reps, setReps] = useState(0);
  /**
   * Practice mode: keep drilling what is already known, adding nothing new.
   *
   * This replaces a button that raised the daily new-word cap, which answered "I want
   * to keep going" by handing over more vocabulary — the opposite of what is wanted.
   * The cap exists because every new word is weeks of review debt; the appetite to
   * continue is real and should be met with the words already in hand.
   */
  const [practice, setPractice] = useState(false);
  /** Concepts already served this practice run, so it cycles instead of repeating. */
  const served = useRef(new Set<number>());
  const [countdown, setCountdown] = useState<number | null>(null);
  /**
   * A miss that has been committed but not yet sent.
   *
   * "Missed it" is the commitment, made before anything is shown. The request waits
   * until the learner moves on, so it can carry which words were lost — a missed
   * sentence used to be charged to the target word whichever word caused it. Replays
   * and latency are frozen here, at the moment of commitment, so listening again
   * after the reveal cannot change what is reported.
   */
  const pendingMiss = useRef<{
    conceptId: number;
    utteranceId: number | null;
    audioId: number | null;
    replays: number;
    latencyMs: number | null;
    practice: boolean;
  } | null>(null);
  const [missed, setMissed] = useState<Set<number>>(new Set());
  const missedRef = useRef(missed);
  missedRef.current = missed;
  const clip = useRef(
    null as ReturnType<typeof pickClip>,
  );
  const audio = useAudio();

  const load = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const next = practice
        ? await api.practice('listen', [...served.current])
        : await api.next('listen');
      setItem(next);
      setResult(null);
      setGotIt(null);
      setMissed(new Set());
      audio.reset();
      if (next.type === 'idle') {
        clip.current = null;
        return;
      }
      if (practice) served.current.add(next.concept.id);
      clip.current = next.utterance ? pickClip(next.utterance.clips) : null;
      setPhase(next.type === 'introduce' ? 'introducing' : 'listening');
      // First Exposure shows the word before playing; a review plays immediately.
      if (next.type === 'review' && clip.current) audio.play(clip.current.url);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }, [audio, practice]);

  // `load` is rebuilt every render, so effects that need it hold a ref instead of
  // listing it as a dependency and re-subscribing constantly.
  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    void load();
    // Intentionally once: subsequent items are loaded by `next()`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Switching into practice mid-session should immediately produce the next word.
  const firstRun = useRef(true);
  useEffect(() => {
    if (firstRun.current) {
      firstRun.current = false;
      return;
    }
    void loadRef.current();
  }, [practice]);

  /**
   * While caught up, count down to the next card and resume on its own when one
   * lands. Learning-state cards come back in ten minutes, so during a long session
   * this is the difference between a dead end and a pause.
   */
  useEffect(() => {
    if (!item || item.type !== 'idle' || item.nextDueAt === null) {
      setCountdown(null);
      return;
    }
    const due = item.nextDueAt;
    const tick = () => {
      const remaining = due - Date.now();
      setCountdown(remaining);
      if (remaining <= 0) void loadRef.current();
    };
    tick();
    const id = setInterval(tick, 3000);
    return () => clearInterval(id);
  }, [item]);

  // `useAudio` decides for itself whether this is a replay — the first play of an
  // item never is, regardless of who triggered it.
  const replay = useCallback(() => {
    if (clip.current) audio.play(clip.current.url);
  }, [audio]);

  const commit = useCallback(
    async (understood: boolean) => {
      if (!item || item.type === 'idle' || busy) return;
      setGotIt(understood);
      if (!understood) {
        pendingMiss.current = {
          conceptId: item.concept.id,
          utteranceId: item.utterance?.id ?? null,
          audioId: clip.current?.id ?? null,
          replays: audio.replays,
          latencyMs: audio.latencySince(),
          practice,
        };
        setPhase('revealed');
        return;
      }
      setBusy(true);
      try {
        const res = await api.answer({
          sessionId,
          conceptId: item.concept.id,
          utteranceId: item.utterance?.id ?? null,
          audioId: clip.current?.id ?? null,
          exerciseType: 'listen-commit',
          // Tells the server not to credit an early correct answer with a longer
          // interval. A wrong one still reschedules.
          practice,
          outcome: {
            kind: 'commit',
            gotIt: understood,
            replays: audio.replays,
            latencyMs: audio.latencySince(),
            committedBeforeReveal: true,
          },
        });
        setResult(res);
        setPhase('revealed');
        setReps((n) => n + 1);
        onAnswered?.();
      } catch (e) {
        setError((e as Error).message);
      } finally {
        setBusy(false);
      }
    },
    [item, busy, sessionId, audio, onAnswered, practice],
  );

  /** Send a waiting miss, with whichever words were picked. Safe to call when none is. */
  const flushMiss = useCallback(async () => {
    const p = pendingMiss.current;
    if (!p) return;
    pendingMiss.current = null;
    await api.answer({
      sessionId,
      conceptId: p.conceptId,
      utteranceId: p.utteranceId,
      audioId: p.audioId,
      exerciseType: 'listen-commit',
      practice: p.practice,
      missed: [...missedRef.current],
      outcome: {
        kind: 'commit',
        gotIt: false,
        replays: p.replays,
        latencyMs: p.latencyMs,
        committedBeforeReveal: true,
      },
    });
    setReps((n) => n + 1);
    onAnswered?.();
  }, [sessionId, onAnswered]);

  const flushRef = useRef(flushMiss);
  flushRef.current = flushMiss;

  // Leaving the screen with a miss still waiting must not lose the rep.
  useEffect(() => () => void flushRef.current().catch(() => {}), []);

  const advance = useCallback(async () => {
    if (busy) return;
    try {
      setBusy(true);
      await flushMiss();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
      return;
    }
    await load();
  }, [busy, flushMiss, load]);

  const toggleMissed = useCallback((conceptId: number) => {
    setMissed((prev) => {
      const next = new Set(prev);
      if (next.has(conceptId)) next.delete(conceptId);
      else next.add(conceptId);
      return next;
    });
  }, []);

  /**
   * Accepting a newly introduced word. Sent with no latency so the server grades it
   * `good` rather than `easy` — a word seen once should come back in minutes, not
   * a fortnight.
   */
  const acceptIntroduction = useCallback(async () => {
    if (!item || item.type === 'idle' || busy) return;
    setBusy(true);
    try {
      await api.answer({
        sessionId,
        conceptId: item.concept.id,
        utteranceId: item.utterance?.id ?? null,
        audioId: clip.current?.id ?? null,
        exerciseType: 'first-exposure',
        outcome: {
          kind: 'commit',
          gotIt: true,
          replays: audio.replays,
          latencyMs: null,
          committedBeforeReveal: true,
        },
      });
      setReps((n) => n + 1);
      onAnswered?.();
      await load();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }, [item, busy, sessionId, audio, onAnswered, load]);

  // ── keyboard ──────────────────────────────────────────────────────────────
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      if (e.key === ' ') {
        e.preventDefault();
        replay();
        return;
      }
      if (phase === 'listening') {
        if (e.key === '1') void commit(false);
        if (e.key === '2') void commit(true);
      } else if (phase === 'introducing') {
        if (e.key === 'Enter') void acceptIntroduction();
      } else if (phase === 'revealed') {
        if (e.key === 'Enter') void advance();
        // After a miss, the number keys pick the words that were lost.
        if (gotIt === false && item && item.type !== 'idle' && /^[1-9]$/.test(e.key)) {
          const w = item.words[Number(e.key) - 1];
          if (w) toggleMissed(w.conceptId);
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [phase, replay, commit, acceptIntroduction, advance, gotIt, item, toggleMissed]);

  if (error) {
    return (
      <div className="rounded-xl border border-rose-300/60 bg-rose-50/60 p-6 dark:bg-rose-950/30">
        <p className="font-medium text-rose-800 dark:text-rose-300">Something went wrong</p>
        <p className="mt-1 font-mono text-sm text-rose-700/80 dark:text-rose-400/80">{error}</p>
        <button className="btn mt-4" onClick={() => void load()}>
          Try again
        </button>
      </div>
    );
  }

  if (!item) return <p className="text-stone-500">Loading…</p>;

  if (item.type === 'idle') {
    const mins = countdown === null ? null : Math.max(0, Math.ceil(countdown / 60000));
    return (
      <div className="py-16 text-center">
        {item.cause === 'cap' ? (
          <>
            <p className="text-2xl">That's today's new words.</p>
            <p className="mt-2 text-stone-500">
              Twelve a day is the cap on purpose — each one is weeks of reviews to come.
              Keep going with the words you already have.
            </p>
          </>
        ) : (
          <>
            <p className="text-2xl">Nothing due right now.</p>
            {mins !== null ? (
              <p className="mt-2 text-stone-500">
                Next review in {mins === 0 ? 'under a minute' : `${mins} min`}.
              </p>
            ) : (
              <p className="mt-2 text-stone-500">{item.reason}</p>
            )}
          </>
        )}

        {/* The wall that should never stop a session. Practice draws on everything
            already learned and adds nothing new; a correct answer here does not move
            the schedule, so an hour of it cannot scatter the review dates. */}
        <button className="btn btn-primary mt-6" onClick={() => setPractice(true)}>
          Practice what I know →
        </button>

        <p className="mt-6 text-sm text-stone-500">
          {item.queue.introduced} of {item.queue.total} concepts introduced
          {reps > 0 && ` · ${reps} rep${reps === 1 ? '' : 's'} this session`}
        </p>
        <button className="btn mt-4" onClick={() => void load()}>
          Check again
        </button>
      </div>
    );
  }

  const { concept, utterance } = item;

  /**
   * Which mode is running, stated plainly.
   *
   * Practice looks identical to a review and means something different — nothing new
   * is coming, and correct answers are not moving the schedule. Leaving that implicit
   * would make the drill feel like it had quietly stopped counting.
   */
  const banner = practice ? (
    <div className="mb-6 flex items-center justify-between rounded-lg border border-stone-200 px-3 py-2 text-sm dark:border-stone-800">
      <span className="text-stone-500">
        Practising {item.queue.introduced} known words · no new words, schedule untouched
      </span>
      <button
        className="text-xs underline underline-offset-2 hover:no-underline"
        onClick={() => {
          served.current.clear();
          setPractice(false);
        }}
      >
        back to reviews
      </button>
    </div>
  ) : null;

  // ── First Exposure ────────────────────────────────────────────────────────
  if (phase === 'introducing') {
    return (
      <div>
        <p className="label">New word · {concept.source}</p>
        <p className="hanzi mt-2">{concept.headwordTrad}</p>
        {concept.headwordTrad !== concept.headword && (
          <p className="hanzi-alt">{concept.headword}</p>
        )}
        <p className="pinyin">{concept.pinyin}</p>
        <p className="mt-2 text-xl">{concept.glossEn}</p>

        {utterance && (
          <div className="mt-8 border-t border-stone-200 pt-6 dark:border-stone-800">
            <p className="label">Heard in</p>
            <p className="mt-1 text-2xl leading-relaxed">{utterance.hanziTrad}</p>
            <p className="pinyin">{utterance.pinyin}</p>
            <p className="text-stone-500">{utterance.glossEn}</p>
            <div className="mt-4 flex items-center gap-3">
              <button className="btn" onClick={replay}>
                ▶ Play
              </button>
              {clip.current && (
                <span className="text-xs text-stone-500">{voiceLabel(clip.current)}</span>
              )}
            </div>
          </div>
        )}

        <div className="mt-8">
          <button className="btn btn-primary" disabled={busy} onClick={() => void acceptIntroduction()}>
            Got it — add to rotation
          </button>
          <p className="hint mt-3">
            <kbd>Space</kbd> play · <kbd>Enter</kbd> continue
          </p>
        </div>
      </div>
    );
  }

  // ── Listen & Commit ───────────────────────────────────────────────────────
  return (
    <div>
      {banner}
      {phase === 'listening' ? (
        <>
          <div className="flex flex-col items-center py-10">
            <button
              className="grid h-28 w-28 place-items-center rounded-full border-2 border-amber-700/70 text-4xl text-amber-800 transition hover:bg-amber-700/10 dark:border-amber-500/60 dark:text-amber-400"
              onClick={replay}
              aria-label="Replay"
            >
              ▶
            </button>
            <p className="mt-4 text-sm text-stone-500">
              {audio.replays === 0 ? 'listen' : `${audio.replays} replay${audio.replays > 1 ? 's' : ''}`}
            </p>
          </div>

          <div className="flex justify-center gap-3">
            <button className="btn btn-miss" disabled={busy} onClick={() => void commit(false)}>
              Missed it
            </button>
            <button className="btn btn-got" disabled={busy} onClick={() => void commit(true)}>
              Got it
            </button>
          </div>
          <p className="hint mt-6 text-center">
            <kbd>Space</kbd> replay · <kbd>1</kbd> missed · <kbd>2</kbd> got it
          </p>
          <p className="mt-8 text-center text-xs text-stone-400 dark:text-stone-600">
            Commit before you see the answer — that is what keeps the data honest.
          </p>
        </>
      ) : (
        <div>
          <div className="flex items-baseline justify-between">
            <p className="label">{gotIt ? 'You said: got it' : 'You said: missed it'}</p>
            {result && (
              <p className="text-sm text-stone-500">
                graded <b className="text-stone-700 dark:text-stone-300">{result.grade}</b> · back in{' '}
                {result.intervalDays < 1
                  ? `${Math.round(result.intervalDays * 24 * 60)} min`
                  : `${result.intervalDays} d`}
              </p>
            )}
          </div>

          {utterance && (
            <>
              <p className="hanzi mt-3">{utterance.hanziTrad}</p>
              {utterance.hanziTrad !== utterance.hanzi && (
                <p className="hanzi-alt">{utterance.hanzi}</p>
              )}
              <p className="pinyin">{utterance.pinyin}</p>
              <p className="mt-2 text-xl">{utterance.glossEn}</p>
            </>
          )}

          {gotIt === false && item.words.length > 0 ? (
            <div className="mt-6">
              <p className="label">Which word did you lose?</p>
              <div className="mt-2 flex flex-wrap gap-2">
                {item.words.map((w, i) => {
                  const on = missed.has(w.conceptId);
                  return (
                    <button
                      key={w.conceptId}
                      onClick={() => toggleMissed(w.conceptId)}
                      aria-pressed={on}
                      className={
                        'rounded-lg border px-3 py-2 text-left transition ' +
                        (on
                          ? 'border-rose-500 bg-rose-500/25 ring-1 ring-rose-500'
                          : 'border-stone-200 hover:border-stone-400 dark:border-stone-800 dark:hover:border-stone-600')
                      }
                    >
                      <span className="text-xs text-stone-400">{i + 1}</span>{' '}
                      <span className="text-xl">{w.headwordTrad}</span>{' '}
                      <span className="text-sm text-stone-500">{w.pinyin}</span>
                      <span className="block text-xs text-stone-500">
                        {w.glossEn}
                        {!w.introduced && ' · not taught yet'}
                      </span>
                    </button>
                  );
                })}
              </div>
              <p className="mt-2 text-xs text-stone-500">
                Only the words you pick come back sooner. Pick none if you could not say.
              </p>
            </div>
          ) : (
            <p className="mt-6 text-sm text-stone-500">
              target word{' '}
              <b className="text-stone-700 dark:text-stone-300">{concept.headwordTrad}</b>{' '}
              {concept.pinyin} — {concept.glossEn}
            </p>
          )}

          <div className="mt-6 flex items-center gap-3">
            <button className="btn" onClick={replay}>
              ▶ Again
            </button>
            <button className="btn btn-primary" disabled={busy} onClick={() => void advance()}>
              Next →
            </button>
            {clip.current && (
              <span className="text-xs text-stone-500">{voiceLabel(clip.current)}</span>
            )}
          </div>
          <p className="hint mt-3">
            <kbd>Enter</kbd> next · <kbd>Space</kbd> replay
            {gotIt === false && item.words.length > 0 && (
              <>
                {' '}· <kbd>1</kbd>–<kbd>{Math.min(9, item.words.length)}</kbd> mark a word
              </>
            )}
          </p>
        </div>
      )}
    </div>
  );
}
