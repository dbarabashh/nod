import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { peerStoppedLine } from './stopped.ts';

describe('peerStoppedLine', () => {
  it('says when they stopped, and that the notes stay', () => {
    assert.equal(
      peerStoppedLine(1_796_400_000_000, (at) => `day ${at}`),
      'Stopped sharing with you on day 1796400000000. The notes you got stay on this computer.',
    );
  });
});
