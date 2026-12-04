import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import {
  blindedDeviceId,
  encapsulateOneToOne,
  fileKeyOf,
  identityCard,
  identityCardV2,
  identityHex,
  identityOf,
  parseIdentityCard,
  randomKey,
  sealCardFile,
  sealKemFile,
  sealStopFile,
  seal,
  vaultIdOf,
  type Identity,
} from '../crypto/index.ts';
import {
  setSummary,
  startMeeting,
  type MeetingFiles,
} from '../meetings/index.ts';
import { memoryFiles, plainCipher } from '../meetings/testing/index.ts';
import type { SyncEngine } from '../sync/engine.ts';
import { meetingContext, meetingPath, notePath } from '../sync/layout.ts';
import { createMemoryTransport } from '../sync/testing/index.ts';
import {
  RequestRefused,
  WritesRefused,
  type Transport,
} from '../sync/transport.ts';
import { createSharingSession, type SharedPlace } from './session.ts';
import * as Automerge from '@automerge/automerge';
import { loadSharesDocument, saveSharesDocument } from './shares-document.ts';
import { createSharesStore } from './shares-store.ts';
import { createNoteDocument, saveNoteDocument } from './note-document.ts';
import { noteFromMeeting } from './note.ts';
import {
  oneToOneKeys,
  oneToOneVault,
  oneToOneVaultV2,
  sharedNoteDocuments,
} from './vaults.ts';
import { featuresQuietMs } from './features.ts';

const day = 24 * 60 * 60 * 1000;

type MemoryTransport = ReturnType<typeof createMemoryTransport>;

// Every vault in its own folder, as a relay keeps them.
function sharedPlace(spoil: (path: string, data: Uint8Array) => Uint8Array) {
  const vaults = new Map<string, MemoryTransport>();
  const of = (id: string): MemoryTransport => {
    const known = vaults.get(id) ?? createMemoryTransport();
    vaults.set(id, known);
    return known;
  };
  const place: SharedPlace = {
    name: 'memory',
    open: async ({ id }): Promise<Transport> => {
      const files = of(id);
      return {
        ...files,
        write: (path, data) => files.write(path, spoil(path, data)),
      };
    },
  };
  return { place, of, ids: () => [...vaults.keys()] };
}

function world(spoil = (_path: string, data: Uint8Array) => data) {
  let clock = 1_000_000;
  const shared = sharedPlace(spoil);
  const personal = new Map<string, MemoryTransport>();
  // The person's own vault reports when a file changed by this world's clock.
  const clocked = (memory: MemoryTransport): MemoryTransport => {
    const changed = new Map<string, number>();
    return {
      ...memory,
      write: async (path, data) => {
        changed.set(path, clock);
        return memory.write(path, data);
      },
      list: async (prefix) =>
        (await memory.list(prefix)).map((file) => ({
          ...file,
          changedAt: changed.get(file.path) ?? file.changedAt,
        })),
    };
  };

  async function device(
    rootKey: Uint8Array,
    deviceId: string,
    writes: boolean,
    // What the device kept on disk, to start it again.
    kept?: {
      sharesData: Map<string, Uint8Array>;
      noteFiles: Map<string, MeetingFiles>;
      localData: Map<string, Uint8Array>;
    },
    place?: SharedPlace,
  ) {
    const sharesData = kept?.sharesData ?? new Map<string, Uint8Array>();
    const noteFiles = kept?.noteFiles ?? new Map<string, MeetingFiles>();
    const localData = kept?.localData ?? new Map<string, Uint8Array>();
    let ids = 0;
    const session = createSharingSession({
      sharesFileFor: (vaultId) => ({
        read: async () => sharesData.get(vaultId) ?? null,
        write: async (data) => {
          sharesData.set(vaultId, data);
        },
        setAside: async () => {
          sharesData.delete(vaultId);
        },
      }),
      noteFilesFor: (vaultId) => {
        const files = noteFiles.get(vaultId) ?? memoryFiles();
        noteFiles.set(vaultId, files);
        return files;
      },
      cipher: async () => plainCipher,
      newId: () => `note-${deviceId}-${++ids}`,
      now: () => clock,
      onChange: () => {},
      writesVersion2: writes,
      newDeviceQuietMs: featuresQuietMs,
      localStateFor: (vaultId) => ({
        read: async () => localData.get(vaultId) ?? null,
        write: async (data) => {
          localData.set(vaultId, data);
        },
        setAside: async () => {
          localData.delete(vaultId);
        },
      }),
    });
    await session.load({ key: rootKey, deviceId });
    const vaultId = vaultIdOf(rootKey);
    const own = personal.get(vaultId) ?? clocked(createMemoryTransport());
    personal.set(vaultId, own);
    const engine = await session.sharesEngine(
      { id: vaultId, key: rootKey, deviceId },
      own,
      'memory',
    );
    assert.ok(engine);
    const ownEngine: SyncEngine = engine;
    const identity = identityOf(rootKey);
    return {
      session,
      identity,
      hex: identityHex(identity.publicKey),
      card: identityCard(identity),
      cardV2: identityCardV2(identity),
      ownEngine,
      own,
      kept: { sharesData, noteFiles, localData },
      place: place ?? shared.place,
      // What this device's shares document holds, read back from its file.
      sets: async () => {
        const store = createSharesStore({
          file: {
            read: async () => sharesData.get(vaultId) ?? null,
            write: async () => {},
            setAside: async () => {},
          },
          cipher: plainCipher,
        });
        await store.load();
        return store.sets();
      },
      keep: async (peer: string, rootKey2Hex: string) => {
        const store = createSharesStore({
          file: {
            read: async () => sharesData.get(vaultId) ?? null,
            write: async (data) => {
              sharesData.set(vaultId, data);
            },
            setAside: async () => {},
          },
          cipher: plainCipher,
        });
        await store.load();
        await store.addSecondKey(peer, rootKey2Hex, clock);
      },
    };
  }

  type Device = Awaited<ReturnType<typeof device>>;

  return {
    place: shared.place,
    vault: shared.of,
    vaultIds: shared.ids,
    device,
    advance: (ms: number) => {
      clock += ms;
    },
    now: () => clock,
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
    rounds: async (devices: Device[], count = 6) => {
      for (let pass = 0; pass < count; pass++) {
        for (const each of devices) {
          clock += 1;
          await each.ownEngine.sync();
          await each.session.round(each.place);
          await each.ownEngine.sync();
        }
      }
    },
  };
}

// Two root keys ordered by identity, so a test knows which side is lower.
function lowerAndHigher(): [Uint8Array, Uint8Array] {
  const a = randomKey();
  const b = randomKey();
  return identityHex(identityOf(a).publicKey) <
    identityHex(identityOf(b).publicKey)
    ? [a, b]
    : [b, a];
}

function firstVaultId(me: Identity, peerCard: string): string {
  const card = parseIdentityCard(peerCard);
  assert.ok(card);
  return oneToOneVault(me, card).id;
}

const named = (paths: string[], file: string) =>
  paths.filter((path) => path.endsWith(`/${file}`));
const notesIn = (paths: string[]) =>
  paths.filter((path) => path.includes('/notes/'));

function peerInfo(
  snapshot: ReturnType<ReturnType<typeof createSharingSession>['snapshot']>,
) {
  assert.equal(snapshot.status, 'ready');
  const [peer] = snapshot.peers;
  assert.ok(peer);
  return peer;
}

