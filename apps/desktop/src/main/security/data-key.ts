import { mkdir, open, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { keyLength, randomKey } from '@nod/core/crypto';

export type Unwrapped = { plain: string; stale: boolean };

export type KeyWrap = {
  wrap: (plain: string) => Promise<Buffer>;
  unwrap: (data: Buffer) => Promise<Unwrapped>;
};

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

// The key that encrypts local files is itself kept encrypted by the OS
// keychain. A new key is only made when nothing exists that the old one
// encrypted, so a lost key file never silently orphans saved meetings.
export async function loadDataKey(
  file: string,
  keychain: KeyWrap,
  hasEncryptedData: () => Promise<boolean>,
): Promise<Buffer> {
  try {
    const { plain, stale } = await openKey(file, keychain);
    if (stale) {
      await rewrap(file, keychain, plain).catch(() => undefined);
    }
    return Buffer.from(plain, 'base64');
  } catch (error) {
    if (!isMissing(error)) {
      throw error;
    }
  }
  if (await hasEncryptedData()) {
    throw new Error('The key for saved meetings is missing');
  }
  const key = Buffer.from(randomKey());
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp`;
  await writeFile(temporary, await keychain.wrap(key.toString('base64')));
  await rename(temporary, file);
  return key;
}

async function openKey(file: string, keychain: KeyWrap) {
  const opened = await keychain.unwrap(await readFile(file));
  if (Buffer.from(opened.plain, 'base64').length !== keyLength) {
    throw new Error('The data key is damaged');
  }
  return opened;
}

// The keychain asks for a rewrap when its own key moved on. The old wrapping
// is the only copy of the key, so the new one must open before replacing it.
async function rewrap(file: string, keychain: KeyWrap, plain: string) {
  const temporary = `${file}.tmp`;
  const handle = await open(temporary, 'w');
  try {
    await handle.writeFile(await keychain.wrap(plain));
    await handle.sync();
  } finally {
    await handle.close();
  }
  const { plain: check } = await openKey(temporary, keychain);
  if (check !== plain) {
    throw new Error('The rewrapped data key doesn’t open');
  }
  await rename(temporary, file);
}
