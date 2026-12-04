import * as Automerge from '@automerge/automerge';
import {
  identityCodeOf,
  identityHex,
  isIdentityHex,
  parseIdentityCard,
} from '../crypto/index.ts';
import { field, headsOf, mergeChanges } from '../meetings/index.ts';
import { relayBase } from '../sync/relay.ts';
import { isSyncId } from '../sync/layout.ts';
import { isRecordId, isTeamVaultId } from './access-list.ts';
import {
  sharesFirstChange,
  sharesSetsChange,
  sharesSetsChangeHash,
} from './shares-changes.ts';

export const sharesSchema = 1;

// Older builds write `card` and `stoppedAt` only, always as a whole entry;
// `epoch` marks an entry a newer build wrote along with its event.
type PeerFields = { card: string; stoppedAt: number | null; epoch?: number };
// `request` is the id of this person's join request while it waits for an
// answer, so every device of theirs asks after it; null once a member.
type TeamFields = {
  host: string;
  leftAt: number | null;
  request?: string | null;
  invitedBy?: InvitedBy | null;
  replaces?: string | null;
};

// Whose invite this identity joined through, until the list shows that
// identity wrote it: a link can name anyone whose card is public.

// Flat sets of keys that are only ever added to. They come from the second
// fixed change, so a document from before it lacks them until it is applied.
type SetName =
  | 'devices'
  | 'closedDevices'
  | 'moved'
  | 'peerKems'
  | 'teamFloors';

type SharesFields = {
  schema: number;
  peers: Record<string, PeerFields>;
  teams: Record<string, TeamFields>;
} & Partial<Record<SetName, Record<string, boolean | number>>>;

export type SharesDocument = Automerge.Doc<SharesFields>;

export type Peer = {
  identity: string;
  code: string;
  card: string;
  stoppedAt: number | null;
  // How many times the person stopped or added this peer again, so their
  // devices order the events they leave in the shared vault (0005). Older
  // builds don't count: 0.
  epoch: number;
};
export type InvitedBy = { invite: string; identity: string };

export type Team = {
  vaultId: string;
  host: string;
  leftAt: number | null;
  request: string | null;
  invitedBy: InvitedBy | null;
  // The identity this person had before a change of phrase, which the
  // new one removes from the team once it can.
  replaces: string | null;
};

export type TeamEntry = Omit<Team, 'vaultId' | 'leftAt'>;

// Whom a person shares with: the cards of the people they share notes with
// one to one, and the teams they are in. It follows them to every device the
// way meetings do. Each entry is one whole value under its key, so two
// devices adding shares at once keep both, and stopping one is a value every
// device adopts. A team's host is the relay it lives on.
export type Shares = { peers: Peer[]; teams: Team[] };

export const sharesId = 'shares';

// Every device starts from the same first change, so their lists share one
// history and merge, rather than each device's empty list competing with the
// others' entries. The document writes as its own author from then on.
export function createSharesDocument(): SharesDocument {
  const [document] = Automerge.applyChanges(Automerge.init<SharesFields>(), [
    sharesFirstChange,
  ]);
  return withSharesSets(document);
}

// Every shares document takes the same second change, which makes the sets,
// so two devices never each make their own competing map. A document that
// can't take it, because it doesn't hold the change it depends on, doesn't
// share the history every device starts from and is refused.
function withSharesSets(document: SharesDocument): SharesDocument {
  const [applied] = Automerge.applyChanges(
    Automerge.clone(document, { actor: Automerge.getActorId(document) }),
    [sharesSetsChange],
  );
  if (Automerge.getMissingDeps(applied, [sharesSetsChangeHash]).length > 0) {
    throw new Error('The shares list is missing changes it depends on');
  }
  return applied;
}

