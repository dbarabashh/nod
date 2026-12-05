import {
  identityHex,
  kemKeyHash,
  openCardFile,
  openStopFile,
  readKemFile,
  readSignedFileHeader,
  type Identity,
  type IdentityCard,
  type OneToOneVaultFiles,
  type ShareEvent,
} from '../crypto/index.ts';
import { maxDocumentBytes, type SyncDocuments } from '../sync/engine.ts';
import { parseNotePath } from '../sync/layout.ts';
import type { RemoteFile, Transport } from '../sync/transport.ts';
import {
  noteIncludes,
  type NoteDocument,
  type NoteState,
} from './note-document.ts';
import { maxCardFileBytes } from './relay/rules.ts';

export function cardPath(deviceId: string): string {
  return `devices/${deviceId}/card.bin`;
}

export function kemPath(deviceId: string): string {
  return `devices/${deviceId}/kem.bin`;
}

export function stoppedPath(deviceId: string): string {
  return `devices/${deviceId}/stopped.bin`;
}

const cardFile = /^devices\/([A-Za-z0-9_-]{1,64})\/card\.bin$/;
const kemFile = /^devices\/([A-Za-z0-9_-]{1,64})\/kem\.bin$/;
const stopFile = /^devices\/([A-Za-z0-9_-]{1,64})\/stopped\.bin$/;

export type MoveFindings = {
  // Every version 2 card of the peer found, one per KEM key, by its hash.
  cards: Map<string, IdentityCard>;
  // The second vault's root key, from the lower identity's `kem.bin`; only
  // the higher identity can open one.
  rootKey2: Uint8Array | null;
  // A `kem.bin` the lower identity signed for this vault that doesn't
  // confirm, which stops the share.
  mismatch: boolean;
  // Every `kem.bin` listed now, for the lower identity to check one of its
  // own is there.
  kemFiles: Uint8Array[];
  // When the peer stopped the share, if the newest event in a
  // `stopped.bin` of theirs listed now is a stop; null otherwise.
  stoppedAt: number | null;
  // The newest event in a `stopped.bin` this person's devices left.
  own: ShareEvent | null;
};

function newer(a: ShareEvent | null, b: ShareEvent | null): ShareEvent | null {
  if (!a || !b) {
    return a ?? b;
  }
  // A stop and a resume of the same epoch (two devices of the person
  // editing at once) leave the share stopped.
  if (b.epoch !== a.epoch) {
    return b.epoch > a.epoch ? b : a;
  }
  if (b.stopped !== a.stopped) {
    return b.stopped ? b : a;
  }
  return b.at > a.at ? b : a;
}

export type MoveReader = {
  read: (files: RemoteFile[]) => Promise<MoveFindings>;
};

// What the two people published in the first one-to-one vault for the move
// (0005). Each version of a file is read once, and counts as read only once
// the place answered.
export function createMoveReader(options: {
  transport: Transport;
  vault: OneToOneVaultFiles;
  identity: Identity;
  peer: IdentityCard;
}): MoveReader {
  const { transport, vault, identity, peer } = options;
  const read = new Map<string, { version: string; data: Uint8Array | null }>();
  const stops = new Map<
    string,
    { version: string; peer: ShareEvent | null; own: ShareEvent | null }
  >();
  const cards = new Map<string, IdentityCard>();
  let rootKey2: Uint8Array | null = null;
  let mismatch = false;
  return {
    read: async (files) => {
      const kemFiles: Uint8Array[] = [];
      let peerEvent: ShareEvent | null = null;
      let own: ShareEvent | null = null;
      for (const file of files) {
        const folder = stopFile.exec(file.path)?.[1];
        if (folder !== undefined) {
          let stop = stops.get(file.path);
          if (stop?.version !== file.version) {
            const data = await transport.read(file.path, maxCardFileBytes);
            stop = {
              version: file.version,
              peer: data && openStopFile(vault, folder, peer.publicKey, data),
              own:
                data && openStopFile(vault, folder, identity.publicKey, data),
            };
            stops.set(file.path, stop);
          }
          peerEvent = newer(peerEvent, stop.peer);
          own = newer(own, stop.own);
          continue;
        }
        const isCard = cardFile.test(file.path);
        const isKem = kemFile.test(file.path);
        if (!isCard && !isKem) {
          continue;
        }
        const known = read.get(file.path);
        if (known?.version === file.version) {
          if (isKem && known.data) {
            kemFiles.push(known.data);
          }
          continue;
        }
        const data = await transport.read(file.path, maxCardFileBytes);
        read.set(file.path, { version: file.version, data });
        if (!data) {
          continue;
        }
        if (isCard) {
          const opened = openCardFile(vault, peer.publicKey, data);
          if (opened?.card.kemPublicKey) {
            cards.set(kemKeyHash(opened.card.kemPublicKey), opened.card);
          }
          continue;
        }
        kemFiles.push(data);
        const reading = readKemFile(vault, identity, peer, data);
        if (reading.kind === 'opened') {
          rootKey2 ??= reading.rootKey2;
        } else if (reading.kind === 'mismatch') {
          mismatch = true;
        }
      }
      return {
        cards: new Map(cards),
        rootKey2,
        mismatch,
        kemFiles,
        stoppedAt: peerEvent?.stopped ? peerEvent.at : null,
        own,
      };
    },
  };
}

