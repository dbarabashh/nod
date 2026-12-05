import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import {
  bytesOf,
  concatBytes,
  fromBase64Url,
  toBase64Url,
  toHex,
} from './encoding.ts';
import {
  isUsableKemPublicKey,
  kemKeyPairFromSeed,
  kemPublicKeyLength,
} from './kem.ts';
import { publicKeyLength, sign, signatureLength, verify } from './signing.ts';
import { deriveKey, groupedCode } from './vault-keys.ts';

// A person's identity is derived from the vault root key, so every device
// they pair has it without anything new to write down. Each key is derived
// on its own rather than converted from another, so no key serves two
// protocols.
export type Identity = {
  signingKey: Uint8Array;
  publicKey: Uint8Array;
  wrappingKey: Uint8Array;
  wrappingPublicKey: Uint8Array;
  blindingKey: Uint8Array;
  kemSecretKey: Uint8Array;
  kemPublicKey: Uint8Array;
};

export type IdentityCard = {
  publicKey: Uint8Array;
  wrappingPublicKey: Uint8Array;
  kemPublicKey: Uint8Array | null;
};

function derive(rootKey: Uint8Array, info: string): Uint8Array {
  return deriveKey(rootKey, bytesOf(info));
}

export function identityOf(rootKey: Uint8Array): Identity {
  const signingKey = derive(rootKey, 'identity-sign');
  const wrappingKey = derive(rootKey, 'identity-wrap');
  const kem = kemKeyPairFromSeed(derive(rootKey, 'identity-kem'));
  return {
    signingKey,
    publicKey: ed25519.getPublicKey(signingKey),
    wrappingKey,
    wrappingPublicKey: x25519.getPublicKey(wrappingKey),
    blindingKey: derive(rootKey, 'device-blind'),
    kemSecretKey: kem.secretKey,
    kemPublicKey: kem.publicKey,
  };
}

const cardPrefix = 'nod-id:v1:';
const cardV2Prefix = 'nod-id:v2:';
const cardV1Length = publicKeyLength * 2 + signatureLength;
const cardV2Length = cardV1Length + kemPublicKeyLength + signatureLength;

function cardV1Bytes(identity: Identity): Uint8Array {
  const signature = sign(identity.signingKey, 'nod:sig:card:v1', [
    identity.publicKey,
    identity.wrappingPublicKey,
  ]);
  return concatBytes(identity.publicKey, identity.wrappingPublicKey, signature);
}

// The card is public and travels over any channel; its signature shows the
// two public keys were published together by whoever holds the signing key.
export function identityCard(identity: Identity): string {
  return `${cardPrefix}${toBase64Url(cardV1Bytes(identity))}`;
}

// Version 2 starts with the whole version 1 card, so a device that learns a
// person from it can still hand older builds a card they read.
export function identityCardV2(identity: Identity): string {
  const v1 = cardV1Bytes(identity);
  const signature = sign(identity.signingKey, 'nod:sig:card:v2', [
    v1,
    identity.kemPublicKey,
  ]);
  return `${cardV2Prefix}${toBase64Url(
    concatBytes(v1, identity.kemPublicKey, signature),
  )}`;
}

// A small-order wrapping key gives an all-zero shared secret with every
// key, which the curve library refuses: a card naming one would make every
// key change that wraps for it fail. Clamping makes any scalar a multiple of
// the cofactor, so one fixed scalar finds them all.
const probeScalar = new Uint8Array(32).fill(7);

function isUsableWrappingKey(publicKey: Uint8Array): boolean {
  try {
    x25519.getSharedSecret(probeScalar, publicKey);
    return true;
  } catch {
    return false;
  }
}

function canonicalBytes(text: string): Uint8Array | null {
  try {
    const bytes = fromBase64Url(text);
    return toBase64Url(bytes) === text ? bytes : null;
  } catch {
    return null;
  }
}

function parseCardV1(bytes: Uint8Array): IdentityCard | null {
  if (bytes.length !== cardV1Length) {
    return null;
  }
  const publicKey = bytes.subarray(0, publicKeyLength);
  const wrappingPublicKey = bytes.subarray(
    publicKeyLength,
    publicKeyLength * 2,
  );
  const signature = bytes.subarray(publicKeyLength * 2);
  return isUsableWrappingKey(wrappingPublicKey) &&
    verify(publicKey, signature, 'nod:sig:card:v1', [
      publicKey,
      wrappingPublicKey,
    ])
    ? { publicKey, wrappingPublicKey, kemPublicKey: null }
    : null;
}