describe('one-to-one vaults, version 2', () => {
  it('moves both people to the second vault once both read it, and notes travel there', async () => {
    const [lowKey, highKey] = lowerAndHigher();
    const w = world();
    const low = await w.device(lowKey, 'laptop', true);
    const high = await w.device(highKey, 'phone', true);
    await low.session.addPeer(high.card);
    await high.session.addPeer(low.card);
    const before = await low.session.shareMeeting(
      setSummary(startMeeting('m-1', 'Before', 1_000), 'Written first.'),
      'Before',
      high.hex,
    );
    await w.settle([low, high]);
    await w.rounds([low, high]);

    const firstId = firstVaultId(low.identity, high.card);
    const secondId = w.vaultIds().find((id) => id !== firstId);
    assert.ok(secondId);
    const first = w.vault(firstId);
    const second = w.vault(secondId);
    assert.equal(named(first.paths(), 'card.bin').length, 2);
    assert.equal(named(first.paths(), 'kem.bin').length, 1);
    assert.deepEqual((await low.sets()).moved, [high.hex]);
    assert.deepEqual((await high.sets()).moved, [low.hex]);
    assert.equal(peerInfo(low.session.snapshot()).protection.postQuantum, true);
    assert.equal(
      peerInfo(high.session.snapshot()).protection.postQuantum,
      true,
    );
    assert.equal(notesIn(second.paths()).length, 1);

    const after = await low.session.shareMeeting(
      setSummary(startMeeting('m-2', 'After', 2_000), 'Written after.'),
      'After',
      high.hex,
    );
    await w.rounds([low, high], 2);
    assert.equal(
      (await high.session.note(low.hex, after.id)).summary,
      'Written after.',
    );
    assert.equal(
      notesIn(first.paths()).filter((path) => path.includes(after.id)).length,
      0,
    );

    await high.session.editNote(
      low.hex,
      before.id,
      'Written first, then read.',
      (await high.session.note(low.hex, before.id)).version,
    );
    await w.rounds([low, high], 2);
    assert.equal(
      (await low.session.note(high.hex, before.id)).summary,
      'Written first, then read.',
    );
    assert.deepEqual(notesIn(first.paths()), []);
    assert.equal(peerInfo(low.session.snapshot()).warning, null);
    assert.equal(peerInfo(high.session.snapshot()).error, null);

    w.advance(2 * day);
    const lateCard = parseIdentityCard(low.card);
    assert.ok(lateCard);
    const oldBuild = sharedNoteDocuments(
      oneToOneKeys(high.identity, oneToOneVault(high.identity, lateCard)),
    );
    await first.write(
      notePath('old-build', 'late-note'),
      oldBuild.seal(
        saveNoteDocument(
          createNoteDocument(
            noteFromMeeting(
              setSummary(startMeeting('m-3', 'Late', 3_000), 'Old build.'),
              'Late',
              'late-note',
              3_000,
            ),
          ),
        ),
        'old-build',
        'late-note',
      ),
    );
    await w.rounds([low], 1);
    assert.match(
      peerInfo(low.session.snapshot()).warning ?? '',
      /older Nod is still writing/,
    );
    assert.equal(
      (await low.session.note(high.hex, 'late-note')).summary,
      'Old build.',
    );
    w.advance(8 * day);
    await w.rounds([low, high], 1);
    assert.equal(peerInfo(low.session.snapshot()).warning, null);

    await low.session.stopPeer(high.hex, w.place);
    const firstFolder = blindedDeviceId(low.identity, firstId, 'laptop');
    const secondFolder = blindedDeviceId(low.identity, secondId, 'laptop');
    assert.deepEqual(
      w
        .vault(firstId)
        .paths()
        .filter((path) => path.startsWith(`devices/${firstFolder}/`)),
      [`devices/${firstFolder}/stopped.bin`],
    );
    assert.deepEqual(
      w
        .vault(secondId)
        .paths()
        .filter((path) => path.startsWith(`devices/${secondFolder}/`)),
      [],
    );
    assert.equal(named(first.paths(), 'card.bin').length, 1);
    assert.equal(notesIn(second.paths()).length, 1);
  });

  it('lets a release A peer and the mover’s release A device follow the move', async () => {
    const [lowKey, highKey] = lowerAndHigher();
    const w = world();
    const laptop = await w.device(lowKey, 'laptop', true);
    const phone = await w.device(lowKey, 'phone', false);
    const high = await w.device(highKey, 'tablet', false);
    await laptop.session.addPeer(high.cardV2);
    await high.session.addPeer(laptop.card);
    await w.settle([laptop, phone, high]);
    await w.rounds([laptop, phone, high]);

    const firstId = firstVaultId(laptop.identity, high.card);
    const first = w.vault(firstId);
    assert.equal(named(first.paths(), 'card.bin').length, 1);
    assert.equal(named(first.paths(), 'kem.bin').length, 1);
    for (const each of [laptop, phone, high]) {
      assert.equal(
        peerInfo(each.session.snapshot()).protection.postQuantum,
        true,
      );
    }
    assert.deepEqual((await high.sets()).moved, [laptop.hex]);

    const shared = await phone.session.shareMeeting(
      setSummary(startMeeting('m-1', 'From the phone', 1_000), 'Phone text.'),
      'From the phone',
      high.hex,
    );
    await w.rounds([laptop, phone, high], 2);
    assert.equal(
      (await high.session.note(laptop.hex, shared.id)).summary,
      'Phone text.',
    );
    assert.equal(notesIn(first.paths()).length, 0);
  });

  it('stops a share whose peer shows a second KEM key', async () => {
    const w = world();
    const aliceKey = randomKey();
    const bobKey = randomKey();
    const alice = await w.device(aliceKey, 'laptop', false);
    const bob = identityOf(bobKey);
    await alice.session.addPeer(identityCardV2(bob));
    await w.settle([alice]);
    await w.rounds([alice], 1);
    assert.equal(peerInfo(alice.session.snapshot()).error, null);

    const forged: Identity = {
      ...bob,
      kemPublicKey: identityOf(randomKey()).kemPublicKey,
    };
    const firstId = firstVaultId(alice.identity, identityCard(bob));
    const card = parseIdentityCard(identityCard(bob));
    assert.ok(card);
    const vault = oneToOneVault(alice.identity, card);
    await w
      .vault(firstId)
      .write(
        'devices/forged/card.bin',
        sealCardFile({ id: vault.id, fileKey: vault.fileKey }, forged),
      );
    await w.rounds([alice], 1);

    const peer = peerInfo(alice.session.snapshot());
    assert.match(peer.error ?? '', /two different post-quantum keys/);
    assert.equal((await alice.sets()).peerKems.length, 2);
    await assert.rejects(
      alice.session.shareMeeting(
        startMeeting('m-1', 'Late', 1_000),
        'Late',
        identityHex(bob.publicKey),
      ),
      /two different post-quantum keys/,
    );
  });

  it('keeps both people on the first vault when kem.bin is spoiled', async () => {
    const [lowKey, highKey] = lowerAndHigher();
    const w = world((path, data) => {
      if (!path.endsWith('/kem.bin')) {
        return data;
      }
      const spoiled = data.slice();
      spoiled[spoiled.length - 1] = (spoiled.at(-1) ?? 0) ^ 1;
      return spoiled;
    });
    const low = await w.device(lowKey, 'laptop', true);
    const high = await w.device(highKey, 'phone', true);
    await low.session.addPeer(high.card);
    await high.session.addPeer(low.card);
    await w.settle([low, high]);
    await w.rounds([low, high]);

    const first = w.vault(firstVaultId(low.identity, high.card));
    assert.equal(named(first.paths(), 'kem.bin').length, 1);
    assert.deepEqual((await low.sets()).moved, []);
    assert.deepEqual((await high.sets()).moved, []);
    for (const each of [low, high]) {
      assert.equal(
        peerInfo(each.session.snapshot()).protection.postQuantum,
        false,
      );
    }

    const shared = await low.session.shareMeeting(
      setSummary(startMeeting('m-1', 'Still here', 1_000), 'Old vault.'),
      'Still here',
      high.hex,
    );
    await w.rounds([low, high], 2);
    assert.equal(
      (await high.session.note(low.hex, shared.id)).summary,
      'Old vault.',
    );
    assert.equal(notesIn(first.paths()).length, 1);
  });

  it('never writes to the first vault again after a restart once moved', async () => {
    const [lowKey, highKey] = lowerAndHigher();
    const w = world();
    const low = await w.device(lowKey, 'laptop', true);
    const high = await w.device(highKey, 'phone', true);
    await low.session.addPeer(high.card);
    await high.session.addPeer(low.card);
    await w.settle([low, high]);
    await w.rounds([low, high]);
    const firstId = firstVaultId(low.identity, high.card);
    assert.equal(peerInfo(low.session.snapshot()).protection.postQuantum, true);

    const restarted = await w.device(lowKey, 'laptop', true, low.kept);
    const shared = await restarted.session.shareMeeting(
      setSummary(startMeeting('m-1', 'After', 1_000), 'After a restart.'),
      'After',
      high.hex,
    );
    await restarted.session.round(w.place);
    assert.deepEqual(
      notesIn(w.vault(firstId).paths()).filter((path) =>
        path.includes(shared.id),
      ),
      [],
    );
    await w.rounds([high], 1);
    assert.equal(
      (await high.session.note(low.hex, shared.id)).summary,
      'After a restart.',
    );
  });

  it('writes nothing of the move while release B’s writes are off', async () => {
    const [lowKey, highKey] = lowerAndHigher();
    const w = world();
    const low = await w.device(lowKey, 'laptop', false);
    const high = await w.device(highKey, 'phone', false);
    await low.session.addPeer(high.cardV2);
    await high.session.addPeer(low.cardV2);
    await w.settle([low, high]);
    await w.rounds([low, high]);

    const firstId = firstVaultId(low.identity, high.card);
    for (const id of w.vaultIds()) {
      if (id !== firstId) {
        assert.deepEqual(w.vault(id).paths(), []);
      }
    }
    const paths = w.vault(firstId).paths();
    assert.deepEqual(named(paths, 'card.bin'), []);
    assert.deepEqual(named(paths, 'kem.bin'), []);
    assert.deepEqual((await low.sets()).moved, []);
    assert.equal(
      peerInfo(low.session.snapshot()).protection.waitingFor.length,
      0,
    );
  });

  it('keeps a statement from reading more for a week after a new device, across a restart', async () => {
    const [lowKey, highKey] = lowerAndHigher();
    const w = world();
    w.advance(Date.UTC(2026, 11, 1));
    const low = await w.device(lowKey, 'laptop', false);
    const high = await w.device(highKey, 'phone', false);
    await low.session.addPeer(high.cardV2);
    await high.session.addPeer(low.cardV2);
    await w.rounds([low, high]);
    assert.deepEqual(peerInfo(low.session.snapshot()).protection.waitingFor, [
      high.hex,
    ]);

    w.advance(day);
    const restarted = await w.device(highKey, 'phone', false, high.kept);
    await w.rounds([low, restarted]);
    assert.deepEqual(peerInfo(low.session.snapshot()).protection.waitingFor, [
      high.hex,
    ]);

    w.advance(7 * day);
    await w.rounds([low, restarted]);
    assert.deepEqual(
      peerInfo(low.session.snapshot()).protection.waitingFor,
      [],
    );
  });

  it('names this person while a device of theirs has said nothing, within the quiet week and after it', async () => {
    const [lowKey, highKey] = lowerAndHigher();
    const w = world();
    w.advance(Date.UTC(2026, 11, 1));
    const low = await w.device(lowKey, 'laptop', false);
    const high = await w.device(highKey, 'phone', false);
    const vaultId = vaultIdOf(lowKey);
    await low.own.write(
      meetingPath('old-tablet', 'm1'),
      seal(
        fileKeyOf(lowKey),
        new Uint8Array([1]),
        meetingContext(vaultId, 'old-tablet', 'm1'),
      ),
    );
    await low.session.addPeer(high.cardV2);
    await high.session.addPeer(low.cardV2);
    await w.rounds([low, high]);
    assert.deepEqual(
      peerInfo(low.session.snapshot()).protection.waitingFor.sort(),
      [low.hex, high.hex].sort(),
    );
    w.advance(8 * day);
    await w.rounds([low, high]);
    assert.deepEqual(peerInfo(low.session.snapshot()).protection.waitingFor, [
      low.hex,
    ]);
  });
});

