import { equalBytes } from '@noble/ciphers/utils.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { keyLength } from './aead.ts';
import {
  bytesOf,
  concatBytes,
  textOf,
  toBase64Url,
  toHex,
} from './encoding.ts';
import {
  identityCardV2,
  oneToOnePair,
  parseIdentityCard,
  type Identity,
  type IdentityCard,
} from './identity.ts';
import {
  decapsulate,
  encapsulateWithCoins,
  kemCipherTextLength,
  kemCoinsLength,
} from './kem.ts';
import { keyIdLength, openSigned, sealSigned } from './signed-file.ts';
import { deriveKey } from './vault-keys.ts';

export type OneToOneKemFile = {
  cipherText: Uint8Array;
  kemHash: Uint8Array;
  confirm: Uint8Array;
};

export type OneToOneKem = OneToOneKemFile & { rootKey2: Uint8Array };

// The first one-to-one vault, where `card.bin` and `kem.bin` are published.
export type OneToOneVaultFiles = { id: string; fileKey: Uint8Array };

const hashLength = 32;
const kemFileLength = kemCipherTextLength + hashLength * 2;
const salt = bytesOf('nod:vault');

function rootKey2Of(
  secret: Uint8Array,
  sharedSecret: Uint8Array,
  lower: Uint8Array,
  higher: Uint8Array,
): Uint8Array {
  return hkdf(
    sha256,
    concatBytes(secret, sharedSecret),
    salt,
    bytesOf(`one-to-one:v2:${toBase64Url(lower)}:${toBase64Url(higher)}`),
    keyLength,
  );
}

function confirmOf(rootKey2: Uint8Array): Uint8Array {
  return hmac(sha256, rootKey2, bytesOf('nod:one-to-one:confirm'));
}

// How a peer's KEM key is pinned in the shares document's `peerKems`.
export function kemKeyHash(kemPublicKey: Uint8Array): string {
  return toHex(sha256(kemPublicKey));
}

function isDerivedFrom(rootKey: Uint8Array, identity: Identity): boolean {
  return equalBytes(
    deriveKey(rootKey, bytesOf('identity-sign')),
    identity.signingKey,
  );
}

// The lower identity's side. The coins come from its root key, so every one
// of its devices derives the same ciphertext and nothing is handed between
// them.
// The encapsulation to a card never changes, and on a phone's JS thread it
// costs more than a sync round, so a session keeps the last two per person:
// a share that stops while two cards are pinned asks for both.
const keptPerPerson = 2;

export function createEncapsulations(): (
  rootKey: Uint8Array,
  identity: Identity,
  peer: IdentityCard,
) => OneToOneKem {
  const kept = new Map<string, Map<string, OneToOneKem>>();
  return (rootKey, identity, peer) => {
    const person = toHex(peer.publicKey);
    const from = [
      toHex(sha256(rootKey)),
      toHex(identity.publicKey),
      toHex(peer.wrappingPublicKey),
      peer.kemPublicKey ? kemKeyHash(peer.kemPublicKey) : '',
    ].join(':');
    const theirs = kept.get(person) ?? new Map<string, OneToOneKem>();
    kept.set(person, theirs);
    const known = theirs.get(from);
    if (known) {
      return known;
    }
    const kem = encapsulateOneToOne(rootKey, identity, peer);
    const [oldest] = theirs.keys();
    if (theirs.size >= keptPerPerson && oldest !== undefined) {
      theirs.delete(oldest);
    }
    theirs.set(from, kem);
    return kem;
  };
}

export function encapsulateOneToOne(
  rootKey: Uint8Array,
  identity: Identity,
  peer: IdentityCard,
): OneToOneKem {
  if (!isDerivedFrom(rootKey, identity)) {
    throw new Error('The identity is not the one this root key derives');
  }
  const { secret, lower, higher } = oneToOnePair(identity, peer);
  if (!equalBytes(lower, identity.publicKey)) {
    throw new Error('Only the lower identity encapsulates');
  }
  if (!peer.kemPublicKey) {
    throw new Error('The peer has no KEM key');
  }
  const kemHash = sha256(peer.kemPublicKey);
  const coins = hkdf(
    sha256,
    rootKey,
    salt,
    bytesOf(`one-to-one-kem:${toBase64Url(higher)}:${toHex(kemHash)}`),
    kemCoinsLength,
  );
  const { cipherText, sharedSecret } = encapsulateWithCoins(
    peer.kemPublicKey,
    coins,
  );
  const rootKey2 = rootKey2Of(secret, sharedSecret, lower, higher);
  return { cipherText, kemHash, confirm: confirmOf(rootKey2), rootKey2 };
}

