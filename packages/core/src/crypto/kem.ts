import { ml_kem768_x25519 } from '@noble/post-quantum/hybrid.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { toHex } from './encoding.ts';

export const kemSeedLength = 32;
export const kemPublicKeyLength = 1216;
export const kemCipherTextLength = 1120;
export const kemCoinsLength = 64;
export const kemSharedSecretLength = 32;
export const kemSecretKeyLength = 32;

export type KemKeyPair = {
  publicKey: Uint8Array;
  secretKey: Uint8Array;
};

export type Encapsulated = {
  cipherText: Uint8Array;
  sharedSecret: Uint8Array;
};

function assertLength(bytes: Uint8Array, length: number, what: string) {
  if (bytes.length !== length) {
    throw new Error(`${what} must be ${length} bytes`);
  }
}

export function kemKeyPairFromSeed(seed: Uint8Array): KemKeyPair {
  assertLength(seed, kemSeedLength, 'A KEM seed');
  const { publicKey, secretKey } = ml_kem768_x25519.keygen(seed);
  return { publicKey, secretKey };
}

export function encapsulate(publicKey: Uint8Array): Encapsulated {
  assertLength(publicKey, kemPublicKeyLength, 'A KEM public key');
  return ml_kem768_x25519.encapsulate(publicKey);
}

// Only for a ciphertext every device of one person must derive alike; a wrap
// always takes fresh coins, since its AES-GCM nonce is fixed.
export function encapsulateWithCoins(
  publicKey: Uint8Array,
  coins: Uint8Array,
): Encapsulated {
  assertLength(publicKey, kemPublicKeyLength, 'A KEM public key');
  assertLength(coins, kemCoinsLength, 'KEM coins');
  return ml_kem768_x25519.encapsulate(publicKey, coins);
}

// ML-KEM rejects implicitly: a wrong ciphertext yields a random secret, not
// an error, so whatever is derived from it must be authenticated.
export function decapsulate(
  cipherText: Uint8Array,
  secretKey: Uint8Array,
): Uint8Array {
  assertLength(cipherText, kemCipherTextLength, 'A KEM ciphertext');
  assertLength(secretKey, kemSecretKeyLength, 'A KEM secret key');
  return ml_kem768_x25519.decapsulate(cipherText, secretKey);
}

const probeCoins = new Uint8Array(kemCoinsLength).fill(7);
const x25519Offset = kemPublicKeyLength - 32;

// X25519 reads the top bit as zero and a u at or above 2^255 - 19 modulo it,
// but X-Wing hashes the key's bytes as given: another spelling of the same
// point encapsulates fine to a secret its owner can never derive.
function isCanonicalX25519(key: Uint8Array): boolean {
  const top = key[31] ?? 0;
  if (top > 0x7f) {
    return false;
  }
  if (top < 0x7f || (key[0] ?? 0) < 0xed) {
    return true;
  }
  return key.subarray(1, 31).some((byte) => byte !== 0xff);
}

// A key whose X25519 half is of small order, or whose ML-KEM half isn't
// reduced, makes every encapsulation to it throw: a card naming one would
// stop every key change that wraps for it.
// Replaying a list parses the same cards again and again, and the probe is a
// whole encapsulation, slow on a phone's JS thread.
const usable = new Map<string, boolean>();
const maxRemembered = 2048;

export function isUsableKemPublicKey(publicKey: Uint8Array): boolean {
  const id = toHex(sha256(publicKey));
  const known = usable.get(id);
  if (known !== undefined) {
    return known;
  }
  const result = probeKemPublicKey(publicKey);
  if (usable.size >= maxRemembered) {
    usable.clear();
  }
  usable.set(id, result);
  return result;
}

function probeKemPublicKey(publicKey: Uint8Array): boolean {
  if (
    publicKey.length !== kemPublicKeyLength ||
    !isCanonicalX25519(publicKey.subarray(x25519Offset))
  ) {
    return false;
  }
  try {
    ml_kem768_x25519.encapsulate(publicKey, probeCoins);
    return true;
  } catch {
    return false;
  }
}