export function addPeer(
  document: SharesDocument,
  card: string,
): SharesDocument {
  const parsed = parseIdentityCard(card);
  if (!parsed) {
    throw new Error('Not an identity card');
  }
  const identity = identityHex(parsed.publicKey);
  const known = currentPeer(document, identity);
  if (known?.stoppedAt === null) {
    // The epoch gets its event too: it may be one an older build's entry
    // counts, which no event names yet.
    return Automerge.change(document, (fields) => {
      if (known.epoch === 0) {
        fields.peers[identity] = { card, stoppedAt: null };
      } else {
        writePeer(fields, identity, card, null, known.epoch);
      }
    });
  }
  const epoch = nextEpoch(known?.epoch ?? 0);
  return Automerge.change(document, (fields) => {
    writePeer(fields, identity, card, null, epoch);
  });
}

export function stopPeer(
  document: SharesDocument,
  identity: string,
  stoppedAt: number,
): SharesDocument {
  const peer = currentPeer(document, identity);
  if (!peer || peer.stoppedAt !== null) {
    return document;
  }
  const epoch = nextEpoch(peer.epoch);
  return Automerge.change(document, (fields) => {
    writePeer(fields, identity, peer.card, stoppedAt, epoch);
  });
}

// An event of this person's from the shared vault, signed by their identity,
// newer than their shares list knows, in the order the other side reads
// them (a stop wins a tie): from a device whose list never arrived, a stop
// said ahead of it, or one the list only counts from an older build's
// entry, or a resume of an epoch the list only counts so. It goes in as it
// is, so the list and the vault say the same.
export function recordPeerEvent(
  document: SharesDocument,
  identity: string,
  event: { stopped: boolean; at: number; epoch: number },
): SharesDocument {
  const peer = currentPeer(document, identity);
  if (
    !peer ||
    !Number.isSafeInteger(event.epoch) ||
    event.epoch < peer.epoch ||
    (event.epoch === peer.epoch &&
      (event.stopped
        ? eventKnown(document, identity, event.epoch, 'stop')
        : peer.stoppedAt !== null ||
          eventKnown(document, identity, event.epoch, 'add'))) ||
    !isTime(event.at)
  ) {
    return document;
  }
  // An event that leaves the share as stopped or live as the list has it
  // gets only its key and leaves the entry be: rewritten, an older build's
  // entry would conflict with that build's next change made at the same
  // time.
  if (event.stopped === (peer.stoppedAt !== null)) {
    return Automerge.change(document, (fields) => {
      if (fields.moved) {
        fields.moved[
          `${identity}:${event.epoch}:${event.stopped ? 'stop' : 'add'}`
        ] = event.stopped ? event.at : 0;
      }
    });
  }
  return Automerge.change(document, (fields) => {
    writePeer(
      fields,
      identity,
      peer.card,
      event.stopped ? event.at : null,
      event.epoch,
    );
  });
}

function eventKnown(
  document: SharesDocument,
  identity: string,
  epoch: number,
  kind: 'stop' | 'add',
): boolean {
  return typeof document.moved?.[`${identity}:${epoch}:${kind}`] === 'number';
}

function nextEpoch(epoch: number): number {
  if (!Number.isSafeInteger(epoch + 1)) {
    throw new Error('The shares list counts no more stops for this person');
  }
  return epoch + 1;
}

// Each stop and re-add of a peer is its own key in the `moved` set,
// `<identity>:<epoch>:stop` with the time or `<identity>:<epoch>:add`, which
// older readers don't parse there: concurrent edits on two devices merge
// into one set, where an entry of `peers` would be replaced whole. A list
// made before the sets existed gets them when it is loaded or
// merged; until then it holds the entry the way an older build writes it.
function writePeer(
  fields: SharesFields,
  identity: string,
  card: string,
  stoppedAt: number | null,
  epoch: number,
) {
  if (!fields.moved) {
    fields.peers[identity] = { card, stoppedAt };
    return;
  }
  fields.peers[identity] = { card, stoppedAt, epoch };
  fields.moved[`${identity}:${epoch}:${stoppedAt === null ? 'add' : 'stop'}`] =
    stoppedAt ?? 0;
}

