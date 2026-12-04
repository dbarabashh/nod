import {
  fileKeyOf,
  fromHex,
  identityHex,
  open,
  openSigned,
  readSignedFileHeader,
  seal,
  sealSigned,
  toHex,
} from '../crypto/index.ts';
import type { SyncEngine, SyncStatus } from '../sync/engine.ts';
import { messageOf } from '../sync/engine.ts';
import {
  devicesPrefix,
  meetingContext,
  parseMeetingPath,
  parseSharesPath,
  sharesContext,
} from '../sync/layout.ts';
import type { RemoteFile, Transport } from '../sync/transport.ts';
import {
  clockSlackMs,
  encodeDeviceFeatures,
  encodePersonFeatures,
  featuresContext,
  featuresPathOf,
  featuresRewriteMs,
  parseDeviceFeatures,
  parseFeaturesPath,
  parsePersonFeatures,
  sharedFeaturesContext,
  type DeviceFeatures,
  type PersonFeatures,
} from './features.ts';
import type { SharedVaultKeys } from './vaults.ts';

const maxFeaturesBytes = 64 * 1024;
const maxProofBytes = 8 * 1024 * 1024;

function idle(): SyncStatus {
  return { lastSyncedAt: null, error: null, devices: 0 };
}

// A device folder counts as one of this person's devices only once a file in
// it opens under the vault's key with a context naming that folder, so a
// relay can't invent a device or move a real file into a made-up folder.
function proofFor(
  vaultId: string,
  path: string,
): { device: string; context: string } | null {
  const features = parseFeaturesPath(path);
  if (features) {
    return { device: features, context: featuresContext(vaultId, features) };
  }
  const shares = parseSharesPath(path);
  if (shares) {
    return { device: shares, context: sharesContext(vaultId, shares) };
  }
  const meeting = parseMeetingPath(path);
  return meeting
    ? {
        device: meeting.deviceId,
        context: meetingContext(vaultId, meeting.deviceId, meeting.meetingId),
      }
    : null;
}

// What a device leaving its person's vault writes in place of its features
// file, so the person's other devices stop waiting for it.
export function farewellFile(
  vault: { id: string; key: Uint8Array; deviceId: string },
  at: number,
): Uint8Array {
  return seal(
    fileKeyOf(vault.key),
    encodeDeviceFeatures({ reads: [], floors: [], at, left: true }),
    featuresContext(vault.id, vault.deviceId),
  );
}

