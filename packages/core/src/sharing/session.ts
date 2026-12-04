import {
  blindedDeviceId,
  cardV1Of,
  createEncapsulations,
  fromHex,
  identityCard,
  identityCardV2,
  identityCodeOf,
  identityHex,
  identityOf,
  isIdentityHex,
  isOwnKemFile,
  kemKeyHash,
  oneToOnePair,
  parseIdentityCard,
  sealCardFile,
  sealStopFile,
  sealKemFile,
  toHex,
  vaultIdOf,
  type Identity,
  type IdentityCard,
} from '../crypto/index.ts';
import type { Cipher, Meeting } from '../meetings/index.ts';
import {
  composeEngines,
  createDocumentSyncEngine,
  messageOf,
  type PublishedLog,
  type SyncEngine,
} from '../sync/engine.ts';
import {
  devicesPrefix,
  isSyncId,
  membersPath,
  notePath,
} from '../sync/layout.ts';
import type { RemoteFile } from '../sync/transport.ts';
import { relayBase } from '../sync/relay.ts';
import {
  RequestRefused,
  WritesRefused,
  type Transport,
} from '../sync/transport.ts';
import {
  decodeAccessList,
  encodeAccessList,
  extendsKnown,
  isTeamVaultId,
  teamVaultIdOf,
  type GrantedRole,
  type Role,
  type SignedAccessRecord,
} from './access-list.ts';
import {
  applyRecord,
  canManage,
  canWrite,
  liveInvites,
  pendingRequests,
  replayAccessList,
  roleOf,
  startAccessList,
  type AccessState,
} from './access-list-validator.ts';
import {
  inviteFileIdOf,
  joinLink,
  openInviteFile,
  parseJoinLink,
  parseTeamLink,
  sealInviteFile,
  signInviteFile,
  teamLink,
  type InviteFile,
  type JoinLink,
} from './invite.ts';
import { createMembersStore, type MembersStore } from './members-store.ts';
import {
  createNoteStore,
  type NoteFiles,
  type NoteStore,
} from './note-store.ts';
import { editNoteSummary, noteFromMeeting, type SharedNote } from './note.ts';
import {
  cardPath,
  createFirstCopyRelease,
  createMoveReader,
  kemPath,
  stoppedPath,
  type MoveFindings,
  type MoveReader,
} from './one-to-one-move.ts';
import { newDeviceQuietMs, writesVersion2 } from './release.ts';
import type { Peer, Team, TeamEntry } from './shares-document.ts';
import {
  createSharesStore,
  type SharesFile,
  type SharesStore,
} from './shares-store.ts';
import {
  featureNames,
  featuresPathOf,
  newestDeviceAt,
  nextStatement,
  personReads,
  vaultReads,
  type DeviceFeatures,
  type PersonFeatures,
} from './features.ts';
import {
  createDeviceFeaturesEngine,
  createSharedFeaturesEngine,
} from './features-sync.ts';
import type { SingleFile } from './single-document-store.ts';
import {
  emptyLocalState,
  encodeLocalState,
  floorsOf,
  hybridOnlyRecords,
  lacksFloor,
  pairingFloorOf,
  parseLocalState,
  restoreRelease,
  type LocalSharingState,
  type VaultFloors,
} from './team-floors.ts';
import { openJoinName, recoverTeamKeys } from './team-keys.ts';
import {
  HeadMoved,
  ListWentBack,
  NeedsNewerBuild,
  NotAMember,
  type TeamPlace,
} from './team-place.ts';
import {
  accountsAddRecord,
  accountsRemoveRecord,
  cardChangeRecord,
  inviteJoinRecord,
  inviteRecord,
  inviteRevokeRecord,
  keyChangeRecord,
  ownerChangeRecord,
  permissionChangesRecord,
  requestAcceptRecord,
  requestDeclineRecord,
  requestJoinRecord,
  requestRemoveRecord,
  rootRecord,
  type CurrentKey,
} from './team-records.ts';
import {
  membersDocuments,
  oneToOneKeys,
  oneToOneVault,
  oneToOneVaultV2,
  sharedNoteDocuments,
  sharesDocuments,
  teamKeys,
  type OneToOneVault,
  type TeamView,
} from './vaults.ts';

// Where one-to-one vaults' files live and how to reach them: the app knows
// its folder or relay, the session knows the vaults. A place is named so a
// published log can be scoped to it. Teams live on a relay only, reached by
// its host through `TeamRelays`: a folder has no server to keep one list.
export type SharedPlace = {
  name: string;
  open: (vault: { id: string; token: string }) => Promise<Transport>;
};

// What only a relay does for teams: a team reached by the host its list
// lives on, and the invite file anyone with the link may fetch.
export type TeamRelays = {
  open: (
    host: string,
    vaultId: string,
    identity: Identity,
  ) => Promise<TeamPlace>;
  fetchInvite: (link: JoinLink) => Promise<Uint8Array | null>;
};

export type TeamFiles = {
  notes: NoteFiles;
  members: SingleFile;
  list: SingleFile;
};

// Whether a shared vault's keys are protected against a quantum computer
// (0005), and if not yet, what it waits for: people whose devices don't
// read the new formats (identities as hex), or a relay that doesn't take
// them (false; null until it has answered).
export type VaultProtection = {
  postQuantum: boolean;
  relaySupports: boolean | null;
  waitingFor: string[];
};

export type SharingPeerInfo = {
  identity: string;
  code: string;
  stoppedAt: number | null;
  // When the other person stopped sharing with this one, from their signed
  // `stopped.bin`; nothing travels to them while it is set.
  peerStoppedAt: number | null;
  protection: VaultProtection;
  // Something new arrived in the first vault after this device moved to the
  // second (0005), written by a build that hasn't moved.
  warning: string | null;
  // Why nothing syncs with this person any more: two KEM keys were pinned
  // for them, which only a stolen signing key can make.
  error: string | null;
};

export type TeamMemberInfo = {
  identity: string;
  code: string;
  name: string | null;
  role: Role;
  leaving: boolean;
};

export type TeamInviteInfo = {
  id: string;
  role: GrantedRole;
  approval: boolean;
};

export type TeamRequestInfo = {
  id: string;
  identity: string;
  code: string;
  name: string | null;
  role: GrantedRole;
};

export type TeamInfo = {
  vaultId: string;
  name: string;
  host: string;
  role: Role | null;
  // This person's request to join waits for an answer.
  pending: boolean;
  members: TeamMemberInfo[];
  invites: TeamInviteInfo[];
  requests: TeamRequestInfo[];
  protection: VaultProtection;
  error: string | null;
};

export type JoinPreview = {
  vaultId: string;
  team: string;
  inviterCode: string;
  role: GrantedRole;
  approval: boolean;
  host: string;
};

// A note's home: the person it is shared with one to one (their identity
// as hex) or the team it is shared in (the team vault's id).
export type ShareTargetKind = 'person' | 'team';

export type SharedNoteSummary = {
  id: string;
  title: string;
  sharedAt: number;
  target: string;
  kind: ShareTargetKind;
  label: string;
};

// A team the old identity handed to its successor at a change of phrase.
export type HandedTeam = { link: string; replaces: string };

// What ending an identity did: the teams handed to the successor, and the
// names of those it may still manage and couldn't hand over yet.
export type EndedIdentity = { handed: HandedTeam[]; unfinished: string[] };

// The new phrase's identity card in both versions; each team gets the one
// it reads.
export type SuccessorCards = { card: string; cardV2: string };

export type SharedNoteDetail = SharedNote & {
  target: string;
  kind: ShareTargetKind;
  // The version shown, which an edit made from it names when it is saved.
  version: string;
};

export type SharingSnapshot =
  | { status: 'none' }
  | {
      status: 'ready';
      code: string;
      peers: SharingPeerInfo[];
      teams: TeamInfo[];
      notes: SharedNoteSummary[];
      error: string | null;
    };

// The vault two people move to once the lower one's `kem.bin` is out
// (0005). Until the higher side shows up there, the lower side only reads it
// and goes on writing to the first vault, so a `kem.bin` the place withholds
// or spoils keeps both on the first vault.
type SecondVault = {
  rootKey2: Uint8Array;
  vault: OneToOneVault;
  blinded: string;
  moved: boolean;
  engine: SyncEngine | null;
  transport: Transport | null;
  placeName: string | null;
  statements: Statements;
  release:
    | ((first: RemoteFile[], second: RemoteFile[]) => Promise<void>)
    | null;
};

// The vault shared with one person, derived once from their card, and the
// engine that moves its notes through the current place.
type PeerVault = {
  identity: string;
  card: IdentityCard;
  lower: boolean;
  vault: OneToOneVault;
  blinded: string;
  store: NoteStore;
  engine: SyncEngine | null;
  transport: Transport | null;
  placeName: string | null;
  statements: Statements;
  reader: MoveReader | null;
  second: SecondVault | null;
  cardOut: boolean;
  waiting: boolean;
  // Moved, yet the peer's card and key file are gone from the first vault,
  // so this device can't find the second one.
  keysGone: boolean;
  peerStoppedAt: number | null;
  movedAt: number | null;
  warnedAt: number | null;
  halted: string | null;
};

// A team this person is in: its list as this device last validated it, the
// keys it can open, and the engine that moves its notes and names.
type TeamVault = {
  vaultId: string;
  host: string;
  blinded: string;
  records: SignedAccessRecord[];
  view: TeamView | null;
  notes: NoteStore;
  members: MembersStore;
  list: SingleFile;
  place: TeamPlace | null;
  engine: SyncEngine | null;
  error: string | null;
  // Names opened once per join record (an asymmetric decrypt each), and
  // members whose sealed name was tried and found unreadable.
  openedNames: Map<string, string | null>;
  // Someone lost a right before this run's engine existed: the engine reads
  // every file again once it does, instead of trusting what was received.
  recheckPending: boolean;
  statements: Statements;
  relayFeatures: string[] | null;
};

// What each person has stated they read in a shared vault, per device.
type Statements = Map<string, Map<string, PersonFeatures>>;

function noteStatement(
  statements: Statements,
  identity: string,
  device: string,
  features: PersonFeatures,
) {
  const mine = statements.get(identity) ?? new Map<string, PersonFeatures>();
  mine.set(device, features);
  statements.set(identity, mine);
}

function statementsOf(statements: Statements): Map<string, PersonFeatures[]> {
  return new Map(
    [...statements].map(([identity, devices]) => [
      identity,
      [...devices.values()],
    ]),
  );
}

function withoutRefusedWrites(transport: Transport): Transport {
  return {
    ...transport,
    write: async (path, data) => {
      try {
        return await transport.write(path, data);
      } catch (failure) {
        // 400: a relay from before 0005. 403 on a features file: a reader
        // already holds folders on as many devices as the relay allows.
        if (
          failure instanceof RequestRefused &&
          (failure.status === 400 ||
            (failure.status === 403 && path.endsWith('/features.bin')))
        ) {
          return null;
        }
        throw failure;
      }
    },
  };
}

// A relay from before 0005 doesn't know the paths of features, card and kem
// files and refuses them; nothing is there to remove.
async function removeNew(transport: Transport, path: string) {
  try {
    await transport.remove(path);
  } catch (failure) {
    if (!(failure instanceof RequestRefused && failure.status === 400)) {
      throw failure;
    }
  }
}

// A team or share moves to post-quantum wraps once everyone reads both.
const postQuantumFeatures = ['card:v2', 'wrap:v2'];

const oneToOneV2 = 'one-to-one:v2';
// A no-approval invite with a classical wrap this young holds the
// post-quantum rotation back: its file may still be opened (0003, 0005).
const classicalInviteHoldMs = 7 * 24 * 60 * 60 * 1000;
const movedWarning =
  'Something new arrived the old way after this share moved to post-quantum keys. A device with an older Nod is still writing to it.';
const kemConflictMessage =
  'This person’s identity showed two different post-quantum keys, so sharing with them stopped. Compare identity codes again before sharing anew.';
const kemMismatchMessage =
  'The other person’s post-quantum key file doesn’t match their keys, so sharing with them stopped. Compare identity codes again before sharing anew.';
const keysGoneMessage =
  'This share moved to post-quantum keys, and this device can’t find them, so it shares nothing new here.';
const peerStoppedMessage =
  'This person stopped sharing with you, so nothing new reaches them.';
const waitingMessage =
  'This share moved to post-quantum keys, but this device can’t read the key file yet, so it shares nothing new here until it can.';
// The lower side writes to the first vault until it sees the higher side in
// the second, and a device that was away moves on its next round: writes
// that arrive this soon after a move are the move itself, not an old build.
const movedGraceMs = 24 * 60 * 60 * 1000;
const warningQuietMs = 7 * 24 * 60 * 60 * 1000;

const unnamedTeam = 'Unnamed team';
const endedMessage =
  'Sharing is moving to the new phrase. Try again in a moment.';

const oldRelayMessage =
  'This relay doesn’t do sharing yet, so your shares list stays on this device until the relay is updated.';
const listContext = 'nod:team-list';
const localContext = 'nod:sharing-local';

