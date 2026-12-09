import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Microphone capture for the speaking drill.
 *
 * The stream is opened once and held for the session rather than per attempt. Asking
 * getUserMedia on every rep costs a few hundred milliseconds and, in some browsers,
 * re-triggers the permission chrome — both of which land squarely between hearing a
 * sentence and repeating it, which is the one moment that has to feel immediate.
 */

export type RecorderState = 'idle' | 'ready' | 'recording' | 'denied' | 'unsupported';

/**
 * Whether the microphone stream is kept open between takes.
 *
 * On desktop, yes — see the hook comment: re-asking per rep puts a few hundred
 * milliseconds between hearing a sentence and repeating it. On a phone, no, for two
 * reasons observed live: a hot microphone switches the device into communication
 * audio mode, which ducks or mutes the sentence playback (audio "stopped working"
 * after the first rep); and phone browsers reclaim the held track anyway, so the
 * next take recorded from a dead stream. Primary pointer is the discriminator — a
 * touchscreen laptop with a mouse still counts as desktop.
 */
const HOLD_STREAM = typeof matchMedia === 'undefined' || matchMedia('(pointer: fine)').matches;

export interface Recording {
  blob: Blob;
  url: string;
  durationMs: number;
  /**
   * Loudest sample seen while recording, 0–1. Null when it could not be measured.
   *
   * A machine with several inputs often has one that is "working" and silent — a
   * virtual device, or a muted one — and the browser records it without complaint.
   * Five takes in a row arrived as 43 kB of digital silence (max −84 dB) while the UI
   * showed a healthy recording. Measuring here is what lets the screen say so at once,
   * and name the device, instead of uploading silence to be told "no speech".
   */
  peak: number | null;
}

/** Below this the take is silence, not quiet speech: about −50 dB. */
export const SILENT_PEAK = 0.003;

const DEVICE_KEY = 'mt.micDeviceId';
const storedDevice = () => {
  try {
    return localStorage.getItem(DEVICE_KEY);
  } catch {
    return null;
  }
};