describe('forgetting a device with no shares list loaded', () => {
  it('refuses, so the app removes nothing it couldn’t record', async () => {
    const [lowKey] = lowerAndHigher();
    const w = world();
    const low = await w.device(lowKey, 'laptop', false);
    await low.session.load(null);
    await assert.rejects(
      low.session.closeDevice('tablet'),
      /Saved shares could not be read/,
    );
  });
});

describe('a snapshot once the identity ended with its phrase', () => {
  it('still answers with a person it shared with, stopped or not', async () => {
    const [lowKey, highKey] = lowerAndHigher();
    const w = world();
    w.advance(Date.UTC(2026, 11, 1));
    const low = await w.device(lowKey, 'laptop', false);
    const high = await w.device(highKey, 'phone', false);
    await low.session.addPeer(high.cardV2);
    await high.session.addPeer(low.cardV2);
    await w.rounds([low, high]);
    await low.session.stopPeer(high.hex, w.place);
    const successor = identityOf(randomKey());
    await low.session.endIdentity(w.place, {
      card: identityCard(successor),
      cardV2: identityCardV2(successor),
      vaultId: 'a1b2c3d4e5f60718293a4b5c6d7e8f90',
    });
    const snapshot = low.session.snapshot();
    assert.equal(snapshot.status, 'ready');
    assert.deepEqual(
      snapshot.status === 'ready'
        ? snapshot.peers.map((peer) => [peer.identity, peer.stoppedAt !== null])
        : [],
      [[high.hex, true]],
    );
  });
});

function cardOf(text: string) {
  const card = parseIdentityCard(text);
  assert.ok(card);
  return card;
}

// Both people's identities and root keys, and the vaults between them as the
// lower side derives them.
function pairOf(lowKey: Uint8Array, highKey: Uint8Array) {
  const low = identityOf(lowKey);
  const high = identityOf(highKey);
  const first = oneToOneVault(low, cardOf(identityCard(high)));
  const kem = encapsulateOneToOne(lowKey, low, cardOf(identityCardV2(high)));
  return {
    low,
    high,
    first,
    firstFiles: { id: first.id, fileKey: first.fileKey },
    kem,
    secondId: oneToOneVaultV2(low, cardOf(identityCard(high)), kem.rootKey2).id,
    // Notes in the second vault as one of the two signs them.
    notesBy: (signer: Identity, other: Identity) =>
      sharedNoteDocuments(
        oneToOneKeys(
          signer,
          oneToOneVaultV2(signer, cardOf(identityCard(other)), kem.rootKey2),
        ),
      ),
  };
}

