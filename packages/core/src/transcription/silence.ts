import type { Span } from './chunks.ts';

// How far into a stream speech detection has listened, and where the last
// speech it found ended, both from the start of the meeting.
export type Heard = { heardMs: number; spokeMs: number };

// `idleMs` is how long ago, by the clock, the stream's last audio arrived.
export type StreamHearing = Heard & { receivedMs: number; idleMs: number };

export type QuietOptions = {
  // A stream with no audio for this long stopped being captured.
  goneAfterMs: number;
  // Audio waiting this long to be listened to may hold speech.
  maxLagMs: number;
};

export const defaultQuietOptions: QuietOptions = {
  goneAfterMs: 30_000,
  maxLagMs: 4_000,
};

export type SilenceLimits = { pauseAfterMs: number; warnForMs: number };

// `keptAtMs` is the quiet the person already answered for by keeping the
// recording going, `warnedAtMs` the quiet at which the warning began, and
// `lastMs` the quiet last seen.
export type SilenceWatch = {
  keptAtMs: number;
  warnedAtMs: number | null;
  lastMs: number;
};

export type SilenceStep = {
  watch: SilenceWatch;
  pauseInMs: number | null;
  pause: boolean;
};

export const silenceWarningMs = 60_000;

export const silenceWatch: SilenceWatch = {
  keptAtMs: 0,
  warnedAtMs: null,
  lastMs: 0,
};

export function startHearing(offsetMs: number): Heard {
  return { heardMs: offsetMs, spokeMs: offsetMs };
}

export function heardAfter(
  before: Heard,
  baseMs: number,
  bufferMs: number,
  speech: readonly Span[],
): Heard {
  return {
    heardMs: Math.max(before.heardMs, baseMs + bufferMs),
    // Audio dropped before it was listened to may have held speech.
    spokeMs: Math.max(
      before.spokeMs,
      baseMs > before.heardMs ? baseMs : 0,
      ...speech.map((span) => baseMs + span.endMs),
    ),
  };
}

// How long nobody has spoken, counted in recorded audio, so time the computer
// slept through doesn't count. Null when that isn't known: no stream has
// audio, or audio still waiting to be listened to may hold speech.
export function quietMs(
  streams: readonly StreamHearing[],
  options: QuietOptions = defaultQuietOptions,
): number | null {
  const captured = streams.filter(
    (stream) => stream.idleMs <= options.goneAfterMs,
  );
  if (
    captured.length === 0 ||
    captured.some(
      (stream) => stream.receivedMs - stream.heardMs > options.maxLagMs,
    )
  ) {
    return null;
  }
  return Math.max(
    0,
    Math.min(...captured.map((stream) => stream.heardMs - stream.spokeMs)),
  );
}

// The pause always follows a whole warning that was never taken back: quiet
// that is already past the limit when it becomes known (a stream stopped, a
// shorter limit was chosen, the transcript caught up) starts the warning,
// never the pause.
export function silenceStep(
  watch: SilenceWatch,
  quiet: number | null,
  limits: SilenceLimits,
): SilenceStep {
  if (quiet === null) {
    return { watch: unwarned(watch), pauseInMs: null, pause: false };
  }
  const keptAtMs = quiet < watch.keptAtMs ? 0 : watch.keptAtMs;
  if (quiet - keptAtMs < limits.pauseAfterMs - limits.warnForMs) {
    return {
      watch: { keptAtMs, warnedAtMs: null, lastMs: quiet },
      pauseInMs: null,
      pause: false,
    };
  }
  const warnedAtMs =
    watch.warnedAtMs !== null && quiet >= watch.lastMs
      ? watch.warnedAtMs
      : quiet;
  const leftMs = warnedAtMs + limits.warnForMs - quiet;
  return {
    watch: { keptAtMs, warnedAtMs, lastMs: quiet },
    pauseInMs: leftMs > 0 ? leftMs : null,
    pause: leftMs <= 0,
  };
}

export function unwarned(watch: SilenceWatch): SilenceWatch {
  return { ...watch, warnedAtMs: null };
}

export function keepRecording(quiet: number): SilenceWatch {
  return { keptAtMs: quiet, warnedAtMs: null, lastMs: quiet };
}