// The higher identity's side. ML-KEM rejects implicitly, so a ciphertext
// that isn't L's decapsulates to a random secret; only the confirmation tag
// tells the two apart.
export function decapsulateOneToOne(
  identity: Identity,
  peer: IdentityCard,
  kem: OneToOneKemFile,
): Uint8Array | null {
  const { secret, lower, higher } = oneToOnePair(identity, peer);
  if (
    !equalBytes(higher, identity.publicKey) ||
    kem.cipherText.length !== kemCipherTextLength ||
    !equalBytes(kem.kemHash, sha256(identity.kemPublicKey))
  ) {
    return null;
  }
  const sharedSecret = decapsulate(kem.cipherText, identity.kemSecretKey);
  const rootKey2 = rootKey2Of(secret, sharedSecret, lower, higher);
  return equalBytes(confirmOf(rootKey2), kem.confirm) ? rootKey2 : null;
}

const oneToOneKeyId = (): Uint8Array => new Uint8Array(keyIdLength);

function kemContext(
  vaultId: string,
  lower: Uint8Array,
  higher: Uint8Array,
): string {
  return `kem:${vaultId}:${toBase64Url(lower)}:${toBase64Url(higher)}`;
}

function cardContext(vaultId: string, publisher: Uint8Array): string {
  return `card:${vaultId}:${toBase64Url(publisher)}`;
}

function isZero(bytes: Uint8Array): boolean {
  return bytes.every((byte) => byte === 0);
}

export function sealKemFile(
  vault: OneToOneVaultFiles,
  identity: Identity,
  peer: IdentityCard,
  kem: OneToOneKemFile,
): Uint8Array {
  if (
    kem.cipherText.length !== kemCipherTextLength ||
    kem.kemHash.length !== hashLength ||
    kem.confirm.length !== hashLength
  ) {
    throw new Error('A KEM file needs a ciphertext, a key hash and a tag');
  }
  return sealSigned(
    vault.fileKey,
    oneToOneKeyId(),
    identity,
    concatBytes(kem.cipherText, kem.kemHash, kem.confirm),
    kemContext(vault.id, identity.publicKey, peer.publicKey),
  );
}

// What a `kem.bin` says to the higher identity: the second vault's root key,
// a file the lower identity signed for this vault and pair that doesn't
// confirm (0005 stops the share then), or nothing it may read.
export type KemFileReading =
  | { kind: 'opened'; rootKey2: Uint8Array }
  | { kind: 'mismatch' }
  | { kind: 'unreadable' };

export function readKemFile(
  vault: OneToOneVaultFiles,
  identity: Identity,
  peer: IdentityCard,
  sealed: Uint8Array,
): KemFileReading {
  let plain: Uint8Array;
  try {
    const opened = openSigned(
      vault.fileKey,
      sealed,
      kemContext(vault.id, peer.publicKey, identity.publicKey),
    );
    if (!equalBytes(opened.identity, peer.publicKey) || !isZero(opened.keyId)) {
      return { kind: 'unreadable' };
    }
    plain = opened.plain;
  } catch {
    return { kind: 'unreadable' };
  }
  if (plain.length !== kemFileLength) {
    return { kind: 'mismatch' };
  }
  try {
    const rootKey2 = decapsulateOneToOne(identity, peer, {
      cipherText: plain.subarray(0, kemCipherTextLength),
      kemHash: plain.subarray(
        kemCipherTextLength,
        kemCipherTextLength + hashLength,
      ),
      confirm: plain.subarray(kemCipherTextLength + hashLength),
    });
    return rootKey2 ? { kind: 'opened', rootKey2 } : { kind: 'mismatch' };
  } catch {
    return { kind: 'mismatch' };
  }
}

// Returns the second vault's root key, or null for a file that isn't the
// peer's for this vault, this pair and this device's KEM key.
export function openKemFile(
  vault: OneToOneVaultFiles,
  identity: Identity,
  peer: IdentityCard,
  sealed: Uint8Array,
): Uint8Array | null {
  const reading = readKemFile(vault, identity, peer, sealed);
  return reading.kind === 'opened' ? reading.rootKey2 : null;
}

