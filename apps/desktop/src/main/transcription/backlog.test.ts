import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { backlogChanges } from './backlog.ts';

describe('backlogChanges', () => {
  it('reports a meeting by its slower speaker, in whole seconds', () => {
    assert.deepEqual(
      backlogChanges(
        [
          { meetingId: 'm1', endMs: 600_000, doneMs: 580_000 },
          { meetingId: 'm1', endMs: 600_000, doneMs: 119_200 },
        ],
        new Map(),
      ),
      {
        changes: [{ meetingId: 'm1', leftMs: 481_000 }],
        reported: new Map([['m1', 481_000]]),
      },
    );
  });

  it('stays quiet about the few seconds every buffer holds', () => {
    assert.deepEqual(
      backlogChanges(
        [{ meetingId: 'm1', endMs: 10_000, doneMs: 6_000 }],
        new Map(),
      ),
      { changes: [], reported: new Map() },
    );
  });

  it('reports only what changed', () => {
    assert.deepEqual(
      backlogChanges(
        [{ meetingId: 'm1', endMs: 90_000, doneMs: 30_000 }],
        new Map([['m1', 60_000]]),
      ).changes,
      [],
    );
  });

  it('reports 0 once a meeting caught up or its streams are gone', () => {
    assert.deepEqual(
      backlogChanges(
        [{ meetingId: 'm1', endMs: 90_000, doneMs: 89_000 }],
        new Map([
          ['m1', 60_000],
          ['m2', 30_000],
        ]),
      ),
      {
        changes: [
          { meetingId: 'm1', leftMs: 0 },
          { meetingId: 'm2', leftMs: 0 },
        ],
        reported: new Map(),
      },
    );
  });
});
