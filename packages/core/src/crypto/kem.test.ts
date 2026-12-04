import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { sha256 } from '@noble/hashes/sha2.js';
import { fromHex, toHex } from './encoding.ts';
import {
  decapsulate,
  encapsulate,
  encapsulateWithCoins,
  isUsableKemPublicKey,
  kemCipherTextLength,
  kemKeyPairFromSeed,
  kemPublicKeyLength,
} from './kem.ts';

// Appendix C of draft-connolly-cfrg-xwing-kem-10. The public key and the
// ciphertext are given by their SHA-256, to keep 2.3 KB of hex per case out
// of the repository.
const vectors = [
  {
    seed: '7f9c2ba4e88f827d616045507605853ed73b8093f6efbc88eb1a6eacfa66ef26',
    eseed:
      '3cb1eea988004b93103cfb0aeefd2a686e01fa4a58e8a3639ca8a1e3f9ae57e235b8cc873c23dc62b8d260169afa2f75ab916a58d974918835d25e6a435085b2',
    pkSha256:
      '2e816deebcd76c5c80d0cd2d174478871658e8e2ff42bc9d4a6e486372e856bb',
    ctSha256:
      '17cd532d657e44c897ca6583e548a5424fc70bf54f99515a4d2bcf99e3469f33',
    ss: 'd2df0522128f09dd8e2c92b1e905c793d8f57a54c3da25861f10bf4ca613e384',
  },
  {
    seed: 'badfd6dfaac359a5efbb7bcc4b59d538df9a04302e10c8bc1cbf1a0b3a5120ea',
    eseed:
      '17cda7cfad765f5623474d368ccca8af0007cd9f5e4c849f167a580b14aabdefaee7eef47cb0fca9767be1fda69419dfb927e9df07348b196691abaeb580b32d',
    pkSha256:
      'c42ba5f8430d7d2c83739338203819f090e8303ce9c8b02107c272bfa5376916',
    ctSha256:
      '1661ea86d608a1924ba30840cb0a65f13ae051e3aec9cf0f064efc0bc92f2154',
    ss: 'f2e86241c64d60f6649fbc6c5b7d17180b780a3f34355e64a85749949c45f150',
  },
  {
    seed: 'ef58538b8d23f87732ea63b02b4fa0f4873360e2841928cd60dd4cee8cc0d4c9',
    eseed:
      '22a96188d032675c8ac850933c7aff1533b94c834adbb69c6115bad4692d8619f90b0cdf8a7b9c264029ac185b70b83f2801f2f4b3f70c593ea3aeeb613a7f1b',
    pkSha256:
      '6b080d6b84f095342092fa7a22423e58bd681397ad0ef00eac92bd254db4fa95',
    ctSha256:
      'd3ca5578500344b5896cffc4fd740c9311946b82951df155e6fd86a7966b43c6',
    ss: '953f7f4e8c5b5049bdc771d1dffada0dd961477d1a2ae0988baa7ea6898d893f',
  },
];

describe('X-Wing', () => {
  for (const [index, vector] of vectors.entries()) {
    it(`matches test vector ${index + 1} of the draft`, () => {
      const { publicKey, secretKey } = kemKeyPairFromSeed(fromHex(vector.seed));
      assert.equal(toHex(sha256(publicKey)), vector.pkSha256);
      const { cipherText, sharedSecret } = encapsulateWithCoins(
        publicKey,
        fromHex(vector.eseed),
      );
      assert.equal(toHex(sha256(cipherText)), vector.ctSha256);
      assert.equal(toHex(sharedSecret), vector.ss);
      assert.equal(toHex(decapsulate(cipherText, secretKey)), vector.ss);
    });
  }

  it('gives every encapsulation fresh coins', () => {
    const { publicKey, secretKey } = kemKeyPairFromSeed(
      new Uint8Array(32).fill(1),
    );
    const first = encapsulate(publicKey);
    const second = encapsulate(publicKey);
    assert.notDeepEqual(first.cipherText, second.cipherText);
    assert.notDeepEqual(first.sharedSecret, second.sharedSecret);
    assert.deepEqual(
      decapsulate(second.cipherText, secretKey),
      second.sharedSecret,
    );
  });

  it('yields an unrelated secret for a changed ciphertext instead of failing', () => {
    const { publicKey, secretKey } = kemKeyPairFromSeed(
      new Uint8Array(32).fill(2),
    );
    const { cipherText, sharedSecret } = encapsulate(publicKey);
    const flipped = cipherText.slice();
    flipped[0] = (flipped[0] ?? 0) ^ 1;
    assert.notDeepEqual(decapsulate(flipped, secretKey), sharedSecret);
  });

  it('refuses inputs of the wrong length', () => {
    const { publicKey, secretKey } = kemKeyPairFromSeed(
      new Uint8Array(32).fill(3),
    );
    assert.throws(() => kemKeyPairFromSeed(new Uint8Array(31)), /32 bytes/);
    assert.throws(() => encapsulate(publicKey.subarray(1)), /1216 bytes/);
    assert.throws(
      () => encapsulateWithCoins(publicKey, new Uint8Array(32)),
      /64 bytes/,
    );
    assert.throws(
      () => decapsulate(new Uint8Array(kemCipherTextLength - 1), secretKey),
      /1120 bytes/,
    );
    const { cipherText } = encapsulate(publicKey);
    assert.throws(
      () => decapsulate(cipherText, secretKey.subarray(1)),
      /32 bytes/,
    );
  });

  it('tells a usable public key from one no encapsulation works for', () => {
    const { publicKey } = kemKeyPairFromSeed(new Uint8Array(32).fill(4));
    assert.equal(isUsableKemPublicKey(publicKey), true);
    assert.equal(isUsableKemPublicKey(publicKey.subarray(1)), false);

    const smallOrderX25519 = publicKey.slice();
    smallOrderX25519.fill(0, kemPublicKeyLength - 32);
    assert.equal(isUsableKemPublicKey(smallOrderX25519), false);

    const topBitSet = publicKey.slice();
    topBitSet[kemPublicKeyLength - 1] =
      (topBitSet[kemPublicKeyLength - 1] ?? 0) | 0x80;
    assert.equal(isUsableKemPublicKey(topBitSet), false);

    const fiveAbovePrime = publicKey.slice();
    fiveAbovePrime.fill(0xff, kemPublicKeyLength - 32);
    fiveAbovePrime[kemPublicKeyLength - 32] = 0xf2;
    fiveAbovePrime[kemPublicKeyLength - 1] = 0x7f;
    assert.equal(isUsableKemPublicKey(fiveAbovePrime), false);

    const twoAbovePrime = fiveAbovePrime.slice();
    twoAbovePrime[kemPublicKeyLength - 32] = 0xef;
    assert.equal(isUsableKemPublicKey(twoAbovePrime), false);

    const five = publicKey.slice();
    five.fill(0, kemPublicKeyLength - 32);
    five[kemPublicKeyLength - 32] = 5;
    assert.equal(isUsableKemPublicKey(five), true);

    const unreducedMlKem = publicKey.slice();
    unreducedMlKem.fill(0xff, 0, 2);
    assert.equal(isUsableKemPublicKey(unreducedMlKem), false);
  });
});
