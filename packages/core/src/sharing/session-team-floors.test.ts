import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import {
  fileKeyOf,
  identityCard,
  identityCardV2,
  identityHex,
  identityOf,
  randomKey,
  seal,
  vaultIdOf,
} from '../crypto/index.ts';
import {
  setSummary,
  startMeeting,
  type MeetingFiles,
} from '../meetings/index.ts';
import { memoryFiles, plainCipher } from '../meetings/testing/index.ts';
import {
  memoryReceivedLog,
  type PublishedEntry,
  type PublishedLog,
} from '../sync/engine.ts';
import { meetingContext, meetingPath } from '../sync/layout.ts';
import { createMemoryTransport } from '../sync/testing/index.ts';
import type { SignedAccessRecord } from './access-list.ts';
import {
  encodeDeviceFeatures,
  featureNames,
  featuresContext,
  featuresPathOf,
  featuresQuietMs,
} from './features.ts';
import { teamLink } from './invite.ts';
import {
  createSharingSession,
  restoreAloneMessage,
  restoreWaitMessage,
  type TeamRelays,
} from './session.ts';
import { createSharesStore } from './shares-store.ts';
import type { SingleFile } from './single-document-store.ts';
import { hybridOnlyRecords, pairingFloorOf } from './team-floors.ts';
import { recoverTeamKeys } from './team-keys.ts';
import { cardChangeRecord, keyChangeRecord } from './team-records.ts';
import type { TeamPlace } from './team-place.ts';
import { createMemoryTeamRelay } from './testing/index.ts';

const minute = 60 * 1000;
const day = 24 * 60 * minute;

type MemoryTransport = ReturnType<typeof createMemoryTransport>;

function memoryFile(data: Map<string, Uint8Array>, key: string): SingleFile {
  return {
    read: async () => data.get(key) ?? null,
    write: async (next) => {
      data.set(key, next);
    },
    setAside: async () => {
      data.delete(key);
    },
  };
}

function memoryLog(): PublishedLog {
  const entries = new Map<string, PublishedEntry>();
  return {
    get: (id) => entries.get(id),
    set: (id, entry) => {
      entries.set(id, entry);
    },
    received: memoryReceivedLog(),
  };
}

// What a device keeps on disk, to start it again.
type Kept = {
  shares: Map<string, Uint8Array>;
  local: Map<string, Uint8Array>;
  teams: Map<
    string,
    { notes: MeetingFiles; members: SingleFile; list: SingleFile }
  >;
  logs: Map<string, PublishedLog>;
};

function newKept(): Kept {
  return {
    shares: new Map(),
    local: new Map(),
    teams: new Map(),
    logs: new Map(),
  };
}

function world() {
  let clock = 1_000_000;
  const relay = createMemoryTeamRelay();
  const personal = new Map<string, MemoryTransport>();
  let relaySays = true;
  const saying: TeamRelays = {
    ...relay.relays,
    open: async (host, vaultId, identity) => {
      const place = await relay.relays.open(host, vaultId, identity);
      return {
        ...place,
        features: async () => (relaySays ? place.features() : []),
      };
    },
  };

  async function device(
    rootKey: Uint8Array,
    deviceId: string,
    options: {
      writes?: boolean;
      waits?: boolean;
      restored?: boolean;
      noPlace?: boolean;
      own?: MemoryTransport;
      kept?: Kept;
      relays?: TeamRelays;
    } = {},
  ) {
    const kept = options.kept ?? newKept();
    let ids = 0;
    const session = createSharingSession({
      sharesFileFor: (vaultId) => memoryFile(kept.shares, vaultId),
      noteFilesFor: () => memoryFiles(),
      teamFilesFor: (vaultId) => {
        const files = kept.teams.get(vaultId) ?? {
          notes: memoryFiles(),
          members: memoryFile(new Map(), 'members'),
          list: memoryFile(new Map(), 'list'),
        };
        kept.teams.set(vaultId, files);
        return files;
      },
      relays: options.relays ?? saying,
      publishedLogFor: async (scope) => {
        const log = kept.logs.get(scope) ?? memoryLog();
        kept.logs.set(scope, log);
        return log;
      },
      cipher: async () => plainCipher,
      newId: () => `note-${deviceId}-${++ids}`,
      now: () => clock,
      onChange: () => {},
      writesVersion2: options.writes ?? false,
      newDeviceQuietMs: featuresQuietMs,
      ...(options.waits
        ? {
            localStateFor: (vaultId: string) => memoryFile(kept.local, vaultId),
          }
        : {}),
    });
    await session.load({
      key: rootKey,
      deviceId,
      ...(options.restored ? { restored: true } : {}),
      ...(options.noPlace ? { noPlace: true } : {}),
    });
    const vaultId = vaultIdOf(rootKey);
    const own = options.own ?? personal.get(vaultId) ?? createMemoryTransport();
    if (!options.own) {
      personal.set(vaultId, own);
    }
    const engine = options.noPlace
      ? null
      : await session.sharesEngine(
          { id: vaultId, key: rootKey, deviceId },
          own,
          'memory',
        );
    assert.ok(options.noPlace || engine);
    const ownEngine = { sync: async () => void (await engine?.sync()) };
    const identity = identityOf(rootKey);
    return {
      session,
      identity,
      rootKey,
      deviceId,
      hex: identityHex(identity.publicKey),
      ownEngine,
      own,
      kept,
      teamFloors: async () => {
        const store = createSharesStore({
          file: memoryFile(kept.shares, vaultId),
          cipher: plainCipher,
        });
        await store.load();
        return store.sets().teamFloors;
      },
    };
  }

  type Device = Awaited<ReturnType<typeof device>>;

  return {
    relay,
    device,
    now: () => clock,
    relayFeatures: (says: boolean) => {
      relaySays = says;
    },
    advance: (ms: number) => {
      clock += ms;
    },
    // Each device proves itself in its person's own vault, then a week
    // passes, so every person states what they read.
    settle: async (devices: Device[]) => {
      for (let pass = 0; pass < 2; pass++) {
        for (const each of devices) {
          await each.ownEngine.sync();
        }
      }
      clock += 8 * day;
    },
    rounds: async (devices: Device[], count = 4) => {
      for (let pass = 0; pass < count; pass++) {
        for (const each of devices) {
          clock += 1;
          await each.ownEngine.sync();
          await each.session.round(null);
          await each.ownEngine.sync();
        }
      }
    },
  };
}

