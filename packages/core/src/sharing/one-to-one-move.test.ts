import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import {
  identityCard,
  identityHex,
  identityOf,
  kemKeyHash,
  parseIdentityCard,
  sealCardFile,
  sealStopFile,
} from '../crypto/index.ts';
import { notePath } from '../sync/layout.ts';
import { createMemoryTransport } from '../sync/testing/index.ts';
import type { Transport } from '../sync/transport.ts';
import { createNoteDocument, saveNoteDocument } from './note-document.ts';
import {
  cardPath,
  createFirstCopyRelease,
  createMoveReader,
  stoppedPath,
} from './one-to-one-move.ts';
import { oneToOneKeys, oneToOneVault, sharedNoteDocuments } from './vaults.ts';

const alice = identityOf(new Uint8Array(32).fill(1));
const bob = identityOf(new Uint8Array(32).fill(2));

function cardOf(text: string) {
  const card = parseIdentityCard(text);
  assert.ok(card);
  return card;
}

// A place that fails the first read of one path, as a dropped connection
// does.
function failingOnce(files: Transport, path: string): Transport {
  let failed = false;
  return {
    ...files,
    read: async (at, maxBytes) => {
      if (at === path && !failed) {
        failed = true;
        throw new Error('The relay can’t be reached');
      }
      return files.read(at, maxBytes);
    },
  };
}

const vaultOfAlice = oneToOneVault(alice, cardOf(identityCard(bob)));
const vaultOfBob = oneToOneVault(bob, cardOf(identityCard(alice)));
const note = {
  id: 'n-1',
  title: 'Plan',
  summary: 'Ship it.',
  sharedAt: 1_000,
};

describe('the move reader', () => {
  it('reads a file again when the place failed to answer for it', async () => {
    const files = createMemoryTransport();
    const path = cardPath('bob-phone');
    await files.write(
      path,
      sealCardFile({ id: vaultOfAlice.id, fileKey: vaultOfAlice.fileKey }, bob),
    );
    const reader = createMoveReader({
      transport: failingOnce(files, path),
      vault: { id: vaultOfAlice.id, fileKey: vaultOfAlice.fileKey },
      identity: alice,
      peer: cardOf(identityCard(bob)),
    });
    const listed = await files.list('devices/');
    await assert.rejects(reader.read(listed), /can’t be reached/);
    const found = await reader.read(listed);
    assert.deepEqual([...found.cards.keys()], [kemKeyHash(bob.kemPublicKey)]);
  });
});

describe('stopped.bin in the move reader', () => {
  it('takes each person’s event of the highest epoch whatever its time, a stop winning a tie, and skips one moved to another folder', async () => {
    const files = createMemoryTransport();
    const vault = { id: vaultOfAlice.id, fileKey: vaultOfAlice.fileKey };
    const put = (
      folder: string,
      by: typeof bob,
      event: { stopped: boolean; at: number; epoch: number },
    ) =>
      files.write(stoppedPath(folder), sealStopFile(vault, folder, by, event));
    const reader = createMoveReader({
      transport: files,
      vault,
      identity: alice,
      peer: cardOf(identityCard(bob)),
    });
    await put('bob-laptop', bob, { stopped: false, at: 10, epoch: 3 });
    await put('bob-phone', bob, { stopped: true, at: 900, epoch: 2 });
    await put('alice-laptop', alice, { stopped: true, at: 30, epoch: 2 });
    let found = await reader.read(await files.list('devices/'));
    assert.equal(found.stoppedAt, null);
    assert.deepEqual(found.own, { stopped: true, at: 30, epoch: 2 });

    await put('bob-phone', bob, { stopped: true, at: 5, epoch: 3 });
    await put('alice-tablet', alice, { stopped: false, at: 99, epoch: 1 });
    found = await reader.read(await files.list('devices/'));
    assert.equal(found.stoppedAt, 5);
    assert.deepEqual(found.own, { stopped: true, at: 30, epoch: 2 });

    await put('bob-laptop', bob, { stopped: false, at: 1, epoch: 4 });
    await files.write(
      stoppedPath('bob-moved'),
      sealStopFile(vault, 'bob-phone', bob, {
        stopped: true,
        at: 90,
        epoch: 9,
      }),
    );
    found = await reader.read(await files.list('devices/'));
    assert.equal(found.stoppedAt, null);
  });
});

describe('releasing first-vault copies', () => {
  it('checks a pairing again when the place failed to answer for it', async () => {
    const first = createMemoryTransport();
    const second = createMemoryTransport();
    const document = saveNoteDocument(createNoteDocument(note));
    const mine = sharedNoteDocuments(oneToOneKeys(alice, vaultOfAlice));
    const theirs = sharedNoteDocuments(oneToOneKeys(bob, vaultOfBob));
    const ownPath = notePath('alice-laptop', note.id);
    const peerPath = notePath('bob-phone', note.id);
    await first.write(ownPath, mine.seal(document, 'alice-laptop', note.id));
    await second.write(peerPath, theirs.seal(document, 'bob-phone', note.id));
    const release = createFirstCopyRelease({
      peer: identityHex(bob.publicKey),
      first: { transport: first, documents: mine, deviceId: 'alice-laptop' },
      second: {
        transport: failingOnce(second, peerPath),
        documents: mine,
        deviceId: 'alice-tablet',
      },
    });
    const firstFiles = await first.list('devices/');
    const secondFiles = await second.list('devices/');
    await assert.rejects(release(firstFiles, secondFiles), /can’t be reached/);
    assert.deepEqual(first.paths(), [ownPath]);
    await release(firstFiles, secondFiles);
    assert.deepEqual(first.paths(), []);
  });
});