function parseCardV2(bytes: Uint8Array): IdentityCard | null {
  if (bytes.length !== cardV2Length) {
    return null;
  }
  const v1 = bytes.subarray(0, cardV1Length);
  const kemPublicKey = bytes.subarray(
    cardV1Length,
    cardV1Length + kemPublicKeyLength,
  );
  const signature = bytes.subarray(cardV1Length + kemPublicKeyLength);
  const card = parseCardV1(v1);
  return card &&
    isUsableKemPublicKey(kemPublicKey) &&
    verify(card.publicKey, signature, 'nod:sig:card:v2', [v1, kemPublicKey])
    ? { ...card, kemPublicKey }
    : null;
}

export function parseIdentityCard(text: string): IdentityCard | null {
  if (text.startsWith(cardPrefix)) {
    const bytes = canonicalBytes(text.slice(cardPrefix.length));
    return bytes ? parseCardV1(bytes) : null;
  }
  if (text.startsWith(cardV2Prefix)) {
    const bytes = canonicalBytes(text.slice(cardV2Prefix.length));
    return bytes ? parseCardV2(bytes) : null;
  }
  return null;
}

// The version 1 card a version 2 card carries, for places older builds read.
export function cardV1Of(text: string): string | null {
  if (!parseIdentityCard(text)) {
    return null;
  }
  if (text.startsWith(cardPrefix)) {
    return text;
  }
  const bytes = canonicalBytes(text.slice(cardV2Prefix.length));
  return bytes
    ? `${cardPrefix}${toBase64Url(bytes.subarray(0, cardV1Length))}`
    : null;
}

// 80 bits of the identity, in five groups. People compare it aloud to know
// a card is the person's, so finding another key with the same code has to
// stay out of reach of anyone, not only of most.
export function identityCodeOf(publicKey: Uint8Array): string {
  return groupedCode(toHex(sha256(publicKey)), 5);
}

export function identityHex(publicKey: Uint8Array): string {
  return toHex(publicKey);
}

const identityHexPattern = new RegExp(`^[0-9a-f]{${publicKeyLength * 2}}$`);

export function isIdentityHex(value: string): boolean {
  return identityHexPattern.test(value);
}

// A device is named differently in every shared vault, by a key only its
// owner holds, so a place that stores two vaults can't tell the devices in
// them are the same ones. The name survives key rotations, which the vault
// id doesn't follow.
export function blindedDeviceId(
  identity: Identity,
  vaultId: string,
  deviceId: string,
): string {
  return toHex(
    hmac(
      sha256,
      identity.blindingKey,
      bytesOf(`nod:device:${vaultId}:${deviceId}`),
    ),
  );
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  for (let i = 0; i < a.length && i < b.length; i++) {
    const difference = (a[i] ?? 0) - (b[i] ?? 0);
    if (difference !== 0) {
      return difference;
    }
  }
  return a.length - b.length;
}

export type OneToOnePair = {
  secret: Uint8Array;
  lower: Uint8Array;
  higher: Uint8Array;
};

// The curve library refuses a shared secret of all zeros from a crafted
// public key.
export function oneToOnePair(
  identity: Identity,
  peer: IdentityCard,
): OneToOnePair {
  const order = compareBytes(identity.publicKey, peer.publicKey);
  if (order === 0) {
    throw new Error('A one-to-one vault needs two different people');
  }
  const secret = x25519.getSharedSecret(
    identity.wrappingKey,
    peer.wrappingPublicKey,
  );
  return order < 0
    ? { secret, lower: identity.publicKey, higher: peer.publicKey }
    : { secret, lower: peer.publicKey, higher: identity.publicKey };
}

// Two people derive the same root key from each other's cards, so a vault
// between them exists as soon as both know each other.
export function oneToOneRootKey(
  identity: Identity,
  peer: IdentityCard,
): Uint8Array {
  const { secret, lower, higher } = oneToOnePair(identity, peer);
  return deriveKey(
    secret,
    bytesOf(`one-to-one:${toBase64Url(lower)}:${toBase64Url(higher)}`),
  );
}
