import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { bytesOf } from '../crypto/index.ts';
import {
  emptyLocalState,
  encodeLocalState,
  parseLocalState,
} from './team-floors.ts';

describe('local sharing state', () => {
  it('keeps the stops a device still has to say, and drops what isn’t an identity', () => {
    const peer = 'ab'.repeat(32);
    assert.deepEqual(
      parseLocalState(
        encodeLocalState({ ...emptyLocalState(), pendingStops: [peer] }),
      ).pendingStops,
      [peer],
    );
    assert.deepEqual(
      parseLocalState(
        bytesOf(JSON.stringify({ schema: 1, pendingStops: [peer, 'nope', 7] })),
      ).pendingStops,
      [peer],
    );
    assert.deepEqual(
      parseLocalState(bytesOf('{"schema":1,"warnedAt":{}}')).pendingStops,
      [],
    );
  });
});
