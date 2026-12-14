import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { createQuitGuard } from './quit-guard.ts';

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function setup(options: {
  transcribing: boolean;
  failAsk?: boolean;
  throwAsk?: boolean;
  stuckPause?: boolean;
}) {
  const events: string[] = [];
  let transcribing = options.transcribing;
  let recording = false;
  let finishTranscript = () => {};
  let transcript = transcribing
    ? new Promise<void>((resolve) => {
        finishTranscript = () => {
          transcribing = false;
          resolve();
        };
      })
    : Promise.resolve();
  let endGrace = () => {};
  let answer = (_quitNow: boolean) => {};
  const guard = createQuitGuard({
    pause: async () => {
      events.push('pause');
      if (options.stuckPause) {
        await new Promise(() => {});
      }
      recording = false;
    },
    recording: () => recording,
    transcribing: () => transcribing,
    transcribed: () => transcript,
    askQuitNow: (stoppedRecording) => {
      events.push(stoppedRecording ? 'ask after recording' : 'ask');
      if (options.throwAsk) {
        throw new Error('no window');
      }
      if (options.failAsk) {
        return Promise.reject(new Error('no window'));
      }
      return new Promise((resolve) => {
        answer = resolve;
      });
    },
    wait: () =>
      new Promise((resolve) => {
        endGrace = resolve;
      }),
    graceMs: 10_000,
    exit: () => {
      events.push('exit');
    },
  });
  return {
    guard,
    events,
    finishTranscript: () => finishTranscript(),
    endGrace: () => endGrace(),
    answer: (quitNow: boolean) => answer(quitNow),
    pauseNewMeetingWhileWaiting: () => {
      transcribing = true;
      transcript = new Promise<void>((resolve) => {
        finishTranscript = () => {
          transcribing = false;
          resolve();
        };
      });
    },
    startRecordingWithTranscript: () => {
      recording = true;
      transcribing = true;
      transcript = new Promise<void>((resolve) => {
        finishTranscript = () => {
          transcribing = false;
          resolve();
        };
      });
    },
  };
}

