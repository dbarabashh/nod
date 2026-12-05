import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { x25519 } from '@noble/curves/ed25519.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { fileKeyOf, vaultIdOf } from './vault-keys.ts';
import { bytesOf, concatBytes, toBase64Url, toHex } from './encoding.ts';
import {
  identityCardV2,
  identityOf,
  oneToOneRootKey,
  parseIdentityCard,
  type Identity,
  type IdentityCard,
} from './identity.ts';
import { encapsulate } from './kem.ts';
import {
  createEncapsulations,
  decapsulateOneToOne,
  encapsulateOneToOne,
  isOwnKemFile,
  openCardFile,
  openKemFile,
  openStopFile,
  readKemFile,
  sealCardFile,
  sealKemFile,
  sealStopFile,
  type OneToOneKemFile,
} from './one-to-one-v2.ts';
import { sealSigned } from './signed-file.ts';

const aliceRoot = new Uint8Array(32).fill(1);
const bobRoot = new Uint8Array(32).fill(2);
const alice = identityOf(aliceRoot);
const bob = identityOf(bobRoot);
const carol = identityOf(new Uint8Array(32).fill(3));

function cardOf(identity: Identity): IdentityCard {
  const card = parseIdentityCard(identityCardV2(identity));
  assert.ok(card);
  return card;
}

function flipped(bytes: Uint8Array, at: number): Uint8Array {
  const copy = Uint8Array.from(bytes);
  copy[at] = (copy[at] ?? 0) ^ 1;
  return copy;
}

// Bob's identity sorts below Alice's, so Bob is L and Alice is H. The
// expected values were computed once with node:crypto (HKDF, HMAC, X25519)
// and the X-Wing encapsulation of @noble/post-quantum.
const expected = {
  kemHash: 'afb1a456a900f6dc43d1ef3d7005570d0db6ca6ddbe0a4102ede17948afdd288',
  cipherTextSha256:
    'd29adb19c7d0471c03c2542f74b50087eb53d80348e8dc74f2d3268b14ad8acc',
  rootKey2: '514148913c6a04458711d03b4f550586394b7c0dff9ef7d3f2dfede453eb8e62',
  confirm: 'ecd1d570a198ef06e192ebb05f01469fcee096af5f62c45690de9b6cde3a2228',
};

const kem = encapsulateOneToOne(bobRoot, bob, cardOf(alice));
const firstRoot = oneToOneRootKey(bob, cardOf(alice));
const vault = { id: vaultIdOf(firstRoot), fileKey: fileKeyOf(firstRoot) };
const kemContext = `kem:${vault.id}:${toBase64Url(bob.publicKey)}:${toBase64Url(alice.publicKey)}`;

function kemFile(fields: Partial<OneToOneKemFile> = {}): Uint8Array {
  return sealKemFile(vault, bob, cardOf(alice), { ...kem, ...fields });
}

describe('one-to-one key exchange, version 2', () => {
  it('derives the known ciphertext, root key and tag on the lower side', () => {
    assert.equal(toHex(kem.kemHash), expected.kemHash);
    assert.equal(toHex(sha256(kem.cipherText)), expected.cipherTextSha256);
    assert.equal(toHex(kem.rootKey2), expected.rootKey2);
    assert.equal(toHex(kem.confirm), expected.confirm);
  });

  it('gives every device of the lower identity the same ciphertext', () => {
    const other = encapsulateOneToOne(
      new Uint8Array(32).fill(2),
      identityOf(new Uint8Array(32).fill(2)),
      cardOf(alice),
    );
    assert.deepEqual(other.cipherText, kem.cipherText);
    assert.deepEqual(other.rootKey2, kem.rootKey2);
  });

  it('is computed only by the lower identity, from its own root key', () => {
    assert.throws(
      () => encapsulateOneToOne(aliceRoot, alice, cardOf(bob)),
      /lower identity/,
    );
    assert.throws(
      () => encapsulateOneToOne(aliceRoot, bob, cardOf(alice)),
      /root key/,
    );
  });

  it('gives the higher side the same root key', () => {
    assert.equal(
      toHex(decapsulateOneToOne(alice, cardOf(bob), kem) ?? new Uint8Array()),
      expected.rootKey2,
    );
  });

  it('is refused by the lower side and for a wrong tag', () => {
    assert.equal(decapsulateOneToOne(bob, cardOf(alice), kem), null);
    assert.equal(
      decapsulateOneToOne(alice, cardOf(bob), {
        ...kem,
        confirm: flipped(kem.confirm, 0),
      }),
      null,
    );
  });
});

