import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import type { VaultProtection } from '../../../../shared/ipc.ts';
import { protectionLine } from './protection.ts';

const labels: Record<string, string> = {
  a: 'Sam',
  b: 'Olga',
  c: 'Ann',
  d: 'Lee',
  e: 'Kim',
};

function labelOf(identity: string): string {
  return labels[identity] ?? 'your other devices';
}

function waiting(
  waitingFor: string[],
  relaySupports: boolean | null = true,
): VaultProtection {
  return { postQuantum: false, relaySupports, waitingFor };
}

describe('protectionLine', () => {
  it('says a post-quantum vault is protected, whatever else it reports', () => {
    assert.equal(
      protectionLine(
        { postQuantum: true, relaySupports: false, waitingFor: ['a'] },
        labelOf,
      ),
      'Post-quantum protected.',
    );
  });

  it('names the relay before the people when the relay can’t take the new formats', () => {
    assert.equal(
      protectionLine(waiting(['a'], false), labelOf),
      'Encrypted end to end. This relay doesn’t support post-quantum protection yet.',
    );
  });

  it('names who it waits for, once each, while the relay hasn’t answered', () => {
    assert.equal(
      protectionLine(waiting(['a', 'x', 'b', 'y'], null), labelOf),
      'Encrypted end to end. Not yet post-quantum protected: waiting to hear from Sam, your other devices, and Olga.',
    );
  });

  it('names one person alone', () => {
    assert.equal(
      protectionLine(waiting(['b']), labelOf),
      'Encrypted end to end. Not yet post-quantum protected: waiting to hear from Olga.',
    );
  });

  it('counts the rest past three names', () => {
    assert.equal(
      protectionLine(waiting(['a', 'b', 'c', 'd', 'e']), labelOf),
      'Encrypted end to end. Not yet post-quantum protected: waiting to hear from Sam, Olga, Ann, and 2 more.',
    );
  });

  it('stays calm when it waits for nobody it can name', () => {
    assert.equal(
      protectionLine(waiting([]), labelOf),
      'Encrypted end to end. Not yet post-quantum protected.',
    );
  });
});
