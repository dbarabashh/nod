import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { pauseCountdown } from './pause-countdown.ts';

describe('pauseCountdown', () => {
  it('counts whole seconds down from what main reported', () => {
    assert.equal(pauseCountdown(60_000, 0), 'Pausing in 60 s');
    assert.equal(pauseCountdown(60_000, 14_200), 'Pausing in 46 s');
    assert.equal(pauseCountdown(1_000, 999), 'Pausing in 1 s');
  });

  it('stops at zero when the pause is late', () => {
    assert.equal(pauseCountdown(2_000, 2_000), 'Pausing…');
    assert.equal(pauseCountdown(2_000, 9_000), 'Pausing…');
  });
});