// A features file another device of the person wrote, holding one floor.
function featuresFileOf(
  rootKey: Uint8Array,
  deviceId: string,
  floor: string,
  at: number,
): Uint8Array {
  const vaultId = vaultIdOf(rootKey);
  return seal(
    fileKeyOf(rootKey),
    encodeDeviceFeatures({ reads: featureNames, floors: [floor], at }),
    featuresContext(vaultId, deviceId),
  );
}

// The owner's card change and the post-quantum rotation, written straight
// onto the relay, as a release B device of the owner would.
async function rotateToHybrid(
  relay: ReturnType<typeof createMemoryTeamRelay>,
  vaultId: string,
  rootKey: Uint8Array,
): Promise<SignedAccessRecord> {
  const owner = identityOf(rootKey);
  const place = relay.open(vaultId, owner);
  const before = relay.state(vaultId);
  assert.ok(before);
  await place.list.append(cardChangeRecord(owner, before, 5_000));
  const state = relay.state(vaultId);
  assert.ok(state);
  const key = recoverTeamKeys(state, owner).current;
  assert.ok(key);
  const rotation = keyChangeRecord(owner, state, key, 5_001, true).record;
  await place.list.append(rotation);
  return rotation;
}

// The relay as one that serves the list cut back to before a record.
function cutBack(relays: TeamRelays, before: () => string | null): TeamRelays {
  return {
    ...relays,
    open: async (host, vaultId, identity): Promise<TeamPlace> => {
      const place = await relays.open(host, vaultId, identity);
      return {
        ...place,
        list: {
          ...place.list,
          read: async () => {
            const records = await place.list.read();
            const at = records.findIndex((record) => record.id === before());
            return at < 0 ? records : records.slice(0, at);
          },
        },
      };
    },
  };
}

function teamError(device: {
  session: ReturnType<typeof createSharingSession>;
}) {
  const snapshot = device.session.snapshot();
  return snapshot.status === 'ready'
    ? (snapshot.teams[0]?.error ?? null)
    : null;
}

const hybridRecords = (records: SignedAccessRecord[]) =>
  hybridOnlyRecords(records).length;

// A meeting another device of the person left in the vault: its folder.
async function deviceFolder(
  own: MemoryTransport,
  rootKey: Uint8Array,
  device: string,
) {
  await own.write(
    meetingPath(device, 'm-1'),
    seal(
      fileKeyOf(rootKey),
      new TextEncoder().encode('{}'),
      meetingContext(vaultIdOf(rootKey), device, 'm-1'),
    ),
  );
}