// Shown when a restored device is asked to change a team (0005).
export const restoreAloneMessage =
  'None of your other devices can be seen, though your teams list you. If you lost them, say so in Settings, and this device will trust the team lists the relay serves.';
export const restoreWaitMessage =
  'This device waits to hear from another of your devices before it changes a team, so it can’t undo a change it hasn’t seen yet. Open Nod on another device that syncs with this phrase, or forget the devices you no longer have.';
const floorMissingMessage =
  'The relay serves this team’s list without a post-quantum key change another of your devices saw, so this device keeps the list it had.';

export type SharingSession = ReturnType<typeof createSharingSession>;

export function createSharingSession(options: {
  // The shares list belongs to one vault: another phrase is another person
  // to the people they share with, so it starts its own list.
  sharesFileFor: (vaultId: string) => SharesFile;
  noteFilesFor: (vaultId: string) => NoteFiles;
  teamFilesFor?: (vaultId: string) => TeamFiles;
  relays?: TeamRelays;
  cipher: () => Promise<Cipher>;
  publishedLogFor?: (scope: string) => Promise<PublishedLog>;
  newId: () => string;
  now: () => number;
  onChange: () => void;
  writesVersion2?: boolean;
  newDeviceQuietMs?: number;
  // A file that stays on this device and is never synced or backed up in
  // secure storage, sealed with the cipher: what a restored device waits
  // for, and what it must seal again (0005). Without it nothing is kept
  // across a restart and a device never waits as a restored one.
  localStateFor?: (vaultId: string) => SingleFile;
}) {
  const { newId, now, onChange } = options;
  const writesV2 = options.writesVersion2 ?? writesVersion2;
  const quietMs = options.newDeviceQuietMs ?? newDeviceQuietMs;
  let identity: Identity | null = null;
  let rootKey: Uint8Array | null = null;
  let deviceId: string | null = null;
  // Set once the identity ended with its phrase: a call that waited behind
  // the hand-over must not act as it, until another identity is loaded.
  let ended = false;
  let sharesStore: SharesStore | null = null;
  let cipher: Cipher | null = null;
  const vaults = new Map<string, PeerVault>();
  // What this person's devices read (0005): every device's features file
  // from the person's own vault, and the statement this device last made.
  const deviceFeatures = new Map<string, DeviceFeatures>();
  const proofTimes = new Map<string, number>();
  let lastStatement: string[] | null = null;
  // Nothing is stated before this device has read its person's vault once,
  // or a restart would state less, then more, everywhere.
  let personalRead = false;
  let local: LocalSharingState = emptyLocalState();
  let localFile: SingleFile | null = null;
  let localDirty = false;
  // Loaded with no folder or relay of the person's own: there is no other
  // device's file to wait for, so the wait doesn't hold this run, but it is
  // kept for when a place comes back.
  let placeless = false;

  async function saveLocal() {
    localDirty = false;
    if (localFile) {
      await localFile.write(
        (await requireCipher()).encrypt(encodeLocalState(local), localContext),
      );
    }
  }

  async function loadLocal(vaultId: string, restored: boolean) {
    local = emptyLocalState();
    localDirty = false;
    localFile = options.localStateFor?.(vaultId) ?? null;
    if (!localFile) {
      return;
    }
    const stored = await localFile.read();
    if (stored) {
      try {
        local = parseLocalState(
          (await requireCipher()).decrypt(stored, localContext),
        );
      } catch {
        local = emptyLocalState();
      }
    }
    if (restored && local.waitingSince === null) {
      local.waitingSince = Math.max(
        now(),
        ...[...deviceFeatures.values()].map((file) => file.at),
      );
      await saveLocal();
    }
  }

  function knownFloors(): string[] {
    const sets = sharesStore?.sets();
    const floors = (sets?.teamFloors ?? []).map(
      ({ vaultId, recordId }) => `${vaultId}:${recordId}`,
    );
    for (const [device, file] of deviceFeatures) {
      if (device !== deviceId) {
        floors.push(...file.floors);
      }
    }
    const dropped = new Set(
      (sets?.droppedFloors ?? []).map(
        ({ vaultId, recordId }) => `${vaultId}:${recordId}`,
      ),
    );
    return floors.filter((floor) => !dropped.has(floor));
  }

  function floorsFor(vaultId: string): VaultFloors {
    return floorsOf(vaultId, knownFloors(), livePairingFloors());
  }

  // A pairing offer's prefix floor for a rotation since dropped as a fork
  // holds no list either.
  function livePairingFloors(): string[] {
    const dropped = (sharesStore?.sets().droppedFloors ?? []).map(
      ({ vaultId, recordId }) => pairingFloorOf({ vaultId, recordId }),
    );
    return local.pairingFloors.filter((floor) => !dropped.includes(floor));
  }

  // Floors other devices of this person wrote into their features files
  // join this device's shares list, so a relay that later hides those files
  // can't make this device forget them.
  async function mergeFloors() {
    const store = sharesStore;
    if (!store) {
      return;
    }
    const held = new Set(
      store
        .sets()
        .teamFloors.map(({ vaultId, recordId }) => `${vaultId}:${recordId}`),
    );
    for (const floor of knownFloors()) {
      const [vaultId = '', recordId = ''] = floor.split(':');
      if (!held.has(floor)) {
        held.add(floor);
        await store.addTeamFloor(vaultId, recordId);
      }
    }
  }

  // Whether this device still waits as a restored one (0005), checked again
  // each time; a release by another device's file or by forgetting every
  // other device is kept. A team this device made or joined while waiting
  // holds nothing it could have missed.
  function restoreStatus(vaultId?: string): 'none' | 'devices' | 'confirm' {
    const since = local.waitingSince;
    if (since === null || placeless) {
      return 'none';
    }
    if (vaultId !== undefined && local.created.includes(vaultId)) {
      return 'none';
    }
    const store = sharesStore;
    if (!store || !personalRead || !deviceId) {
      return 'devices';
    }
    const sets = store.sets();
    const me = identity ? identityHex(identity.publicKey) : '';
    const release = restoreRelease({
      since,
      me: deviceId,
      devices: sets.devices,
      closed: sets.closedDevices,
      files: deviceFeatures,
      // A team not read yet may name this identity too.
      namedInTeams: activeTeams().some((entry) => {
        const team = teams.get(entry.vaultId);
        return (
          !local.created.includes(entry.vaultId) &&
          (!team?.view || team.view.state.members[me] !== undefined)
        );
      }),
    });
    if (release === 'released') {
      local.waitingSince = null;
      localDirty = true;
    }
    return release === 'released' || release === 'alone'
      ? 'none'
      : release === 'confirm'
        ? 'confirm'
        : 'devices';
  }

  function restoreWaiting(vaultId?: string): boolean {
    return restoreStatus(vaultId) !== 'none';
  }

  async function noteJoinedWhileWaiting(vaultId: string) {
    if (local.waitingSince !== null && !local.created.includes(vaultId)) {
      local.created = [...local.created, vaultId];
      await saveLocal();
    }
  }

  function myReads(): { computed: string[]; newest: number } | null {
    const store = sharesStore;
    if (!store || !personalRead) {
      return null;
    }
    const sets = store.sets();
    return {
      computed: personReads({
        devices: sets.devices,
        closed: sets.closedDevices,
        files: deviceFeatures,
        proofs: proofTimes,
        now: now(),
      }),
      newest: newestDeviceAt(sets.seen, now()),
    };
  }

  function myStatement(): string[] | null {
    const reads = myReads();
    if (!reads) {
      return null;
    }
    const { computed, newest } = reads;
    lastStatement = nextStatement({
      last: lastStatement,
      computed,
      newestDeviceAt: newest,
      now: now(),
      quietMs,
    });
    return lastStatement;
  }
  const teams = new Map<string, TeamVault>();
  let encapsulate = createEncapsulations();
  let error: string | null = null;
  let busy: Promise<void> = Promise.resolve();

  async function requireCipher(): Promise<Cipher> {
    cipher ??= await options.cipher();
    return cipher;
  }

  function requireIdentity(): { identity: Identity; deviceId: string } {
    if (ended) {
      throw new Error(endedMessage);
    }
    if (!identity || !deviceId) {
      throw new Error('Set up a recovery phrase before sharing');
    }
    return { identity, deviceId };
  }

  function requireShares(): SharesStore {
    if (ended) {
      throw new Error(endedMessage);
    }
    if (!sharesStore) {
      throw new Error('Saved shares could not be read');
    }
    return sharesStore;
  }

  function peers(): Peer[] {
    return sharesStore?.shares().peers ?? [];
  }

  function peerOf(peerIdentity: string): Peer {
    const peer = peers().find((entry) => entry.identity === peerIdentity);
    if (!peer) {
      throw new Error('Nobody with that identity is shared with');
    }
    return peer;
  }

  // Nothing is written for a person sharing was stopped with; their vault is
  // still derived to take this device's copies out of it.
  function requireActive(peerIdentity: string): Peer {
    const peer = peerOf(peerIdentity);
    if (peer.stoppedAt !== null) {
      throw new Error('Sharing with that person was stopped');
    }
    return peer;
  }

  function setPendingStop(peer: string, pending: boolean) {
    if (local.pendingStops.includes(peer) === pending) {
      return;
    }
    local.pendingStops = pending
      ? [...local.pendingStops, peer]
      : local.pendingStops.filter((each) => each !== peer);
    localDirty = true;
  }

  function epochOf(peer: string): number {
    return peers().find((each) => each.identity === peer)?.epoch ?? 0;
  }

  function activePeers(): string[] {
    return peers()
      .filter((peer) => peer.stoppedAt === null)
      .map((peer) => peer.identity);
  }

  function stopEngines() {
    for (const entry of vaults.values()) {
      entry.engine?.stop();
      entry.second?.engine?.stop();
    }
    vaults.clear();
    for (const team of teams.values()) {
      team.engine?.stop();
    }
    teams.clear();
  }

  async function vaultFor(peerIdentity: string): Promise<PeerVault> {
    const known = vaults.get(peerIdentity);
    if (known) {
      return known;
    }
    const card = parseIdentityCard(peerOf(peerIdentity).card);
    if (!card) {
      throw new Error('Nobody with that identity is shared with');
    }
    const me = requireIdentity();
    const vault = oneToOneVault(me.identity, card);
    const store = createNoteStore({
      files: options.noteFilesFor(vault.id),
      cipher: await requireCipher(),
    });
    await store.load();
    const entry: PeerVault = {
      identity: peerIdentity,
      card,
      lower:
        identityHex(oneToOnePair(me.identity, card).lower) ===
        identityHex(me.identity.publicKey),
      vault,
      blinded: blindedDeviceId(me.identity, vault.id, me.deviceId),
      store,
      statements: new Map(),
      engine: null,
      transport: null,
      placeName: null,
      reader: null,
      second: null,
      cardOut: false,
      waiting: false,
      keysGone: false,
      peerStoppedAt: null,
      movedAt: movedAtOf(peerIdentity),
      warnedAt: local.warnedAt[peerIdentity] ?? null,
      halted: null,
    };
    vaults.set(peerIdentity, entry);
    return entry;
  }

  async function engineFor(
    entry: PeerVault,
    place: SharedPlace,
  ): Promise<{ engine: SyncEngine; transport: Transport }> {
    if (entry.engine && entry.transport && entry.placeName === place.name) {
      return { engine: entry.engine, transport: entry.transport };
    }
    const { vault, blinded } = entry;
    const transport = await place.open({ id: vault.id, token: vault.token });
    const me = requireIdentity().identity;
    const keys = oneToOneKeys(me, vault);
    // Once this person moved, as the shares list says, the first vault is
    // only read and merged: nothing of this device's is written there again,
    // even before it can open the second vault (0005).
    const notesEngine = createDocumentSyncEngine({
      transport,
      vault: { deviceId: blinded },
      documents: sharedNoteDocuments(keys),
      store: {
        ids: () =>
          entry.second?.moved ||
          entry.peerStoppedAt !== null ||
          (sharesStore?.sets().moved.includes(entry.identity) ?? false)
            ? []
            : entry.store.ids(),
        document: entry.store.document,
        merge: (id, remote) => {
          const merged = entry.store.merge(id, remote);
          if (
            merged.state &&
            entry.movedAt !== null &&
            now() - entry.movedAt > movedGraceMs
          ) {
            entry.warnedAt = now();
            local.warnedAt[entry.identity] = entry.warnedAt;
            localDirty = true;
          }
          return merged;
        },
      },
      onRemote: () => onChange(),
      now,
      publishedLog: await options.publishedLogFor?.(
        `${vault.id}:${blinded}:${place.name}`,
      ),
    });
    const engine = composeEngines([
      notesEngine,
      createSharedFeaturesEngine({
        transport: withoutRefusedWrites(transport),
        vault: keys,
        deviceId: blinded,
        mine: myStatement,
        onStatement: (identity, device, statement) => {
          noteStatement(entry.statements, identity, device, statement);
          onChange();
        },
        now,
      }),
    ]);
    entry.engine = engine;
    entry.transport = transport;
    entry.placeName = place.name;
    entry.reader = createMoveReader({
      transport,
      vault,
      identity: me,
      peer: entry.card,
    });
    return { engine, transport };
  }

  async function secondEngineFor(
    entry: PeerVault,
    second: SecondVault,
    place: SharedPlace,
  ): Promise<{ engine: SyncEngine; transport: Transport }> {
    if (second.engine && second.transport && second.placeName === place.name) {
      return { engine: second.engine, transport: second.transport };
    }
    const { vault, blinded } = second;
    const transport = await place.open({ id: vault.id, token: vault.token });
    const me = requireIdentity().identity;
    const keys = oneToOneKeys(me, vault);
    const documents = sharedNoteDocuments(keys);
    const engine = composeEngines([
      createDocumentSyncEngine({
        transport,
        vault: { deviceId: blinded },
        documents,
        store: {
          ids: () =>
            second.moved && entry.peerStoppedAt === null
              ? entry.store.ids()
              : [],
          document: entry.store.document,
          merge: entry.store.merge,
        },
        onRemote: () => onChange(),
        now,
        publishedLog: await options.publishedLogFor?.(
          `${vault.id}:${blinded}:${place.name}`,
        ),
      }),
      createSharedFeaturesEngine({
        transport: withoutRefusedWrites(transport),
        vault: keys,
        deviceId: blinded,
        mine: () => (second.moved ? myStatement() : null),
        onStatement: (identity, device, statement) => {
          noteStatement(second.statements, identity, device, statement);
          onChange();
        },
        now,
      }),
    ]);
    second.engine = engine;
    second.transport = transport;
    second.placeName = place.name;
    second.release = null;
    if (entry.transport) {
      second.release = createFirstCopyRelease({
        peer: entry.identity,
        first: {
          transport: entry.transport,
          documents: sharedNoteDocuments(oneToOneKeys(me, entry.vault)),
          deviceId: entry.blinded,
        },
        second: { transport, documents, deviceId: blinded },
      });
    }
    return { engine, transport };
  }

  function pinnedKems(peer: string): string[] {
    return (sharesStore?.sets().peerKems ?? [])
      .filter((pin) => pin.identity === peer)
      .map((pin) => pin.kem);
  }

  function halt(entry: PeerVault, message: string) {
    entry.halted = message;
    entry.engine?.stop();
    entry.second?.engine?.stop();
    onChange();
  }

  function cardsOf(
    entry: PeerVault,
    found: MoveFindings,
  ): Map<string, IdentityCard> {
    const cards = new Map(found.cards);
    if (entry.card.kemPublicKey) {
      cards.set(kemKeyHash(entry.card.kemPublicKey), entry.card);
    }
    return cards;
  }

  // The peer's card that every device of this person derives from: the one
  // whose KEM key was pinned first, and only while it is the only one.
  function pinnedCard(
    entry: PeerVault,
    cards: Map<string, IdentityCard>,
  ): IdentityCard | null {
    const [pin, ...more] = pinnedKems(entry.identity);
    return pin !== undefined && more.length === 0
      ? (cards.get(pin) ?? null)
      : null;
  }

  function requireRootKey(): Uint8Array {
    if (!rootKey) {
      throw new Error('Set up a recovery phrase before sharing');
    }
    return rootKey;
  }

  // Every second vault this device may have written to, for taking its
  // copies out: with two keys pinned, the one in use can't be told apart.
  function possibleSecondKeys(
    entry: PeerVault,
    found: MoveFindings,
  ): Uint8Array[] {
    const kept = keptSecondKeys(entry.identity);
    if (!entry.lower) {
      return found.rootKey2 ? [found.rootKey2, ...kept] : kept;
    }
    const pins = new Set(pinnedKems(entry.identity));
    const me = requireIdentity().identity;
    return [
      ...[...cardsOf(entry, found)]
        .filter(([hash]) => pins.has(hash))
        .map(([, card]) => encapsulate(requireRootKey(), me, card).rootKey2),
      ...kept,
    ];
  }

  function secondOf(entry: PeerVault, rootKey2: Uint8Array): SecondVault {
    const me = requireIdentity();
    const vault = oneToOneVaultV2(me.identity, entry.card, rootKey2);
    return {
      rootKey2,
      vault,
      blinded: blindedDeviceId(me.identity, vault.id, me.deviceId),
      moved: false,
      engine: null,
      transport: null,
      placeName: null,
      statements: new Map(),
      release: null,
    };
  }

  function sameSecond(entry: PeerVault, rootKey2: Uint8Array): boolean {
    return (
      entry.second !== null && toHex(entry.second.rootKey2) === toHex(rootKey2)
    );
  }

  function keptSecondKeys(peer: string): Uint8Array[] {
    return (sharesStore?.sets().secondKeys ?? [])
      .filter((kept) => kept.identity === peer)
      .map((kept) => fromHex(kept.rootKey2));
  }

  async function keepSecondKey(entry: PeerVault, second: SecondVault) {
    const hex = toHex(second.rootKey2);
    if (
      !(sharesStore?.sets().secondKeys ?? []).some(
        (kept) => kept.identity === entry.identity && kept.rootKey2 === hex,
      )
    ) {
      await requireShares().addSecondKey(entry.identity, hex, now());
    }
  }

  // When this person moved to a peer's second vault, as the shares list
  // keeps it, so the grace for the move's own writes doesn't start again at
  // every launch.
  function movedAtOf(peer: string): number | null {
    return (
      sharesStore?.sets().movedAt.find((entry) => entry.identity === peer)
        ?.at ?? null
    );
  }

  async function markMoved(entry: PeerVault, second: SecondVault) {
    second.moved = true;
    entry.waiting = false;
    entry.keysGone = false;
    const store = requireShares();
    if (!store.sets().moved.includes(entry.identity)) {
      await store.addMovedPeer(entry.identity, now());
    }
    await keepSecondKey(entry, second);
    entry.movedAt = movedAtOf(entry.identity) ?? entry.movedAt ?? now();
    onChange();
  }

  // A small file of the move, written only where the place takes it: one
  // refusing the path keeps the share as it is.
  async function writeSmall(
    transport: Transport,
    path: string,
    data: Uint8Array,
  ): Promise<boolean> {
    try {
      await transport.write(path, data);
      return true;
    } catch (failure) {
      // A full vault or a write limit leaves the file out for now; the
      // round still reads and merges what is there.
      if (
        (failure instanceof RequestRefused && failure.status === 400) ||
        failure instanceof WritesRefused
      ) {
        return false;
      }
      throw failure;
    }
  }

  // Reads what the two people published for the move and follows it, on
  // every build: the higher side moves once it opens `kem.bin`; every device
  // of the lower side reads the second vault as soon as it can derive it,
  // and moves once the higher side shows up there. With release B's writes
  // on, a device also publishes its card and, on the lower side, `kem.bin`
  // whenever no valid one is in the vault.
  async function followMove(
    entry: PeerVault,
    transport: Transport,
    files: RemoteFile[],
  ) {
    if (!entry.reader) {
      return;
    }
    const found = await entry.reader.read(files);
    entry.peerStoppedAt = found.stoppedAt;
    const store = requireShares();
    const moved = store.sets().moved.includes(entry.identity);
    // A device of this person kept the second vault's key once it moved, so
    // it opens again without the move files the peer may have taken away.
    const [kept] = keptSecondKeys(entry.identity);
    if (!entry.second && moved && kept) {
      entry.second = secondOf(entry, kept);
      entry.second.moved = true;
    } else if (entry.second?.moved) {
      await keepSecondKey(entry, entry.second);
    }
    // An event of this person's newer than their shares list knows goes in
    // first. Then, where the list has the share live, a stop of theirs from
    // an earlier epoch, from this device or one that never came back, is
    // answered with a resume of the list's epoch. A device whose list is
    // behind holds an older epoch and answers nothing newer.
    if (personalRead && found.own) {
      await requireShares().recordPeerEvent(entry.identity, found.own);
    }
    const epoch = epochOf(entry.identity);
    if (
      identity &&
      personalRead &&
      found.own?.stopped &&
      found.own.epoch < epoch
    ) {
      // Recorded first, as a stop is, so an older build's next change
      // counts past it even before this resume is read back.
      await requireShares().recordPeerEvent(entry.identity, {
        stopped: false,
        at: now(),
        epoch,
      });
      await writeSmall(
        transport,
        stoppedPath(entry.blinded),
        sealStopFile(
          { id: entry.vault.id, fileKey: entry.vault.fileKey },
          entry.blinded,
          identity,
          { stopped: false, at: now(), epoch },
        ),
      );
    }
    const known = new Set(pinnedKems(entry.identity));
    for (const hash of cardsOf(entry, found).keys()) {
      if (!known.has(hash)) {
        await store.addPeerKem(entry.identity, hash);
      }
    }
    if (pinnedKems(entry.identity).length > 1) {
      halt(entry, kemConflictMessage);
      return;
    }
    if (found.mismatch) {
      halt(entry, kemMismatchMessage);
      return;
    }
    const me = requireIdentity();
    const publishes =
      writesV2 &&
      (moved ||
        vaultReads(
          oneToOneV2,
          [myIdentityHex(), entry.identity],
          statementsOf(entry.statements),
          now(),
        ).ready);
    const vaultFiles = { id: entry.vault.id, fileKey: entry.vault.fileKey };
    if (publishes && !entry.cardOut) {
      entry.cardOut =
        files.some((file) => file.path === cardPath(entry.blinded)) ||
        (await writeSmall(
          transport,
          cardPath(entry.blinded),
          sealCardFile(vaultFiles, me.identity),
        ));
    }
    if (!entry.lower) {
      if (found.rootKey2 && !sameSecond(entry, found.rootKey2)) {
        entry.second?.engine?.stop();
        const second = secondOf(entry, found.rootKey2);
        entry.second = second;
        await markMoved(entry, second);
      }
      const lost = moved && !entry.second;
      entry.waiting = lost && found.cards.size > 0;
      entry.keysGone = lost && found.cards.size === 0;
      return;
    }
    const card = pinnedCard(entry, cardsOf(entry, found));
    if (!card) {
      entry.waiting = false;
      entry.keysGone = moved && !entry.second?.moved;
      return;
    }
    const kem = encapsulate(requireRootKey(), me.identity, card);
    // The key this device derives is the one its `kem.bin` hands the peer,
    // so it wins over a kept one that differs; the kept one still serves
    // to take this device's copies away.
    if (entry.second && !sameSecond(entry, kem.rootKey2)) {
      entry.second.engine?.stop();
    }
    const second = sameSecond(entry, kem.rootKey2)
      ? (entry.second ?? secondOf(entry, kem.rootKey2))
      : secondOf(entry, kem.rootKey2);
    entry.second = second;
    entry.waiting = false;
    entry.keysGone = false;
    if (moved && !second.moved) {
      await markMoved(entry, second);
    }
    if (
      publishes &&
      entry.cardOut &&
      !found.kemFiles.some((data) =>
        isOwnKemFile(vaultFiles, me.identity, card, data, kem),
      )
    ) {
      await writeSmall(
        transport,
        kemPath(entry.blinded),
        sealKemFile(vaultFiles, me.identity, card, kem),
      );
    }
  }

  async function secondRound(
    entry: PeerVault,
    second: SecondVault,
    place: SharedPlace,
    firstFiles: RemoteFile[],
  ): Promise<string[]> {
    const { engine, transport } = await secondEngineFor(entry, second, place);
    await engine.sync();
    const failed = engine.status().error;
    if (!second.moved && second.statements.has(entry.identity)) {
      await markMoved(entry, second);
    }
    if (second.moved && second.release) {
      await second.release(firstFiles, await transport.list(devicesPrefix()));
    }
    return failed ? [failed] : [];
  }

  // Ends this device's part in a share: its copies leave the shared vaults,
  // the engine stops, and the vault is forgotten here. The other person
  // keeps what they already received. The share ends here whatever the
  // place answers: a place that can't be reached keeps the copies, and says
  // so, but never keeps the share alive. `card.bin` and `kem.bin` go only
  // when the share itself ends: while it lives, the person's other devices
  // and the peer's new ones still derive the second vault from them.
  async function retire(
    peerIdentity: string,
    place: SharedPlace | null,
    shareEnds: boolean,
    clicked = false,
  ): Promise<string | null> {
    const entry =
      vaults.get(peerIdentity) ??
      (await vaultFor(peerIdentity).catch(() => null));
    if (!entry) {
      setPendingStop(peerIdentity, false);
      return null;
    }
    let failed: string | null = null;
    let notSaid = false;
    if (place) {
      try {
        const { transport } = await engineFor(entry, place);
        const files = await transport.list(devicesPrefix());
        const seconds = new Map<string, SecondVault>();
        if (entry.second) {
          seconds.set(entry.second.vault.id, entry.second);
        }
        // Only a device that moved wrote to a second vault; opening one on a
        // relay registers it, which spends the relay's quota of new vaults.
        const moved = sharesStore?.sets().moved.includes(peerIdentity) ?? false;
        const found = entry.reader ? await entry.reader.read(files) : null;
        let epoch = epochOf(peerIdentity);
        const own = found?.own;
        const listed = peers().find((each) => each.identity === peerIdentity);
        const stoppedAt = listed?.stoppedAt ?? now();
        if (shareEnds && identity && own && own.epoch > epoch) {
          // A device whose shares list hasn't arrived left an event of a
          // later epoch, made after it saw this epoch. A stop clicked now
          // goes past it, taking its epoch, where a stop wins the tie. A
          // stop only carried over, held while no place was connected or
          // brought by the list, gives way to that event, which is newer.
          if (!clicked) {
            await requireShares().recordPeerEvent(peerIdentity, own);
            if (!own.stopped) {
              setPendingStop(peerIdentity, false);
              return null;
            }
          }
          epoch = own.epoch;
        }
        if (shareEnds && identity) {
          // Recorded first, so the list holds every stop said in the vault,
          // also one it only counts from an older build's entry.
          await requireShares().recordPeerEvent(peerIdentity, {
            stopped: true,
            at: stoppedAt,
            epoch,
          });
        }
        if (shareEnds && identity) {
          try {
            await transport.write(
              stoppedPath(entry.blinded),
              sealStopFile(
                { id: entry.vault.id, fileKey: entry.vault.fileKey },
                entry.blinded,
                identity,
                { stopped: true, at: stoppedAt, epoch },
              ),
            );
          } catch (failure) {
            // An older relay refuses the file for good: this device's copies
            // still go, and only the other side's notice is lost. A full
            // vault or a write limit passes, so the stop is said later.
            if (failure instanceof WritesRefused) {
              notSaid = true;
            } else if (
              !(failure instanceof RequestRefused && failure.status === 400)
            ) {
              throw failure;
            }
          }
        }
        if (found && moved) {
          for (const rootKey2 of possibleSecondKeys(entry, found)) {
            const second = secondOf(entry, rootKey2);
            if (!seconds.has(second.vault.id)) {
              seconds.set(second.vault.id, second);
            }
          }
        }
        for (const id of entry.store.ids()) {
          await transport.remove(notePath(entry.blinded, id));
        }
        await removeNew(transport, featuresPathOf(entry.blinded));
        if (shareEnds) {
          await removeNew(transport, cardPath(entry.blinded));
          await removeNew(transport, kemPath(entry.blinded));
        }
        for (const second of seconds.values()) {
          try {
            const opened = await secondEngineFor(entry, second, place);
            for (const id of entry.store.ids()) {
              await opened.transport.remove(notePath(second.blinded, id));
            }
            await removeNew(opened.transport, featuresPathOf(second.blinded));
            opened.engine.stop();
          } catch (failure) {
            // A second vault derived only as a possibility may never have
            // existed, and holds nothing of this device's if it can't be
            // reached.
            if (second === entry.second) {
              throw failure;
            }
          }
        }
      } catch (failure) {
        failed = `The copies this device put in the shared vault stayed there: ${messageOf(failure)}`;
      }
    }
    // Tried again each round until the place takes it, so the other side
    // learns of the stop instead of sending into a vault left behind.
    if (shareEnds) {
      setPendingStop(peerIdentity, !place || failed !== null || notSaid);
    }
    entry.engine?.stop();
    entry.second?.engine?.stop();
    vaults.delete(peerIdentity);
    return failed;
  }

  // A share stopped on another of this person's devices ends here too, once
  // the shares list brings the stop over.
  async function retireStopped(place: SharedPlace): Promise<string[]> {
    const active = new Set(activePeers());
    // A stop still to be said waits for the shares list, which may have
    // brought a re-add since.
    const pending = personalRead ? local.pendingStops : [];
    const gone = [...new Set([...vaults.keys(), ...pending])].filter(
      (peer) => !active.has(peer),
    );
    for (const peer of local.pendingStops) {
      if (active.has(peer)) {
        setPendingStop(peer, false);
      }
    }
    const failures = await Promise.all(
      gone.map((peer) => retire(peer, place, true)),
    );
    return failures.filter((failed) => failed !== null);
  }

  // The move is followed before the first vault's notes sync, so a device
  // that moved before a restart never writes there again.
  async function peerRound(
    peer: string,
    place: SharedPlace,
  ): Promise<string[]> {
    try {
      const entry = await vaultFor(peer);
      if (entry.halted) {
        return [entry.halted];
      }
      const { engine, transport } = await engineFor(entry, place);
      const files = await transport.list(devicesPrefix());
      await followMove(entry, transport, files);
      if (entry.halted) {
        return [entry.halted];
      }
      await engine.sync();
      const failed = engine.status().error;
      const failures = failed ? [failed] : [];
      if (entry.second) {
        failures.push(
          ...(await secondRound(entry, entry.second, place, files)),
        );
      }
      return failures;
    } catch (failure) {
      return [messageOf(failure)];
    }
  }

  function warningOf(entry: PeerVault | undefined): string | null {
    if (!entry || entry.halted || entry.peerStoppedAt !== null) {
      return null;
    }
    if (entry.keysGone) {
      return keysGoneMessage;
    }
    if (entry.waiting) {
      return waitingMessage;
    }
    return entry.warnedAt !== null && now() - entry.warnedAt < warningQuietMs
      ? movedWarning
      : null;
  }

  // Part of the snapshot, which still answers once the identity ended.
  function peersOf(): SharingPeerInfo[] {
    const me = identity ? identityHex(identity.publicKey) : '';
    return peers().map(({ identity: peer, code, stoppedAt }) => {
      const entry = vaults.get(peer);
      return {
        identity: peer,
        code,
        stoppedAt,
        peerStoppedAt: entry?.peerStoppedAt ?? null,
        protection: protectionOf(
          entry?.second?.moved ?? false,
          null,
          [me, peer],
          entry?.statements,
          [oneToOneV2],
        ),
        warning: warningOf(entry),
        error: entry?.halted ?? null,
      };
    });
  }

  async function withLock<T>(action: () => Promise<T>): Promise<T> {
    const run = busy.then(action);
    busy = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  function teamEntries(): Team[] {
    return sharesStore?.shares().teams ?? [];
  }

  function activeTeams(): Team[] {
    return teamEntries().filter((team) => team.leftAt === null);
  }

  function teamFilesFor(vaultId: string): TeamFiles {
    if (!options.teamFilesFor) {
      throw new Error('Teams aren’t available on this device');
    }
    return options.teamFilesFor(vaultId);
  }

  function requireRelays(): TeamRelays {
    if (!options.relays) {
      throw new Error('Teams on a relay aren’t available on this device');
    }
    return options.relays;
  }

  const codes = new Map<string, string>();
  function codeOf(identityText: string): string {
    const known = codes.get(identityText);
    if (known) {
      return known;
    }
    const code = identityCodeOf(fromHex(identityText));
    codes.set(identityText, code);
    return code;
  }

  function myIdentityHex(): string {
    return identityHex(requireIdentity().identity.publicKey);
  }

  function replayOf(
    vaultId: string,
    records: SignedAccessRecord[],
  ): AccessState {
    const replayed = replayAccessList(vaultId, records);
    if (!replayed.ok) {
      throw new Error(
        `The team’s list doesn’t hold together: ${replayed.reason}`,
      );
    }
    return replayed.state;
  }

  function viewOf(state: AccessState): TeamView {
    return {
      state,
      keys: recoverTeamKeys(state, requireIdentity().identity),
    };
  }

  async function teamFor(entry: Team): Promise<TeamVault> {
    const known = teams.get(entry.vaultId);
    if (known) {
      return known;
    }
    const me = requireIdentity();
    const files = teamFilesFor(entry.vaultId);
    const sealed = await requireCipher();
    const notes = createNoteStore({ files: files.notes, cipher: sealed });
    const members = createMembersStore({
      vaultId: entry.vaultId,
      file: files.members,
      cipher: sealed,
    });
    const [, , stored] = await Promise.all([
      notes.load(),
      members.load(),
      files.list.read(),
    ]);
    const team: TeamVault = {
      vaultId: entry.vaultId,
      host: entry.host,
      blinded: blindedDeviceId(me.identity, entry.vaultId, me.deviceId),
      records: [],
      view: null,
      notes,
      members,
      list: files.list,
      place: null,
      engine: null,
      error: null,
      openedNames: new Map(),
      recheckPending: false,
      statements: new Map(),
      relayFeatures: null,
    };
    // The list as this device last saw it, so the team is known offline and
    // a place that serves an older list is caught.
    try {
      const records = stored
        ? decodeAccessList(sealed.decrypt(stored, listContext))
        : null;
      if (records) {
        team.records = records;
        team.view = viewOf(replayOf(entry.vaultId, records));
      }
    } catch (failure) {
      team.error = messageOf(failure);
    }
    teams.set(entry.vaultId, team);
    return team;
  }

  async function keepList(
    team: TeamVault,
    records: SignedAccessRecord[],
    state: AccessState,
  ) {
    // Someone who could write or manage and now can't: what was taken from
    // them is judged again, so their copies stop counting.
    const before = team.view?.state;
    if (
      before &&
      Object.values(before.members).some((member) => {
        const now = roleOf(state, member.identity);
        return (
          (canWrite(member.role) && !canWrite(now)) ||
          (canManage(member.role) && !canManage(now))
        );
      })
    ) {
      if (team.engine) {
        team.engine.recheck?.();
      } else {
        team.recheckPending = true;
      }
    }
    team.view = viewOf(state);
    team.records = records;
    const sealed = await requireCipher();
    await team.list.write(
      sealed.encrypt(encodeAccessList(records), listContext),
    );
  }

  // Floors come only from a list read back from the relay, never from a
  // record this device appended and hasn't seen confirmed: a rotation of its
  // own on a fork only it saw would otherwise hold every device of this
  // person to that fork.
  async function recordFloors(vaultId: string, records: SignedAccessRecord[]) {
    const store = sharesStore;
    if (!store) {
      return;
    }
    const held = new Set(
      store
        .sets()
        .teamFloors.filter((floor) => floor.vaultId === vaultId)
        .map((floor) => floor.recordId),
    );
    for (const recordId of hybridOnlyRecords(records)) {
      if (!held.has(recordId)) {
        await store.addTeamFloor(vaultId, recordId);
      }
    }
  }

  // The list this device kept lacks a rotation another of its person's
  // devices saw, and the relay serves one that has it but doesn't extend
  // this device's: what this device appended since was a fork only it saw.
  // It takes the relay's list as a new joiner would, reads every file again
  // and seals again under the new key whatever it published.
  async function dropForked(team: TeamVault, records: SignedAccessRecord[]) {
    const state = replayOf(team.vaultId, records);
    const taken = records.map((record) => record.id);
    for (const recordId of hybridOnlyRecords(team.records)) {
      if (!taken.includes(recordId)) {
        await sharesStore?.addDroppedFloor(team.vaultId, recordId);
      }
    }
    team.view = null;
    team.records = [];
    await keepList(team, records, state);
    team.engine?.stop();
    team.engine = null;
    team.recheckPending = true;
    if (!local.reseal.includes(team.vaultId)) {
      local.reseal = [...local.reseal, team.vaultId];
    }
    await saveLocal();
  }

  // The relay a team lives on, whatever place the person's own vault syncs
  // through.
  async function teamPlaceFor(team: TeamVault): Promise<TeamPlace> {
    if (team.place) {
      return team.place;
    }
    const opened = await requireRelays().open(
      team.host,
      team.vaultId,
      requireIdentity().identity,
    );
    team.place = opened;
    opened.features().then(
      (features) => {
        team.relayFeatures = features;
        onChange();
      },
      () => undefined,
    );
    return opened;
  }

  function isListOf(vaultId: string, records: SignedAccessRecord[]) {
    const root = records[0];
    return root !== undefined && teamVaultIdOf(root) === vaultId;
  }

  // Fetches the list and takes it only when it extends what this device
  // validated before, record for record: a join record follows nothing, so
  // finding the known head somewhere in the list would still let a place
  // splice a removal or a rotation out from before it. Only the records on
  // top are validated again.
  async function refreshList(team: TeamVault, place: TeamPlace) {
    let records: SignedAccessRecord[];
    const floors = floorsFor(team.vaultId);
    const forked = lacksFloor(team.records, floors);
    try {
      records = await place.list.read();
    } catch (failure) {
      if (failure instanceof ListWentBack && forked) {
        records = await place.list.read();
      } else {
        throw failure instanceof ListWentBack ||
          (failure instanceof NeedsNewerBuild &&
            !(
              extendsKnown(team.records, failure.readable) &&
              isListOf(team.vaultId, failure.readable)
            ))
          ? new Error(
              'The place serves an older team list than this device has seen',
            )
          : failure;
      }
    }
    const extending = extendsKnown(team.records, records);
    if (!extending && forked && isListOf(team.vaultId, records)) {
      // Floors only the dropped list holds came from that list itself.
      const kept = team.records.map((record) => record.id);
      const outside: VaultFloors = {
        records: floors.records.filter((id) => !kept.includes(id)),
        prefixes: floors.prefixes.filter(
          (prefix) => !kept.some((id) => id.startsWith(prefix)),
        ),
      };
      if (lacksFloor(records, outside)) {
        throw new Error(floorMissingMessage);
      }
      await dropForked(team, records);
      await recordFloors(team.vaultId, records);
      return;
    }
    if (!extending) {
      throw new Error(
        lacksFloor(records, floors)
          ? floorMissingMessage
          : 'The place serves an older team list than this device has seen',
      );
    }
    // Recorded even when the list then lacks a floor: the person's device on
    // a fork only it saw learns from them which list to drop.
    await recordFloors(team.vaultId, records);
    if (lacksFloor(records, floors)) {
      throw new Error(floorMissingMessage);
    }
    if (records.length === team.records.length) {
      team.view ??= viewOf(replayOf(team.vaultId, records));
      return;
    }
    let state = team.view?.state;
    if (state) {
      for (const record of records.slice(team.records.length)) {
        const next = applyRecord(state, record);
        if (!next.ok) {
          throw new Error(
            `The team’s list doesn’t hold together: ${next.reason}`,
          );
        }
        state = next.state;
      }
    } else {
      state = replayOf(team.vaultId, records);
    }
    await keepList(team, records, state);
  }

  function requireView(team: TeamVault): TeamView {
    if (!team.view) {
      throw new Error(team.error ?? 'The team’s list hasn’t arrived yet');
    }
    return team.view;
  }

  function keyMissingMessage(team: TeamVault): string {
    const newest = team.view?.keys.missing[0];
    const by = newest
      ? team.records.find((record) => record.id === newest.record)?.author
      : undefined;
    return by
      ? `This device can’t open the team’s current key; the change by ${codeOf(by)} left it out. An owner or admin can repair it with a key change.`
      : 'This device can’t open the team’s current key yet';
  }

  function requireKey(team: TeamVault): CurrentKey {
    const current = requireView(team).keys.current;
    if (!current) {
      throw new Error(keyMissingMessage(team));
    }
    return current;
  }

  function requireManager(team: TeamVault): AccessState {
    const { state } = requireView(team);
    if (!canManage(roleOf(state, myIdentityHex()))) {
      throw new Error('Only an owner or admin of the team can do that');
    }
    return state;
  }

  function teamNameOf(team: TeamVault): string {
    return team.members.members().team || unnamedTeam;
  }

  // Builds a record on the list as it stands and appends it; when the list
  // grew in between, the record is built again on the new head. Whatever
  // else the builder made beside the record (an invite's keys) comes back
  // with it.
  async function appendRecord<T extends { record: SignedAccessRecord }>(
    team: TeamVault,
    place: TeamPlace,
    build: (state: AccessState, key: CurrentKey | null) => T,
  ): Promise<T> {
    const built = await appendUnless(team, place, build);
    if (!built) {
      throw new Error('The team’s list kept changing; try again');
    }
    return built;
  }

  // The one place a record is appended to a list this device holds. A
  // builder that returns null finds, on the list as it now stands, nothing
  // left to do, as after losing a compare-and-append to another device.
  async function appendUnless<T extends { record: SignedAccessRecord }>(
    team: TeamVault,
    place: TeamPlace,
    build: (state: AccessState, key: CurrentKey | null) => T | null,
  ): Promise<T | null> {
    const waiting = restoreStatus(team.vaultId);
    if (waiting !== 'none') {
      throw new Error(
        waiting === 'confirm' ? restoreAloneMessage : restoreWaitMessage,
      );
    }
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await refreshList(team, place);
      const { state, keys } = requireView(team);
      const built = build(state, keys.current);
      if (!built) {
        return null;
      }
      const checked = applyRecord(state, built.record);
      if (!checked.ok) {
        throw new Error(`The team wouldn’t accept that: ${checked.reason}`);
      }
      try {
        await place.list.append(built.record);
      } catch (failure) {
        if (failure instanceof HeadMoved) {
          continue;
        }
        throw failure;
      }
      await keepList(team, [...team.records, built.record], checked.state);
      return built;
    }
    throw new Error('The team’s list kept changing; try again');
  }

  async function teamEngine(
    team: TeamVault,
    place: TeamPlace,
  ): Promise<SyncEngine> {
    if (team.engine) {
      return team.engine;
    }
    const keys = teamKeys(
      team.vaultId,
      requireIdentity().identity,
      () => team.view,
    );
    const scope = `${team.vaultId}:${team.blinded}:${team.host}`;
    const reseals = local.reseal.includes(team.vaultId);
    const [notesLog, membersLog] = (
      await Promise.all([
        options.publishedLogFor?.(scope),
        options.publishedLogFor?.(`members:${scope}`),
      ])
    ).map((log) => (reseals ? renewing(log) : log));
    const notes = createDocumentSyncEngine({
      transport: place.transport,
      vault: { deviceId: team.blinded },
      documents: sharedNoteDocuments(keys),
      store: team.notes,
      onRemote: () => onChange(),
      now,
      publishedLog: notesLog,
    });
    const members = createDocumentSyncEngine({
      transport: place.transport,
      vault: { deviceId: team.blinded },
      documents: membersDocuments(keys),
      store: team.members,
      onRemote: () => onChange(),
      now,
      publishedLog: membersLog,
    });
    const features = createSharedFeaturesEngine({
      transport: withoutRefusedWrites(place.transport),
      vault: keys,
      deviceId: team.blinded,
      mine: myStatement,
      onStatement: (identity, device, statement) => {
        noteStatement(team.statements, identity, device, statement);
        onChange();
      },
      now,
    });
    team.engine = composeEngines([notes, members, features]);
    if (team.recheckPending) {
      team.engine.recheck?.();
      team.recheckPending = false;
    }
    return team.engine;
  }

  function openedName(
    team: TeamVault,
    id: string,
    sealed: string,
  ): string | null {
    const known = team.openedNames.get(id);
    if (known !== undefined) {
      return known;
    }
    const name =
      openJoinName(requireIdentity().identity, sealed)?.trim() || null;
    team.openedNames.set(id, name);
    return name;
  }

  // Names joiners sealed for this device's identity go into the members
  // document once this device, as a manager, sees them in the list.
  async function adoptJoinNames(team: TeamVault) {
    const view = team.view;
    if (!view || !canManage(roleOf(view.state, myIdentityHex()))) {
      return;
    }
    const known = team.members.members().names;
    for (const member of Object.values(view.state.members)) {
      if (member.name === null || known[member.identity] !== undefined) {
        continue;
      }
      const name = openedName(team, member.identity, member.name);
      if (name !== null) {
        await team.members.nameMember(member.identity, name);
      }
    }
  }

  // A join this person asked for: the relay says whether an owner or admin
  // answered yet. Only a clear decline ends the request; an answer that
  // can't be read is a passing fault, not a decision.
  async function followRequest(entry: Team): Promise<string | null> {
    if (entry.request === null) {
      return null;
    }
    const team = await teamFor(entry);
    const at = await teamPlaceFor(team);
    const status = await at.status(entry.request);
    if (status === 'accepted') {
      await requireShares().addTeam(entry.vaultId, {
        ...entryOf(entry),
        request: null,
      });
      return null;
    }
    if (status === 'declined') {
      await requireShares().leaveTeam(entry.vaultId, now());
      team.engine?.stop();
      teams.delete(entry.vaultId);
      return 'Your request to join the team was declined';
    }
    return status === 'unknown'
      ? 'The relay doesn’t know your request to join the team yet'
      : null;
  }

  async function teamRound(entry: Team): Promise<string[]> {
    const team = await teamFor(entry);
    try {
      if (entry.request !== null) {
        const failed = await followRequest(entry);
        return failed ? [failed] : [];
      }
      const at = await teamPlaceFor(team);
      await refreshList(team, at);
      if (!(await confirmInviter(entry, team))) {
        return [team.error ?? ''];
      }
      const { state, keys } = requireView(team);
      if (roleOf(state, myIdentityHex()) === null) {
        await leaveLocally(team, 'You are no longer a member of this team');
        return [team.error ?? ''];
      }
      team.error = keys.current ? null : keyMissingMessage(team);
      await removePredecessor(entry, team, at);
      await adoptJoinNames(team);
      await upgradeTeam(team, at);
      const engine = await teamEngine(team, at);
      await engine.sync(await at.transport.list(devicesPrefix()));
      const failed = engine.status().error;
      if (failed === null && local.reseal.includes(team.vaultId)) {
        local.reseal = local.reseal.filter((id) => id !== team.vaultId);
        await saveLocal();
      }
      return [team.error, failed].filter(
        (message): message is string => message !== null,
      );
    } catch (failure) {
      // A relay's refusal is its word, not the list's: a proxy, a relay that
      // lost its state or a hostile one could say the same. The team stays
      // until a list this device validates leaves this identity out, and the
      // person can leave it themselves.
      team.error =
        failure instanceof NotAMember
          ? 'The relay no longer lets you read this team’s list. If you were removed, leave the team.'
          : messageOf(failure);
      return [team.error];
    }
  }

  // After a change of phrase the old identity stays in the team until the new
  // one removes it, with a new key, so the old phrase opens nothing later.
  // Only an owner removes an admin; a successor that can't says so.
  async function removePredecessor(
    entry: Team,
    team: TeamVault,
    at: TeamPlace,
  ): Promise<void> {
    const old = entry.replaces;
    if (old === null) {
      return;
    }
    const { state } = requireView(team);
    const member = state.members[old];
    const mine = roleOf(state, myIdentityHex());
    if (
      member &&
      (member.role === 'owner' ||
        (member.role === 'admin' && mine !== 'owner') ||
        !canManage(mine))
    ) {
      team.error = `Your old identity ${codeOf(old)} is still in this team; ask its owner to remove it.`;
      return;
    }
    if (member) {
      const me = requireIdentity().identity;
      await appendRecord(team, at, (current, key) =>
        accountsRemoveRecord(
          me,
          current,
          requireCurrent(team, key),
          [old],
          now(),
        ),
      );
    }
    await requireShares().addTeam(entry.vaultId, {
      ...entryOf(entry),
      replaces: null,
    });
  }

  // The first list this identity reads must show that the invite it joined
  // through was written by the identity the link named: a link can carry
  // anyone's public card, and the person checked that one's code.
  async function confirmInviter(
    entry: Team,
    team: TeamVault,
  ): Promise<boolean> {
    const expected = entry.invitedBy;
    if (expected === null) {
      return true;
    }
    const invite = team.records.find((record) => record.id === expected.invite);
    if (invite?.author !== expected.identity) {
      await leaveLocally(
        team,
        'This team’s invite wasn’t made by the person the link named, so this device left the team',
      );
      return false;
    }
    await requireShares().addTeam(entry.vaultId, {
      ...entryOf(entry),
      invitedBy: null,
    });
    return true;
  }

  async function leaveLocally(team: TeamVault, reason: string) {
    team.error = reason;
    team.engine?.stop();
    team.engine = null;
    await requireShares().leaveTeam(team.vaultId, now());
  }

  // Takes this device's copies out of a team vault it leaves, best effort.
  async function removeOwnFiles(team: TeamVault, place: TeamPlace | null) {
    if (!place) {
      return;
    }
    for (const id of team.notes.ids()) {
      await place.transport.remove(notePath(team.blinded, id));
    }
    if (team.members.ids().length > 0) {
      await place.transport.remove(membersPath(team.blinded));
    }
    await removeNew(place.transport, featuresPathOf(team.blinded));
  }

  // What a manager can give the identity that replaces it: an owner hands
  // the team over outright, an admin can only add a writer, since admins
  // don't make admins. The name follows, so the team sees the same person.
  // How far a hand-over got: the successor added, and for an owner, the team
  // handed over too. Adding is what makes the successor's entry worth
  // keeping, whatever comes after it.
  type HandOver = { added: boolean; complete: boolean };

  async function handOver(
    team: TeamVault,
    at: TeamPlace,
    cards: SuccessorCards,
  ): Promise<HandOver & { failure: string | null }> {
    const me = requireIdentity().identity;
    const mine = myIdentityHex();
    const state = requireView(team).state;
    const successor = parseIdentityCard(cards.card);
    if (!successor) {
      throw new Error('That is not an identity card');
    }
    const next = identityHex(successor.publicKey);
    const role = roleOf(state, mine);
    // A hand-over cut short by a crash runs again at the next start, and
    // may find the successor already added, or already the owner.
    const added = roleOf(state, next) !== null;
    if (!canManage(role)) {
      return { added, complete: added, failure: null };
    }
    if (!added) {
      await appendRecord(team, at, (current, key) => ({
        record: accountsAddRecord(
          me,
          current,
          requireCurrent(team, key),
          [
            {
              // The same choice as adding anyone, made against the list the
              // record goes onto: a team that rotated to hybrid wraps, or saw
              // this identity's version 2 card before, takes only that one.
              card:
                current.hybridOnly ||
                current.cards[next]?.version === 2 ||
                writesIn(team, ['card:v2'])
                  ? cards.cardV2
                  : cards.card,
              role: role === 'owner' ? 'admin' : 'writer',
            },
          ],
          now(),
        ),
      }));
    }
    try {
      // The name goes out while this identity still manages the team; after
      // the owner change it is a writer, whose member list nobody reads.
      const name = team.members.members().names[mine];
      if (name !== undefined) {
        await team.members.nameMember(next, name);
        await teamEngine(team, at).then((engine) => engine.sync());
      }
      if (role === 'owner') {
        await appendRecord(team, at, (state) => ({
          record: ownerChangeRecord(me, state, next, 'writer', now()),
        }));
      } else if (!requireView(team).state.members[mine]?.leaving) {
        // An admin's successor joins as a writer and can't remove an admin;
        // asking to leave shows the owner what's left to do.
        await appendRecord(team, at, (current) => ({
          record: requestRemoveRecord(me, current, now()),
        }));
      }
    } catch (failure) {
      return { added: true, complete: false, failure: messageOf(failure) };
    }
    return { added: true, complete: true, failure: null };
  }

  function requireCurrent(team: TeamVault, key: CurrentKey | null): CurrentKey {
    if (!key) {
      throw new Error(keyMissingMessage(team));
    }
    return key;
  }

  function teamInfoOf(entry: Team, team: TeamVault | undefined): TeamInfo {
    const view = team?.view ?? null;
    const document = team?.members.members();
    const names = document?.names ?? {};
    const me = identity ? identityHex(identity.publicKey) : '';
    const members: TeamMemberInfo[] = view
      ? Object.values(view.state.members).map((member) => ({
          identity: member.identity,
          code: codeOf(member.identity),
          name: names[member.identity] ?? null,
          role: member.role,
          leaving: member.leaving,
        }))
      : [];
    members.sort((a, b) => a.code.localeCompare(b.code));
    const manager = view ? canManage(roleOf(view.state, me)) : false;
    return {
      vaultId: entry.vaultId,
      name: document?.team || unnamedTeam,
      host: entry.host,
      role: view ? roleOf(view.state, me) : null,
      pending: entry.request !== null,
      members,
      invites:
        view && manager
          ? liveInvites(view.state).map(({ id, role, approval }) => ({
              id,
              role,
              approval,
            }))
          : [],
      requests:
        view && manager && team
          ? pendingRequests(view.state).map((request) => ({
              id: request.id,
              identity: request.identity,
              code: codeOf(request.identity),
              name:
                request.name === null
                  ? null
                  : openedName(team, request.id, request.name),
              role: view.state.invites[request.invite]?.role ?? 'reader',
            }))
          : [],
      protection: protectionOf(
        view ? view.state.hybridOnly : false,
        team?.relayFeatures ?? null,
        view ? Object.keys(view.state.members) : [],
        team?.statements,
        postQuantumFeatures,
      ),
      error: team?.error ?? null,
    };
  }

  function protectionOf(
    postQuantum: boolean,
    relay: string[] | null,
    people: string[],
    statements: Statements | undefined,
    features: string[],
  ): VaultProtection {
    const known = statementsOf(statements ?? new Map());
    const me = identity ? identityHex(identity.publicKey) : null;
    const waitingFor = people.filter(
      (person) =>
        !(person === me && onlyQuietWeek(features)) &&
        features.some(
          (feature) => !vaultReads(feature, [person], known, now()).ready,
        ),
    );
    return {
      postQuantum,
      relaySupports:
        relay === null
          ? null
          : features.every((feature) => relay.includes(feature)),
      waitingFor: postQuantum ? [] : waitingFor,
    };
  }

  // Every device of this person reads the formats, and only the quiet week
  // after a new device holds the statement back: nobody needs to update, so
  // the app names no one for it.
  function onlyQuietWeek(features: string[]): boolean {
    const reads = myReads();
    return (
      reads !== null &&
      features.every((feature) => reads.computed.includes(feature)) &&
      now() - reads.newest < quietMs
    );
  }

  // Whether every member the list names reads these formats, and the relay
  // has said it takes them: release B writes nothing before (0005).
  function teamReads(team: TeamVault, features: string[]): boolean {
    const view = team.view;
    if (!view) {
      return false;
    }
    const members = Object.keys(view.state.members);
    const known = statementsOf(team.statements);
    return features.every(
      (feature) =>
        (team.relayFeatures?.includes(feature) ?? false) &&
        vaultReads(feature, members, known, now()).ready,
    );
  }

  function writesIn(team: TeamVault, features: string[]): boolean {
    return writesV2 && teamReads(team, features);
  }

  function rotationDue(team: TeamVault, state: AccessState): boolean {
    if (state.hybridOnly || !canManage(roleOf(state, myIdentityHex()))) {
      return false;
    }
    if (
      Object.values(state.members).some(
        (member) => member.kemPublicKey === null,
      )
    ) {
      return false;
    }
    return !liveInvites(state).some((invite) => {
      if (invite.approval || invite.kemPublicKey !== null) {
        return false;
      }
      const made = team.records.find((record) => record.id === invite.id)?.at;
      return made === undefined || now() - made < classicalInviteHoldMs;
    });
  }

  // Release B's writes in a team (0005): this person's own card change once
  // the team reads version 2 cards, then, on an owner's or admin's device,
  // the post-quantum rotation once every card is version 2. A device that
  // loses the append to another re-reads the list and appends nothing if
  // the change is no longer due.
  async function upgradeTeam(team: TeamVault, at: TeamPlace) {
    if (!writesV2 || restoreWaiting(team.vaultId) || !team.view) {
      return;
    }
    const me = requireIdentity().identity;
    const mine = myIdentityHex();
    if (
      team.view.state.members[mine]?.kemPublicKey === null &&
      teamReads(team, ['card:v2'])
    ) {
      await appendUnless(team, at, (state) =>
        state.members[mine]?.kemPublicKey === null
          ? { record: cardChangeRecord(me, state, now()) }
          : null,
      );
    }
    if (
      team.view &&
      rotationDue(team, team.view.state) &&
      teamReads(team, postQuantumFeatures)
    ) {
      await appendUnless(team, at, (state, key) =>
        key && rotationDue(team, state)
          ? keyChangeRecord(me, state, key, now(), true)
          : null,
      );
    }
  }

  function teamOf(vaultId: string): Team {
    const entry = activeTeams().find((team) => team.vaultId === vaultId);
    if (!entry) {
      throw new Error('You aren’t in that team');
    }
    return entry;
  }

  function memberEntry(vaultId: string): Team {
    const entry = teamOf(vaultId);
    if (entry.request !== null) {
      throw new Error(
        'Your request to join that team hasn’t been answered yet',
      );
    }
    return entry;
  }

  async function memberTeam(
    vaultId: string,
  ): Promise<{ team: TeamVault; at: TeamPlace }> {
    const team = await teamFor(memberEntry(vaultId));
    const at = await teamPlaceFor(team);
    return { team, at };
  }

  // One change by an owner or admin: the record is built on the list as it
  // stands, with the current key, and appended.
  async function managerRecord<T extends { record: SignedAccessRecord }>(
    vaultId: string,
    build: (
      me: Identity,
      state: AccessState,
      key: CurrentKey,
      team: TeamVault,
    ) => T,
  ): Promise<T & { team: TeamVault; at: TeamPlace }> {
    const { team, at } = await memberTeam(vaultId);
    const me = requireIdentity().identity;
    const built = await appendRecord(team, at, (state, key) => {
      requireManager(team);
      return build(me, state, requireCurrent(team, key), team);
    });
    onChange();
    return { ...built, team, at };
  }

  type Target =
    | { kind: 'person'; identity: string }
    | { kind: 'team'; vaultId: string };

  function targetOf(value: string): Target {
    if (isIdentityHex(value)) {
      return { kind: 'person', identity: value };
    }
    if (isTeamVaultId(value)) {
      return { kind: 'team', vaultId: value };
    }
    throw new Error('Unknown share target');
  }

  // The note store a target's notes live in, for a share this device may
  // write to.
  async function writableStore(
    target: Target,
  ): Promise<{ store: NoteStore; label: string }> {
    if (target.kind === 'person') {
      const peer = requireActive(target.identity);
      const entry = await vaultFor(target.identity);
      if (entry.halted) {
        throw new Error(entry.halted);
      }
      if (entry.peerStoppedAt !== null) {
        throw new Error(peerStoppedMessage);
      }
      return { store: entry.store, label: peer.code };
    }
    const team = await teamFor(memberEntry(target.vaultId));
    const { state } = requireView(team);
    const role = roleOf(state, myIdentityHex());
    if (role === null || role === 'reader') {
      throw new Error('Readers can’t change notes in this team');
    }
    requireKey(team);
    return { store: team.notes, label: teamNameOf(team) };
  }

  async function readableStore(target: Target): Promise<NoteStore> {
    if (target.kind === 'person') {
      requireActive(target.identity);
      return (await vaultFor(target.identity)).store;
    }
    return (await teamFor(teamOf(target.vaultId))).notes;
  }

  function requireNotInTeam(vaultId: string) {
    if (activeTeams().some((team) => team.vaultId === vaultId)) {
      throw new Error('You are already in that team, or asked to join it');
    }
  }

  async function openInvite(link: JoinLink): Promise<InviteFile> {
    const sealed = await requireRelays().fetchInvite(link);
    if (!sealed) {
      throw new Error('That invite is gone from the relay; ask for a new link');
    }
    const file =
      inviteFileIdOf(sealed) === link.fileId
        ? openInviteFile(sealed, link.key)
        : null;
    if (
      !file ||
      file.vaultId !== link.vaultId ||
      file.host !== link.host ||
      (file.kemSeed !== undefined) !== (link.version === 2)
    ) {
      throw new Error('That invite could not be read');
    }
    return file;
  }

  return {
    // Takes the person's identity from their vault key once sync has it;
    // nothing about sharing exists before a recovery phrase does.
    // Says whether the identity's shares list opened: without it the
    // session knows none of its shares. Under the lock, so the identity never
    // changes under a call still running.
    // `restored` is set by the app when the vault came from entering the
    // phrase or from pairing: the device then has no team state of its own
    // and waits for another device's floors (0005). An upgrade or a new
    // vault never waits.
    // `noPlace` says the vault has no folder or relay of its own, so there
    // is no other device's file to wait for.
    load: (
      vault: {
        key: Uint8Array;
        deviceId: string;
        restored?: boolean;
        noPlace?: boolean;
      } | null,
    ) =>
      withLock(async (): Promise<boolean> => {
        stopEngines();
        ended = false;
        // What another identity's devices read says nothing about this one's.
        deviceFeatures.clear();
        proofTimes.clear();
        lastStatement = null;
        personalRead = false;
        placeless = false;
        encapsulate = createEncapsulations();
        if (!vault) {
          identity = null;
          rootKey = null;
          deviceId = null;
          sharesStore = null;
          return false;
        }
        identity = identityOf(vault.key);
        rootKey = vault.key;
        deviceId = vault.deviceId;
        // Another vault's list must never serve this one, however its own
        // list fails to load.
        sharesStore = null;
        local = emptyLocalState();
        localFile = null;
        try {
          const sharesFile = options.sharesFileFor(vaultIdOf(vault.key));
          const store = createSharesStore({
            file: sharesFile,
            cipher: await requireCipher(),
          });
          await store.load();
          await loadLocal(vaultIdOf(vault.key), vault.restored === true);
          placeless = vault.noPlace === true;
          sharesStore = store;
          error = null;
        } catch (failure) {
          error = messageOf(failure);
        }
        await Promise.all([
          ...activePeers().map((peer) =>
            vaultFor(peer).catch((failure: unknown) => {
              error = messageOf(failure);
            }),
          ),
          ...(options.teamFilesFor
            ? activeTeams().map((team) =>
                teamFor(team).catch((failure: unknown) => {
                  error = messageOf(failure);
                }),
              )
            : []),
        ]);
        return sharesStore !== null;
      }),
    // The engine that carries the shares list through the person's own
    // vault, beside their meetings; it runs in that vault's round.
    sharesEngine: async (
      vault: { id: string; key: Uint8Array; deviceId: string },
      transport: Transport,
      placeName: string,
    ): Promise<SyncEngine | null> => {
      const store = sharesStore;
      if (!store || ended) {
        return null;
      }
      // A place from before sharing refuses the shares list's path; the
      // person is told what that means rather than shown a bare 400.
      const guarded: Transport = {
        ...transport,
        write: async (path, data) => {
          try {
            return await transport.write(path, data);
          } catch (failure) {
            throw failure instanceof RequestRefused && failure.status === 400
              ? new Error(oldRelayMessage)
              : failure;
          }
        },
      };
      const shares = createDocumentSyncEngine({
        transport: guarded,
        vault: { deviceId: vault.deviceId },
        documents: sharesDocuments(vault),
        store,
        onRemote: () => onChange(),
        now,
        publishedLog: await options.publishedLogFor?.(
          `shares:${vault.id}:${vault.deviceId}:${placeName}`,
        ),
      });
      // A relay from before 0005 refuses the features file's path: the
      // device then states nothing, which only keeps shares on today's
      // formats.
      const features = createDeviceFeaturesEngine({
        transport: withoutRefusedWrites(transport),
        vault,
        mine: () => ({
          ...(local.waitingSince === null
            ? {}
            : { waiting: local.waitingSince }),
          reads: featureNames,
          floors: store
            .sets()
            .teamFloors.map(
              ({ vaultId, recordId }) => `${vaultId}:${recordId}`,
            ),
        }),
        known: () => new Set(store.sets().devices),
        closed: () => {
          const latest = new Map<string, number>();
          for (const { device, at } of store.sets().closedDevices) {
            latest.set(device, Math.max(at, latest.get(device) ?? 0));
          }
          return latest;
        },
        onProof: (device, changedAt) => {
          proofTimes.set(
            device,
            Math.max(changedAt, proofTimes.get(device) ?? 0),
          );
        },
        onDevice: async (device) => {
          await store.addDevice(device, now());
        },
        onFile: (device, features) => {
          deviceFeatures.set(device, features);
        },
        now,
      });
      return composeEngines([
        shares,
        {
          ...features,
          sync: async (listed) => {
            await features.sync(listed);
            if (features.status().error === null) {
              personalRead = true;
              await mergeFloors();
              restoreWaiting();
              if (localDirty) {
                await saveLocal();
              }
            }
          },
        },
      ]);
    },
    // One round per shared vault, each through the same kind of place the
    // person's own vault uses. The vaults are independent, so their rounds
    // run side by side. A shared vault is never closed by a notice: it
    // carries no identity, so either person could stop the other for good.
    // Teams on a relay need no place of the person's own.
    round: async (place: SharedPlace | null) => {
      if (!identity || ended) {
        return;
      }
      await withLock(async () => {
        if (ended) {
          return;
        }
        const retired = place ? await retireStopped(place) : [];
        const rounds = await Promise.all([
          ...(place ? activePeers().map((peer) => peerRound(peer, place)) : []),
          ...(options.teamFilesFor
            ? activeTeams().map((team) =>
                teamRound(team).catch((failure: unknown) => [
                  messageOf(failure),
                ]),
              )
            : []),
        ]);
        error = [...retired, ...rounds.flat()][0] ?? null;
        if (localDirty) {
          await saveLocal().catch(() => undefined);
        }
      });
      onChange();
    },
    snapshot: (): SharingSnapshot => {
      if (!identity) {
        return { status: 'none' };
      }
      const known = peersOf();
      const notes: SharedNoteSummary[] = [];
      for (const peer of known) {
        const entry = vaults.get(peer.identity);
        for (const note of entry?.store.notes() ?? []) {
          notes.push({
            id: note.id,
            title: note.title,
            sharedAt: note.sharedAt,
            target: peer.identity,
            kind: 'person',
            label: peer.code,
          });
        }
      }
      const teamInfos = activeTeams().map((entry) =>
        teamInfoOf(entry, teams.get(entry.vaultId)),
      );
      for (const info of teamInfos) {
        const team = teams.get(info.vaultId);
        for (const note of team?.notes.notes() ?? []) {
          notes.push({
            id: note.id,
            title: note.title,
            sharedAt: note.sharedAt,
            target: info.vaultId,
            kind: 'team',
            label: info.name,
          });
        }
      }
      notes.sort((a, b) => b.sharedAt - a.sharedAt);
      return {
        status: 'ready',
        code: identityCodeOf(identity.publicKey),
        peers: known,
        teams: teamInfos,
        notes,
        error,
      };
    },
    // The floors a phone paired by QR code takes from this device (0005), or
    // null when this device has no team state of its own to hand on.
    pairingFloors: (): string[] | null =>
      sharesStore && !restoreWaiting()
        ? [
            ...new Set([
              ...sharesStore.sets().teamFloors.map(pairingFloorOf),
              ...livePairingFloors(),
            ]),
          ].sort()
        : null,
    // What the pairing offer carried: its floors hold this device to the
    // rotations the computer saw, and it then has team state of its own. An
    // offer that left them out (null) keeps it waiting as a restored device.
    takePairingFloors: (floors: string[] | null) =>
      withLock(async () => {
        if (floors === null || !sharesStore) {
          return;
        }
        local.pairingFloors = [
          ...new Set([...local.pairingFloors, ...floors]),
        ].sort();
        local.waitingSince = null;
        await saveLocal();
      }),
    // Whether this device waits as a restored one, and whether only the
    // person can end it: no other device of theirs is in sight, though a
    // team names them (0005).
    restoreWait: (): 'none' | 'devices' | 'confirm' => restoreStatus(),
    // The person says their other devices are gone: this device trusts the
    // team lists the relay serves, as one restored from paper does.
    stopWaiting: () =>
      withLock(async () => {
        if (restoreStatus() !== 'confirm') {
          throw new Error('This device isn’t waiting for you to confirm that');
        }
        local.waitingSince = null;
        await saveLocal();
        onChange();
      }),
    identityCard: (): string => identityCard(requireIdentity().identity),
    identityCode: (): string =>
      identityCodeOf(requireIdentity().identity.publicKey),
    // Whose card this is, so the user can compare the code with the person
    // before adding them.
    previewPeer: (card: string): { identity: string; code: string } => {
      const parsed = parseIdentityCard(card.trim());
      if (!parsed) {
        throw new Error('That is not an identity card');
      }
      if (identityHex(parsed.publicKey) === myIdentityHex()) {
        throw new Error('That is your own identity card');
      }
      return {
        identity: identityHex(parsed.publicKey),
        code: identityCodeOf(parsed.publicKey),
      };
    },
    addPeer: (card: string) =>
      withLock(async () => {
        const trimmed = card.trim();
        const parsed = parseIdentityCard(trimmed);
        if (!parsed) {
          throw new Error('That is not an identity card');
        }
        // Derived first: a card this device can't share with (its own, or a
        // crafted key) must never reach the list, where every device would
        // fail on it and nothing could remove it.
        oneToOneVault(requireIdentity().identity, parsed);
        const peer = identityHex(parsed.publicKey);
        await requireShares().addPeer(trimmed);
        setPendingStop(peer, false);
        if (localDirty) {
          await saveLocal().catch(() => undefined);
        }
        await vaultFor(peer);
        onChange();
      }),
    // Stopping removes this device's copies from the shared vault and stops
    // syncing it; the other person keeps what they already received.
    stopPeer: (peerIdentity: string, place: SharedPlace | null) =>
      withLock(async () => {
        // Recorded first: the stop written in the shared vault carries the
        // epoch the list gives it.
        await requireShares().stopPeer(peerIdentity, now());
        const failed = await retire(peerIdentity, place, true, true);
        if (localDirty) {
          await saveLocal().catch(() => undefined);
        }
        error = failed;
        onChange();
      }),
    // The person forgot another of their devices: it stops counting in what
    // they read until it writes a features file after this time (0005).
    closeDevice: (device: string) =>
      withLock(async () => {
        if (!isSyncId(device)) {
          return;
        }
        await requireShares().addClosedDevice(
          device,
          Math.max(now(), deviceFeatures.get(device)?.at ?? 0),
        );
      }),
    // This device stops taking part, because it moves to another vault or
    // stops syncing: its own copies come off the places where they can be
    // reached. The identity and its shares stay as they are, since the
    // person's other devices may go on with them.
    leaveDevice: (place: SharedPlace | null) =>
      withLock(async () => {
        if (!sharesStore || ended) {
          return;
        }
        const failures: string[] = [];
        for (const peer of activePeers()) {
          const failed = await retire(peer, place, false);
          if (failed) {
            failures.push(failed);
          }
        }
        for (const entry of activeTeams()) {
          try {
            const team = await teamFor(entry);
            const at = await teamPlaceFor(team).catch(() => null);
            await removeOwnFiles(team, at);
            team.engine?.stop();
            teams.delete(entry.vaultId);
          } catch (failure) {
            failures.push(
              `The copies this device put in a team stayed there: ${messageOf(failure)}`,
            );
          }
        }
        error = failures[0] ?? null;
        onChange();
      }),
    // The teams whose list can't be read right now, by name, since any of
    // them may be one this identity manages: a change of phrase hands those
    // over first, and can't while they are out of reach.
    unreachableTeams: (): Promise<string[]> =>
      withLock(async () => {
        const names: string[] = [];
        for (const entry of activeTeams()) {
          if (entry.request !== null) {
            continue;
          }
          const team = await teamFor(entry);
          // Every team, even one this device last saw it not manage: it may
          // have been made an admin since.
          try {
            await refreshList(team, await teamPlaceFor(team));
          } catch {
            names.push(teamNameOf(team));
          }
        }
        return names;
      }),
    // The identity itself ends, because its phrase is replaced: every
    // one-to-one share stops, each team it manages is handed to the
    // successor (an owner makes it the owner, an admin adds it as a writer),
    // and it asks to leave every other team. Each team handed over goes into
    // the successor's shares list on this device before the hand-over, so a
    // crash part way still leaves the new identity knowing where it belongs;
    // its first round there removes this identity. A team it may manage stays
    // in this identity's list until it is handed over, and is named in
    // `unfinished`, so running this again finishes it.
    endIdentity: (
      place: SharedPlace | null,
      successor: SuccessorCards & { vaultId: string },
    ) =>
      withLock(async (): Promise<EndedIdentity> => {
        if (!sharesStore) {
          throw new Error('This identity’s shares couldn’t be read');
        }
        try {
          const failures: string[] = [];
          const handed: HandedTeam[] = [];
          const unfinished: string[] = [];
          const predecessor = myIdentityHex();
          const successorShares = createSharesStore({
            file: options.sharesFileFor(successor.vaultId),
            cipher: await requireCipher(),
          });
          await successorShares.load();
          for (const peer of activePeers()) {
            try {
              await requireShares().stopPeer(peer, now());
            } catch (failure) {
              failures.push(messageOf(failure));
            }
            const failed = await retire(peer, place, true, true);
            if (failed) {
              failures.push(failed);
            }
          }
          for (const entry of activeTeams()) {
            let name = unnamedTeam;
            // Until the list says otherwise, a team may be one this identity
            // manages, so it isn't let go of.
            let finished = false;
            try {
              const team = await teamFor(entry);
              name = teamNameOf(team);
              const at = await teamPlaceFor(team);
              let handedOver = false;
              if (entry.request === null) {
                const me = requireIdentity().identity;
                // What this device last read may be from before a hand-over
                // a crash cut short.
                await refreshList(team, at);
                const manages =
                  team.view !== null &&
                  canManage(roleOf(team.view.state, predecessor));
                if (manages) {
                  await successorShares.addTeam(entry.vaultId, {
                    host: entry.host,
                    request: null,
                    invitedBy: null,
                    replaces: predecessor,
                  });
                  try {
                    const progress = await handOver(team, at, successor);
                    handedOver = progress.added;
                    finished = progress.complete;
                    if (progress.failure !== null) {
                      failures.push(
                        `${name} was handed to the new phrase only in part: ${progress.failure}`,
                      );
                    }
                  } catch (failure) {
                    failures.push(
                      `${name} wasn’t handed to the new phrase: ${messageOf(failure)}`,
                    );
                  }
                  if (!handedOver) {
                    await successorShares.leaveTeam(entry.vaultId, now());
                  }
                } else {
                  const progress = await handOver(team, at, successor);
                  handedOver = progress.added;
                  finished = true;
                  if (
                    !handedOver &&
                    !team.view?.state.members[predecessor]?.leaving
                  ) {
                    await appendRecord(team, at, (state) => ({
                      record: requestRemoveRecord(me, state, now()),
                    })).catch(() => undefined);
                  }
                }
              } else {
                finished = true;
              }
              if (handedOver) {
                handed.push({
                  link: teamLink({ vaultId: entry.vaultId, host: entry.host }),
                  replaces: predecessor,
                });
              } else if (finished) {
                await removeOwnFiles(team, at).catch((failure: unknown) => {
                  failures.push(
                    `The copies this device put in the team stayed there: ${messageOf(failure)}`,
                  );
                });
              }
              team.engine?.stop();
              teams.delete(entry.vaultId);
            } catch (failure) {
              failures.push(
                `${name} wasn’t handed to the new phrase: ${messageOf(failure)}`,
              );
            }
            if (!finished) {
              unfinished.push(name);
              continue;
            }
            await requireShares()
              .leaveTeam(entry.vaultId, now())
              .catch((failure: unknown) => {
                failures.push(messageOf(failure));
              });
          }
          error = failures[0] ?? null;
          return { handed, unfinished };
        } finally {
          stopEngines();
          ended = true;
          onChange();
        }
      }),
    shareMeeting: (
      meeting: Meeting,
      name: string,
      target: string,
    ): Promise<SharedNoteSummary> =>
      withLock(async () => {
        const home = targetOf(target);
        const { store, label } = await writableStore(home);
        const note = noteFromMeeting(meeting, name, newId(), now());
        await store.save(note);
        onChange();
        return {
          id: note.id,
          title: note.title,
          sharedAt: note.sharedAt,
          target,
          kind: home.kind,
          label,
        };
      }),
    // Under the lock, so a vault opened for it never outlives a load of
    // another identity in the cache.
    note: (target: string, id: string) =>
      withLock(async (): Promise<SharedNoteDetail> => {
        const home = targetOf(target);
        const store = await readableStore(home);
        const note = store.note(id);
        const version = store.version(id);
        if (!note || version === null) {
          throw new Error('That note is gone');
        }
        return { ...note, target, kind: home.kind, version };
      }),
    editNote: (target: string, id: string, summary: string, version: string) =>
      withLock(async () => {
        const { store } = await writableStore(targetOf(target));
        if (!store.note(id)) {
          throw new Error('That note is gone');
        }
        const saved = await store.saveFrom(id, version, (seen) =>
          editNoteSummary(seen, summary),
        );
        onChange();
        return saved;
      }),
    deleteNote: (target: string, id: string) =>
      withLock(async () => {
        const { store } = await writableStore(targetOf(target));
        await store.remove(id, now());
        onChange();
      }),

    // A new team on a relay, by its address. The root record names this
    // identity as owner and wraps the first key for it.
    createTeam: (team: string, myName: string, relay: string) =>
      withLock(async (): Promise<string> => {
        const me = requireIdentity();
        const host = relayBase(relay).href;
        const root = rootRecord(me.identity, now());
        const vaultId = teamVaultIdOf(root.record);
        const started = startAccessList(vaultId, root.record);
        if (!started.ok) {
          throw new Error(started.reason);
        }
        await requireShares().addTeam(vaultId, {
          host,
          request: null,
          invitedBy: null,
          replaces: null,
        });
        await noteJoinedWhileWaiting(vaultId);
        try {
          const entry = await teamFor(teamOf(vaultId));
          const at = await teamPlaceFor(entry);
          await at.list.append(root.record);
          await keepList(entry, [root.record], started.state);
          await entry.members.nameTeam(team);
          if (myName.trim() !== '') {
            await entry.members.nameMember(myIdentityHex(), myName);
          }
        } catch (failure) {
          teams.delete(vaultId);
          await requireShares().leaveTeam(vaultId, now());
          throw failure;
        }
        onChange();
        return vaultId;
      }),
    // What a link leads to, so the person can see the team and who invited
    // them before asking to join.
    previewJoin: async (text: string): Promise<JoinPreview> => {
      const link = parseJoinLink(text);
      if (!link) {
        throw new Error('That is not a team invite link');
      }
      const file = await openInvite(link);
      const inviter = parseIdentityCard(file.inviter);
      if (!inviter) {
        throw new Error('The invite names no inviter');
      }
      return {
        vaultId: link.vaultId,
        team: file.team,
        inviterCode: identityCodeOf(inviter.publicKey),
        role: file.role,
        approval: file.approval,
        host: file.host,
      };
    },
    // Asks to join, or joins at once when the invite needs no approval.
    join: (text: string, myName: string) =>
      withLock(async (): Promise<{ vaultId: string; pending: boolean }> => {
        const link = parseJoinLink(text);
        if (!link) {
          throw new Error('That is not a team invite link');
        }
        const me = requireIdentity();
        requireNotInTeam(link.vaultId);
        const file = await openInvite(link);
        const at = await requireRelays().open(
          file.host,
          link.vaultId,
          me.identity,
        );
        const name = myName.trim() === '' ? null : myName.trim();
        const invitedBy = {
          invite: file.invite,
          identity: identityHex(fromCard(file.inviter)),
        };
        // A schema 2 invite says the team reads version 2 cards.
        const card =
          writesV2 && file.kemSeed !== undefined
            ? identityCardV2(me.identity)
            : identityCard(me.identity);
        if (file.approval) {
          const request = requestJoinRecord(
            me.identity,
            file,
            name,
            now(),
            card,
          );
          await at.list.append(request);
          await requireShares().addTeam(link.vaultId, {
            host: file.host,
            request: request.id,
            invitedBy,
            replaces: null,
          });
          await noteJoinedWhileWaiting(link.vaultId);
          onChange();
          return { vaultId: link.vaultId, pending: true };
        }
        const joined = inviteJoinRecord(me.identity, file, name, now(), card);
        await at.list.append(joined.record);
        await noteJoinedWhileWaiting(link.vaultId);
        await requireShares().addTeam(link.vaultId, {
          host: file.host,
          request: null,
          invitedBy,
          replaces: null,
        });
        const entry = teamOf(link.vaultId);
        const team = await teamFor(entry);
        team.place = at;
        await refreshList(team, at).catch((failure: unknown) => {
          team.error = messageOf(failure);
        });
        if (team.view && !(await confirmInviter(entry, team))) {
          // The join is in the list already; asking to leave shows the team
          // this identity didn't mean to be there.
          await appendRecord(team, at, (state) => ({
            record: requestRemoveRecord(me.identity, state, now()),
          })).catch(() => undefined);
          throw new Error(team.error ?? 'The invite could not be confirmed');
        }
        onChange();
        return { vaultId: link.vaultId, pending: false };
      }),
    // An invite link: the record goes into the list, the file with the
    // invite's private keys onto the relay under a key only the link holds.
    inviteToTeam: (vaultId: string, role: GrantedRole, approval: boolean) =>
      withLock(async (): Promise<string> => {
        const invite = await managerRecord(vaultId, (me, state, key, team) =>
          inviteRecord(
            me,
            state,
            key,
            role,
            approval,
            now(),
            state.hybridOnly || writesIn(team, ['card:v2']),
          ),
        );
        const { record, team, at } = invite;
        if (record.body.type !== 'invite') {
          throw new Error('The invite could not be made');
        }
        const me = requireIdentity().identity;
        const kemSeed = invite.kemSeed ? toHex(invite.kemSeed) : null;
        const file = signInviteFile(me, {
          team: teamNameOf(team),
          inviter: kemSeed ? identityCardV2(me) : identityCard(me),
          vaultId,
          invite: record.id,
          signingKey: toHex(invite.signingKey),
          wrappingKey: toHex(invite.wrappingKey),
          role,
          approval,
          key:
            record.body.wrap === null
              ? null
              : { wrap: record.body.wrap, keyId: requireKey(team).keyId },
          host: team.host,
          ...(kemSeed ? { kemSeed } : {}),
        });
        const sealed = sealInviteFile(file);
        try {
          await at.putInvite(sealed.fileId, sealed.sealed);
        } catch (failure) {
          // An invite nobody can take would otherwise stay live in the list.
          await appendRecord(team, at, (state, key) => {
            const live = state.invites[record.id];
            if (!live || live.revoked) {
              throw failure;
            }
            return inviteRevokeRecord(
              me,
              state,
              requireCurrent(team, key),
              live,
              now(),
            );
          }).catch(() => undefined);
          throw failure;
        }
        return joinLink({
          vaultId,
          fileId: sealed.fileId,
          key: sealed.key,
          host: team.host,
          ...(kemSeed ? { version: 2 } : {}),
        });
      }),
    revokeInvite: (vaultId: string, inviteId: string) =>
      withLock(async () => {
        await managerRecord(vaultId, (me, state, key) => {
          const invite = state.invites[inviteId];
          if (!invite || invite.revoked) {
            throw new Error('No such live invite');
          }
          return inviteRevokeRecord(me, state, key, invite, now());
        });
      }),
    answerRequest: (
      vaultId: string,
      requestId: string,
      answer: { accept: true; role: GrantedRole } | { accept: false },
    ) =>
      withLock(async () => {
        const { team } = await managerRecord(vaultId, (me, state, key) => ({
          record: answer.accept
            ? requestAcceptRecord(me, state, key, requestId, answer.role, now())
            : requestDeclineRecord(me, state, requestId, now()),
        }));
        await adoptJoinNames(team);
      }),
    addTeamMembers: (
      vaultId: string,
      accounts: Array<{ card: string; role: GrantedRole; name: string }>,
    ) =>
      withLock(async () => {
        const added = accounts.map((account) => {
          const card = account.card.trim();
          const v1 = cardV1Of(card);
          const parsed = v1 === null ? null : parseIdentityCard(v1);
          if (v1 === null || !parsed) {
            throw new Error('That is not an identity card');
          }
          return {
            ...account,
            card,
            v1,
            identity: identityHex(parsed.publicKey),
          };
        });
        // A version 2 card goes in as its version 1 part until the list
        // already takes version 2 for that person (0005), so members on
        // builds from before it keep reading the list.
        const { team } = await managerRecord(
          vaultId,
          (me, state, key, kept) => ({
            record: accountsAddRecord(
              me,
              state,
              key,
              added.map(({ card, v1, identity, role }) => ({
                card:
                  state.hybridOnly ||
                  state.cards[identity]?.version === 2 ||
                  writesIn(kept, ['card:v2'])
                    ? card
                    : v1,
                role,
              })),
              now(),
            ),
          }),
        );
        for (const account of added) {
          if (account.name.trim() !== '') {
            await team.members.nameMember(account.identity, account.name);
          }
        }
      }),
    setMemberRole: (vaultId: string, member: string, role: GrantedRole) =>
      withLock(async () => {
        await managerRecord(vaultId, (me, state, key) =>
          permissionChangesRecord(
            me,
            state,
            key,
            [{ identity: member, role }],
            now(),
          ),
        );
      }),
    // Removal rotates the key; what the removed person already received
    // stays with them, as the app says when asking.
    removeMembers: (vaultId: string, members: string[]) =>
      withLock(async () => {
        await managerRecord(vaultId, (me, state, key) =>
          accountsRemoveRecord(me, state, key, members, now()),
        );
      }),
    rotateTeamKey: (vaultId: string) =>
      withLock(async () => {
        await managerRecord(vaultId, (me, state, key) =>
          keyChangeRecord(me, state, key, now()),
        );
      }),
    transferTeam: (vaultId: string, owner: string, role: 'admin' | 'writer') =>
      withLock(async () => {
        await managerRecord(vaultId, (me, state) => ({
          record: ownerChangeRecord(me, state, owner, role, now()),
        }));
      }),
    // Leaving asks the owners and admins to remove this identity, and ends
    // the team here at once: this device's copies come off the place where
    // it can be reached. An owner hands the team over first, unless nobody
    // else is in it.
    leaveTeam: (vaultId: string) =>
      withLock(async () => {
        const entry = teamOf(vaultId);
        const team = await teamFor(entry);
        const at = await teamPlaceFor(team).catch(() => null);
        const failures: string[] = [];
        if (entry.request === null && at && team.view) {
          const me = requireIdentity().identity;
          const role = roleOf(team.view.state, myIdentityHex());
          if (
            role === 'owner' &&
            Object.keys(team.view.state.members).length > 1
          ) {
            throw new Error(
              'Hand the team to another member before leaving it',
            );
          }
          if (role !== null && role !== 'owner') {
            await appendRecord(team, at, (state) => ({
              record: requestRemoveRecord(me, state, now()),
            })).catch((failure: unknown) => {
              failures.push(messageOf(failure));
            });
          }
          await removeOwnFiles(team, at).catch((failure: unknown) => {
            failures.push(
              `The copies this device put in the team stayed there: ${messageOf(failure)}`,
            );
          });
        } else if (entry.request === null && !at) {
          failures.push(
            'The team’s place can’t be reached, so the copies this device put there stayed',
          );
        }
        team.engine?.stop();
        teams.delete(vaultId);
        await requireShares().leaveTeam(vaultId, now());
        error = failures[0] ?? null;
        onChange();
      }),
    // For a person an owner or admin added by card: the shares list learns
    // where the team is, and the next round reads its list.
    addKnownTeam: (text: string) =>
      withLock(async (): Promise<string> => {
        const link = parseTeamLink(text);
        if (!link) {
          throw new Error('That is not a team link');
        }
        requireIdentity();
        requireNotInTeam(link.vaultId);
        await requireShares().addTeam(link.vaultId, {
          host: link.host,
          request: null,
          invitedBy: null,
          replaces: null,
        });
        onChange();
        return link.vaultId;
      }),
    renameTeam: (vaultId: string, name: string) =>
      withLock(async () => {
        const team = await teamFor(teamOf(vaultId));
        requireManager(team);
        await team.members.nameTeam(name);
        onChange();
      }),
    nameTeamMember: (vaultId: string, member: string, name: string) =>
      withLock(async () => {
        const team = await teamFor(teamOf(vaultId));
        requireManager(team);
        await team.members.nameMember(member, name);
        onChange();
      }),
  };
}

// A published log that treats every document as unpublished until it is
// written once more, so a device that dropped a forked list seals what it
// published again under the key of the list it took.
function renewing(log: PublishedLog | undefined): PublishedLog | undefined {
  if (!log) {
    return undefined;
  }
  const renewed = new Set<string>();
  return {
    ...log,
    get: (id) => (renewed.has(id) ? log.get(id) : undefined),
    set: (id, entry) => {
      renewed.add(id);
      log.set(id, entry);
    },
  };
}

function fromCard(card: string): Uint8Array {
  const parsed = parseIdentityCard(card);
  if (!parsed) {
    throw new Error('The invite names no inviter');
  }
  return parsed.publicKey;
}

function entryOf(team: Team): TeamEntry {
  return {
    host: team.host,
    request: team.request,
    invitedBy: team.invitedBy,
    replaces: team.replaces,
  };
}
