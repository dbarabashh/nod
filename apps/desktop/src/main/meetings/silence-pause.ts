import {
  keepRecording,
  silenceStep,
  silenceWarningMs,
  silenceWatch,
  unwarned,
  type SilenceWatch,
} from '@nod/core/transcription';
import type { SilenceWarning } from '../../shared/ipc.ts';

export function silencePauseNote(pausedAfterMs: number): string {
  return `Recording paused after ${Math.round(pausedAfterMs / 60_000)} minutes without speech. Resume to keep recording, or finish the meeting. You can change this in Settings → Audio.`;
}

type Watched = {
  meetingId: string;
  watch: SilenceWatch;
  quietMs: number | null;
  pausing: boolean;
};

// Pauses a recording nobody has spoken in for a while, after a warning the
// person can answer. It owns the warning from first to last, so nothing else
// can cancel or revive one.
export function createSilencePause(options: {
  // Null while the person has turned this off.
  pauseAfterMs: () => number | null;
  recording: () => string | null;
  pause: (meetingId: string, pausedAfterMs: number) => Promise<void>;
  onWarning: (warning: SilenceWarning | null) => void;
}) {
  let watched: Watched | null = null;
  let warning: SilenceWarning | null = null;

  function warn(next: SilenceWarning | null) {
    if (
      next?.meetingId === warning?.meetingId &&
      next?.pauseInMs === warning?.pauseInMs
    ) {
      return;
    }
    warning = next;
    options.onWarning(next);
  }

  function evaluate() {
    const pauseAfterMs = options.pauseAfterMs();
    if (!watched || watched.pausing || pauseAfterMs === null) {
      if (watched) {
        watched.watch = unwarned(watched.watch);
      }
      warn(null);
      return;
    }
    const current = watched;
    const step = silenceStep(current.watch, current.quietMs, {
      pauseAfterMs,
      warnForMs: silenceWarningMs,
    });
    current.watch = step.watch;
    if (step.pause) {
      current.pausing = true;
      current.watch = unwarned(current.watch);
      warn(null);
      void options
        .pause(current.meetingId, pauseAfterMs)
        .catch(() => undefined)
        .finally(() => {
          current.pausing = false;
        });
      return;
    }
    warn(
      step.pauseInMs === null
        ? null
        : { meetingId: current.meetingId, pauseInMs: step.pauseInMs },
    );
  }

  return {
    report: (meetingId: string, quietMs: number | null) => {
      if (options.recording() !== meetingId) {
        return;
      }
      if (watched?.meetingId !== meetingId) {
        watched = { meetingId, watch: silenceWatch, quietMs, pausing: false };
      } else {
        watched.quietMs = quietMs;
      }
      evaluate();
    },
    recordingChanged: () => {
      if (watched && options.recording() !== watched.meetingId) {
        watched = null;
        evaluate();
      }
    },
    settingsChanged: evaluate,
    keep: () => {
      if (watched && warning) {
        watched.watch = keepRecording(watched.quietMs ?? 0);
        evaluate();
      }
    },
    warning: () => warning,
  };
}