export function useRecorder() {
  const [state, setState] = useState<RecorderState>('idle');
  const [recording, setRecording] = useState<Recording | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** Inputs the browser offers. Labels are only filled in once access is granted. */
  const [devices, setDevices] = useState<{ id: string; label: string }[]>([]);
  const [deviceId, setDeviceId] = useState<string | null>(storedDevice);
  /** The input actually in use, as the browser names it. */
  const [inputLabel, setInputLabel] = useState<string | null>(null);
  /** Live input level while recording, 0–1. */
  const [level, setLevel] = useState(0);

  const wanted = useRef(deviceId);
  const ctx = useRef<AudioContext | null>(null);

  const stream = useRef<MediaStream | null>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const startedAt = useRef(0);
  /** Revoked on replacement — object URLs are not garbage collected on their own. */
  const lastUrl = useRef<string | null>(null);

  useEffect(() => {
    return () => {
      stream.current?.getTracks().forEach((t) => t.stop());
      if (lastUrl.current) URL.revokeObjectURL(lastUrl.current);
      void ctx.current?.close();
    };
  }, []);

  const arm = useCallback(async () => {
    if (stream.current) {
      // Holding the stream for the session is a desktop luxury. Phone browsers
      // reclaim the microphone between takes — the track flips to 'ended' with no
      // event the UI reacts to — and recording from a dead track produces a few
      // bytes of container tail that the scorer can do nothing with. One take
      // worked, every take after it "failed", and the mic looked on the whole time.
      // A muted track is the same problem in a different state: still "live", and
      // delivering silence — what a device does when the system takes it away.
      if (stream.current.getAudioTracks().some((t) => t.readyState === 'ended' || t.muted)) {
        stream.current.getTracks().forEach((t) => t.stop());
        stream.current = null;
      } else {
        return true;
      }
    }
    if (typeof MediaRecorder === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      setState('unsupported');
      return false;
    }
    try {
      // Browser DSP is left on deliberately. It is tuned for speech, the scorer only
      // reads pitch and phonemes, and a learner's room is not a recording booth.
      const base = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
      try {
        stream.current = await navigator.mediaDevices.getUserMedia({
          audio: wanted.current ? { ...base, deviceId: { exact: wanted.current } } : base,
        });
      } catch (e) {
        // The chosen input has been unplugged. Fall back to the default rather than
        // presenting that as a refusal.
        if (!wanted.current || (e as Error).name !== 'OverconstrainedError') throw e;
        wanted.current = null;
        setDeviceId(null);
        stream.current = await navigator.mediaDevices.getUserMedia({ audio: base });
      }
      setInputLabel(stream.current.getAudioTracks()[0]?.label ?? null);
      const all = await navigator.mediaDevices.enumerateDevices();
      setDevices(
        all
          // 'default' and 'communications' are aliases of entries already in the list.
          .filter((d) => d.kind === 'audioinput' && d.deviceId !== 'default' && d.deviceId !== 'communications')
          .map((d) => ({ id: d.deviceId, label: d.label || 'Microphone' })),
      );
      setState('ready');
      return true;
    } catch (e) {
      setError((e as Error).message);
      setState('denied');
      return false;
    }
  }, []);

  const start = useCallback(async () => {
    if (!(await arm())) return;
    if (recorder.current?.state === 'recording') return;

    // Each recorder owns its chunks. A shared buffer had a race: starting the next
    // take before the previous recorder's onstop fired would wipe or cross-wire the
    // two recordings.
    const chunks: Blob[] = [];
    const mr = new MediaRecorder(stream.current!, {
      mimeType: MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
        ? 'audio/webm;codecs=opus'
        : '',
    });
    mr.ondataavailable = (e) => e.data.size && chunks.push(e.data);

    // Watch the input level for the length of the take. Failure to set this up must
    // never cost the recording, hence the guard and the null peak.
    let peak: number | null = null;
    let stopMeter = () => {};
    try {
      ctx.current ??= new AudioContext();
      void ctx.current.resume();
      const source = ctx.current.createMediaStreamSource(stream.current!);
      const analyser = ctx.current.createAnalyser();
      analyser.fftSize = 1024;
      source.connect(analyser);
      const buf = new Float32Array(analyser.fftSize);
      peak = 0;
      const timer = setInterval(() => {
        analyser.getFloatTimeDomainData(buf);
        let now = 0;
        for (const v of buf) if (Math.abs(v) > now) now = Math.abs(v);
        if (now > peak!) peak = now;
        setLevel(now);
      }, 80);
      stopMeter = () => {
        clearInterval(timer);
        source.disconnect();
        setLevel(0);
      };
    } catch {
      peak = null;
    }

    mr.onstop = () => {
      stopMeter();
      const blob = new Blob(chunks, { type: mr.mimeType || 'audio/webm' });
      if (lastUrl.current) URL.revokeObjectURL(lastUrl.current);
      lastUrl.current = URL.createObjectURL(blob);
      setRecording({ blob, url: lastUrl.current, durationMs: Date.now() - startedAt.current, peak });
      setState('ready');
      if (!HOLD_STREAM) {
        // Give the microphone back so the phone leaves communication mode and
        // sentence playback comes back at full volume. The next take re-arms.
        stream.current?.getTracks().forEach((t) => t.stop());
        stream.current = null;
      }
    };
    recorder.current = mr;
    startedAt.current = Date.now();
    mr.start();
    setState('recording');
  }, [arm]);

  const stop = useCallback(() => {
    if (recorder.current?.state === 'recording') recorder.current.stop();
  }, []);

  const reset = useCallback(() => {
    setRecording(null);
    setError(null);
  }, []);

  /** Switch input. Takes effect at once, so the label on screen is the device in use. */
  const chooseDevice = useCallback(
    async (id: string | null) => {
      if (recorder.current?.state === 'recording') return;
      wanted.current = id;
      setDeviceId(id);
      try {
        if (id) localStorage.setItem(DEVICE_KEY, id);
        else localStorage.removeItem(DEVICE_KEY);
      } catch {
        // Private mode: the choice simply lasts for this page.
      }
      stream.current?.getTracks().forEach((t) => t.stop());
      stream.current = null;
      await arm();
    },
    [arm],
  );

  return {
    state, recording, error, arm, start, stop, reset,
    devices, deviceId, inputLabel, level, chooseDevice,
  };
}
