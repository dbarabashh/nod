import { strict as assert } from 'node:assert';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { useTempDir } from '../testing/temp-dir.ts';
import { loadDataKey, type KeyWrap } from './data-key.ts';

const reversing: KeyWrap = {
  wrap: async (plain) => Buffer.from(plain).reverse(),
  unwrap: async (data) => ({
    plain: Buffer.from(data).reverse().toString(),
    stale: false,
  }),
};

describe('loadDataKey', () => {
  const dir = useTempDir('data-key-');
  const file = () => join(dir(), 'keys', 'data.key');

  it('makes a key once and returns the same key afterwards, wrapped on disk', async () => {
    const first = await loadDataKey(file(), reversing, async () => false);
    const second = await loadDataKey(file(), reversing, async () => true);
    assert.equal(first.length, 32);
    assert.deepEqual(second, first);
    assert.equal(
      (await readFile(file())).includes(first.toString('base64')),
      false,
    );
  });

  it('refuses to make a new key while meetings encrypted with the old one exist', async () => {
    await assert.rejects(
      loadDataKey(file(), reversing, async () => true),
      /missing/,
    );
  });

  const rotated: KeyWrap = {
    wrap: async (plain) => Buffer.from(`new:${plain}`),
    unwrap: async (data) => {
      const text = data.toString();
      return text.startsWith('new:')
        ? { plain: text.slice(4), stale: false }
        : { plain: Buffer.from(data).reverse().toString(), stale: true };
    },
  };

  it('rewraps the key when the keychain asks for it', async () => {
    const first = await loadDataKey(file(), reversing, async () => false);
    const before = await readFile(file());
    const second = await loadDataKey(file(), rotated, async () => true);
    assert.deepEqual(second, first);
    assert.equal(
      (await readFile(file())).toString(),
      `new:${first.toString('base64')}`,
    );
    assert.notDeepEqual(await readFile(file()), before);
  });

  it('keeps the old wrapping when the new one doesn’t open', async () => {
    const first = await loadDataKey(file(), reversing, async () => false);
    const before = await readFile(file());
    const broken: KeyWrap = {
      wrap: async () => Buffer.from('garbage'),
      unwrap: async (data) => ({
        plain: Buffer.from(data).reverse().toString(),
        stale: true,
      }),
    };
    assert.deepEqual(
      await loadDataKey(file(), broken, async () => true),
      first,
    );
    assert.deepEqual(await readFile(file()), before);
  });

  it('keeps the old wrapping when the new one opens to a different key', async () => {
    const first = await loadDataKey(file(), reversing, async () => false);
    const before = await readFile(file());
    const other = Buffer.alloc(32, 7).toString('base64');
    const swapped: KeyWrap = {
      wrap: async () => Buffer.from(`other:${other}`),
      unwrap: async (data) => {
        const text = data.toString();
        return text.startsWith('other:')
          ? { plain: text.slice(6), stale: false }
          : { plain: Buffer.from(data).reverse().toString(), stale: true };
      },
    };
    assert.deepEqual(
      await loadDataKey(file(), swapped, async () => true),
      first,
    );
    assert.deepEqual(await readFile(file()), before);
  });

  it('refuses a damaged key instead of replacing it', async () => {
    await loadDataKey(file(), reversing, async () => false);
    await writeFile(file(), await reversing.wrap('c2hvcnQ='));
    await assert.rejects(
      loadDataKey(file(), reversing, async () => false),
      /damaged/,
    );
  });
});