describe('team floors (0005)', () => {
  it('records the post-quantum rotation of a list it validates in the shares list', async () => {
    const w = world();
    const rootKey = randomKey();
    const laptop = await w.device(rootKey, 'laptop');
    const vaultId = await laptop.session.createTeam(
      'Roadmap',
      'Olga',
      w.relay.host,
    );
    const rotation = await rotateToHybrid(w.relay, vaultId, rootKey);
    await w.rounds([laptop], 1);
    assert.deepEqual(await laptop.teamFloors(), [
      { vaultId, recordId: rotation.id },
    ]);
  });

  it('refuses a list cut back before a floor its own shares list holds, and keeps the team error', async () => {
    const w = world();
    const rootKey = randomKey();
    const laptop = await w.device(rootKey, 'laptop');
    const vaultId = await laptop.session.createTeam(
      'Roadmap',
      'Olga',
      w.relay.host,
    );
    const rotation = await rotateToHybrid(w.relay, vaultId, rootKey);
    await w.rounds([laptop], 1);

    const kept = { ...newKept(), shares: laptop.kept.shares };
    const restarted = await w.device(rootKey, 'laptop', {
      kept,
      relays: cutBack(w.relay.relays, () => rotation.id),
    });
    await w.rounds([restarted], 1);
    assert.match(
      teamError(restarted) ?? '',
      /without a post-quantum key change/,
    );
    assert.equal(restarted.session.snapshot().status, 'ready');
    const snapshot = restarted.session.snapshot();
    assert.deepEqual(
      snapshot.status === 'ready' ? snapshot.teams[0]?.members : null,
      [],
    );
  });

  it('refuses a list cut back before a floor another device’s features file holds', async () => {
    const w = world();
    const rootKey = randomKey();
    const laptop = await w.device(rootKey, 'laptop');
    const vaultId = await laptop.session.createTeam(
      'Roadmap',
      'Olga',
      w.relay.host,
    );
    const rotation = await rotateToHybrid(w.relay, vaultId, rootKey);

    const phone = await w.device(rootKey, 'phone', {
      relays: cutBack(w.relay.relays, () => rotation.id),
    });
    await phone.own.write(
      featuresPathOf('tablet'),
      featuresFileOf(rootKey, 'tablet', `${vaultId}:${rotation.id}`, w.now()),
    );
    await phone.session.addKnownTeam(teamLink({ vaultId, host: w.relay.host }));
    await w.rounds([phone], 1);
    assert.match(teamError(phone) ?? '', /without a post-quantum key change/);
    assert.deepEqual(await phone.teamFloors(), [
      { vaultId, recordId: rotation.id },
    ]);
  });

  it('holds a phone to the prefix floors its pairing offer carried, and lets it change teams at once', async () => {
    const w = world();
    const rootKey = randomKey();
    const laptop = await w.device(rootKey, 'laptop');
    const vaultId = await laptop.session.createTeam(
      'Roadmap',
      'Olga',
      w.relay.host,
    );
    const rotation = await rotateToHybrid(w.relay, vaultId, rootKey);
    await w.rounds([laptop], 1);
    assert.deepEqual(laptop.session.pairingFloors(), [
      `${vaultId}${rotation.id.slice(0, 32)}`,
    ]);

    let cut = true;
    const phone = await w.device(rootKey, 'phone', {
      waits: true,
      relays: cutBack(w.relay.relays, () => (cut ? rotation.id : null)),
    });
    await phone.session.takePairingFloors([
      pairingFloorOf({ vaultId, recordId: rotation.id }),
    ]);
    await phone.session.addKnownTeam(teamLink({ vaultId, host: w.relay.host }));
    await phone.session.round(null);
    assert.match(teamError(phone) ?? '', /without a post-quantum key change/);
    cut = false;
    await phone.session.round(null);
    assert.equal(teamError(phone), null);
    assert.match(
      await phone.session.inviteToTeam(vaultId, 'writer', true),
      /^nod-join:/,
    );
  });
});

describe('a restored device (0005)', () => {
  it('changes no team until another device writes a features file after it started, and a stale one doesn’t count', async () => {
    const w = world();
    const rootKey = randomKey();
    const laptop = await w.device(rootKey, 'laptop', { waits: true });
    const vaultId = await laptop.session.createTeam(
      'Roadmap',
      'Olga',
      w.relay.host,
    );
    await w.rounds([laptop], 1);
    assert.match(
      await laptop.session.inviteToTeam(vaultId, 'writer', true),
      /^nod-join:/,
    );

    w.advance(10 * minute);
    const restored = await w.device(rootKey, 'phone', {
      waits: true,
      restored: true,
    });
    await restored.session.addKnownTeam(
      teamLink({ vaultId, host: w.relay.host }),
    );
    await w.rounds([restored], 2);
    await assert.rejects(
      restored.session.inviteToTeam(vaultId, 'writer', true),
      { message: restoreWaitMessage },
    );

    const again = await w.device(rootKey, 'phone', {
      waits: true,
      kept: restored.kept,
    });
    await w.rounds([again], 1);
    await assert.rejects(again.session.inviteToTeam(vaultId, 'writer', true), {
      message: restoreWaitMessage,
    });

    await w.rounds([laptop], 1);
    await w.rounds([again], 1);
    assert.match(
      await again.session.inviteToTeam(vaultId, 'writer', true),
      /^nod-join:/,
    );
  });
});

