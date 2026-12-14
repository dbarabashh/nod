import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { sealedWithBuiltInKey } from './built-in-key.ts';

describe('sealedWithBuiltInKey', () => {
  it('flags Linux output sealed without a keyring', () => {
    assert.equal(sealedWithBuiltInKey('linux', Buffer.from('v10abc')), true);
  });

  it('accepts a Linux keyring and every other platform', () => {
    assert.equal(sealedWithBuiltInKey('linux', Buffer.from('v11abc')), false);
    assert.equal(sealedWithBuiltInKey('darwin', Buffer.from('v10abc')), false);
    assert.equal(sealedWithBuiltInKey('win32', Buffer.from('v10abc')), false);
  });
});
