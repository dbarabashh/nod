import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { finishedShare, timeLeft } from './time-left.ts';

describe('time left to transcribe', () => {
  it('says how long is left in whole minutes', () => {
    assert.equal(timeLeft(20_000), 'less than a minute');
    assert.equal(timeLeft(70_000), 'about a minute');
    assert.equal(timeLeft(372_000), 'about 6 minutes');
  });

  it('measures progress against the most that was left', () => {
    assert.equal(finishedShare(120_000, 480_000), 0.75);
    assert.equal(finishedShare(0, 480_000), 1);
    assert.equal(finishedShare(0, 0), 1);
    assert.equal(finishedShare(500_000, 480_000), 0);
  });
});