describe('one-to-one vaults, version 2, as devices come and go', () => {
  it('keeps card.bin and kem.bin when a device leaves, and publishes kem.bin again when it is gone', async () => {
    const [lowKey, highKey] = lowerAndHigher();
    const w = world();
    const laptop = await w.device(lowKey, 'laptop', true);
    const high = await w.device(highKey, 'tablet', true);
    await laptop.session.addPeer(high.card);
    await high.session.addPeer(laptop.card);
    await w.settle([laptop, high]);
    await w.rounds([laptop, high]);
    const phone = await w.device(lowKey, 'phone', true);
    await w.settle([laptop, phone, high]);
    await w.rounds([laptop, phone, high]);
    const pair = pairOf(lowKey, highKey);
    const first = w.vault(pair.first.id);
    const laptopFolder = `devices/${blindedDeviceId(pair.low, pair.first.id, 'laptop')}/`;
    assert.deepEqual(
      first
        .paths()
        .filter((path) => path.startsWith(laptopFolder))
        .map((path) => path.slice(laptopFolder.length))
        .filter((name) => name === 'card.bin' || name === 'kem.bin')
        .sort(),
      ['card.bin', 'kem.bin'],
    );

    await laptop.session.leaveDevice(w.place);
    assert.deepEqual(
      first
        .paths()
        .filter((path) => path.startsWith(laptopFolder))
        .sort(),
      [`${laptopFolder}card.bin`, `${laptopFolder}kem.bin`],
    );

    const spoiled = await first.read(`${laptopFolder}kem.bin`, 4096);
    assert.ok(spoiled);
    spoiled[200] = (spoiled[200] ?? 0) ^ 1;
    await first.write(`${laptopFolder}kem.bin`, spoiled);
    await w.rounds([phone, high], 1);
    assert.equal(named(first.paths(), 'kem.bin').length, 2);

    const desk = await w.device(highKey, 'desk', false);
    await w.rounds([phone, high, desk], 3);
    const shared = await phone.session.shareMeeting(
      setSummary(startMeeting('m-9', 'Later', 1_000), 'After the leave.'),
      'Later',
      high.hex,
    );
    await w.rounds([phone, high, desk], 3);
    assert.equal(
      (await desk.session.note(laptop.hex, shared.id)).summary,
      'After the leave.',
    );
    assert.equal(
      peerInfo(desk.session.snapshot()).protection.postQuantum,
      true,
    );
  });

  it('moves a lower device without writes once the higher side shows up, after the mover went quiet', async () => {
    const [lowKey, highKey] = lowerAndHigher();
    const w = world();
    const laptop = await w.device(lowKey, 'laptop', true);
    const phone = await w.device(lowKey, 'phone', false);
    const high = await w.device(highKey, 'tablet', true);
    await laptop.session.addPeer(high.card);
    await high.session.addPeer(laptop.card);
    await w.settle([laptop, phone, high]);
    const first = w.vault(pairOf(lowKey, highKey).first.id);
    for (
      let pass = 0;
      pass < 10 && named(first.paths(), 'kem.bin').length === 0;
      pass++
    ) {
      await w.rounds([phone, high], 1);
      await w.rounds([laptop], 1);
    }
    assert.deepEqual((await laptop.sets()).moved, []);

    await w.rounds([phone, high], 4);
    assert.deepEqual((await phone.sets()).moved, [high.hex]);
    const shared = await high.session.shareMeeting(
      setSummary(startMeeting('m-7', 'From H', 1_000), 'Higher side.'),
      'From H',
      laptop.hex,
    );
    await w.rounds([phone, high], 2);
    assert.equal(
      (await phone.session.note(high.hex, shared.id)).summary,
      'Higher side.',
    );
  });

  it('shows no warning for what the lower side wrote while the move was under way', async () => {
    const [lowKey, highKey] = lowerAndHigher();
    const w = world();
    const low = await w.device(lowKey, 'laptop', true);
    const high = await w.device(highKey, 'phone', true);
    await low.session.addPeer(high.card);
    await high.session.addPeer(low.card);
    await w.settle([low, high]);
    const first = w.vault(pairOf(lowKey, highKey).first.id);
    for (
      let pass = 0;
      pass < 10 && named(first.paths(), 'kem.bin').length === 0;
      pass++
    ) {
      await w.rounds([low, high], 1);
    }
    await w.rounds([high], 1);
    const shared = await low.session.shareMeeting(
      setSummary(startMeeting('m-8', 'Window', 1_000), 'Written meanwhile.'),
      'Window',
      high.hex,
    );
    await w.rounds([low, high], 4);
    assert.equal(
      (await high.session.note(low.hex, shared.id)).summary,
      'Written meanwhile.',
    );
    assert.equal(
      peerInfo(high.session.snapshot()).protection.postQuantum,
      true,
    );
    assert.equal(peerInfo(high.session.snapshot()).warning, null);
  });

  it('moves a new higher device with the key its person kept, while kem.bin is withheld', async () => {
    const [lowKey, highKey] = lowerAndHigher();
    const w = world();
    const low = await w.device(lowKey, 'laptop', true);
    const high = await w.device(highKey, 'phone', true);
    await low.session.addPeer(high.card);
    await high.session.addPeer(low.card);
    await w.settle([low, high]);
    await w.rounds([low, high]);
    const first = w.vault(pairOf(lowKey, highKey).first.id);
    for (const path of named(first.paths(), 'kem.bin')) {
      await first.remove(path);
    }
    const desk = await w.device(highKey, 'desk', true);
    await w.rounds([high, desk], 2);
    assert.deepEqual((await desk.sets()).moved, [low.hex]);
    assert.equal((await desk.sets()).secondKeys.length, 1);
    const peer = peerInfo(desk.session.snapshot());
    assert.equal(peer.protection.postQuantum, true);
    assert.equal(peer.warning, null);
    const sent = await low.session.shareMeeting(
      setSummary(startMeeting('m-2', 'Kept', 2_000), 'Read with the kept key.'),
      'Kept',
      high.hex,
    );
    const fromDesk = await desk.session.shareMeeting(
      setSummary(startMeeting('m-3', 'Desk', 3_000), 'Written by the desk.'),
      'Desk',
      low.hex,
    );
    await w.rounds([low, desk], 2);
    assert.equal(
      (await desk.session.note(low.hex, sent.id)).summary,
      'Read with the kept key.',
    );
    assert.equal(
      (await low.session.note(high.hex, fromDesk.id)).summary,
      'Written by the desk.',
    );
    assert.deepEqual(
      notesIn(first.paths()).filter(
        (path) => path.includes(sent.id) || path.includes(fromDesk.id),
      ),
      [],
    );
  });

  it('shares nothing classically from a lower device that learns of the move from its other device on a new place', async () => {
    const [lowKey, highKey] = lowerAndHigher();
    const w = world();
    const low = await w.device(lowKey, 'laptop', true);
    const tablet = await w.device(lowKey, 'tablet', true);
    const high = await w.device(highKey, 'phone', true);
    await low.session.addPeer(high.card);
    await high.session.addPeer(low.card);
    await w.settle([low, tablet, high]);
    const firstId = pairOf(lowKey, highKey).first.id;
    let derived = false;
    for (let round = 0; round < 12 && !derived; round++) {
      for (const device of [low, high]) {
        await w.rounds([device], 1);
        const cards = named(w.vault(firstId).paths(), 'card.bin').length;
        if (cards >= 2 && (await high.sets()).moved.length === 0) {
          await tablet.ownEngine.sync();
          await tablet.session.round(w.place);
          derived = true;
          break;
        }
      }
    }
    assert.equal(derived, true);
    await w.rounds([high, low], 3);
    await tablet.ownEngine.sync();
    assert.deepEqual((await tablet.sets()).moved, [high.hex]);

    const other = sharedPlace((_path, data) => data);
    const otherPlace: SharedPlace = { ...other.place, name: 'other' };
    await tablet.session.shareMeeting(
      setSummary(startMeeting('m-8', 'Tab', 1_000), 'Tablet after move.'),
      'Tab',
      high.hex,
    );
    await tablet.session.round(otherPlace);
    await tablet.session.round(otherPlace);
    assert.deepEqual(notesIn(other.of(firstId).paths()), []);
  });

  it('shares nothing classically after a restart while the relay withholds kem.bin', async () => {
    const [lowKey, highKey] = lowerAndHigher();
    const w = world();
    const low = await w.device(lowKey, 'laptop', true);
    const high = await w.device(highKey, 'phone', true);
    await low.session.addPeer(high.card);
    await high.session.addPeer(low.card);
    await w.settle([low, high]);
    await w.rounds([low, high]);
    const shared = await high.session.shareMeeting(
      setSummary(startMeeting('m-1', 'Moved', 1_000), 'Only post-quantum.'),
      'Moved',
      low.hex,
    );
    await w.rounds([high, low]);
    const firstId = pairOf(lowKey, highKey).first.id;
    for (const path of named(w.vault(firstId).paths(), 'kem.bin')) {
      await w.vault(firstId).remove(path);
    }

    const restarted = await w.device(highKey, 'phone', true, high.kept);
    await w.rounds([restarted], 2);
    assert.deepEqual(
      notesIn(w.vault(firstId).paths()).filter((path) =>
        path.includes(shared.id),
      ),
      [],
    );
    assert.equal(peerInfo(restarted.session.snapshot()).warning, null);
    assert.equal(
      peerInfo(restarted.session.snapshot()).protection.postQuantum,
      true,
    );
    const later = await restarted.session.shareMeeting(
      setSummary(startMeeting('m-2', 'Later', 2_000), 'After the restart.'),
      'Later',
      low.hex,
    );
    await w.rounds([restarted, low], 2);
    assert.equal(
      (await low.session.note(high.hex, later.id)).summary,
      'After the restart.',
    );
  });

  const endings: Array<'lower' | 'higher'> = ['lower', 'higher'];
  for (const ending of endings) {
    it(`shows that the ${ending} side stopped, sends nothing more, and takes this device’s copies out of both vaults after a restart`, async () => {
      const [lowKey, highKey] = lowerAndHigher();
      const w = world();
      const low = await w.device(lowKey, 'laptop', true);
      const high = await w.device(highKey, 'phone', true);
      await low.session.addPeer(high.card);
      await high.session.addPeer(low.card);
      await w.settle([low, high]);
      await w.rounds([low, high]);
      const [ender, other, otherKey, otherDevice] =
        ending === 'lower'
          ? [low, high, highKey, 'phone']
          : [high, low, lowKey, 'laptop'];
      const shared = await other.session.shareMeeting(
        setSummary(startMeeting('m-1', 'Moved', 1_000), 'Only post-quantum.'),
        'Moved',
        ender.hex,
      );
      await w.rounds([other, ender]);
      const firstId = pairOf(lowKey, highKey).first.id;
      const secondId = w.vaultIds().find((id) => id !== firstId);
      assert.ok(secondId);
      const stoppedAt = w.now();
      await ender.session.stopPeer(other.hex, w.place);

      const restarted = await w.device(otherKey, otherDevice, true, other.kept);
      await w.rounds([restarted], 2);
      const peer = peerInfo(restarted.session.snapshot());
      assert.equal(peer.peerStoppedAt, stoppedAt);
      assert.equal(peer.warning, null);
      assert.deepEqual(
        notesIn(w.vault(firstId).paths()).filter((path) =>
          path.includes(shared.id),
        ),
        [],
      );
      await assert.rejects(
        restarted.session.shareMeeting(
          setSummary(startMeeting('m-2', 'After', 2_000), 'Too late.'),
          'After',
          ender.hex,
        ),
        /stopped sharing with you/,
      );

      await restarted.session.stopPeer(ender.hex, w.place);
      const folder = blindedDeviceId(other.identity, secondId, otherDevice);
      assert.deepEqual(
        w
          .vault(secondId)
          .paths()
          .filter((path) => path.startsWith(`devices/${folder}/`)),
        [],
      );
    });
  }

  const sides: Array<'lower' | 'higher'> = ['lower', 'higher'];
  for (const side of sides) {
    it(`uses the key the ${side} side derives over a kept one that differs`, async () => {
      const [lowKey, highKey] = lowerAndHigher();
      const w = world();
      const low = await w.device(lowKey, 'laptop', true);
      const high = await w.device(highKey, 'phone', true);
      await low.session.addPeer(high.card);
      await high.session.addPeer(low.card);
      await w.settle([low, high]);
      await w.rounds([low, high]);
      const [mine, other, key, device] =
        side === 'lower'
          ? [low, high, lowKey, 'laptop']
          : [high, low, highKey, 'phone'];
      await mine.keep(other.hex, '00'.repeat(32));
      assert.equal((await mine.sets()).secondKeys.length, 2);
      const restarted = await w.device(key, device, true, mine.kept);
      await w.rounds([restarted, other], 2);
      const sent = await restarted.session.shareMeeting(
        setSummary(startMeeting('m-2', 'Right', 2_000), 'The derived key.'),
        'Right',
        other.hex,
      );
      await w.rounds([restarted, other], 2);
      assert.equal(
        (await other.session.note(restarted.hex, sent.id)).summary,
        'The derived key.',
      );
    });
  }

  it('keeps a stop standing while another device of that person, behind on their shares list, still has the share live', async () => {
    const [lowKey, highKey] = lowerAndHigher();
    const w = world();
    const low = await w.device(lowKey, 'laptop', true);
    const lowPhone = await w.device(lowKey, 'phone', true);
    const high = await w.device(highKey, 'desk', true);
    await low.session.addPeer(high.card);
    await high.session.addPeer(low.card);
    await w.settle([low, lowPhone, high]);
    await w.rounds([low, lowPhone, high]);
    const stoppedAt = w.now();
    await low.session.stopPeer(high.hex, w.place);
    await lowPhone.session.round(lowPhone.place);
    const firstId = pairOf(lowKey, highKey).first.id;
    const phone = blindedDeviceId(low.identity, firstId, 'phone');
    assert.deepEqual(
      w
        .vault(firstId)
        .paths()
        .filter((path) => path === `devices/${phone}/stopped.bin`),
      [],
    );
    await w.rounds([high], 1);
    assert.equal(peerInfo(high.session.snapshot()).peerStoppedAt, stoppedAt);
  });

  it('lets a stop outrank a resume of an earlier epoch that a fast clock dated ahead', async () => {
    const [lowKey, highKey] = lowerAndHigher();
    const w = world();
    const low = await w.device(lowKey, 'laptop', true);
    const high = await w.device(highKey, 'desk', true);
    await low.session.addPeer(high.card);
    await high.session.addPeer(low.card);
    await w.settle([low, high]);
    await w.rounds([low, high]);
    const first = pairOf(lowKey, highKey).first;
    const phone = blindedDeviceId(low.identity, first.id, 'phone');
    const resumedAt = w.now() + 3_600_000;
    await w.vault(first.id).write(
      `devices/${phone}/stopped.bin`,
      sealStopFile(
        { id: first.id, fileKey: first.fileKey },
        phone,
        low.identity,
        {
          stopped: false,
          at: resumedAt,
          epoch: 1,
        },
      ),
    );
    const stoppedAt = w.now();
    await low.session.stopPeer(high.hex, w.place);
    await w.rounds([high], 1);
    assert.equal(peerInfo(high.session.snapshot()).peerStoppedAt, stoppedAt);
  });

  it('says a stop past a later event of this person than its shares list knows, and keeps it in the list', async () => {
    const [lowKey, highKey] = lowerAndHigher();
    const w = world();
    const low = await w.device(lowKey, 'laptop', true);
    const lowPhone = await w.device(lowKey, 'phone', true);
    const high = await w.device(highKey, 'desk', true);
    await low.session.addPeer(high.card);
    await high.session.addPeer(low.card);
    await w.settle([low, lowPhone, high]);
    await w.rounds([low, lowPhone, high]);
    const first = pairOf(lowKey, highKey).first;
    const tablet = blindedDeviceId(low.identity, first.id, 'tablet');
    await w
      .vault(first.id)
      .write(
        `devices/${tablet}/stopped.bin`,
        sealStopFile(
          { id: first.id, fileKey: first.fileKey },
          tablet,
          low.identity,
          { stopped: false, at: w.now(), epoch: 5 },
        ),
      );
    const stoppedAt = w.now();
    await low.session.stopPeer(high.hex, w.place);
    await w.rounds([low, lowPhone, high], 3);
    assert.deepEqual(
      [
        peerInfo(low.session.snapshot()).stoppedAt,
        peerInfo(lowPhone.session.snapshot()).stoppedAt,
        peerInfo(high.session.snapshot()).peerStoppedAt,
      ],
      [stoppedAt, stoppedAt, stoppedAt],
    );
    await lowPhone.session.addPeer(high.card);
    await w.rounds([lowPhone, low, high], 3);
    assert.equal(peerInfo(high.session.snapshot()).peerStoppedAt, null);
  });

  it('lets a stop clicked now stand over a re-add of a later epoch dated ahead by a fast clock', async () => {
    const [lowKey, highKey] = lowerAndHigher();
    const w = world();
    const low = await w.device(lowKey, 'laptop', true);
    const high = await w.device(highKey, 'desk', true);
    await low.session.addPeer(high.card);
    await high.session.addPeer(low.card);
    await w.settle([low, high]);
    await w.rounds([low, high]);
    const first = pairOf(lowKey, highKey).first;
    const tablet = blindedDeviceId(low.identity, first.id, 'tablet');
    await w
      .vault(first.id)
      .write(
        `devices/${tablet}/stopped.bin`,
        sealStopFile(
          { id: first.id, fileKey: first.fileKey },
          tablet,
          low.identity,
          { stopped: false, at: w.now() + 3_600_000, epoch: 3 },
        ),
      );
    const stoppedAt = w.now();
    await low.session.stopPeer(high.hex, w.place);
    await w.rounds([low, high], 2);
    assert.deepEqual(
      [
        peerInfo(low.session.snapshot()).stoppedAt,
        peerInfo(high.session.snapshot()).peerStoppedAt,
      ],
      [stoppedAt, stoppedAt],
    );
  });

  it('follows an older build’s stop and re-add of the share on another device of the person', async () => {
    const [lowKey, highKey] = lowerAndHigher();
    const w = world();
    const low = await w.device(lowKey, 'laptop', true);
    let tablet = await w.device(lowKey, 'tablet', true);
    const high = await w.device(highKey, 'desk', true);
    await low.session.addPeer(high.card);
    await high.session.addPeer(low.card);
    await w.settle([low, tablet, high]);
    await w.rounds([low, tablet, high]);
    const vaultId = vaultIdOf(lowKey);
    const olderBuild = async (stoppedAt: number | null) => {
      const bytes = tablet.kept.sharesData.get(vaultId);
      const loaded = bytes ? loadSharesDocument(bytes) : null;
      assert.ok(loaded);
      const changed = Automerge.change(loaded.document, (fields) => {
        fields.peers[high.hex] = { card: high.card, stoppedAt };
      });
      tablet.kept.sharesData.set(vaultId, saveSharesDocument(changed));
      tablet = await w.device(lowKey, 'tablet', true, tablet.kept);
      await tablet.ownEngine.sync();
    };
    const stoppedAt = w.now();
    await olderBuild(stoppedAt);
    await w.rounds([low, high], 2);
    assert.deepEqual(
      [
        peerInfo(low.session.snapshot()).stoppedAt,
        peerInfo(high.session.snapshot()).peerStoppedAt,
      ],
      [stoppedAt, stoppedAt],
    );
    await tablet.ownEngine.sync();
    await olderBuild(null);
    await w.rounds([low, high], 3);
    assert.deepEqual(
      [
        peerInfo(low.session.snapshot()).stoppedAt,
        peerInfo(high.session.snapshot()).peerStoppedAt,
      ],
      [null, null],
    );
    await tablet.ownEngine.sync();
    const stoppedAgain = w.now();
    await olderBuild(stoppedAgain);
    await w.rounds([low, high], 3);
    assert.deepEqual(
      [
        peerInfo(low.session.snapshot()).stoppedAt,
        peerInfo(high.session.snapshot()).peerStoppedAt,
      ],
      [stoppedAgain, stoppedAgain],
    );
  });

  it('follows an older build’s stop made one round after its re-add', async () => {
    const [lowKey, highKey] = lowerAndHigher();
    const w = world();
    const low = await w.device(lowKey, 'laptop', true);
    let tablet = await w.device(lowKey, 'tablet', true);
    const high = await w.device(highKey, 'desk', true);
    await low.session.addPeer(high.card);
    await high.session.addPeer(low.card);
    await w.settle([low, tablet, high]);
    await w.rounds([low, tablet, high]);
    const vaultId = vaultIdOf(lowKey);
    const olderBuild = async (stoppedAt: number | null) => {
      await tablet.ownEngine.sync();
      const bytes = tablet.kept.sharesData.get(vaultId);
      const loaded = bytes ? loadSharesDocument(bytes) : null;
      assert.ok(loaded);
      const changed = Automerge.change(loaded.document, (fields) => {
        fields.peers[high.hex] = { card: high.card, stoppedAt };
      });
      tablet.kept.sharesData.set(vaultId, saveSharesDocument(changed));
      tablet = await w.device(lowKey, 'tablet', true, tablet.kept);
      await tablet.ownEngine.sync();
    };
    await olderBuild(w.now());
    await w.rounds([low, high], 2);
    await olderBuild(null);
    await w.rounds([low, high], 1);
    const stoppedAgain = w.now();
    await olderBuild(stoppedAgain);
    await w.rounds([low, high], 3);
    assert.deepEqual(
      [
        peerInfo(low.session.snapshot()).stoppedAt,
        peerInfo(high.session.snapshot()).peerStoppedAt,
      ],
      [stoppedAgain, stoppedAgain],
    );
  });

  it('lets a re-add made on another device after a stop held with no place stand', async () => {
    const [lowKey, highKey] = lowerAndHigher();
    const w = world();
    const low = await w.device(lowKey, 'laptop', true);
    const lowPhone = await w.device(lowKey, 'phone', true);
    const high = await w.device(highKey, 'desk', true);
    await low.session.addPeer(high.card);
    await high.session.addPeer(low.card);
    await w.settle([low, lowPhone, high]);
    await w.rounds([low, lowPhone, high]);
    await low.session.stopPeer(high.hex, null);
    await low.ownEngine.sync();
    await w.rounds([lowPhone, high], 2);
    assert.notEqual(peerInfo(high.session.snapshot()).peerStoppedAt, null);
    await lowPhone.session.addPeer(high.card);
    await w.rounds([lowPhone, high], 2);
    await low.session.round(w.place);
    await w.rounds([low, lowPhone, high], 3);
    assert.deepEqual(
      [
        peerInfo(low.session.snapshot()).stoppedAt,
        peerInfo(lowPhone.session.snapshot()).stoppedAt,
        peerInfo(high.session.snapshot()).peerStoppedAt,
      ],
      [null, null, null],
    );
  });

  it('takes a stop of the same epoch as a re-add into the shares list, as the other side reads it', async () => {
    const [lowKey, highKey] = lowerAndHigher();
    const w = world();
    const low = await w.device(lowKey, 'laptop', true);
    const high = await w.device(highKey, 'desk', true);
    await low.session.addPeer(high.card);
    await high.session.addPeer(low.card);
    await w.settle([low, high]);
    await w.rounds([low, high]);
    const first = pairOf(lowKey, highKey).first;
    const tablet = blindedDeviceId(low.identity, first.id, 'tablet');
    const stoppedAt = w.now() - 60_000;
    await w
      .vault(first.id)
      .write(
        `devices/${tablet}/stopped.bin`,
        sealStopFile(
          { id: first.id, fileKey: first.fileKey },
          tablet,
          low.identity,
          { stopped: true, at: stoppedAt, epoch: 1 },
        ),
      );
    await w.rounds([low, high], 3);
    assert.deepEqual(
      [
        peerInfo(low.session.snapshot()).stoppedAt,
        peerInfo(high.session.snapshot()).peerStoppedAt,
      ],
      [stoppedAt, stoppedAt],
    );
  });

  it('takes a stop a device whose list never arrived left at a later epoch into the shares list', async () => {
    const [lowKey, highKey] = lowerAndHigher();
    const w = world();
    const low = await w.device(lowKey, 'laptop', true);
    const lowPhone = await w.device(lowKey, 'phone', true);
    const high = await w.device(highKey, 'desk', true);
    await low.session.addPeer(high.card);
    await high.session.addPeer(low.card);
    await w.settle([low, lowPhone, high]);
    await w.rounds([low, lowPhone, high]);
    const first = pairOf(lowKey, highKey).first;
    const tablet = blindedDeviceId(low.identity, first.id, 'tablet');
    const stoppedAt = w.now() - 60_000;
    await w
      .vault(first.id)
      .write(
        `devices/${tablet}/stopped.bin`,
        sealStopFile(
          { id: first.id, fileKey: first.fileKey },
          tablet,
          low.identity,
          { stopped: true, at: stoppedAt, epoch: 5 },
        ),
      );
    await w.rounds([low, lowPhone, high], 3);
    assert.deepEqual(
      [
        peerInfo(low.session.snapshot()).stoppedAt,
        peerInfo(lowPhone.session.snapshot()).stoppedAt,
        peerInfo(high.session.snapshot()).peerStoppedAt,
      ],
      [stoppedAt, stoppedAt, stoppedAt],
    );
  });

  it('lets the newest stop stand when a device stops while another, its list not yet sent, stopped and added back', async () => {
    const [lowKey, highKey] = lowerAndHigher();
    const w = world();
    const low = await w.device(lowKey, 'laptop', true);
    const lowPhone = await w.device(lowKey, 'phone', true);
    const high = await w.device(highKey, 'desk', true);
    await low.session.addPeer(high.card);
    await high.session.addPeer(low.card);
    await w.settle([low, lowPhone, high]);
    await w.rounds([low, lowPhone, high]);
    await lowPhone.session.stopPeer(high.hex, w.place);
    await lowPhone.session.addPeer(high.card);
    await lowPhone.session.round(w.place);
    const stoppedAt = w.now();
    await low.session.stopPeer(high.hex, w.place);
    await w.rounds([low, lowPhone, high], 4);
    assert.deepEqual(
      [
        peerInfo(low.session.snapshot()).stoppedAt,
        peerInfo(lowPhone.session.snapshot()).stoppedAt,
        peerInfo(high.session.snapshot()).peerStoppedAt,
      ],
      [stoppedAt, stoppedAt, stoppedAt],
    );
  });

  it('holds a stop still to be said until its shares list is read, which may have brought a re-add', async () => {
    const [lowKey, highKey] = lowerAndHigher();
    const w = world();
    const low = await w.device(lowKey, 'laptop', true);
    const lowPhone = await w.device(lowKey, 'phone', true);
    const high = await w.device(highKey, 'desk', true);
    await low.session.addPeer(high.card);
    await high.session.addPeer(low.card);
    await w.settle([low, lowPhone, high]);
    await w.rounds([low, lowPhone, high]);
    await low.session.stopPeer(high.hex, null);
    await low.ownEngine.sync();
    await lowPhone.ownEngine.sync();
    await lowPhone.session.addPeer(high.card);
    await lowPhone.ownEngine.sync();
    const restarted = await w.device(lowKey, 'laptop', true, low.kept);
    await restarted.session.round(w.place);
    await w.rounds([high], 1);
    assert.equal(peerInfo(high.session.snapshot()).peerStoppedAt, null);
    await w.rounds([restarted, lowPhone, high], 2);
    assert.equal(peerInfo(high.session.snapshot()).peerStoppedAt, null);
  });

  it('says a stop made with no place connected once one is', async () => {
    const [lowKey, highKey] = lowerAndHigher();
    const w = world();
    const low = await w.device(lowKey, 'laptop', true);
    const high = await w.device(highKey, 'desk', true);
    await low.session.addPeer(high.card);
    await high.session.addPeer(low.card);
    await w.settle([low, high]);
    await w.rounds([low, high]);
    await low.session.stopPeer(high.hex, null);
    await w.rounds([high], 1);
    assert.equal(peerInfo(high.session.snapshot()).peerStoppedAt, null);
    await w.rounds([low, high], 1);
    assert.notEqual(peerInfo(high.session.snapshot()).peerStoppedAt, null);
  });

  it('takes its copies away on a relay that refuses stopped.bin, and doesn’t try again', async () => {
    const [lowKey, highKey] = lowerAndHigher();
    const w = world();
    const low = await w.device(lowKey, 'laptop', true);
    const high = await w.device(highKey, 'desk', true);
    await low.session.addPeer(high.card);
    await high.session.addPeer(low.card);
    await w.settle([low, high]);
    await w.rounds([low, high]);
    const sent = await low.session.shareMeeting(
      setSummary(startMeeting('m-1', 'Old', 1_000), 'Before the stop.'),
      'Old',
      high.hex,
    );
    await w.rounds([low, high], 2);
    let refused = 0;
    const older: SharedPlace = {
      name: 'older relay',
      open: async (vault): Promise<Transport> => {
        const files = await w.place.open(vault);
        return {
          ...files,
          write: async (path, data) => {
            if (path.endsWith('/stopped.bin')) {
              refused += 1;
              throw new RequestRefused('Not a vault file', 400);
            }
            return files.write(path, data);
          },
        };
      },
    };
    await low.session.stopPeer(high.hex, older);
    assert.equal(refused, 1);
    for (const id of w.vaultIds()) {
      assert.deepEqual(
        notesIn(w.vault(id).paths()).filter((path) => path.includes(sent.id)),
        [],
      );
    }
    await low.session.round(older);
    assert.equal(refused, 1);
  });

  it('says a stop again once a full vault takes writes', async () => {
    const [lowKey, highKey] = lowerAndHigher();
    const w = world();
    const low = await w.device(lowKey, 'laptop', true);
    const high = await w.device(highKey, 'desk', true);
    await low.session.addPeer(high.card);
    await high.session.addPeer(low.card);
    await w.settle([low, high]);
    await w.rounds([low, high]);
    let full = true;
    const busy: SharedPlace = {
      name: 'busy relay',
      open: async (vault): Promise<Transport> => {
        const files = await w.place.open(vault);
        return {
          ...files,
          write: async (path, data) => {
            if (full && path.endsWith('/stopped.bin')) {
              throw new WritesRefused('The vault is full');
            }
            return files.write(path, data);
          },
        };
      },
    };
    const stoppedAt = w.now();
    await low.session.stopPeer(high.hex, busy);
    await w.rounds([high], 1);
    assert.equal(peerInfo(high.session.snapshot()).peerStoppedAt, null);
    full = false;
    await low.session.round(busy);
    await w.rounds([high], 1);
    assert.equal(peerInfo(high.session.snapshot()).peerStoppedAt, stoppedAt);
  });

  it('says a stop made with no place connected after a restart, once a place is', async () => {
    const [lowKey, highKey] = lowerAndHigher();
    const w = world();
    const low = await w.device(lowKey, 'laptop', true);
    const high = await w.device(highKey, 'desk', true);
    await low.session.addPeer(high.card);
    await high.session.addPeer(low.card);
    await w.settle([low, high]);
    await w.rounds([low, high]);
    await low.session.stopPeer(high.hex, null);
    const restarted = await w.device(lowKey, 'laptop', true, low.kept);
    await w.rounds([restarted, high], 1);
    assert.notEqual(peerInfo(high.session.snapshot()).peerStoppedAt, null);
  });

  it('shares again when another device, restarted, re-adds after a stop that a device with a fast clock dated ahead', async () => {
    const [lowKey, highKey] = lowerAndHigher();
    const w = world();
    const low = await w.device(lowKey, 'laptop', true);
    const lowPhone = await w.device(lowKey, 'phone', true);
    const high = await w.device(highKey, 'desk', true);
    await low.session.addPeer(high.card);
    await high.session.addPeer(low.card);
    await w.settle([low, lowPhone, high]);
    await w.rounds([low, lowPhone, high]);
    const first = pairOf(lowKey, highKey).first;
    const tablet = blindedDeviceId(low.identity, first.id, 'tablet');
    const ahead = w.now() + 3_600_000;
    await w.vault(first.id).write(
      `devices/${tablet}/stopped.bin`,
      sealStopFile(
        { id: first.id, fileKey: first.fileKey },
        tablet,
        low.identity,
        {
          stopped: true,
          at: ahead,
          epoch: 2,
        },
      ),
    );
    await low.session.stopPeer(high.hex, w.place);
    await w.rounds([low, lowPhone, high], 2);
    assert.equal(peerInfo(high.session.snapshot()).peerStoppedAt, ahead);
    const phoneAgain = await w.device(lowKey, 'phone', true, lowPhone.kept);
    await phoneAgain.ownEngine.sync();
    await phoneAgain.session.addPeer(high.card);
    await w.rounds([phoneAgain, low, high], 2);
    assert.equal(peerInfo(high.session.snapshot()).peerStoppedAt, null);
  });

  it('shares again once the person who stopped adds the other back, though a device of theirs that stopped never returns and the relay replays the stop', async () => {
    const [lowKey, highKey] = lowerAndHigher();
    const w = world();
    const low = await w.device(lowKey, 'laptop', true);
    const lowPhone = await w.device(lowKey, 'phone', true);
    const high = await w.device(highKey, 'desk', true);
    await low.session.addPeer(high.card);
    await high.session.addPeer(low.card);
    await w.settle([low, lowPhone, high]);
    await w.rounds([low, lowPhone, high]);
    const firstId = pairOf(lowKey, highKey).first.id;
    const first = w.vault(firstId);
    await low.session.stopPeer(high.hex, w.place);
    await w.rounds([low, lowPhone, high], 2);
    assert.notEqual(peerInfo(high.session.snapshot()).peerStoppedAt, null);
    const stopOf = (device: string) =>
      `devices/${blindedDeviceId(low.identity, firstId, device)}/stopped.bin`;
    assert.ok(await first.read(stopOf('phone'), 4096));
    const replayed = await first.read(stopOf('laptop'), 4096);
    assert.ok(replayed);

    await low.session.addPeer(high.card);
    await w.rounds([low, high], 2);
    assert.equal(peerInfo(high.session.snapshot()).peerStoppedAt, null);
    await first.write(stopOf('laptop'), replayed);
    await w.rounds([high], 1);
    assert.notEqual(peerInfo(high.session.snapshot()).peerStoppedAt, null);
    await w.rounds([low, high], 2);
    assert.equal(peerInfo(high.session.snapshot()).peerStoppedAt, null);
    const back = await high.session.shareMeeting(
      setSummary(startMeeting('m-3', 'Back', 3_000), 'Shared again.'),
      'Back',
      low.hex,
    );
    await w.rounds([high, low], 2);
    assert.equal(
      (await low.session.note(high.hex, back.id)).summary,
      'Shared again.',
    );
    assert.deepEqual(
      notesIn(first.paths()).filter((path) => path.includes(back.id)),
      [],
    );
  });

  it('stops the share on the higher side for a kem.bin the lower side signed that doesn’t confirm', async () => {
    const [lowKey, highKey] = lowerAndHigher();
    const w = world();
    const high = await w.device(highKey, 'phone', false);
    const pair = pairOf(lowKey, highKey);
    await high.session.addPeer(identityCardV2(pair.low));
    await w.settle([high]);
    await w.rounds([high], 1);
    assert.equal(peerInfo(high.session.snapshot()).error, null);

    const confirm = pair.kem.confirm.slice();
    confirm[0] = (confirm[0] ?? 0) ^ 1;
    await w
      .vault(pair.first.id)
      .write(
        'devices/lower/kem.bin',
        sealKemFile(
          pair.firstFiles,
          pair.low,
          cardOf(identityCardV2(pair.high)),
          { ...pair.kem, confirm },
        ),
      );
    await w.rounds([high], 1);
    assert.match(
      peerInfo(high.session.snapshot()).error ?? '',
      /key file doesn’t match/,
    );
    assert.equal(
      peerInfo(high.session.snapshot()).protection.postQuantum,
      false,
    );
  });

  it('keeps this device’s first-vault copy until the peer’s own copy in the second vault holds it', async () => {
    const [lowKey, highKey] = lowerAndHigher();
    const w = world();
    const low = await w.device(lowKey, 'laptop', true);
    const high = await w.device(highKey, 'phone', true);
    await low.session.addPeer(high.card);
    await high.session.addPeer(low.card);
    const shared = await low.session.shareMeeting(
      setSummary(startMeeting('m-1', 'Before', 1_000), 'Written first.'),
      'Before',
      high.hex,
    );
    const pair = pairOf(lowKey, highKey);
    // The peer never sees this device's first-vault copy, so it holds no
    // copy of the note when it moves.
    const hiding: SharedPlace = {
      name: 'memory',
      open: async (vault) => {
        const files = await w.place.open(vault);
        return {
          ...files,
          list: async (prefix) =>
            (await files.list(prefix)).filter(
              (file) =>
                vault.id !== pair.first.id || !file.path.includes(shared.id),
            ),
        };
      },
    };
    const highRounds = async (count: number) => {
      for (let pass = 0; pass < count; pass++) {
        w.advance(1);
        await high.ownEngine.sync();
        await high.session.round(hiding);
        await high.ownEngine.sync();
        await w.rounds([low], 1);
      }
    };
    await w.settle([low, high]);
    await highRounds(6);
    assert.equal(peerInfo(low.session.snapshot()).protection.postQuantum, true);
    const first = w.vault(pair.first.id);
    const second = w.vault(pair.secondId);
    const mineInFirst = notePath(
      blindedDeviceId(pair.low, pair.first.id, 'laptop'),
      shared.id,
    );
    assert.ok(first.paths().includes(mineInFirst));

    const ownFolder = blindedDeviceId(pair.low, pair.secondId, 'laptop');
    const ownCopy = await second.read(notePath(ownFolder, shared.id), 1 << 24);
    assert.ok(ownCopy);
    const own = pair.notesBy(pair.low, pair.high);
    const plain = own.open(ownCopy, ownFolder, shared.id);
    assert.ok(plain);
    await second.write(
      notePath('another-own', shared.id),
      own.seal(plain, 'another-own', shared.id),
    );
    await w.rounds([low], 2);
    assert.ok(first.paths().includes(mineInFirst));

    const theirs = pair.notesBy(pair.high, pair.low);
    await second.write(
      notePath('peer-behind', shared.id),
      theirs.seal(
        saveNoteDocument(
          createNoteDocument(
            noteFromMeeting(
              setSummary(startMeeting('m-1', 'Before', 1_000), 'Older.'),
              'Before',
              shared.id,
              1_000,
            ),
          ),
        ),
        'peer-behind',
        shared.id,
      ),
    );
    await w.rounds([low], 2);
    assert.ok(first.paths().includes(mineInFirst));

    await highRounds(2);
    await high.session.editNote(
      low.hex,
      shared.id,
      'Read by the peer.',
      (await high.session.note(low.hex, shared.id)).version,
    );
    await highRounds(2);
    assert.ok(!first.paths().includes(mineInFirst));
  });

  it('stays stopped across a restart, and stopping it takes this device’s copies out of the second vault', async () => {
    const [lowKey, highKey] = lowerAndHigher();
    const w = world();
    const low = await w.device(lowKey, 'laptop', true);
    const high = await w.device(highKey, 'phone', true);
    await low.session.addPeer(high.card);
    await high.session.addPeer(low.card);
    await w.settle([low, high]);
    await w.rounds([low, high]);
    await low.session.shareMeeting(
      setSummary(startMeeting('m-1', 'Note', 1_000), 'Text.'),
      'Note',
      high.hex,
    );
    await w.rounds([low, high], 2);
    const pair = pairOf(lowKey, highKey);
    const secondFolder = `devices/${blindedDeviceId(pair.low, pair.secondId, 'laptop')}/`;
    const inSecond = () =>
      w
        .vault(pair.secondId)
        .paths()
        .filter((path) => path.startsWith(secondFolder));
    assert.equal(notesIn(inSecond()).length, 1);

    const forged: Identity = {
      ...pair.high,
      kemPublicKey: identityOf(randomKey()).kemPublicKey,
    };
    await w
      .vault(pair.first.id)
      .write('devices/forged/card.bin', sealCardFile(pair.firstFiles, forged));
    await w.rounds([low], 1);
    assert.match(
      peerInfo(low.session.snapshot()).error ?? '',
      /two different post-quantum keys/,
    );

    await w.vault(pair.first.id).remove('devices/forged/card.bin');
    const restarted = await w.device(lowKey, 'laptop', true, low.kept);
    await w.rounds([restarted], 1);
    assert.match(
      peerInfo(restarted.session.snapshot()).error ?? '',
      /two different post-quantum keys/,
    );
    assert.equal(notesIn(inSecond()).length, 1);

    await restarted.session.stopPeer(high.hex, w.place);
    assert.deepEqual(inSecond(), []);
  });

  it('forgets what another identity’s devices read when this device takes a new phrase', async () => {
    const [lowKey, highKey] = lowerAndHigher();
    const w = world();
    w.advance(Date.UTC(2026, 11, 1));
    const low = await w.device(lowKey, 'laptop', false);
    const high = await w.device(highKey, 'phone', false);
    await low.session.addPeer(high.cardV2);
    await high.session.addPeer(low.cardV2);
    await w.settle([low, high]);
    await w.rounds([low, high]);
    assert.deepEqual(
      peerInfo(high.session.snapshot()).protection.waitingFor,
      [],
    );

    const otherKey = randomKey();
    const other = identityOf(otherKey);
    await low.session.load({ key: otherKey, deviceId: 'laptop' });
    const ownEngine = await low.session.sharesEngine(
      { id: vaultIdOf(otherKey), key: otherKey, deviceId: 'laptop' },
      createMemoryTransport(),
      'memory',
    );
    assert.ok(ownEngine);
    await low.session.addPeer(high.cardV2);
    await high.session.addPeer(identityCardV2(other));
    const moved = { ...low, ownEngine };
    await w.rounds([moved, high]);
    const waiting = high.session.snapshot();
    assert.equal(waiting.status, 'ready');
    assert.deepEqual(
      waiting.status === 'ready'
        ? waiting.peers
            .find((peer) => peer.identity === identityHex(other.publicKey))
            ?.protection.waitingFor.includes(identityHex(other.publicKey))
        : null,
      true,
    );
  });

  it('stops a share on a relay that doesn’t know the new files’ paths', async () => {
    const [lowKey, highKey] = lowerAndHigher();
    const w = world();
    const low = await w.device(lowKey, 'laptop', false);
    const high = await w.device(highKey, 'phone', false);
    await low.session.addPeer(high.cardV2);
    await high.session.addPeer(low.cardV2);
    await w.rounds([low, high]);
    const old: SharedPlace = {
      name: 'old relay',
      open: async (vault) => {
        const opened = await w.place.open(vault);
        return {
          ...opened,
          remove: async (path) => {
            if (/\/(features|card|kem)\.bin$/.test(path)) {
              throw new RequestRefused('The relay answered 400', 400);
            }
            await opened.remove(path);
          },
        };
      },
    };
    await low.session.stopPeer(high.hex, old);
    const stopped = low.session.snapshot();
    assert.equal(stopped.status === 'ready' ? stopped.error : 'none', null);
  });

  it('counts a forgotten device again once its folder changes after the forgetting', async () => {
    const [lowKey, highKey] = lowerAndHigher();
    const w = world();
    w.advance(Date.UTC(2026, 11, 1));
    const low = await w.device(lowKey, 'laptop', false);
    const high = await w.device(highKey, 'phone', false);
    await low.session.addPeer(high.cardV2);
    await high.session.addPeer(low.cardV2);
    const vaultId = vaultIdOf(lowKey);
    const oldPhone = async () =>
      low.own.write(
        meetingPath('tablet', 'm1'),
        seal(
          fileKeyOf(lowKey),
          new Uint8Array([1]),
          meetingContext(vaultId, 'tablet', 'm1'),
        ),
      );
    await oldPhone();
    await w.settle([low, high]);
    await w.rounds([low, high]);
    const lowWaits = () =>
      peerInfo(high.session.snapshot()).protection.waitingFor.includes(low.hex);
    assert.equal(lowWaits(), true);

    await low.session.closeDevice('tablet');
    w.advance(8 * day);
    await w.rounds([low, high]);
    assert.equal(lowWaits(), false);

    w.advance(day);
    await oldPhone();
    await w.rounds([low, high]);
    assert.equal(lowWaits(), true);
  });

  it('takes nothing out of a second vault it never moved to, and opens none to look', async () => {
    const [lowKey, highKey] = lowerAndHigher();
    const w = world();
    const low = await w.device(lowKey, 'laptop', false);
    const high = await w.device(highKey, 'phone', false);
    await low.session.addPeer(high.cardV2);
    await high.session.addPeer(low.cardV2);
    await w.rounds([low, high], 2);
    const restarted = await w.device(lowKey, 'laptop', false, low.kept);
    const opened: string[] = [];
    const counting: SharedPlace = {
      name: 'memory',
      open: async (vault) => {
        opened.push(vault.id);
        return w.place.open(vault);
      },
    };
    await restarted.session.stopPeer(high.hex, counting);
    const pair = pairOf(lowKey, highKey);
    assert.deepEqual(opened, [pair.first.id]);
    const stopped = restarted.session.snapshot();
    assert.equal(stopped.status === 'ready' ? stopped.error : 'none', null);
  });

  it('goes on with the round when the relay refuses card.bin as a full vault', async () => {
    const [lowKey, highKey] = lowerAndHigher();
    const w = world();
    const full: SharedPlace = {
      name: 'memory',
      open: async (vault) => {
        const opened = await w.place.open(vault);
        return {
          ...opened,
          write: async (path, data) => {
            if (path.endsWith('/card.bin')) {
              throw new WritesRefused('The relay answered 507');
            }
            return opened.write(path, data);
          },
        };
      },
    };
    const low = await w.device(lowKey, 'laptop', true, undefined, full);
    const high = await w.device(highKey, 'phone', true);
    await low.session.addPeer(high.card);
    await high.session.addPeer(low.card);
    await w.settle([low, high]);
    await w.rounds([high, low], 3);
    const shared = await high.session.shareMeeting(
      setSummary(startMeeting('m-9', 'Full', 1_000), 'Still arrives.'),
      'Full',
      low.hex,
    );
    await w.rounds([high, low], 2);
    assert.equal(
      (await low.session.note(high.hex, shared.id)).summary,
      'Still arrives.',
    );
    assert.equal(peerInfo(low.session.snapshot()).error, null);
  });

  it('counts the grace after a move from when it happened, and keeps a warning, across restarts', async () => {
    const [lowKey, highKey] = lowerAndHigher();
    const w = world();
    const low = await w.device(lowKey, 'laptop', true);
    const high = await w.device(highKey, 'phone', true);
    await low.session.addPeer(high.card);
    await high.session.addPeer(low.card);
    await w.settle([low, high]);
    await w.rounds([low, high]);
    assert.equal(peerInfo(low.session.snapshot()).protection.postQuantum, true);

    w.advance(2 * day);
    const restarted = await w.device(lowKey, 'laptop', true, low.kept);
    await w.rounds([restarted], 1);
    const lateCard = parseIdentityCard(low.card);
    assert.ok(lateCard);
    const oldBuild = sharedNoteDocuments(
      oneToOneKeys(high.identity, oneToOneVault(high.identity, lateCard)),
    );
    await w
      .vault(pairOf(lowKey, highKey).first.id)
      .write(
        notePath('old-build', 'late-note'),
        oldBuild.seal(
          saveNoteDocument(
            createNoteDocument(
              noteFromMeeting(
                setSummary(startMeeting('m-3', 'Late', 3_000), 'Old build.'),
                'Late',
                'late-note',
                3_000,
              ),
            ),
          ),
          'old-build',
          'late-note',
        ),
      );
    await w.rounds([restarted], 1);
    assert.match(
      peerInfo(restarted.session.snapshot()).warning ?? '',
      /older Nod is still writing/,
    );
    const again = await w.device(lowKey, 'laptop', true, low.kept);
    await w.rounds([again], 1);
    assert.match(
      peerInfo(again.session.snapshot()).warning ?? '',
      /older Nod is still writing/,
    );
  });
});