// The features files of a person's own vault: this device's, written at
// least weekly and whenever what it says changes, and every other device's,
// read when its version changes.
export function createDeviceFeaturesEngine(options: {
  transport: Transport;
  vault: { id: string; key: Uint8Array; deviceId: string };
  // What this device writes; the time is set here.
  mine: () => Omit<DeviceFeatures, 'at'>;
  known: () => ReadonlySet<string>;
  // The latest closing of each closed device, and what to do when a file in
  // its folder proves it was used after that.
  closed?: () => ReadonlyMap<string, number>;
  onProof?: (device: string, changedAt: number) => void;
  onDevice: (device: string) => Promise<void>;
  onFile: (device: string, features: DeviceFeatures) => void;
  now: () => number;
}): SyncEngine {
  const { transport, vault } = options;
  const fileKey = fileKeyOf(vault.key);
  const read = new Map<string, string>();
  const tried = new Map<string, string>();
  // The newest time seen per device: a relay can serve an older file again
  // under a new version, and an older file may read more than a newer one.
  const newest = new Map<string, number>();
  // When a device last said it left: a file in its folder changed after that
  // brings it back, as after a closing.
  const leftAt = new Map<string, number>();
  let written: { body: string; at: number } | null = null;
  let status = idle();
  let stopped = false;
  // Device folders this engine has proven itself. The shares list may name
  // a new device before this engine sees its folder, so each folder is
  // proven once here too, for the rewrite a restored device waits on (0005);
  // a folder name nothing opens in costs no write.
  const proven = new Set<string>();

  // One file opened proves a folder, so each round reads at most one file a
  // folder: a first run would otherwise fetch the whole vault.
  async function prove(files: RemoteFile[]) {
    const known = new Set(options.known());
    const closed = new Map(options.closed?.() ?? []);
    for (const [device, at] of leftAt) {
      closed.set(device, Math.max(at, closed.get(device) ?? at));
    }
    const reopened = new Set<string>();
    for (const file of files) {
      const proof = proofFor(vault.id, file.path);
      if (!proof || tried.get(file.path) === file.version) {
        continue;
      }
      const closing = closed.get(proof.device);
      const reopens =
        closing !== undefined &&
        file.changedAt > closing &&
        !reopened.has(proof.device);
      if (known.has(proof.device) && !reopens && proven.has(proof.device)) {
        continue;
      }
      const data = await transport.read(file.path, maxProofBytes);
      if (!data) {
        continue;
      }
      tried.set(file.path, file.version);
      try {
        open(fileKey, data, proof.context);
      } catch {
        continue;
      }
      if (reopens) {
        reopened.add(proof.device);
        options.onProof?.(proof.device, file.changedAt);
      }
      if (!proven.has(proof.device)) {
        proven.add(proof.device);
        if (proof.device !== vault.deviceId) {
          // A new device folder gets a fresh sealed time from every device,
          // which a restored device's wait counts from (0005).
          written = null;
        }
      }
      if (known.has(proof.device)) {
        continue;
      }
      known.add(proof.device);
      await options.onDevice(proof.device);
    }
  }

  async function readOthers(files: RemoteFile[]) {
    for (const file of files) {
      const device = parseFeaturesPath(file.path);
      if (
        !device ||
        device === vault.deviceId ||
        read.get(file.path) === file.version
      ) {
        continue;
      }
      const data = await transport.read(file.path, maxFeaturesBytes);
      if (!data) {
        continue;
      }
      try {
        const parsed = parseDeviceFeatures(
          open(fileKey, data, featuresContext(vault.id, device)),
        );
        // A file from a clock ahead is read again once this clock catches
        // up, rather than left unread until it changes.
        if (!parsed || parsed.at <= options.now() + clockSlackMs) {
          read.set(file.path, file.version);
        }
        if (
          parsed &&
          parsed.at <= options.now() + clockSlackMs &&
          parsed.at > (newest.get(device) ?? -1)
        ) {
          newest.set(device, parsed.at);
          if (parsed.left) {
            leftAt.set(device, parsed.at);
          } else {
            leftAt.delete(device);
          }
          options.onFile(device, parsed);
          // A device waiting as a restored one since after this device last
          // wrote needs a newer file from it to go on (0005).
          if (
            parsed.waiting !== undefined &&
            written !== null &&
            parsed.waiting > written.at
          ) {
            written = null;
          }
        }
      } catch {
        read.set(file.path, file.version);
      }
    }
  }

  async function writeMine() {
    const mine = options.mine();
    const body = JSON.stringify(mine);
    const now = options.now();
    if (
      written &&
      written.body === body &&
      now - written.at < featuresRewriteMs
    ) {
      return;
    }
    const features = { ...mine, at: now };
    const version = await transport.write(
      featuresPathOf(vault.deviceId),
      seal(
        fileKey,
        encodeDeviceFeatures(features),
        featuresContext(vault.id, vault.deviceId),
      ),
    );
    if (version === null) {
      return;
    }
    written = { body, at: now };
    options.onFile(vault.deviceId, features);
  }

  return {
    sync: async (listed) => {
      if (stopped) {
        return;
      }
      try {
        const files = listed ?? (await transport.list(devicesPrefix()));
        const mine = featuresPathOf(vault.deviceId);
        // Another device of the person forgot this one and took its file
        // away; a device still in use says so again at once.
        if (!files.some((file) => file.path === mine)) {
          written = null;
        }
        await prove(files);
        await readOthers(files);
        await writeMine();
        status = { ...status, lastSyncedAt: options.now(), error: null };
      } catch (failure) {
        status = { ...status, error: messageOf(failure) };
      }
    },
    status: () => status,
    merged: (path) => read.get(path),
    stop: () => {
      stopped = true;
    },
    forget: (deviceId) => {
      for (const path of [...read.keys(), ...tried.keys()]) {
        if (path.startsWith(`devices/${deviceId}/`)) {
          read.delete(path);
          tried.delete(path);
        }
      }
    },
  };
}