export function addTeam(
  document: SharesDocument,
  vaultId: string,
  entry: TeamEntry,
): SharesDocument {
  return Automerge.change(document, (fields) => {
    fields.teams[vaultId] = { ...entry, leftAt: null };
  });
}

export function leaveTeam(
  document: SharesDocument,
  vaultId: string,
  leftAt: number,
): SharesDocument {
  return Automerge.change(document, (fields) => {
    const team = fields.teams[vaultId];
    if (team) {
      fields.teams[vaultId] = {
        host: team.host,
        leftAt,
        request: null,
        invitedBy: null,
        replaces: null,
      };
    }
  });
}

export type ClosedDevice = { device: string; at: number };
export type PeerKem = { identity: string; kem: string };
export type SecondKey = { identity: string; rootKey2: string };
export type TeamFloor = { vaultId: string; recordId: string };

export type SharesSets = {
  devices: string[];
  // When each device folder was first seen, so the week a statement waits
  // before it reads more survives a restart (0005).
  seen: Array<{ device: string; at: number }>;
  closedDevices: ClosedDevice[];
  moved: string[];
  // When this person first moved to each peer's second vault; an entry from
  // a build that stored only `true` has none.
  movedAt: Array<{ identity: string; at: number }>;
  peerKems: PeerKem[];
  // The second vault's root key for each peer this person moved with, so
  // every device of theirs opens it without the first vault's move files,
  // which the peer takes away when they stop (0005).
  secondKeys: SecondKey[];
  teamFloors: TeamFloor[];
  // Floors a device of this person saw only on a fork it dropped: no list
  // is held to them any more.
  droppedFloors: TeamFloor[];
};

const kemHashPattern = /^[0-9a-f]{64}$/;
const timePattern = /^(0|[1-9][0-9]*)$/;