describe('createQuitGuard', () => {
  it('exits at once when no transcript is left to write', async () => {
    const { guard, events } = setup({ transcribing: false });
    guard.request(false);
    await settle();
    assert.deepEqual(events, ['pause', 'exit']);
  });

  it('asks after the grace period, and keeps running when told not to quit', async () => {
    const { guard, events, endGrace, answer, finishTranscript } = setup({
      transcribing: true,
    });
    guard.request(false);
    await settle();
    assert.deepEqual(events, ['pause']);
    endGrace();
    await settle();
    assert.deepEqual(events, ['pause', 'ask']);
    answer(false);
    await settle();
    assert.equal(guard.pending(), false);
    finishTranscript();
    await settle();
    assert.deepEqual(events, ['pause', 'ask']);
  });

  it('stops pausing recordings once a quit was called off, and asks again on the next one', async () => {
    const {
      guard,
      events,
      endGrace,
      answer,
      finishTranscript,
      startRecordingWithTranscript,
    } = setup({ transcribing: true });
    guard.request(false);
    endGrace();
    await settle();
    answer(false);
    await settle();
    finishTranscript();
    startRecordingWithTranscript();
    await settle();
    assert.deepEqual(events, ['pause', 'ask']);
    guard.request(false);
    await settle();
    assert.equal(guard.pending(), true);
    assert.deepEqual(events, ['pause', 'ask', 'pause']);
    endGrace();
    await settle();
    assert.deepEqual(events, ['pause', 'ask', 'pause', 'ask after recording']);
  });

  it('opens one question however often quit is asked for', async () => {
    const { guard, events, endGrace } = setup({ transcribing: true });
    guard.request(false);
    endGrace();
    await settle();
    guard.request(false);
    guard.request(false);
    await settle();
    assert.deepEqual(events, ['pause', 'ask']);
  });

  it('calls a quiet quit off when Nod is opened again', async () => {
    const { guard, events, endGrace, finishTranscript } = setup({
      transcribing: true,
    });
    guard.request(true);
    await settle();
    guard.reopened();
    assert.equal(guard.pending(), false);
    endGrace();
    finishTranscript();
    await settle();
    assert.deepEqual(events, ['pause']);
  });

  it('keeps an explicit quit asked for during a quiet one when Nod is opened again', async () => {
    const { guard, events, endGrace, answer } = setup({ transcribing: true });
    guard.request(true);
    guard.request(false);
    endGrace();
    await settle();
    guard.reopened();
    answer(true);
    await settle();
    assert.deepEqual(events, ['pause', 'ask', 'exit']);
  });

  it('exits when asking throws before it can show anything', async () => {
    const { guard, events, endGrace } = setup({
      transcribing: true,
      throwAsk: true,
    });
    guard.request(false);
    endGrace();
    await settle();
    assert.deepEqual(events, ['pause', 'ask', 'exit']);
  });

  it('exits after the grace period when nothing is transcribed, even if the pause is stuck', async () => {
    const { guard, events, endGrace } = setup({
      transcribing: false,
      stuckPause: true,
    });
    guard.request(true);
    await settle();
    assert.deepEqual(events, ['pause']);
    endGrace();
    await settle();
    assert.deepEqual(events, ['pause', 'exit']);
  });

  it('exits without the rest of the transcript when told to quit now', async () => {
    const { guard, events, endGrace, answer } = setup({ transcribing: true });
    guard.request(false);
    endGrace();
    await settle();
    answer(true);
    await settle();
    assert.deepEqual(events, ['pause', 'ask', 'exit']);
  });

  it('waits without asking when no window is left, until a later quit asks', async () => {
    const { guard, events, endGrace, answer } = setup({ transcribing: true });
    guard.request(true);
    endGrace();
    await settle();
    assert.deepEqual(events, ['pause']);
    guard.request(false);
    await settle();
    assert.deepEqual(events, ['pause', 'ask']);
    answer(true);
    await settle();
    assert.deepEqual(events, ['pause', 'ask', 'exit']);
  });

  it('pauses a recording started while it waits, and waits for that transcript too', async () => {
    const { guard, events, finishTranscript, startRecordingWithTranscript } =
      setup({ transcribing: true });
    guard.request(true);
    await settle();
    finishTranscript();
    startRecordingWithTranscript();
    await settle();
    assert.deepEqual(events, ['pause', 'pause']);
    finishTranscript();
    await settle();
    assert.deepEqual(events, ['pause', 'pause', 'exit']);
  });

  it('asks after the grace period when a quit came while it waited quietly', async () => {
    const { guard, events, endGrace } = setup({ transcribing: true });
    guard.request(true);
    guard.request(false);
    await settle();
    assert.deepEqual(events, ['pause']);
    endGrace();
    await settle();
    assert.deepEqual(events, ['pause', 'ask']);
  });

  it('exits when the transcript is done while the question is still open', async () => {
    const { guard, events, endGrace, finishTranscript } = setup({
      transcribing: true,
    });
    guard.request(false);
    endGrace();
    await settle();
    finishTranscript();
    await settle();
    assert.deepEqual(events, ['pause', 'ask', 'exit']);
  });

  it('exits when the question can’t be shown', async () => {
    const { guard, events, endGrace } = setup({
      transcribing: true,
      failAsk: true,
    });
    guard.request(false);
    endGrace();
    await settle();
    assert.deepEqual(events, ['pause', 'ask', 'exit']);
  });

  it('waits again for a transcript that began after it last looked', async () => {
    const { guard, events, finishTranscript, pauseNewMeetingWhileWaiting } =
      setup({ transcribing: true });
    guard.request(true);
    await settle();
    finishTranscript();
    pauseNewMeetingWhileWaiting();
    await settle();
    assert.deepEqual(events, ['pause', 'pause']);
    finishTranscript();
    await settle();
    assert.deepEqual(events, ['pause', 'pause', 'exit']);
  });

  it('exits only once when asked to quit again', async () => {
    const { guard, events } = setup({ transcribing: false });
    guard.request(false);
    guard.request(false);
    await settle();
    assert.deepEqual(events, ['pause', 'exit']);
  });
});