// What this person reads, stated in a shared vault by each of their devices
// that syncs it: a version 2 file any member may write, readers included.
export function createSharedFeaturesEngine(options: {
  transport: Transport;
  vault: SharedVaultKeys;
  deviceId: string;
  // Null while this device has no statement to make yet.
  mine: () => string[] | null;
  onStatement: (
    identity: string,
    device: string,
    features: PersonFeatures,
  ) => void;
  now: () => number;
}): SyncEngine {
  const { transport, vault, deviceId } = options;
  const read = new Map<string, string>();
  const newest = new Map<string, number>();
  let written: { body: string; at: number } | null = null;
  let status = idle();
  let stopped = false;

  async function readOthers(files: RemoteFile[]) {
    for (const file of files) {
      const device = parseFeaturesPath(file.path);
      if (
        !device ||
        device === deviceId ||
        read.get(file.path) === file.version
      ) {
        continue;
      }
      const data = await transport.read(file.path, maxFeaturesBytes);
      if (!data) {
        continue;
      }
      read.set(file.path, file.version);
      try {
        const header = readSignedFileHeader(data);
        const fileKey = vault.fileKeyFor(toHex(header.keyId));
        if (!fileKey) {
          continue;
        }
        const parsed = parsePersonFeatures(
          openSigned(fileKey, data, sharedFeaturesContext(vault.id, device))
            .plain,
        );
        if (parsed && parsed.at > options.now() + clockSlackMs) {
          read.delete(file.path);
        }
        const identity = identityHex(header.identity);
        const key = `${identity}:${device}`;
        if (
          parsed &&
          parsed.at <= options.now() + clockSlackMs &&
          parsed.at > (newest.get(key) ?? -1)
        ) {
          newest.set(key, parsed.at);
          options.onStatement(identity, device, parsed);
        }
      } catch {
        continue;
      }
    }
  }

  async function writeMine() {
    const reads = options.mine();
    const current = vault.current();
    if (reads === null || !current) {
      return;
    }
    const body = JSON.stringify(reads);
    const now = options.now();
    if (
      written &&
      written.body === body &&
      now - written.at < featuresRewriteMs
    ) {
      return;
    }
    const features = { reads, at: now };
    const version = await transport.write(
      featuresPathOf(deviceId),
      sealSigned(
        current.fileKey,
        fromHex(current.keyId),
        vault.identity,
        encodePersonFeatures(features),
        sharedFeaturesContext(vault.id, deviceId),
      ),
    );
    if (version === null) {
      return;
    }
    written = { body, at: now };
    options.onStatement(
      identityHex(vault.identity.publicKey),
      deviceId,
      features,
    );
  }

  return {
    sync: async (listed) => {
      if (stopped) {
        return;
      }
      try {
        const files = listed ?? (await transport.list(devicesPrefix()));
        await readOthers(files);
        await writeMine();
        status = { ...status, lastSyncedAt: options.now(), error: null };
      } catch (failure) {
        status = { ...status, error: messageOf(failure) };
      }
    },
    status: () => status,
    merged: (path) => read.get(path),
    stop: () => {
      stopped = true;
    },
    forget: (device) => {
      for (const path of read.keys()) {
        if (path.startsWith(`devices/${device}/`)) {
          read.delete(path);
        }
      }
    },
    recheck: () => {
      read.clear();
    },
  };
}
