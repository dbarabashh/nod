import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { fromBase64Url, fromHex, toBase64Url } from './encoding.ts';
import { kemKeyPairFromSeed } from './kem.ts';
import { sign } from './signing.ts';
import {
  blindedDeviceId,
  cardV1Of,
  identityCard,
  identityCardV2,
  identityCodeOf,
  identityOf,
  oneToOneRootKey,
  parseIdentityCard,
  type Identity,
} from './identity.ts';
import { fileKeyOf } from './vault-keys.ts';

const alice = identityOf(new Uint8Array(32).fill(1));
const bob = identityOf(new Uint8Array(32).fill(2));

describe('identity', () => {
  it('is the same on every device with the root key, and differs between keys', () => {
    const again = identityOf(new Uint8Array(32).fill(1));
    assert.deepEqual(again.publicKey, alice.publicKey);
    assert.deepEqual(again.wrappingPublicKey, alice.wrappingPublicKey);
    assert.notDeepEqual(bob.publicKey, alice.publicKey);
    assert.equal(alice.publicKey.length, 32);
    assert.equal(alice.wrappingPublicKey.length, 32);
  });

  it('derives keys that share nothing with each other or the file key', () => {
    const root = new Uint8Array(32).fill(1);
    const keys = [
      alice.signingKey,
      alice.wrappingKey,
      alice.blindingKey,
      fileKeyOf(root),
      root,
    ].map((key) => Buffer.from(key).toString('hex'));
    assert.equal(new Set(keys).size, keys.length);
  });

  it('shows a code of five groups that two people can compare aloud', () => {
    const code = identityCodeOf(alice.publicKey);
    assert.match(code, /^[0-9A-F]{4}(-[0-9A-F]{4}){4}$/);
    assert.notEqual(code, identityCodeOf(bob.publicKey));
  });
});

describe('identity card', () => {
  it('carries both public keys and reads back on another device', () => {
    const card = identityCard(alice);
    assert.match(card, /^nod-id:v1:[A-Za-z0-9_-]+$/);
    const parsed = parseIdentityCard(card);
    assert.ok(parsed);
    assert.deepEqual(parsed.publicKey, alice.publicKey);
    assert.deepEqual(parsed.wrappingPublicKey, alice.wrappingPublicKey);
  });

  it('refuses a card whose keys were swapped, cut or signed by someone else', () => {
    const card = identityCard(alice);
    const prefix = 'nod-id:v1:';
    const bytes = Buffer.from(card.slice(prefix.length), 'base64url');
    const swapped = Buffer.concat([
      bytes.subarray(32, 64),
      bytes.subarray(0, 32),
      bytes.subarray(64),
    ]);
    assert.equal(
      parseIdentityCard(`${prefix}${swapped.toString('base64url')}`),
      null,
    );
    const otherWrap = Buffer.concat([
      bytes.subarray(0, 32),
      Buffer.from(bob.wrappingPublicKey),
      bytes.subarray(64),
    ]);
    assert.equal(
      parseIdentityCard(`${prefix}${otherWrap.toString('base64url')}`),
      null,
    );
    assert.equal(
      parseIdentityCard(
        `${prefix}${bytes.subarray(0, 100).toString('base64url')}`,
      ),
      null,
    );
    assert.equal(
      parseIdentityCard(`nod-id:v2:${card.slice(prefix.length)}`),
      null,
    );
    assert.equal(parseIdentityCard('nod-id:v1:not base64!'), null);
  });
});

describe('identity card, the edges', () => {
  it('refuses another spelling of a card', () => {
    const card = identityCard(alice);
    const alphabet =
      'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const index = alphabet.indexOf(card.at(-1) ?? 'A');
    const other = alphabet[(index & ~15) | ((index + 1) & 15)] ?? 'A';
    assert.ok(parseIdentityCard(card));
    assert.equal(parseIdentityCard(`${card.slice(0, -1)}${other}`), null);
  });

  it('refuses a card whose wrapping key is of small order', () => {
    const smallOrder = new Uint8Array(32);
    const forged: Identity = { ...alice, wrappingPublicKey: smallOrder };
    assert.equal(parseIdentityCard(identityCard(forged)), null);
  });
});

describe('blinded device id', () => {
  it('names a device differently in every vault, the same across rotations', () => {
    const inTeam = blindedDeviceId(alice, 'vault-a', 'device-1');
    assert.match(inTeam, /^[0-9a-f]{64}$/);
    assert.equal(blindedDeviceId(alice, 'vault-a', 'device-1'), inTeam);
    assert.notEqual(blindedDeviceId(alice, 'vault-b', 'device-1'), inTeam);
    assert.notEqual(blindedDeviceId(alice, 'vault-a', 'device-2'), inTeam);
    assert.notEqual(blindedDeviceId(bob, 'vault-a', 'device-1'), inTeam);
  });
});

