import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { isSyncId } from '@nod/core/sync';
import { keyLength, vaultIdOf } from '@nod/core/crypto';
import type { KeyWrap } from '../security/data-key.ts';
import { writeAtomically } from '../storage/write-atomically.ts';

export type TransportSettings =
  | { kind: 'folder'; folder: string }
  | { kind: 'relay'; url: string };

export type Vault = {
  id: string;
  key: Uint8Array;
  deviceId: string;
  transport: TransportSettings | null;
  recoveryConfirmed: boolean;
  closed: boolean;
  // The key and device id this device had under its previous phrase, kept
  // only while that identity's teams are still being handed to this one: a
  // change of phrase that stops part way (a crash, a quit, a relay that
  // failed) is finished by later rounds. The device id names the copies the
  // old identity published.
  handingOver?: HandingOver | null;
  // The words were entered on this device and sharing hasn't yet loaded
  // them with a folder or relay, where it waits as a restored device (0005).
  restorePending?: boolean;
};

export type HandingOver = { key: Uint8Array; deviceId: string };

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

function field(value: object, key: string): unknown {
  return Reflect.get(value, key);
}

function parseTransport(raw: unknown): TransportSettings | null {
  if (typeof raw !== 'object' || raw === null) {
    return null;
  }
  const kind = field(raw, 'kind');
  const folder = field(raw, 'folder');
  const url = field(raw, 'url');
  if (kind === 'folder' && typeof folder === 'string') {
    return { kind, folder };
  }
  if (kind === 'relay' && typeof url === 'string') {
    return { kind, url };
  }
  return null;
}

export function createSyncSettings(options: {
  directory: string;
  keychain: KeyWrap;
}) {
  const settingsFile = path.join(options.directory, 'sync.json');

  async function wrapKey(key: Uint8Array): Promise<string> {
    return Buffer.from(
      await options.keychain.wrap(Buffer.from(key).toString('base64')),
    ).toString('base64');
  }

  // A damaged old key only stops a hand-over from finishing; it never
  // makes the vault itself unreadable.
  async function handingOverOf(
    stored: unknown,
  ): Promise<{ handingOver?: HandingOver }> {
    if (typeof stored !== 'object' || stored === null) {
      return {};
    }
    const key = field(stored, 'key');
    const deviceId = field(stored, 'deviceId');
    if (
      typeof key !== 'string' ||
      typeof deviceId !== 'string' ||
      !isSyncId(deviceId)
    ) {
      return {};
    }
    try {
      return { handingOver: { key: await unwrapKey(key), deviceId } };
    } catch {
      return {};
    }
  }

  async function unwrapKey(wrapped: string): Promise<Uint8Array> {
    const { plain } = await options.keychain.unwrap(
      Buffer.from(wrapped, 'base64'),
    );
    const key = Buffer.from(plain, 'base64');
    if (key.length !== keyLength) {
      throw new Error('The sync key is damaged');
    }
    return key;
  }
  let writing: Promise<void> = Promise.resolve();

  return {
    load: async (): Promise<Vault | null> => {
      let raw: unknown;
      try {
        raw = JSON.parse(await readFile(settingsFile, 'utf8'));
      } catch (error) {
        if (isMissing(error)) {
          return null;
        }
        throw error;
      }
      if (typeof raw !== 'object' || raw === null) {
        throw new Error('Sync settings are damaged');
      }
      const deviceId = field(raw, 'deviceId');
      const storedTransport = field(raw, 'transport');
      const transport = parseTransport(storedTransport);
      if (
        typeof deviceId !== 'string' ||
        !isSyncId(deviceId) ||
        (storedTransport !== null && !transport)
      ) {
        throw new Error('Sync settings are damaged');
      }
      const wrapped = field(raw, 'key');
      if (typeof wrapped !== 'string') {
        throw new Error('Sync settings are damaged');
      }
      const key = await unwrapKey(wrapped);
      const previous = field(raw, 'handingOver');
      return {
        id: vaultIdOf(key),
        key,
        deviceId,
        transport,
        recoveryConfirmed: field(raw, 'recoveryConfirmed') === true,
        closed: field(raw, 'closed') === true,
        ...(await handingOverOf(previous)),
        ...(field(raw, 'restorePending') === true
          ? { restorePending: true }
          : {}),
      };
    },
    // One file holds the wrapped key and everything tied to it, so a failed
    // write can never pair a new key with another vault's settings.
    save: (vault: Vault) => {
      const write = writing.then(() => persist(vault));
      writing = write.catch(() => undefined);
      return write;
    },
  };

  async function persist(vault: Vault) {
    const key = await wrapKey(vault.key);
    const handingOverKey = vault.handingOver
      ? await wrapKey(vault.handingOver.key)
      : null;
    await writeAtomically(
      settingsFile,
      JSON.stringify({
        key,
        handingOver: vault.handingOver
          ? {
              key: handingOverKey,
              deviceId: vault.handingOver.deviceId,
            }
          : null,
        deviceId: vault.deviceId,
        transport: vault.transport,
        recoveryConfirmed: vault.recoveryConfirmed,
        closed: vault.closed,
        ...(vault.restorePending ? { restorePending: true } : {}),
      }),
    );
  }
}

export type SyncSettings = ReturnType<typeof createSyncSettings>;