describe('a device that appended to a list only it saw (0005)', () => {
  it('drops it for the relay’s list with the floor, and seals its notes again under the new key', async () => {
    const w = world();
    const rootKey = randomKey();
    const owner = identityOf(rootKey);
    const laptop = await w.device(rootKey, 'laptop');
    const vaultId = await laptop.session.createTeam(
      'Roadmap',
      'Olga',
      w.relay.host,
    );
    const fork = createMemoryTeamRelay(w.relay.host);
    const [root] = w.relay.records(vaultId);
    assert.ok(root);
    await fork.open(vaultId, owner).list.append(root);

    let forked = true;
    const real = w.relay.open(vaultId, owner);
    const split = fork.open(vaultId, owner);
    const raw = w.relay.files(vaultId);
    const place: TeamPlace = {
      features: () => real.features(),
      status: (id) => real.status(id),
      putInvite: (id, sealed) => real.putInvite(id, sealed),
      list: {
        read: () => (forked ? split.list.read() : real.list.read()),
        append: (record) =>
          forked ? split.list.append(record) : real.list.append(record),
      },
      transport: {
        list: (prefix) =>
          forked ? raw.list(prefix) : real.transport.list(prefix),
        read: (path, max) =>
          forked ? raw.read(path, max) : real.transport.read(path, max),
        write: (path, data) =>
          forked ? raw.write(path, data) : real.transport.write(path, data),
        remove: (path) =>
          forked ? raw.remove(path) : real.transport.remove(path),
      },
    };
    const phone = await w.device(rootKey, 'phone', {
      relays: { ...w.relay.relays, open: async () => place },
    });
    await phone.session.addKnownTeam(teamLink({ vaultId, host: w.relay.host }));
    await phone.session.rotateTeamKey(vaultId);
    const shared = await phone.session.shareMeeting(
      setSummary(startMeeting('m-1', 'Fork', 1_000), 'Written on the fork.'),
      'Fork',
      vaultId,
    );
    await phone.session.round(null);

    await laptop.session.rotateTeamKey(vaultId);
    const floor = w.relay.records(vaultId).at(-1);
    assert.ok(floor);
    await phone.own.write(
      featuresPathOf('laptop'),
      featuresFileOf(rootKey, 'laptop', `${vaultId}:${floor.id}`, w.now()),
    );
    forked = false;
    await w.rounds([phone], 2);
    assert.equal(teamError(phone), null);
    await w.rounds([laptop], 1);
    assert.equal(
      (await laptop.session.note(vaultId, shared.id)).summary,
      'Written on the fork.',
    );
  });
});