describe('kem.bin', () => {
  it('carries the exchange from the lower side to the higher one', () => {
    assert.equal(
      toHex(
        openKemFile(vault, alice, cardOf(bob), kemFile()) ?? new Uint8Array(),
      ),
      expected.rootKey2,
    );
  });

  it('is refused when it names another KEM key of the higher side', () => {
    assert.equal(
      openKemFile(
        vault,
        alice,
        cardOf(bob),
        kemFile({ kemHash: sha256(carol.kemPublicKey) }),
      ),
      null,
    );
  });

  it('is refused in another vault', () => {
    const other = { id: 'f'.repeat(32), fileKey: vault.fileKey };
    assert.equal(openKemFile(other, alice, cardOf(bob), kemFile()), null);
  });

  it('is refused when someone else signed it', () => {
    const replayed = sealSigned(
      vault.fileKey,
      new Uint8Array(16),
      carol,
      new Uint8Array([...kem.cipherText, ...kem.kemHash, ...kem.confirm]),
      kemContext,
    );
    assert.equal(openKemFile(vault, alice, cardOf(bob), replayed), null);
  });

  it('is refused by the lower side, even from the higher side with a valid tag', () => {
    const { cipherText, sharedSecret } = encapsulate(bob.kemPublicKey);
    const secret = x25519.getSharedSecret(
      alice.wrappingKey,
      bob.wrappingPublicKey,
    );
    const rootKey2 = hkdf(
      sha256,
      concatBytes(secret, sharedSecret),
      bytesOf('nod:vault'),
      bytesOf(
        `one-to-one:v2:${toBase64Url(bob.publicKey)}:${toBase64Url(alice.publicKey)}`,
      ),
      32,
    );
    const reversed = sealSigned(
      vault.fileKey,
      new Uint8Array(16),
      alice,
      concatBytes(
        cipherText,
        sha256(bob.kemPublicKey),
        hmac(sha256, rootKey2, bytesOf('nod:one-to-one:confirm')),
      ),
      `kem:${vault.id}:${toBase64Url(alice.publicKey)}:${toBase64Url(bob.publicKey)}`,
    );
    assert.equal(openKemFile(vault, bob, cardOf(alice), reversed), null);
  });

  it('is refused when the ciphertext or the tag was changed', () => {
    assert.equal(
      openKemFile(
        vault,
        alice,
        cardOf(bob),
        kemFile({ cipherText: flipped(kem.cipherText, 10) }),
      ),
      null,
    );
    assert.equal(
      openKemFile(
        vault,
        alice,
        cardOf(bob),
        kemFile({ confirm: flipped(kem.confirm, 31) }),
      ),
      null,
    );
  });
});

describe('stopped.bin', () => {
  it('carries a stop or a resume, readable only as theirs, for this vault and folder', () => {
    assert.deepEqual(
      openStopFile(
        vault,
        'laptop',
        bob.publicKey,
        sealStopFile(vault, 'laptop', bob, {
          stopped: true,
          at: 1_765_000_000_000,
          epoch: 2,
        }),
      ),
      { stopped: true, at: 1_765_000_000_000, epoch: 2 },
    );
    assert.deepEqual(
      openStopFile(
        vault,
        'laptop',
        bob.publicKey,
        sealStopFile(vault, 'laptop', bob, { stopped: false, at: 9, epoch: 3 }),
      ),
      { stopped: false, at: 9, epoch: 3 },
    );
    const stop = sealStopFile(vault, 'laptop', bob, {
      stopped: true,
      at: 5,
      epoch: 1,
    });
    assert.equal(openStopFile(vault, 'phone', bob.publicKey, stop), null);
    assert.equal(
      openStopFile(
        vault,
        'laptop',
        bob.publicKey,
        sealStopFile(vault, 'laptop', carol, {
          stopped: true,
          at: 5,
          epoch: 1,
        }),
      ),
      null,
    );
    const asBobByCarol = sealSigned(
      vault.fileKey,
      new Uint8Array(16),
      carol,
      bytesOf('{"stoppedAt":5,"epoch":1}'),
      `stopped:${vault.id}:laptop:${toBase64Url(bob.publicKey)}`,
    );
    assert.equal(
      openStopFile(vault, 'laptop', bob.publicKey, asBobByCarol),
      null,
    );
    const otherVault = { id: 'f'.repeat(32), fileKey: vault.fileKey };
    assert.equal(openStopFile(otherVault, 'laptop', bob.publicKey, stop), null);
    for (const body of [
      '{"stoppedAt":-1,"epoch":1}',
      '{"resumedAt":1.5,"epoch":1}',
      '{"stoppedAt":5,"resumedAt":6,"epoch":1}',
      '{"stoppedAt":5}',
      '{"stoppedAt":5,"epoch":-1}',
      '{}',
    ]) {
      const bad = sealSigned(
        vault.fileKey,
        new Uint8Array(16),
        bob,
        bytesOf(body),
        `stopped:${vault.id}:laptop:${toBase64Url(bob.publicKey)}`,
      );
      assert.equal(
        openStopFile(vault, 'laptop', bob.publicKey, bad),
        null,
        body,
      );
    }
  });
});

