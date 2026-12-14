import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { createBacklog, timeLeft } from './backlog.ts';

describe('transcript backlog', () => {
  it('tells only of changes, and forgets a meeting once it has caught up', () => {
    const seen: unknown[] = [];
    const backlog = createBacklog((list) => seen.push(list));
    backlog.report('m1', 0);
    backlog.report('m1', 5_000);
    backlog.report('m1', 5_000);
    backlog.report('m2', 90_000);
    assert.equal(backlog.longestMs(), 90_000);
    backlog.report('m2', 0);
    assert.deepEqual(seen, [
      [{ meetingId: 'm1', leftMs: 5_000 }],
      [
        { meetingId: 'm1', leftMs: 5_000 },
        { meetingId: 'm2', leftMs: 90_000 },
      ],
      [{ meetingId: 'm1', leftMs: 5_000 }],
    ]);
    assert.equal(backlog.longestMs(), 5_000);
  });

  it('says how long is left in whole minutes', () => {
    assert.equal(timeLeft(20_000), 'less than a minute');
    assert.equal(timeLeft(70_000), 'about a minute');
    assert.equal(timeLeft(372_000), 'about 6 minutes');
  });
});