describe('release B’s team writes (0005)', () => {
  async function team(writes: boolean) {
    const w = world();
    const owner = await w.device(randomKey(), 'laptop', { writes });
    const sam = await w.device(randomKey(), 'phone', { writes });
    const vaultId = await owner.session.createTeam(
      'Roadmap',
      'Olga',
      w.relay.host,
    );
    await owner.session.addTeamMembers(vaultId, [
      { card: identityCardV2(sam.identity), role: 'writer', name: 'Sam' },
    ]);
    await sam.session.addKnownTeam(teamLink({ vaultId, host: w.relay.host }));
    await w.settle([owner, sam]);
    return { w, owner, sam, vaultId };
  }

  const types = (records: SignedAccessRecord[]) =>
    records.map((record) => record.body.type);

  it('writes nothing new while the writes are off', async () => {
    const { w, owner, sam, vaultId } = await team(false);
    await w.rounds([owner, sam], 6);
    assert.deepEqual(types(w.relay.records(vaultId)), ['root', 'accountsAdd']);
    const link = await owner.session.inviteToTeam(vaultId, 'writer', false);
    assert.match(link, /^nod-join:v1:/);
  });

  it('changes each card once, then rotates to hybrid wraps once, and makes version 2 invites', async () => {
    const { w, owner, sam, vaultId } = await team(true);
    await w.rounds([owner, sam], 6);
    const records = w.relay.records(vaultId);
    assert.deepEqual(types(records), [
      'root',
      'accountsAdd',
      'cardChange',
      'cardChange',
      'keyChange',
    ]);
    assert.equal(hybridRecords(records), 1);
    assert.equal(w.relay.state(vaultId)?.hybridOnly, true);
    assert.equal(teamError(owner), null);
    assert.equal(teamError(sam), null);
    const link = await owner.session.inviteToTeam(vaultId, 'writer', false);
    assert.match(link, /^nod-join:v2:/);
    const preview = await sam.session.previewJoin(link);
    assert.equal(preview.approval, false);
    const cara = await w.device(randomKey(), 'tablet', { writes: true });
    const joined = await cara.session.join(link, 'Cara');
    assert.equal(joined.pending, false);
    const member = w.relay.state(vaultId)?.members[cara.hex];
    assert.equal(member?.role, 'writer');
    assert.notEqual(member?.kemPublicKey ?? null, null);
    assert.equal(teamError(cara), null);
  });

  for (const relaySays of [true, false]) {
    it(`hands a team that takes only version 2 cards to a new phrase, with the relay ${relaySays ? 'still' : 'no longer'} saying it takes them`, async () => {
      const { w, owner, sam, vaultId } = await team(true);
      await w.rounds([owner, sam], 6);
      assert.equal(w.relay.state(vaultId)?.hybridOnly, true);
      w.relayFeatures(relaySays);
      const restarted = await w.device(owner.rootKey, owner.deviceId, {
        writes: true,
        own: owner.own,
        kept: owner.kept,
      });
      await w.rounds([restarted, sam], 1);
      const successor = identityOf(randomKey());
      const next = identityHex(successor.publicKey);
      const ended = await restarted.session.endIdentity(null, {
        card: identityCard(successor),
        cardV2: identityCardV2(successor),
        vaultId: vaultIdOf(randomKey()),
      });
      assert.deepEqual(ended.unfinished, []);
      const state = w.relay.state(vaultId);
      assert.equal(state?.owner, next);
      assert.equal(state?.members[next]?.role, 'owner');
      assert.notEqual(state?.members[next]?.kemPublicKey ?? null, null);
      assert.equal(state?.members[owner.hex]?.role, 'writer');
    });
  }

  it('holds the rotation while a classical no-approval invite is younger than a week', async () => {
    const { w, owner, sam, vaultId } = await team(true);
    const link = await owner.session.inviteToTeam(vaultId, 'reader', false);
    assert.match(link, /^nod-join:v1:/);
    await w.rounds([owner, sam], 6);
    assert.deepEqual(types(w.relay.records(vaultId)), [
      'root',
      'accountsAdd',
      'invite',
      'cardChange',
      'cardChange',
    ]);
    w.advance(7 * day);
    await w.rounds([owner, sam], 3);
    assert.equal(hybridRecords(w.relay.records(vaultId)), 1);
  });

  it('appends nothing after losing the rotation to another device of the owner', async () => {
    const w = world();
    const ownerKey = randomKey();
    const owner = identityOf(ownerKey);
    let race: (() => Promise<void>) | null = null;
    let raced = false;
    const racing: TeamRelays = {
      ...w.relay.relays,
      open: async (host, vaultId, identity) => {
        const place = await w.relay.relays.open(host, vaultId, identity);
        return {
          ...place,
          list: {
            ...place.list,
            append: async (record) => {
              const run = race;
              if (run && hybridOnlyRecords([record]).length > 0) {
                race = null;
                raced = true;
                await run();
              }
              await place.list.append(record);
            },
          },
        };
      },
    };
    const desktop = await w.device(ownerKey, 'desktop', {
      writes: true,
      relays: racing,
    });
    const sam = await w.device(randomKey(), 'phone', { writes: true });
    const vaultId = await desktop.session.createTeam(
      'Roadmap',
      'Olga',
      w.relay.host,
    );
    await desktop.session.addTeamMembers(vaultId, [
      { card: identityCardV2(sam.identity), role: 'writer', name: 'Sam' },
    ]);
    await sam.session.addKnownTeam(teamLink({ vaultId, host: w.relay.host }));
    await w.settle([desktop, sam]);
    // The owner's other device takes the rotation between this device's
    // read of the list and its append.
    race = async () => {
      const state = w.relay.state(vaultId);
      assert.ok(state);
      const key = recoverTeamKeys(state, owner).current;
      assert.ok(key);
      await w.relay
        .open(vaultId, owner)
        .list.append(keyChangeRecord(owner, state, key, w.now(), true).record);
    };
    await w.rounds([desktop, sam], 6);
    assert.equal(raced, true);
    assert.equal(hybridRecords(w.relay.records(vaultId)), 1);
    assert.equal(teamError(desktop), null);
  });
});

