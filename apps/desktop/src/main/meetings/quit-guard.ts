export type QuitGuard = {
  // `quietly`: no window is left to ask from, as when the last one closed on
  // Windows and Linux, so the transcript is waited for without asking.
  request: (quietly: boolean) => void;
  // Nod was opened again while it waited quietly: the user is back, so the
  // quit is off.
  reopened: () => void;
  pending: () => boolean;
};

type Outcome = 'exit' | 'stay';

// The audio of a meeting's last minutes is never stored, and on a slow
// computer transcription falls behind the recording; quitting before it
// catches up loses that part of the transcript for good. So a quit waits for
// it, and asks whether to cut the wait short or not to quit after all.
export function createQuitGuard(options: {
  pause: () => Promise<void>;
  recording: () => boolean;
  transcribing: () => boolean;
  transcribed: () => Promise<void>;
  // Resolves to true to quit without the rest of the transcript, false to
  // keep Nod running. `stoppedRecording`: the quit ended a recording.
  askQuitNow: (stoppedRecording: boolean) => Promise<boolean>;
  wait: (ms: number) => Promise<void>;
  graceMs: number;
  exit: () => void;
}): QuitGuard {
  let quitting = false;
  let exiting = false;
  let attempt = 0;
  let decide: ((outcome: Outcome) => void) | null = null;
  let asking = false;
  let askWhenDue = false;
  let quiet = false;
  let stoppedRecording = false;

  // A quit that was called off stops pausing recordings started after it.
  async function finished(current: number): Promise<void> {
    let paused: boolean;
    do {
      paused = await options.pause().then(
        () => true,
        () => false,
      );
      await options.transcribed();
    } while (
      current === attempt &&
      paused &&
      (options.recording() || options.transcribing())
    );
  }

  async function ask(): Promise<void> {
    if (decide === null) {
      askWhenDue = true;
      return;
    }
    if (asking || exiting) {
      return;
    }
    asking = true;
    const current = attempt;
    const quitNow = await Promise.resolve()
      .then(() => options.askQuitNow(stoppedRecording))
      .catch(() => true)
      .finally(() => {
        asking = false;
      });
    if (current === attempt) {
      decide?.(quitNow ? 'exit' : 'stay');
    }
  }

  async function run(current: number, quietly: boolean): Promise<Outcome> {
    const done = finished(current).then((): Outcome => 'exit');
    const early = await Promise.race([
      done.then(() => true),
      options.wait(options.graceMs).then(() => false),
    ]);
    // Past the grace period with nothing left to transcribe, whatever still
    // holds the pause up can't lose a word.
    if (early || (!options.recording() && !options.transcribing())) {
      return 'exit';
    }
    const decided = new Promise<Outcome>((resolve) => {
      decide = resolve;
    });
    if (!quietly || askWhenDue) {
      void ask();
    }
    return Promise.race([done, decided]);
  }

  function callOff() {
    attempt += 1;
    quitting = false;
    decide = null;
    askWhenDue = false;
  }

  return {
    request: (quietly) => {
      if (quitting) {
        if (!quietly) {
          quiet = false;
          void ask();
        }
        return;
      }
      quitting = true;
      quiet = quietly;
      stoppedRecording = options.recording();
      attempt += 1;
      const current = attempt;
      void run(current, quietly).then((outcome) => {
        if (current !== attempt) {
          return;
        }
        if (outcome === 'exit') {
          exiting = true;
          options.exit();
          return;
        }
        callOff();
      });
    },
    reopened: () => {
      if (quitting && quiet && !exiting) {
        callOff();
      }
    },
    pending: () => quitting,
  };
}
