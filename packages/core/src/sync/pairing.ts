import { keyLength, open, seal } from '../crypto/aead.ts';
import {
  bytesOf,
  fromBase64,
  fromBase64Url,
  textOf,
  toBase64,
  toBase64Url,
} from '../crypto/encoding.ts';
import { pairingOfferKey, pairingProof } from '../crypto/pairing-keys.ts';
import {
  readBody,
  relayBase,
  type Fetch,
  type RelayResponse,
} from './relay.ts';

// What the QR code carries: a one-time secret and where the computer listens
// on the local network. Never the vault key, so a photo of the code is
// useless away from that network or once the computer stopped listening.
export type PairingCode = {
  secret: Uint8Array;
  port: number;
  hosts: string[];
};

// What the computer hands the phone over the local network, sealed with the
// secret: what the recovery phrase holds, plus the relay to find the vault on.
export type PairingOffer = {
  key: Uint8Array;
  relayUrl: string;
  // The post-quantum rotations the computer saw in its teams (0005), as a
  // 16-byte vault id and a 16-byte record id prefix in hex. Absent when the
  // computer had none to give or the offer had no room: the phone then
  // waits for another device's floors before it changes a team.
  floors?: string[];
};

const prefix = 'nod-pair:v3:';
const maxCodeLength = 512;
export const maxPairingHosts = 4;
const encodedSecret = /^[A-Za-z0-9_-]{43}$/;
const offerContext = 'nod:pair-offer';
export const maxOfferBytes = 4 * 1024;

// Pairing needs the phone on the computer's own network, so only private and
// link-local IPv4 addresses are accepted: a code can't send the phone to the
// internet, or to anything outside the networks a home or office uses.
export function isLocalAddress(host: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) {
    return false;
  }
  const parts = match.slice(1).map(Number);
  const [a = -1, b = -1] = parts;
  if (parts.some((part) => part > 255) || host !== parts.join('.')) {
    return false;
  }
  return (
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254)
  );
}

// A relay named by an address would be a device on some network; relays are
// reached by name. Loopback stays for the simulator, which shares the
// computer's.
function namedRelay(relay: URL): boolean {
  const literal =
    /^[\d.]+$/.test(relay.hostname) || relay.hostname.startsWith('[');
  return !literal || relay.hostname === '127.0.0.1';
}

export function assertPairingRelay(relayUrl: string): string {
  const relay = relayBase(relayUrl);
  if (!namedRelay(relay)) {
    throw new Error(
      'A phone pairs only through a relay with a host name, not an IP address',
    );
  }
  return relay.href;
}

export function pairingCode(code: PairingCode): string {
  if (code.secret.length !== keyLength) {
    throw new Error('A pairing secret must be 32 bytes');
  }
  if (!Number.isInteger(code.port) || code.port < 1 || code.port > 65_535) {
    throw new Error('Pairing needs a port to listen on');
  }
  const hosts = code.hosts.filter(isLocalAddress).slice(0, maxPairingHosts);
  if (hosts.length === 0) {
    throw new Error(
      'This computer isn’t on a local network, so a phone can’t pair with it',
    );
  }
  return `${prefix}${toBase64Url(code.secret)}:${code.port}:${hosts.join(',')}`;
}

// A scanned code is untrusted: anything a camera sees can be a QR code.
export function readPairingCode(text: string): PairingCode {
  const invalid = () => new Error('That isn’t a Nod pairing code');
  if (text.length > maxCodeLength || !text.startsWith(prefix)) {
    throw invalid();
  }
  const [encoded = '', port = '', list = '', ...extra] = text
    .slice(prefix.length)
    .split(':');
  if (extra.length > 0 || !encodedSecret.test(encoded)) {
    throw invalid();
  }
  const secret = fromBase64Url(encoded);
  if (secret.length !== keyLength || toBase64Url(secret) !== encoded) {
    throw invalid();
  }
  const portNumber = Number(port);
  if (
    !/^\d{1,5}$/.test(port) ||
    portNumber < 1 ||
    portNumber > 65_535 ||
    String(portNumber) !== port
  ) {
    throw invalid();
  }
  const hosts = list.split(',');
  if (hosts.length > maxPairingHosts || !hosts.every(isLocalAddress)) {
    throw invalid();
  }
  return { secret, port: portNumber, hosts };
}

const floorPattern = /^[0-9a-f]{64}$/;
const maxFloors = 64;

// Builds before release A read at most `maxOfferBytes` of the sealed offer,
// and only its `key` and `relayUrl`, so floors go in only while the whole
// sealed offer, nonce and tag included, still fits.
export function sealPairingOffer(
  secret: Uint8Array,
  offer: PairingOffer,
): Uint8Array {
  if (offer.key.length !== keyLength) {
    throw new Error('Only a vault key can be paired');
  }
  const sealOf = (floors: string[] | null) =>
    seal(
      pairingOfferKey(secret),
      bytesOf(
        JSON.stringify({
          key: toBase64(offer.key),
          relayUrl: assertPairingRelay(offer.relayUrl),
          ...(floors === null ? {} : { floors }),
        }),
      ),
      offerContext,
    );
  const floors = offer.floors ?? null;
  if (
    floors !== null &&
    floors.length <= maxFloors &&
    floors.every((floor) => floorPattern.test(floor))
  ) {
    const sealed = sealOf(floors);
    if (sealed.length <= maxOfferBytes) {
      return sealed;
    }
  }
  return sealOf(null);
}

