export class Preempted extends Error {
  constructor() {
    super('Speech came first');
  }
}

// A summary can take minutes on a slow processor, and a meeting's audio
// can't wait that long, so summaries run one at a time, only while nothing is
// recorded, and start over once the recording ends.
export function createSpeechFirst() {
  let speaking = false;
  let quiet: Array<() => void> = [];
  let stop: (() => void) | null = null;
  let tail: Promise<unknown> = Promise.resolve();

  const whenQuiet = (): Promise<void> =>
    new Promise((resolve) => {
      quiet.push(resolve);
    });

  async function attempt<T>(
    job: (onStop: (stopJob: () => void) => void) => Promise<T>,
  ): Promise<T> {
    for (;;) {
      while (speaking) {
        await whenQuiet();
      }
      try {
        return await job((stopJob) => {
          stop = stopJob;
        });
      } catch (error) {
        if (!(error instanceof Preempted)) {
          throw error;
        }
      } finally {
        stop = null;
      }
    }
  }

  return {
    speechStarted: () => {
      speaking = true;
      stop?.();
    },
    speechEnded: () => {
      speaking = false;
      const waiting = quiet;
      quiet = [];
      for (const resolve of waiting) {
        resolve();
      }
    },
    run: <T>(
      job: (onStop: (stopJob: () => void) => void) => Promise<T>,
    ): Promise<T> => {
      const turn = tail.then(() => attempt(job));
      tail = turn.catch(() => undefined);
      return turn;
    },
  };
}