describe('who waits as a restored device (0005)', () => {
  it('a device that only updated never waits, even beside a stale folder', async () => {
    const w = world();
    const rootKey = randomKey();
    const mac = await w.device(rootKey, 'mac', { waits: true });
    await deviceFolder(mac.own, rootKey, 'oldlaptop');
    await w.rounds([mac], 3);
    const laptop = await w.device(randomKey(), 'laptop');
    const vaultId = await laptop.session.createTeam(
      'Roadmap',
      'Olga',
      w.relay.host,
    );
    await laptop.session.addTeamMembers(vaultId, [
      { card: mac.session.identityCard(), role: 'admin', name: 'Mac' },
    ]);
    await mac.session.addKnownTeam(teamLink({ vaultId, host: w.relay.host }));
    w.advance(30 * day);
    await w.rounds([mac], 3);
    assert.match(
      await mac.session.inviteToTeam(vaultId, 'writer', true),
      /^nod-join:/,
    );
    assert.equal(mac.session.restoreWait(), 'none');
  });

  it('a restored device changes a team it made itself at once', async () => {
    const w = world();
    const rootKey = randomKey();
    const laptop = await w.device(rootKey, 'laptop', { waits: true });
    await w.rounds([laptop], 1);
    w.advance(10 * minute);
    const phone = await w.device(rootKey, 'phone', {
      waits: true,
      restored: true,
    });
    await w.rounds([phone], 1);
    const vaultId = await phone.session.createTeam(
      'Mine',
      'Olga',
      w.relay.host,
    );
    assert.match(
      await phone.session.inviteToTeam(vaultId, 'writer', true),
      /^nod-join:/,
    );
    assert.equal(phone.session.restoreWait(), 'devices');
  });

  it('a restored device without a place of its own doesn’t wait for files it can’t read', async () => {
    const w = world();
    const rootKey = randomKey();
    const laptop = await w.device(rootKey, 'laptop', { waits: true });
    const vaultId = await laptop.session.createTeam(
      'Roadmap',
      'Olga',
      w.relay.host,
    );
    const phone = await w.device(rootKey, 'phone', {
      waits: true,
      restored: true,
      noPlace: true,
    });
    await phone.session.addKnownTeam(teamLink({ vaultId, host: w.relay.host }));
    await w.rounds([phone], 2);
    assert.match(
      await phone.session.inviteToTeam(vaultId, 'writer', true),
      /^nod-join:/,
    );

    const placed = await w.device(rootKey, 'phone', {
      waits: true,
      kept: phone.kept,
    });
    await w.rounds([placed], 2);
    assert.equal(placed.session.restoreWait(), 'confirm');
  });

  it('a restored device whose folder another device already saw is answered at once, not in a week', async () => {
    const w = world();
    const rootKey = randomKey();
    const laptop = await w.device(rootKey, 'laptop', { waits: true });
    const vaultId = await laptop.session.createTeam(
      'Roadmap',
      'Olga',
      w.relay.host,
    );
    await deviceFolder(laptop.own, rootKey, 'phone');
    await w.rounds([laptop], 2);
    w.advance(day);
    const phone = await w.device(rootKey, 'phone', {
      waits: true,
      restored: true,
    });
    await phone.session.addKnownTeam(teamLink({ vaultId, host: w.relay.host }));
    await w.rounds([phone, laptop], 1);
    await w.rounds([phone], 1);
    assert.match(
      await phone.session.inviteToTeam(vaultId, 'writer', true),
      /^nod-join:/,
    );
  });

  it('a restored device that sees none of its other devices, though a team lists it, waits until the person says they are gone', async () => {
    const w = world();
    const rootKey = randomKey();
    const laptop = await w.device(rootKey, 'laptop', { waits: true });
    const vaultId = await laptop.session.createTeam(
      'Roadmap',
      'Olga',
      w.relay.host,
    );
    await w.rounds([laptop], 1);
    const phone = await w.device(rootKey, 'phone', {
      waits: true,
      restored: true,
      own: createMemoryTransport(),
    });
    await phone.session.addKnownTeam(teamLink({ vaultId, host: w.relay.host }));
    w.advance(30 * day);
    await w.rounds([phone], 3);
    await assert.rejects(phone.session.inviteToTeam(vaultId, 'writer', true), {
      message: restoreAloneMessage,
    });
    assert.equal(phone.session.restoreWait(), 'confirm');

    await phone.session.stopWaiting();
    assert.match(
      await phone.session.inviteToTeam(vaultId, 'writer', true),
      /^nod-join:/,
    );
    assert.equal(phone.session.restoreWait(), 'none');
  });
});