// Floors that don't parse count as left out, which only makes the phone
// wait.
function floorsOf(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length > maxFloors) {
    return null;
  }
  const floors = raw.filter(
    (floor): floor is string =>
      typeof floor === 'string' && floorPattern.test(floor),
  );
  return floors.length === raw.length ? floors : null;
}

// Opens only with the secret from the code, so whatever else answers on the
// local network can't hand the phone a vault of its own.
export function openPairingOffer(
  secret: Uint8Array,
  sealed: Uint8Array,
): PairingOffer {
  const invalid = () =>
    new Error('The computer’s answer couldn’t be read. Scan the code again.');
  let raw: unknown;
  try {
    raw = JSON.parse(
      textOf(open(pairingOfferKey(secret), sealed, offerContext)),
    );
  } catch {
    throw invalid();
  }
  if (typeof raw !== 'object' || raw === null) {
    throw invalid();
  }
  const key = Reflect.get(raw, 'key');
  const relayUrl = Reflect.get(raw, 'relayUrl');
  if (typeof key !== 'string' || typeof relayUrl !== 'string') {
    throw invalid();
  }
  const bytes = fromBase64(key);
  if (bytes.length !== keyLength) {
    throw invalid();
  }
  const floors = floorsOf(Reflect.get(raw, 'floors'));
  return floors === null
    ? { key: bytes, relayUrl: assertPairingRelay(relayUrl) }
    : { key: bytes, relayUrl: assertPairingRelay(relayUrl), floors };
}

const maxAskerBytes = 64;
// The computer answers 202 while it asks its user, holding each ask for a
// few seconds. Waiting ends with the window the code is shown in, over all
// the addresses together, so nothing that answers 202 at a wrong one can
// hold the phone past it.
const maxWaitMs = 3 * 60_000;

// The computer's user chose not to pair this phone.
export class PairingRefused extends Error {}

// What the computer sees the asking phone as, from its 202, so the phone can
// show the address the computer's dialog should name. Anything else that
// answers 202 can't make the phone show more than an address of this kind.
async function askerOf(response: RelayResponse): Promise<string | null> {
  try {
    const address = textOf(await readBody(response, maxAskerBytes));
    return isLocalAddress(address) ? address : null;
  } catch {
    return null;
  }
}

// The phone asks the computer on the local network, at each address the code
// names, for the sealed offer. Reaching it at all is what proves the phone
// is on the computer's network; the computer then asks its user before it
// answers, and `waiting` says so once the asking has started, with the
// address the computer sees this phone as.
export async function requestPairingOffer(
  code: PairingCode,
  fetch: Fetch,
  waiting?: (asker: string | null) => void,
  now: () => number = Date.now,
): Promise<PairingOffer> {
  let refused = 0;
  let unanswered = false;
  let unreadable: Error | null = null;
  const deadline = now() + maxWaitMs;
  for (const host of code.hosts) {
    const proof = pairingProof(code.secret, host, code.port);
    const ask = () =>
      fetch(`http://${host}:${code.port}/v1/pair`, {
        method: 'GET',
        headers: { authorization: `Bearer ${proof}` },
        redirect: 'error',
      });
    let sealed: Uint8Array;
    try {
      let response = await ask();
      while (response.status === 202 && now() < deadline) {
        waiting?.(await askerOf(response));
        response = await ask();
      }
      if (response.status === 404) {
        refused += 1;
        continue;
      }
      if (response.status === 403) {
        throw new PairingRefused(
          'Your computer didn’t pair this phone. Show the code there again to retry.',
        );
      }
      if (response.status === 202) {
        unanswered = true;
        continue;
      }
      if (!response.ok) {
        continue;
      }
      sealed = await readBody(response, maxOfferBytes);
    } catch (error) {
      if (error instanceof PairingRefused) {
        throw error;
      }
      continue;
    }
    // Something else may answer at one of the addresses; the computer is the
    // one whose answer opens with the secret.
    try {
      return openPairingOffer(code.secret, sealed);
    } catch (error) {
      unreadable = error instanceof Error ? error : unreadable;
    }
  }
  if (unanswered) {
    throw new Error(
      'Your computer didn’t answer in time. Show the code there again, scan it, and choose Pair on the computer.',
    );
  }
  // Only when every address answered that way: something else on one of
  // them may answer 404 while the computer is just out of reach, and this
  // message tells the user to change their phrase.
  if (refused === code.hosts.length) {
    throw new Error(
      'That code was already used, or its window on the computer is closed. Show a new code and scan it again. If no phone of yours took it, change your recovery phrase on the computer.',
    );
  }
  throw (
    unreadable ??
    new Error(
      'Couldn’t reach your computer. Put this phone on the same Wi‑Fi as the computer, keep the code open there, and scan it again. If the phone just asked about the local network, allow it first.',
    )
  );
}