describe('one-to-one root key', () => {
  it('comes out the same on both sides and differs between pairs', () => {
    const carol = identityOf(new Uint8Array(32).fill(3));
    const cardOf = (identity: typeof alice) => {
      const card = parseIdentityCard(identityCard(identity));
      assert.ok(card);
      return card;
    };
    const fromAlice = oneToOneRootKey(alice, cardOf(bob));
    const fromBob = oneToOneRootKey(bob, cardOf(alice));
    assert.deepEqual(fromBob, fromAlice);
    assert.equal(fromAlice.length, 32);
    assert.notDeepEqual(oneToOneRootKey(alice, cardOf(carol)), fromAlice);
    assert.notDeepEqual(fromAlice, alice.wrappingKey);
  });

  it("refuses a card naming the device's own identity or a crafted public key", () => {
    const own = parseIdentityCard(identityCard(alice));
    assert.ok(own);
    assert.throws(() => oneToOneRootKey(alice, own), /two different people/);
    assert.throws(
      () =>
        oneToOneRootKey(alice, {
          publicKey: bob.publicKey,
          wrappingPublicKey: new Uint8Array(32),
          kemPublicKey: null,
        }),
      /invalid private or public key/,
    );
  });
});

describe('KEM key and version 2 card', () => {
  it('derives the KEM key from the root key with its own HKDF info', () => {
    // HKDF-SHA256(root 0x01 * 32, salt 'nod:vault', info 'identity-kem'),
    // computed once with node:crypto.
    const seed = fromHex(
      'a2f20f23467427287a4e767d9867a8e339e8c50f13b6abbe8e8911d5adf7be09',
    );
    assert.deepEqual(alice.kemPublicKey, kemKeyPairFromSeed(seed).publicKey);
    assert.deepEqual(
      identityOf(new Uint8Array(32).fill(1)).kemPublicKey,
      alice.kemPublicKey,
    );
    assert.notDeepEqual(bob.kemPublicKey, alice.kemPublicKey);
    assert.notDeepEqual(alice.kemSecretKey, alice.wrappingKey);
    assert.notDeepEqual(alice.kemSecretKey, alice.signingKey);
  });

  it('reads back all three keys, and a version 1 card has no KEM key', () => {
    const card = identityCardV2(alice);
    assert.match(card, /^nod-id:v2:[A-Za-z0-9_-]+$/);
    assert.equal(card.length, 1888);
    const parsed = parseIdentityCard(card);
    assert.ok(parsed);
    assert.deepEqual(parsed.publicKey, alice.publicKey);
    assert.deepEqual(parsed.wrappingPublicKey, alice.wrappingPublicKey);
    assert.deepEqual(parsed.kemPublicKey, alice.kemPublicKey);
    assert.equal(parseIdentityCard(identityCard(alice))?.kemPublicKey, null);
  });

  it('gives back the version 1 card it carries', () => {
    assert.equal(cardV1Of(identityCardV2(alice)), identityCard(alice));
    assert.equal(cardV1Of(identityCard(alice)), identityCard(alice));
    assert.equal(cardV1Of('nod-id:v2:AAAA'), null);
  });

  it('refuses a version 2 card that was changed, mixed or names an unusable KEM key', () => {
    const body = fromBase64Url(
      identityCardV2(alice).slice('nod-id:v2:'.length),
    );
    const v2 = (bytes: Uint8Array) => `nod-id:v2:${toBase64Url(bytes)}`;

    const changedKem = body.slice();
    changedKem[200] = (changedKem[200] ?? 0) ^ 1;
    assert.equal(parseIdentityCard(v2(changedKem)), null);

    const bobBody = fromBase64Url(
      identityCardV2(bob).slice('nod-id:v2:'.length),
    );
    const mixed = Uint8Array.from([
      ...bobBody.subarray(0, 128),
      ...body.subarray(128),
    ]);
    assert.equal(parseIdentityCard(v2(mixed)), null);

    assert.equal(parseIdentityCard(v2(body.subarray(0, 128))), null);
    assert.equal(parseIdentityCard(`nod-id:v1:${toBase64Url(body)}`), null);

    const twin = alice.kemPublicKey.slice();
    twin[1215] = (twin[1215] ?? 0) | 0x80;
    const v1 = body.subarray(0, 128);
    const signedTwin = Uint8Array.from([
      ...v1,
      ...twin,
      ...sign(alice.signingKey, 'nod:sig:card:v2', [v1, twin]),
    ]);
    assert.equal(parseIdentityCard(v2(signedTwin)), null);

    const signedRight = Uint8Array.from([
      ...v1,
      ...alice.kemPublicKey,
      ...sign(alice.signingKey, 'nod:sig:card:v2', [v1, alice.kemPublicKey]),
    ]);
    assert.ok(parseIdentityCard(v2(signedRight)));
  });
});