function isTime(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function addToSet(
  document: SharesDocument,
  name: SetName,
  key: string,
  value: true | number = true,
): SharesDocument {
  return Automerge.change(document, (fields) => {
    const set = fields[name];
    if (!set) {
      throw new Error('The shares list has no sets yet');
    }
    if (set[key] === undefined) {
      set[key] = value;
    }
  });
}

export function addSharesDevice(
  document: SharesDocument,
  device: string,
  seenAt: number,
): SharesDocument {
  if (!isSyncId(device) || !isTime(seenAt)) {
    throw new Error('Not a device id');
  }
  return addToSet(document, 'devices', device, seenAt);
}

export function addClosedDevice(
  document: SharesDocument,
  device: string,
  at: number,
): SharesDocument {
  if (!isSyncId(device) || !isTime(at)) {
    throw new Error('Not a closed device');
  }
  return addToSet(document, 'closedDevices', `${device}:${at}`);
}

export function addMovedPeer(
  document: SharesDocument,
  identity: string,
  at: number,
): SharesDocument {
  if (!isIdentityHex(identity) || !isTime(at)) {
    throw new Error('Not an identity');
  }
  return addToSet(document, 'moved', identity, at);
}

export function addPeerKem(
  document: SharesDocument,
  identity: string,
  kemSha256Hex: string,
): SharesDocument {
  if (!isIdentityHex(identity) || !kemHashPattern.test(kemSha256Hex)) {
    throw new Error('Not a peer KEM key');
  }
  return addToSet(document, 'peerKems', `${identity}:${kemSha256Hex}`);
}

export function addTeamFloor(
  document: SharesDocument,
  vaultId: string,
  recordId: string,
): SharesDocument {
  if (!isTeamVaultId(vaultId) || !isRecordId(recordId)) {
    throw new Error('Not a team floor');
  }
  return addToSet(document, 'teamFloors', `${vaultId}:${recordId}`);
}

// Kept in the moved set under a key older readers don't parse, so it needs
// no new fixed change. The list is sealed with this person's vault key, the
// way their notes are.
export function addSecondKey(
  document: SharesDocument,
  identity: string,
  rootKey2Hex: string,
  at: number,
): SharesDocument {
  if (
    !isIdentityHex(identity) ||
    !secondKeyPattern.test(rootKey2Hex) ||
    !isTime(at)
  ) {
    throw new Error('Not a second vault key');
  }
  return addToSet(document, 'moved', `${identity}:${rootKey2Hex}`, at);
}

const secondKeyPattern = /^[0-9a-f]{64}$/;

function secondKeyOf(key: string): SecondKey | null {
  const pair = pairOf(key);
  return pair && isIdentityHex(pair[0]) && secondKeyPattern.test(pair[1])
    ? { identity: pair[0], rootKey2: pair[1] }
    : null;
}

// Kept in the floors' own set under a key older readers don't parse, so the
// set needs no new fixed change.
export function addDroppedFloor(
  document: SharesDocument,
  vaultId: string,
  recordId: string,
): SharesDocument {
  if (!isTeamVaultId(vaultId) || !isRecordId(recordId)) {
    throw new Error('Not a team floor');
  }
  return addToSet(
    document,
    'teamFloors',
    `${vaultId}:${recordId}${droppedSuffix}`,
  );
}

const droppedSuffix = ':dropped';

function droppedFloorOf(key: string): TeamFloor | null {
  return key.endsWith(droppedSuffix)
    ? teamFloorOf(key.slice(0, -droppedSuffix.length))
    : null;
}

function keysOf(raw: object, name: SetName): string[] {
  const set = field(raw, name);
  if (typeof set !== 'object' || set === null) {
    return [];
  }
  return Object.entries(set)
    .filter(([, value]) => value === true)
    .map(([key]) => key);
}

function timesOf(
  raw: object,
  name: SetName,
  isKey: (key: string) => boolean,
): Array<[string, number]> {
  const set = field(raw, name);
  if (typeof set !== 'object' || set === null) {
    return [];
  }
  return Object.entries(set).flatMap(([key, value]): Array<[string, number]> =>
    isKey(key) && typeof value === 'number' && isTime(value)
      ? [[key, value]]
      : [],
  );
}

function seenTimes(raw: object): Array<[string, number]> {
  return timesOf(raw, 'devices', isSyncId);
}

function pairOf(key: string): [string, string] | null {
  const at = key.indexOf(':');
  return at === -1 ? null : [key.slice(0, at), key.slice(at + 1)];
}

function closedDeviceOf(key: string): ClosedDevice | null {
  const pair = pairOf(key);
  if (!pair || !isSyncId(pair[0]) || !timePattern.test(pair[1])) {
    return null;
  }
  const at = Number(pair[1]);
  return isTime(at) ? { device: pair[0], at } : null;
}

function peerKemOf(key: string): PeerKem | null {
  const pair = pairOf(key);
  return pair && isIdentityHex(pair[0]) && kemHashPattern.test(pair[1])
    ? { identity: pair[0], kem: pair[1] }
    : null;
}

function teamFloorOf(key: string): TeamFloor | null {
  const pair = pairOf(key);
  return pair && isTeamVaultId(pair[0]) && isRecordId(pair[1])
    ? { vaultId: pair[0], recordId: pair[1] }
    : null;
}

function parsedKeys<T>(keys: string[], parse: (key: string) => T | null): T[] {
  const parsed: T[] = [];
  for (const key of keys) {
    const value = parse(key);
    if (value !== null) {
      parsed.push(value);
    }
  }
  return parsed;
}

// Every key is checked the way the rest of the list is: one that doesn't
// parse is left out rather than trusted.
export function readSharesSets(document: SharesDocument): SharesSets {
  const raw: unknown = Automerge.toJS(document);
  if (typeof raw !== 'object' || raw === null) {
    return {
      devices: [],
      seen: [],
      closedDevices: [],
      moved: [],
      movedAt: [],
      peerKems: [],
      secondKeys: [],
      teamFloors: [],
      droppedFloors: [],
    };
  }
  return {
    devices: seenTimes(raw).map(([device]) => device),
    seen: seenTimes(raw).map(([device, at]) => ({ device, at })),
    closedDevices: parsedKeys(keysOf(raw, 'closedDevices'), closedDeviceOf),
    moved: [
      ...keysOf(raw, 'moved'),
      ...timesOf(raw, 'moved', isIdentityHex).map(([identity]) => identity),
    ]
      .filter(isIdentityHex)
      .sort(),
    movedAt: timesOf(raw, 'moved', isIdentityHex).map(([identity, at]) => ({
      identity,
      at,
    })),
    peerKems: parsedKeys(keysOf(raw, 'peerKems'), peerKemOf),
    // Newest first: while a peer's move files can't be read, the key a
    // device kept last is the one most likely still in use.
    secondKeys: parsedKeys(
      timesOf(raw, 'moved', (key) => secondKeyOf(key) !== null)
        .sort(
          ([keyA, atA], [keyB, atB]) =>
            atB - atA || (keyA < keyB ? -1 : keyA > keyB ? 1 : 0),
        )
        .map(([key]) => key),
      secondKeyOf,
    ),
    teamFloors: parsedKeys(keysOf(raw, 'teamFloors'), teamFloorOf).filter(
      (floor) =>
        !keysOf(raw, 'teamFloors').includes(
          `${floor.vaultId}:${floor.recordId}${droppedSuffix}`,
        ),
    ),
    droppedFloors: parsedKeys(keysOf(raw, 'teamFloors'), droppedFloorOf),
  };
}

function invitedByOf(raw: unknown): InvitedBy | null {
  if (typeof raw !== 'object' || raw === null) {
    return null;
  }
  const invite = field(raw, 'invite');
  const identity = field(raw, 'identity');
  return isRecordId(invite) &&
    typeof identity === 'string' &&
    isIdentityHex(identity)
    ? { invite, identity }
    : null;
}

// A team's host is where every request of this identity goes, so one that
// isn't a relay address the app would accept anywhere else is left out.
function isRelayHost(host: string): boolean {
  try {
    return relayBase(host).href === host;
  } catch {
    return false;
  }
}

function timeOrNull(value: unknown): number | null | undefined {
  if (value === null) {
    return null;
  }
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

const eventKey = /^([0-9a-f]{64}):([1-9][0-9]{0,15}):(stop|add)$/;

type PeerEvent = { epoch: number; stop: boolean; at: number };

function eventsOf(raw: unknown): Map<string, PeerEvent[]> {
  const events = new Map<string, PeerEvent[]>();
  const set =
    typeof raw === 'object' && raw !== null ? field(raw, 'moved') : null;
  if (typeof set !== 'object' || set === null) {
    return events;
  }
  for (const [key, at] of Object.entries(set)) {
    const match = eventKey.exec(key);
    const epoch = Number(match?.[2]);
    if (
      !match?.[1] ||
      !Number.isSafeInteger(epoch) ||
      typeof at !== 'number' ||
      !isTime(at)
    ) {
      continue;
    }
    const list = events.get(match[1]) ?? [];
    list.push({ epoch, stop: match[3] === 'stop', at });
    events.set(match[1], list);
  }
  return events;
}

// The newest event decides: the highest epoch, a stop winning a tie (a stop
// and a re-add made at once). An entry without `epoch` was written by an
// older build, which records no events: where it says otherwise than the
// newest event, that build stopped or added the peer after it, one epoch
// later. An entry a newer build wrote only mirrors its event, and two
// devices editing at once leave it to whichever Automerge keeps, so there
// the events decide.
function readPeer(
  identity: string,
  value: unknown,
  events: PeerEvent[],
): Peer | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const card = field(value, 'card');
  const parsed = typeof card === 'string' ? parseIdentityCard(card) : null;
  const entryStoppedAt = timeOrNull(field(value, 'stoppedAt'));
  if (
    !parsed ||
    typeof card !== 'string' ||
    identityHex(parsed.publicKey) !== identity ||
    entryStoppedAt === undefined
  ) {
    return null;
  }
  let newest: PeerEvent | null = null;
  for (const event of events) {
    if (
      !newest ||
      event.epoch > newest.epoch ||
      (event.epoch === newest.epoch &&
        event.stop &&
        (!newest.stop || event.at > newest.at))
    ) {
      newest = event;
    }
  }
  const byNewerBuild = typeof field(value, 'epoch') === 'number';
  const code = identityCodeOf(parsed.publicKey);
  if (!newest) {
    return { identity, code, card, stoppedAt: entryStoppedAt, epoch: 0 };
  }
  const eventStoppedAt = newest.stop ? newest.at : null;
  if (byNewerBuild || (entryStoppedAt === null) === !newest.stop) {
    return {
      identity,
      code,
      card,
      stoppedAt: eventStoppedAt,
      epoch: newest.epoch,
    };
  }
  return {
    identity,
    code,
    card,
    stoppedAt: entryStoppedAt,
    epoch: newest.epoch + 1,
  };
}

function currentPeer(document: SharesDocument, identity: string): Peer | null {
  const raw: unknown = Automerge.toJS(document);
  const peers =
    typeof raw === 'object' && raw !== null ? field(raw, 'peers') : null;
  return readPeer(
    identity,
    typeof peers === 'object' && peers !== null ? field(peers, identity) : null,
    eventsOf(raw).get(identity) ?? [],
  );
}

// A card that doesn't verify, or an entry of the wrong shape, is left out
// rather than trusted: the document comes from the person's other devices,
// but a damaged or planted file would reach here the same way.
export function readSharesDocument(document: SharesDocument): Shares | null {
  const raw: unknown = Automerge.toJS(document);
  if (
    typeof raw !== 'object' ||
    raw === null ||
    field(raw, 'schema') !== sharesSchema
  ) {
    return null;
  }
  const peers: Peer[] = [];
  const rawPeers = field(raw, 'peers');
  if (typeof rawPeers === 'object' && rawPeers !== null) {
    const events = eventsOf(raw);
    for (const [identity, value] of Object.entries(rawPeers)) {
      const peer = readPeer(identity, value, events.get(identity) ?? []);
      if (peer) {
        peers.push(peer);
      }
    }
  }
  const teams: Team[] = [];
  const rawTeams = field(raw, 'teams');
  if (typeof rawTeams === 'object' && rawTeams !== null) {
    for (const [vaultId, value] of Object.entries(rawTeams)) {
      if (typeof value !== 'object' || value === null) {
        continue;
      }
      const host = field(value, 'host');
      const leftAt = timeOrNull(field(value, 'leftAt'));
      const request = field(value, 'request');
      const invitedBy = invitedByOf(field(value, 'invitedBy'));
      const replaces = field(value, 'replaces');
      if (
        typeof host === 'string' &&
        isRelayHost(host) &&
        leftAt !== undefined &&
        isTeamVaultId(vaultId)
      ) {
        teams.push({
          vaultId,
          host,
          leftAt,
          request: isRecordId(request) ? request : null,
          invitedBy,
          replaces:
            typeof replaces === 'string' && isIdentityHex(replaces)
              ? replaces
              : null,
        });
      }
    }
  }
  return { peers, teams };
}

export function sharesHeads(document: SharesDocument): string {
  return headsOf(document);
}

export function mergeSharesDocuments(
  local: SharesDocument,
  remote: SharesDocument,
): SharesDocument {
  return withSharesSets(mergeChanges(local, remote));
}

export function saveSharesDocument(document: SharesDocument): Uint8Array {
  return Automerge.save(document);
}

export function loadSharesDocument(
  bytes: Uint8Array,
): { document: SharesDocument; state: Shares } | null {
  try {
    const document = withSharesSets(Automerge.load<SharesFields>(bytes));
    const state = readSharesDocument(document);
    return state ? { document, state } : null;
  } catch {
    return null;
  }
}