describe('card.bin', () => {
  it('carries a person’s version 2 card', () => {
    const opened = openCardFile(vault, bob.publicKey, sealCardFile(vault, bob));
    assert.equal(opened?.text, identityCardV2(bob));
    assert.deepEqual(opened?.card.kemPublicKey, bob.kemPublicKey);
  });

  it('is refused when it is not the card of the person shared with', () => {
    assert.equal(
      openCardFile(vault, bob.publicKey, sealCardFile(vault, carol)),
      null,
    );
    const carolsCardAsBob = sealSigned(
      vault.fileKey,
      new Uint8Array(16),
      bob,
      bytesOf(identityCardV2(carol)),
      `card:${vault.id}:${toBase64Url(bob.publicKey)}`,
    );
    assert.equal(openCardFile(vault, bob.publicKey, carolsCardAsBob), null);
    const bobsCardByCarol = sealSigned(
      vault.fileKey,
      new Uint8Array(16),
      carol,
      bytesOf(identityCardV2(bob)),
      `card:${vault.id}:${toBase64Url(bob.publicKey)}`,
    );
    assert.equal(openCardFile(vault, bob.publicKey, bobsCardByCarol), null);
  });
});

describe('kem.bin, what it says', () => {
  it('tells a file the lower side signed that doesn’t confirm from one it may not read', () => {
    assert.equal(
      readKemFile(vault, alice, cardOf(bob), kemFile()).kind,
      'opened',
    );
    assert.deepEqual(
      readKemFile(
        vault,
        alice,
        cardOf(bob),
        kemFile({ confirm: flipped(kem.confirm, 31) }),
      ),
      { kind: 'mismatch' },
    );
    assert.deepEqual(
      readKemFile(
        vault,
        alice,
        cardOf(bob),
        kemFile({ kemHash: sha256(carol.kemPublicKey) }),
      ),
      { kind: 'mismatch' },
    );
    const byCarol = sealSigned(
      vault.fileKey,
      new Uint8Array(16),
      carol,
      concatBytes(kem.cipherText, kem.kemHash, kem.confirm),
      kemContext,
    );
    assert.deepEqual(readKemFile(vault, alice, cardOf(bob), byCarol), {
      kind: 'unreadable',
    });
    assert.deepEqual(
      readKemFile(vault, alice, cardOf(bob), flipped(kemFile(), 200)),
      { kind: 'unreadable' },
    );
  });

  it('lets the lower side recognize its own file and nothing else', () => {
    assert.equal(isOwnKemFile(vault, bob, cardOf(alice), kemFile(), kem), true);
    assert.equal(
      isOwnKemFile(
        vault,
        bob,
        cardOf(alice),
        kemFile({ confirm: flipped(kem.confirm, 0) }),
        kem,
      ),
      false,
    );
    assert.equal(
      isOwnKemFile(vault, bob, cardOf(alice), flipped(kemFile(), 200), kem),
      false,
    );
    assert.equal(
      isOwnKemFile(vault, alice, cardOf(bob), kemFile(), kem),
      false,
    );
  });
});

describe('createEncapsulations', () => {
  it('computes once per card, and again for a different key on either side', () => {
    const encapsulateTo = createEncapsulations();
    const first = encapsulateTo(bobRoot, bob, cardOf(alice));
    assert.equal(encapsulateTo(bobRoot, bob, cardOf(alice)), first);
    assert.deepEqual(first, kem);

    const changed: IdentityCard = {
      ...cardOf(alice),
      kemPublicKey: cardOf(carol).kemPublicKey,
    };
    const second = encapsulateTo(bobRoot, bob, changed);
    assert.notEqual(second, first);
    assert.notDeepEqual(second.cipherText, first.cipherText);
    assert.equal(encapsulateTo(bobRoot, bob, changed), second);
    assert.equal(encapsulateTo(bobRoot, bob, cardOf(alice)), first);

    const rewrapped: IdentityCard = {
      ...changed,
      wrappingPublicKey: cardOf(carol).wrappingPublicKey,
    };
    assert.deepEqual(
      encapsulateTo(bobRoot, bob, rewrapped),
      encapsulateOneToOne(bobRoot, bob, rewrapped),
    );

    const carolRoot = new Uint8Array(32).fill(3);
    const fromCarol = encapsulateTo(carolRoot, carol, rewrapped);
    assert.deepEqual(
      fromCarol,
      encapsulateOneToOne(carolRoot, carol, rewrapped),
    );
    assert.notDeepEqual(
      fromCarol.rootKey2,
      encapsulateTo(bobRoot, bob, rewrapped).rootKey2,
    );
  });
});
