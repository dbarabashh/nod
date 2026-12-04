import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { randomKey } from './aead.ts';
import { fromHex } from './encoding.ts';
import { identityOf } from './identity.ts';
import { encapsulateWithCoins } from './kem.ts';
import {
  hybridWrapLength,
  unwrapKey,
  unwrapKeyForKem,
  wrapKey,
  wrapKeyForKem,
} from './wrap.ts';

const alice = identityOf(new Uint8Array(32).fill(1));
const bob = identityOf(new Uint8Array(32).fill(2));
const context = 'nod:wrap:vault-a:requestAccept:gen-1:recipient';

describe('key wrap', () => {
  it('hands a key to one person, who gets it back exactly', () => {
    const key = randomKey();
    const wrapped = wrapKey(bob.wrappingPublicKey, key, context);
    assert.deepEqual(unwrapKey(bob.wrappingKey, wrapped, context), key);
    assert.equal(wrapped.length, 32 + 32 + 16);
    assert.equal(Buffer.from(wrapped).includes(Buffer.from(key)), false);
  });

  it('uses a fresh ephemeral key every time', () => {
    const key = randomKey();
    assert.notDeepEqual(
      wrapKey(bob.wrappingPublicKey, key, context),
      wrapKey(bob.wrappingPublicKey, key, context),
    );
  });

  it('opens for nobody else, in no other context, and not when changed', () => {
    const key = randomKey();
    const wrapped = wrapKey(bob.wrappingPublicKey, key, context);
    assert.throws(
      () => unwrapKey(alice.wrappingKey, wrapped, context),
      /could not be opened/,
    );
    assert.throws(
      () => unwrapKey(bob.wrappingKey, wrapped, `${context}-other`),
      /could not be opened/,
    );
    const flipped = wrapped.slice();
    flipped[40] = (flipped[40] ?? 0) ^ 1;
    assert.throws(() => unwrapKey(bob.wrappingKey, flipped, context));
    assert.throws(() =>
      unwrapKey(bob.wrappingKey, wrapped.subarray(0, 40), context),
    );
  });
});

describe('hybrid key wrap', () => {
  const v2Context = 'nod:wrap:v2:vault-a:requestAccept:gen-1:recipient:kem';

  it('hands a key to one person, who gets it back exactly', () => {
    const key = randomKey();
    const wrapped = wrapKeyForKem(bob.kemPublicKey, key, v2Context);
    assert.equal(wrapped.length, 1168);
    assert.equal(hybridWrapLength, 1168);
    assert.deepEqual(
      unwrapKeyForKem(bob.kemSecretKey, wrapped, v2Context),
      key,
    );
    assert.equal(Buffer.from(wrapped).includes(Buffer.from(key)), false);
  });

  it('encapsulates afresh every time, since the nonce is fixed', () => {
    const key = randomKey();
    const first = wrapKeyForKem(bob.kemPublicKey, key, v2Context);
    const second = wrapKeyForKem(bob.kemPublicKey, key, v2Context);
    assert.notDeepEqual(first.subarray(0, 1120), second.subarray(0, 1120));
    assert.notDeepEqual(first.subarray(1120), second.subarray(1120));
  });

  it('opens only for its recipient, in its context, unchanged', () => {
    const wrapped = wrapKeyForKem(bob.kemPublicKey, randomKey(), v2Context);
    assert.throws(
      () => unwrapKeyForKem(alice.kemSecretKey, wrapped, v2Context),
      /could not be opened/,
    );
    assert.throws(
      () => unwrapKeyForKem(bob.kemSecretKey, wrapped, `${v2Context}x`),
      /could not be opened/,
    );
    for (const at of [0, 1119, 1120, 1167]) {
      const changed = wrapped.slice();
      changed[at] = (changed[at] ?? 0) ^ 1;
      assert.throws(
        () => unwrapKeyForKem(bob.kemSecretKey, changed, v2Context),
        /could not be opened/,
      );
    }
    assert.throws(
      () =>
        unwrapKeyForKem(bob.kemSecretKey, wrapped.subarray(0, 1135), v2Context),
      /could not be opened/,
    );
  });

  it('opens a wrap whose key and tag were made apart from this code', () => {
    const { cipherText } = encapsulateWithCoins(
      bob.kemPublicKey,
      new Uint8Array(64).fill(5),
    );
    // AES-256-GCM of the key 0x09 * 32 under HKDF-SHA256(shared secret,
    // 'nod:vault', 'wrap:v2' || SHA-256(ciphertext)), zero nonce, the context
    // as associated data: computed once with node:crypto.
    const body = fromHex(
      '41301ad6f8ecd87c7e2f51523a0b757308fdcba8cdf9fe10b6a7c48e6b2507ed937cd0d002bb514a68cd2b924f95f76c',
    );
    const wrapped = new Uint8Array([...cipherText, ...body]);
    assert.deepEqual(
      unwrapKeyForKem(bob.kemSecretKey, wrapped, v2Context),
      new Uint8Array(32).fill(9),
    );
  });
});