type ReadNote = { document: NoteDocument; state: NoteState };

async function readNote(
  transport: Transport,
  documents: SyncDocuments<NoteDocument, NoteState>,
  path: string,
  publisher: string | null,
): Promise<ReadNote | null> {
  const parsed = parseNotePath(path);
  const sealed = parsed && (await transport.read(path, maxDocumentBytes));
  if (!parsed || !sealed) {
    return null;
  }
  try {
    if (
      publisher !== null &&
      identityHex(readSignedFileHeader(sealed).identity) !== publisher
    ) {
      return null;
    }
  } catch {
    return null;
  }
  const plain = documents.open(sealed, parsed.deviceId, parsed.noteId);
  const loaded = plain && documents.load(plain);
  return loaded && loaded.id === parsed.noteId
    ? { document: loaded.document, state: loaded.state }
    : null;
}

// After the move, this device's copies in the first vault go once the peer's
// copy of the same note in the second vault holds every change they hold, or
// the peer deleted it there. Each pairing of versions is checked once.
export function createFirstCopyRelease(options: {
  peer: string;
  first: {
    transport: Transport;
    documents: SyncDocuments<NoteDocument, NoteState>;
    deviceId: string;
  };
  second: {
    transport: Transport;
    documents: SyncDocuments<NoteDocument, NoteState>;
    deviceId: string;
  };
}): (firstFiles: RemoteFile[], secondFiles: RemoteFile[]) => Promise<void> {
  const { peer, first, second } = options;
  const checked = new Map<string, string>();
  return async (firstFiles, secondFiles) => {
    for (const file of firstFiles) {
      const own = parseNotePath(file.path);
      if (!own || own.deviceId !== first.deviceId) {
        continue;
      }
      const copies = secondFiles.filter((candidate) => {
        const parsed = parseNotePath(candidate.path);
        return (
          parsed !== null &&
          parsed.noteId === own.noteId &&
          parsed.deviceId !== second.deviceId
        );
      });
      if (copies.length === 0) {
        continue;
      }
      const pairing = [
        file.version,
        ...copies.map((copy) => `${copy.path}@${copy.version}`),
      ].join();
      if (checked.get(file.path) === pairing) {
        continue;
      }
      const mine = await readNote(
        first.transport,
        first.documents,
        file.path,
        null,
      );
      if (!mine) {
        checked.set(file.path, pairing);
        continue;
      }
      for (const copy of copies) {
        const theirs = await readNote(
          second.transport,
          second.documents,
          copy.path,
          peer,
        );
        if (
          theirs &&
          (theirs.state.kind === 'deleted' ||
            noteIncludes(theirs.document, mine.document))
        ) {
          await first.transport.remove(file.path);
          break;
        }
      }
      checked.set(file.path, pairing);
    }
  };
}