// The lower identity's check that a `kem.bin` in the vault is one of its
// own devices' and holds exactly what it derives, so a missing or spoiled
// one is published again.
export function isOwnKemFile(
  vault: OneToOneVaultFiles,
  identity: Identity,
  peer: IdentityCard,
  sealed: Uint8Array,
  kem: OneToOneKemFile,
): boolean {
  try {
    const opened = openSigned(
      vault.fileKey,
      sealed,
      kemContext(vault.id, identity.publicKey, peer.publicKey),
    );
    return (
      equalBytes(opened.identity, identity.publicKey) &&
      isZero(opened.keyId) &&
      equalBytes(
        opened.plain,
        concatBytes(kem.cipherText, kem.kemHash, kem.confirm),
      )
    );
  } catch {
    return false;
  }
}

function stopContext(
  vaultId: string,
  folder: string,
  publisher: Uint8Array,
): string {
  return `stopped:${vaultId}:${folder}:${toBase64Url(publisher)}`;
}

// The last change a person made to a one-to-one share: that they stopped
// it, or took it up again. `epoch` counts the person's stops and re-adds in
// their shares list, so the newest event is the one with the highest epoch,
// whatever the clocks of the devices that wrote them say; `at` is only
// shown.
export type ShareEvent = { stopped: boolean; at: number; epoch: number };

// A person who stops a one-to-one share leaves this in place of their other
// files, so the other side can say so instead of guessing from what is gone.
// Signed, and bound to the device folder it sits in, so a relay can neither
// make a share look stopped nor move a stop to another folder.
export function sealStopFile(
  vault: OneToOneVaultFiles,
  folder: string,
  identity: Identity,
  event: ShareEvent,
): Uint8Array {
  return sealSigned(
    vault.fileKey,
    oneToOneKeyId(),
    identity,
    bytesOf(
      JSON.stringify(
        event.stopped
          ? { stoppedAt: event.at, epoch: event.epoch }
          : { resumedAt: event.at, epoch: event.epoch },
      ),
    ),
    stopContext(vault.id, folder, identity.publicKey),
  );
}

function isTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function openStopFile(
  vault: OneToOneVaultFiles,
  folder: string,
  publisher: Uint8Array,
  sealed: Uint8Array,
): ShareEvent | null {
  try {
    const opened = openSigned(
      vault.fileKey,
      sealed,
      stopContext(vault.id, folder, publisher),
    );
    if (!equalBytes(opened.identity, publisher) || !isZero(opened.keyId)) {
      return null;
    }
    const parsed: unknown = JSON.parse(textOf(opened.plain));
    if (typeof parsed !== 'object' || parsed === null) {
      return null;
    }
    const stopped = 'stoppedAt' in parsed ? parsed.stoppedAt : undefined;
    const resumed = 'resumedAt' in parsed ? parsed.resumedAt : undefined;
    const epoch = 'epoch' in parsed ? parsed.epoch : undefined;
    if (!isTime(epoch)) {
      return null;
    }
    if (isTime(stopped) && resumed === undefined) {
      return { stopped: true, at: stopped, epoch };
    }
    if (isTime(resumed) && stopped === undefined) {
      return { stopped: false, at: resumed, epoch };
    }
    return null;
  } catch {
    return null;
  }
}

export function sealCardFile(
  vault: OneToOneVaultFiles,
  identity: Identity,
): Uint8Array {
  return sealSigned(
    vault.fileKey,
    oneToOneKeyId(),
    identity,
    bytesOf(identityCardV2(identity)),
    cardContext(vault.id, identity.publicKey),
  );
}

// The peer's version 2 card, only if it names the identity the share was
// made with and that identity published it.
export function openCardFile(
  vault: OneToOneVaultFiles,
  peer: Uint8Array,
  sealed: Uint8Array,
): { text: string; card: IdentityCard } | null {
  try {
    const opened = openSigned(
      vault.fileKey,
      sealed,
      cardContext(vault.id, peer),
    );
    if (!equalBytes(opened.identity, peer) || !isZero(opened.keyId)) {
      return null;
    }
    const text = textOf(opened.plain);
    const card = parseIdentityCard(text);
    return card?.kemPublicKey && equalBytes(card.publicKey, peer)
      ? { text, card }
      : null;
  } catch {
    return null;
  }
}
