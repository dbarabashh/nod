import { sameHeads, type Cipher, type MergedOf } from '../meetings/index.ts';
import {
  addClosedDevice,
  addMovedPeer,
  addPeer,
  addPeerKem,
  addSecondKey,
  addSharesDevice,
  addTeam,
  addTeamFloor,
  addDroppedFloor,
  createSharesDocument,
  leaveTeam,
  loadSharesDocument,
  mergeSharesDocuments,
  readSharesDocument,
  readSharesSets,
  saveSharesDocument,
  sharesId,
  stopPeer,
  recordPeerEvent,
  type Shares,
  type SharesSets,
  type TeamEntry,
  type SharesDocument,
} from './shares-document.ts';
import {
  createSingleDocumentStore,
  type SingleDocumentKind,
  type SingleFile,
} from './single-document-store.ts';

// The one file that holds whom this person shares with, sealed with the same
// local key as meetings; each app keeps it over its own filesystem.
export type SharesFile = SingleFile;

export type SharesStore = {
  load: () => Promise<Shares>;
  shares: () => Shares;
  addPeer: (card: string) => Promise<Shares>;
  stopPeer: (identity: string, at: number) => Promise<Shares>;
  recordPeerEvent: (
    identity: string,
    event: { stopped: boolean; at: number; epoch: number },
  ) => Promise<Shares>;
  addTeam: (vaultId: string, entry: TeamEntry) => Promise<Shares>;
  leaveTeam: (vaultId: string, at: number) => Promise<Shares>;
  sets: () => SharesSets;
  addDevice: (device: string, seenAt: number) => Promise<SharesSets>;
  addClosedDevice: (device: string, at: number) => Promise<SharesSets>;
  addMovedPeer: (identity: string, at: number) => Promise<SharesSets>;
  addPeerKem: (identity: string, kemSha256Hex: string) => Promise<SharesSets>;
  addSecondKey: (
    identity: string,
    rootKey2Hex: string,
    at: number,
  ) => Promise<SharesSets>;
  addTeamFloor: (vaultId: string, recordId: string) => Promise<SharesSets>;
  addDroppedFloor: (vaultId: string, recordId: string) => Promise<SharesSets>;
  ids: () => string[];
  document: (id: string) => SharesDocument | undefined;
  merge: (id: string, remote: SharesDocument) => MergedOf<Shares>;
};

const sharesKind: SingleDocumentKind<SharesDocument, Shares> = {
  name: 'shares',
  id: sharesId,
  context: 'nod:shares',
  create: createSharesDocument,
  read: readSharesDocument,
  empty: () => ({ peers: [], teams: [] }),
  merge: mergeSharesDocuments,
  same: sameHeads,
  save: saveSharesDocument,
  load: loadSharesDocument,
};

export function createSharesStore(options: {
  file: SharesFile;
  cipher: Cipher;
}): SharesStore {
  const store = createSingleDocumentStore({ ...options, kind: sharesKind });
  async function addToSets(
    add: (current: SharesDocument) => SharesDocument,
  ): Promise<SharesSets> {
    await store.change(add);
    return sets();
  }
  // Read from the copy last written, which holds every change this store
  // has awaited.
  function sets(): SharesSets {
    return readSharesSets(store.document(sharesId) ?? createSharesDocument());
  }
  return {
    load: store.load,
    shares: store.state,
    addPeer: (card) => store.change((current) => addPeer(current, card)),
    stopPeer: (identity, at) =>
      store.change((current) => stopPeer(current, identity, at)),
    recordPeerEvent: (identity, event) =>
      store.change((current) => recordPeerEvent(current, identity, event)),
    addTeam: (vaultId, entry) =>
      store.change((current) => addTeam(current, vaultId, entry)),
    leaveTeam: (vaultId, at) =>
      store.change((current) => leaveTeam(current, vaultId, at)),
    sets,
    addDevice: (device, seenAt) =>
      addToSets((current) => addSharesDevice(current, device, seenAt)),
    addClosedDevice: (device, at) =>
      addToSets((current) => addClosedDevice(current, device, at)),
    addMovedPeer: (identity, at) =>
      addToSets((current) => addMovedPeer(current, identity, at)),
    addPeerKem: (identity, kemSha256Hex) =>
      addToSets((current) => addPeerKem(current, identity, kemSha256Hex)),
    addSecondKey: (identity, rootKey2Hex, at) =>
      addToSets((current) => addSecondKey(current, identity, rootKey2Hex, at)),
    addTeamFloor: (vaultId, recordId) =>
      addToSets((current) => addTeamFloor(current, vaultId, recordId)),
    addDroppedFloor: (vaultId, recordId) =>
      addToSets((current) => addDroppedFloor(current, vaultId, recordId)),
    ids: store.ids,
    document: store.document,
    merge: store.merge,
  };
}