describe('what ends a restored device’s wait (0005)', () => {
  it('another restored device’s file doesn’t, while the device that holds the floor is hidden', async () => {
    const w = world();
    const rootKey = randomKey();
    const laptop = await w.device(rootKey, 'laptop', { waits: true });
    const vaultId = await laptop.session.createTeam(
      'Roadmap',
      'Olga',
      w.relay.host,
    );
    await rotateToHybrid(w.relay, vaultId, rootKey);
    await w.rounds([laptop], 2);
    w.advance(10 * minute);
    const hidden = createMemoryTransport();
    const phone = await w.device(rootKey, 'phone', {
      waits: true,
      restored: true,
      own: hidden,
    });
    const tablet = await w.device(rootKey, 'tablet', {
      waits: true,
      restored: true,
      own: hidden,
    });
    for (const each of [phone, tablet]) {
      await each.session.addKnownTeam(
        teamLink({ vaultId, host: w.relay.host }),
      );
    }
    await w.rounds([phone, tablet], 4);
    for (const each of [phone, tablet]) {
      assert.equal(each.session.restoreWait(), 'confirm');
      await assert.rejects(each.session.inviteToTeam(vaultId, 'writer', true), {
        message: restoreAloneMessage,
      });
    }
  });

  it('forgetting every other device does, and stays done after a restart', async () => {
    const w = world();
    const rootKey = randomKey();
    const laptop = await w.device(rootKey, 'laptop', { waits: true });
    const vaultId = await laptop.session.createTeam(
      'Roadmap',
      'Olga',
      w.relay.host,
    );
    await w.rounds([laptop], 2);
    w.advance(30 * day);
    const phone = await w.device(rootKey, 'phone', {
      waits: true,
      restored: true,
    });
    await phone.session.addKnownTeam(teamLink({ vaultId, host: w.relay.host }));
    await w.rounds([phone], 2);
    assert.equal(phone.session.restoreWait(), 'devices');
    await assert.rejects(phone.session.inviteToTeam(vaultId, 'writer', true), {
      message: restoreWaitMessage,
    });

    await phone.session.closeDevice('laptop');
    await w.rounds([phone], 1);
    assert.equal(phone.session.restoreWait(), 'none');
    const again = await w.device(rootKey, 'phone', {
      waits: true,
      kept: phone.kept,
    });
    assert.equal(again.session.restoreWait(), 'none');
  });

  it('no device in sight lets a device with no team go on, but only until one shows up', async () => {
    const w = world();
    const rootKey = randomKey();
    const laptop = await w.device(rootKey, 'laptop', { waits: true });
    await w.rounds([laptop], 2);
    w.advance(10 * minute);
    const hidden = createMemoryTransport();
    const phone = await w.device(rootKey, 'phone', {
      waits: true,
      restored: true,
      own: hidden,
    });
    await w.rounds([phone], 2);
    assert.equal(phone.session.restoreWait(), 'none');

    for (const file of await laptop.own.list('devices/laptop/')) {
      const data = await laptop.own.read(file.path, 1 << 20);
      assert.ok(data);
      await hidden.write(file.path, data);
    }
    await w.rounds([phone], 2);
    assert.equal(phone.session.restoreWait(), 'devices');
  });

  it('a team joined while waiting is one it changes at once', async () => {
    const w = world();
    const rootKey = randomKey();
    const phone = await w.device(rootKey, 'phone', {
      waits: true,
      restored: true,
      own: createMemoryTransport(),
    });
    const owner = await w.device(randomKey(), 'laptop');
    const vaultId = await owner.session.createTeam(
      'Roadmap',
      'Sam',
      w.relay.host,
    );
    const link = await owner.session.inviteToTeam(vaultId, 'admin', false);
    await phone.session.join(link, 'Olga');
    await w.rounds([phone], 2);
    assert.match(
      await phone.session.inviteToTeam(vaultId, 'writer', true),
      /^nod-join:/,
    );
  });

  it('a load again that names no place, as a hand-over does, doesn’t end it', async () => {
    const w = world();
    const rootKey = randomKey();
    const laptop = await w.device(rootKey, 'laptop', { waits: true });
    const vaultId = await laptop.session.createTeam(
      'Roadmap',
      'Olga',
      w.relay.host,
    );
    await w.rounds([laptop], 1);
    w.advance(10 * minute);
    const phone = await w.device(rootKey, 'phone', {
      waits: true,
      restored: true,
    });
    await phone.session.addKnownTeam(teamLink({ vaultId, host: w.relay.host }));
    await w.rounds([phone], 1);
    await phone.session.load({ key: rootKey, deviceId: 'phone' });
    await phone.session.round(null);
    await phone.session.load({ key: rootKey, deviceId: 'phone' });
    assert.equal(phone.session.restoreWait(), 'devices');
  });

  it('a features file from a clock ahead counts once this clock catches up', async () => {
    const w = world();
    const rootKey = randomKey();
    const laptop = await w.device(rootKey, 'laptop', { waits: true });
    const vaultId = await laptop.session.createTeam(
      'Roadmap',
      'Olga',
      w.relay.host,
    );
    await w.rounds([laptop], 1);
    const floor = `${vaultId}:${'ab'.repeat(32)}`;
    await laptop.own.write(
      featuresPathOf('tablet'),
      featuresFileOf(rootKey, 'tablet', floor, w.now() + 20 * minute),
    );
    await w.rounds([laptop], 2);
    assert.deepEqual(await laptop.teamFloors(), []);
    w.advance(20 * minute);
    await w.rounds([laptop], 2);
    assert.deepEqual(await laptop.teamFloors(), [
      { vaultId, recordId: 'ab'.repeat(32) },
    ]);
  });
});

