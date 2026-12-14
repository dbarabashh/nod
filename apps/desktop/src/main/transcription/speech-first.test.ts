import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { createSpeechFirst, Preempted } from './speech-first.ts';

describe('createSpeechFirst', () => {
  it('runs a summary at once when nothing is recorded', async () => {
    const turns = createSpeechFirst();
    assert.equal(await turns.run(async () => 'summary'), 'summary');
  });

  it('holds a summary until the recording ends', async () => {
    const turns = createSpeechFirst();
    const log: string[] = [];
    turns.speechStarted();
    const done = turns.run(async () => {
      log.push('summary');
      return 'summary';
    });
    await Promise.resolve();
    log.push('recording ends');
    turns.speechEnded();
    assert.equal(await done, 'summary');
    assert.deepEqual(log, ['recording ends', 'summary']);
  });

  it('stops a running summary when a recording starts and runs it again after', async () => {
    const turns = createSpeechFirst();
    let attempts = 0;
    let stopped = 0;
    const done = turns.run(async (onStop) => {
      attempts += 1;
      if (attempts === 1) {
        let release: () => void = () => {};
        const halted = new Promise<void>((resolve) => {
          release = resolve;
        });
        onStop(() => {
          stopped += 1;
          release();
        });
        turns.speechStarted();
        await halted;
        throw new Preempted();
      }
      return 'second try';
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(stopped, 1);
    assert.equal(attempts, 1);
    turns.speechEnded();
    assert.equal(await done, 'second try');
    assert.equal(attempts, 2);
  });

  it('gives up on a summary that fails for another reason', async () => {
    const turns = createSpeechFirst();
    let attempts = 0;
    await assert.rejects(
      turns.run(async () => {
        attempts += 1;
        if (attempts > 1) {
          return 'tried again';
        }
        throw new Error('No summary');
      }),
      { message: 'No summary' },
    );
    assert.equal(attempts, 1);
  });

  it('runs one summary at a time', async () => {
    const turns = createSpeechFirst();
    const log: string[] = [];
    let finishFirst: () => void = () => {};
    const first = turns.run(async () => {
      log.push('first starts');
      await new Promise<void>((resolve) => {
        finishFirst = resolve;
      });
      log.push('first ends');
    });
    const second = turns.run(async () => {
      log.push('second starts');
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(log, ['first starts']);
    finishFirst();
    await Promise.all([first, second]);
    assert.deepEqual(log, ['first starts', 'first ends', 'second starts']);
  });

  it('keeps holding a summary when a recording starts as the last one ends', async () => {
    const turns = createSpeechFirst();
    let ran = false;
    turns.speechStarted();
    const done = turns.run(async () => {
      ran = true;
      return 'summary';
    });
    await Promise.resolve();
    turns.speechEnded();
    turns.speechStarted();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(ran, false);
    turns.speechEnded();
    assert.equal(await done, 'summary');
  });
});