describe('what doesn’t end a restored device’s wait (0005)', () => {
  it('a local file from before: a restored load starts the wait all the same', async () => {
    const w = world();
    const rootKey = randomKey();
    const laptop = await w.device(rootKey, 'laptop', { waits: true });
    const vaultId = await laptop.session.createTeam(
      'Roadmap',
      'Olga',
      w.relay.host,
    );
    await w.rounds([laptop], 1);
    w.advance(10 * minute);
    const phone = await w.device(rootKey, 'phone', { waits: true });
    await phone.session.takePairingFloors([]);
    assert.ok(phone.kept.local.size > 0);
    const restored = await w.device(rootKey, 'phone', {
      waits: true,
      restored: true,
      kept: phone.kept,
    });
    await restored.session.addKnownTeam(
      teamLink({ vaultId, host: w.relay.host }),
    );
    await w.rounds([restored], 2);
    assert.equal(restored.session.restoreWait(), 'devices');
  });

  it('a farewell file a relay could replay: it asks the person, and keeps nothing', async () => {
    const w = world();
    const rootKey = randomKey();
    const laptop = await w.device(rootKey, 'laptop', { waits: true });
    const vaultId = await laptop.session.createTeam(
      'Roadmap',
      'Olga',
      w.relay.host,
    );
    await w.rounds([laptop], 1);
    w.advance(10 * minute);
    await laptop.own.write(
      featuresPathOf('laptop'),
      seal(
        fileKeyOf(rootKey),
        encodeDeviceFeatures({
          reads: featureNames,
          floors: [],
          at: w.now(),
          left: true,
        }),
        featuresContext(vaultIdOf(rootKey), 'laptop'),
      ),
    );
    const phone = await w.device(rootKey, 'phone', {
      waits: true,
      restored: true,
    });
    await phone.session.addKnownTeam(teamLink({ vaultId, host: w.relay.host }));
    await w.rounds([phone], 2);
    assert.equal(phone.session.restoreWait(), 'confirm');
    const again = await w.device(rootKey, 'phone', {
      waits: true,
      kept: phone.kept,
    });
    assert.equal(again.session.restoreWait(), 'devices');
  });

  it('the person’s word while another device could still answer', async () => {
    const w = world();
    const rootKey = randomKey();
    const laptop = await w.device(rootKey, 'laptop', { waits: true });
    const vaultId = await laptop.session.createTeam(
      'Roadmap',
      'Olga',
      w.relay.host,
    );
    await w.rounds([laptop], 1);
    w.advance(10 * minute);
    const phone = await w.device(rootKey, 'phone', {
      waits: true,
      restored: true,
    });
    await phone.session.addKnownTeam(teamLink({ vaultId, host: w.relay.host }));
    await w.rounds([phone], 2);
    assert.equal(phone.session.restoreWait(), 'devices');
    await assert.rejects(phone.session.stopWaiting(), /isn’t waiting/);
    assert.equal(phone.session.restoreWait(), 'devices');
  });
});

describe('a device’s features file (0005)', () => {
  it('isn’t written again for a folder name nothing opens in', async () => {
    const w = world();
    const rootKey = randomKey();
    const laptop = await w.device(rootKey, 'laptop', { waits: true });
    await w.rounds([laptop], 2);
    const before = await laptop.own.read(featuresPathOf('laptop'), 1 << 16);
    assert.ok(before);
    for (let index = 0; index < 3; index++) {
      await laptop.own.write(
        `devices/ghost-${index}/meetings/m-1.bin`,
        new Uint8Array([1, 2, 3]),
      );
      await w.rounds([laptop], 1);
    }
    assert.deepEqual(
      await laptop.own.read(featuresPathOf('laptop'), 1 << 16),
      before,
    );
  });
});

describe('a device whose own rotation landed on a list only it saw (0005)', () => {
  it('drops that list for the relay’s, and no device of the person stays held to it', async () => {
    const w = world();
    const rootKey = randomKey();
    const owner = identityOf(rootKey);
    const laptop = await w.device(rootKey, 'laptop');
    const vaultId = await laptop.session.createTeam(
      'Roadmap',
      'Olga',
      w.relay.host,
    );
    const fork = createMemoryTeamRelay(w.relay.host);
    const [root] = w.relay.records(vaultId);
    assert.ok(root);
    await fork.open(vaultId, owner).list.append(root);
    let forked = true;
    const real = w.relay.open(vaultId, owner);
    const split = fork.open(vaultId, owner);
    const place: TeamPlace = {
      ...real,
      list: {
        read: () => (forked ? split.list.read() : real.list.read()),
        append: (record) =>
          forked ? split.list.append(record) : real.list.append(record),
      },
    };
    const phone = await w.device(rootKey, 'phone', {
      writes: true,
      relays: { ...w.relay.relays, open: async () => place },
    });
    await phone.session.addKnownTeam(teamLink({ vaultId, host: w.relay.host }));
    await w.rounds([laptop, phone], 2);
    w.advance(8 * day);
    await w.rounds([laptop, phone], 3);
    assert.equal(hybridRecords(fork.records(vaultId)), 1);
    assert.equal(hybridRecords(w.relay.records(vaultId)), 0);

    const [ownRotation] = hybridOnlyRecords(fork.records(vaultId));
    assert.ok(ownRotation);
    await phone.session.takePairingFloors([
      pairingFloorOf({ vaultId, recordId: ownRotation }),
    ]);
    await rotateToHybrid(w.relay, vaultId, rootKey);
    await w.rounds([laptop], 1);
    forked = false;
    await w.rounds([phone, laptop], 3);
    assert.equal(
      phone.session
        .pairingFloors()
        ?.includes(pairingFloorOf({ vaultId, recordId: ownRotation })),
      false,
    );
    assert.equal(teamError(phone), null);
    assert.equal(teamError(laptop), null);
    assert.deepEqual(
      (await laptop.teamFloors()).map((floor) => floor.recordId),
      hybridOnlyRecords(w.relay.records(vaultId)),
    );
  });
});
