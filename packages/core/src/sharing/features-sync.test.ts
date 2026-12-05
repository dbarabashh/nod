import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import {
  fileKeyOf,
  identityHex,
  identityOf,
  parseIdentityCard,
  identityCard,
  seal,
  vaultIdOf,
} from '../crypto/index.ts';
import { meetingContext, meetingPath } from '../sync/layout.ts';
import { createMemoryTransport } from '../sync/testing/index.ts';
import { featuresContext } from './features.ts';
import {
  createDeviceFeaturesEngine,
  createSharedFeaturesEngine,
  farewellFile,
} from './features-sync.ts';
import type { DeviceFeatures, PersonFeatures } from './features.ts';
import { oneToOneKeys, oneToOneVault } from './vaults.ts';

const day = 24 * 60 * 60 * 1000;
const key = new Uint8Array(32).fill(3);
const vaultId = vaultIdOf(key);

function device(
  transport: ReturnType<typeof createMemoryTransport>,
  deviceId: string,
  clock: { now: number },
  reads: string[] = ['card:v2'],
) {
  const known = new Set<string>();
  const files = new Map<string, DeviceFeatures>();
  const engine = createDeviceFeaturesEngine({
    transport,
    vault: { id: vaultId, key, deviceId },
    mine: () => ({ reads, floors: [] }),
    known: () => known,
    onDevice: async (found) => {
      known.add(found);
    },
    onFile: (found, features) => {
      files.set(found, features);
    },
    now: () => clock.now,
  });
  return { engine, known, files };
}

describe('features files in a person’s own vault', () => {
  it('writes its own, reads the others’, and knows a device only by a file sealed for its folder', async () => {
    const transport = createMemoryTransport();
    const clock = { now: Date.UTC(2026, 11, 1) };
    const laptop = device(transport, 'laptop', clock, ['card:v2', 'wrap:v2']);
    const phone = device(transport, 'phone', clock);
    await laptop.engine.sync();
    await phone.engine.sync();
    await laptop.engine.sync();
    assert.deepEqual([...laptop.known].sort(), ['laptop', 'phone']);
    assert.deepEqual(laptop.files.get('phone')?.reads, ['card:v2']);
    assert.equal(laptop.files.get('phone')?.at, clock.now);

    const fileKey = fileKeyOf(key);
    await transport.write(
      meetingPath('tablet', 'm1'),
      seal(
        fileKey,
        new Uint8Array([1]),
        meetingContext(vaultId, 'tablet', 'm1'),
      ),
    );
    await transport.write(
      meetingPath('ghost', 'm1'),
      seal(
        fileKey,
        new Uint8Array([1]),
        meetingContext(vaultId, 'tablet', 'm1'),
      ),
    );
    await transport.write(
      'devices/fake/features.bin',
      seal(fileKey, new Uint8Array([1]), featuresContext(vaultId, 'phone')),
    );
    await laptop.engine.sync();
    assert.deepEqual([...laptop.known].sort(), ['laptop', 'phone', 'tablet']);
    assert.equal(laptop.files.has('fake'), false);
  });

  it('writes again when what it says changes, or after a week', async () => {
    const transport = createMemoryTransport();
    const clock = { now: Date.UTC(2026, 11, 1) };
    const reads = ['card:v2'];
    const files = new Map<string, DeviceFeatures>();
    const engine = createDeviceFeaturesEngine({
      transport,
      vault: { id: vaultId, key, deviceId: 'laptop' },
      mine: () => ({ reads: [...reads], floors: [] }),
      known: () => new Set(['laptop']),
      onDevice: async () => {},
      onFile: (found, features) => {
        files.set(found, features);
      },
      now: () => clock.now,
    });
    const first = clock.now;
    await engine.sync();
    clock.now += day;
    await engine.sync();
    assert.equal(files.get('laptop')?.at, first);
    reads.push('wrap:v2');
    await engine.sync();
    assert.equal(files.get('laptop')?.at, first + day);
    clock.now += 7 * day;
    await engine.sync();
    assert.equal(files.get('laptop')?.at, first + 8 * day);
  });
});

describe('features statements in a shared vault', () => {
  it('reads each member’s statement with who signed it, and only under the vault’s key', async () => {
    const olga = identityOf(new Uint8Array(32).fill(1));
    const sam = identityOf(new Uint8Array(32).fill(2));
    const samCard = parseIdentityCard(identityCard(sam));
    const olgaCard = parseIdentityCard(identityCard(olga));
    assert.ok(samCard && olgaCard);
    const transport = createMemoryTransport();
    const clock = { now: Date.UTC(2026, 11, 1) };
    const heard: Array<[string, string, PersonFeatures]> = [];
    const engineOf = (
      who: typeof olga,
      peer: typeof samCard,
      deviceId: string,
      mine: string[] | null,
    ) =>
      createSharedFeaturesEngine({
        transport,
        vault: oneToOneKeys(who, oneToOneVault(who, peer)),
        deviceId,
        mine: () => mine,
        onStatement: (identity, from, features) => {
          heard.push([identity, from, features]);
        },
        now: () => clock.now,
      });
    await engineOf(sam, olgaCard, 'phone', ['card:v2']).sync();
    await engineOf(olga, samCard, 'laptop', null).sync();
    assert.deepEqual(heard.at(-1), [
      identityHex(sam.publicKey),
      'phone',
      { reads: ['card:v2'], at: clock.now },
    ]);
    assert.equal(
      (await transport.list('devices/')).some((f) => f.path.includes('laptop')),
      false,
    );
    const stranger = identityOf(new Uint8Array(32).fill(9));
    const strangerCard = parseIdentityCard(identityCard(stranger));
    assert.ok(strangerCard);
    heard.length = 0;
    await transport.write(
      'devices/other/features.bin',
      (await transport.read('devices/phone/features.bin', 1 << 16)) ??
        new Uint8Array(),
    );
    const other = createSharedFeaturesEngine({
      transport,
      vault: oneToOneKeys(stranger, oneToOneVault(stranger, olgaCard)),
      deviceId: 'x',
      mine: () => null,
      onStatement: (identity, from, features) => {
        heard.push([identity, from, features]);
      },
      now: () => clock.now,
    });
    await other.sync();
    await engineOf(olga, samCard, 'laptop', null).sync();
    assert.deepEqual(
      heard.map(([, from]) => from),
      ['phone'],
    );
  });
});

describe('what a relay can do to features files', () => {
  it('can’t bring back an older statement that read more', async () => {
    const olga = identityOf(new Uint8Array(32).fill(1));
    const sam = identityOf(new Uint8Array(32).fill(2));
    const samCard = parseIdentityCard(identityCard(sam));
    const olgaCard = parseIdentityCard(identityCard(olga));
    assert.ok(samCard && olgaCard);
    const transport = createMemoryTransport();
    const clock = { now: Date.UTC(2026, 11, 1) };
    const samReads = ['card:v2', 'wrap:v2'];
    const sams = createSharedFeaturesEngine({
      transport,
      vault: oneToOneKeys(sam, oneToOneVault(sam, olgaCard)),
      deviceId: 'phone',
      mine: () => [...samReads],
      onStatement: () => {},
      now: () => clock.now,
    });
    const heard: PersonFeatures[] = [];
    const olgas = createSharedFeaturesEngine({
      transport,
      vault: oneToOneKeys(olga, oneToOneVault(olga, samCard)),
      deviceId: 'laptop',
      mine: () => null,
      onStatement: (_identity, _device, features) => {
        heard.push(features);
      },
      now: () => clock.now,
    });
    const path = 'devices/phone/features.bin';
    await sams.sync();
    const wider = await transport.read(path, 1 << 16);
    assert.ok(wider);
    await olgas.sync();
    clock.now += day;
    samReads.pop();
    await sams.sync();
    await olgas.sync();
    await transport.write(path, wider);
    await olgas.sync();
    assert.deepEqual(heard, [
      { reads: ['card:v2', 'wrap:v2'], at: clock.now - day },
      { reads: ['card:v2'], at: clock.now },
    ]);
  });

  it('tries a file again after a read that failed, and counts only a write the relay took', async () => {
    const memory = createMemoryTransport();
    const clock = { now: Date.UTC(2026, 11, 1) };
    let failReads = 1;
    let refuse = true;
    const transport = {
      ...memory,
      read: async (path: string, max: number) => {
        if (path.includes('phone') && failReads > 0) {
          failReads -= 1;
          return null;
        }
        return memory.read(path, max);
      },
      write: async (path: string, data: Uint8Array) =>
        refuse && path.includes('laptop') ? null : memory.write(path, data),
    };
    const phone = device(memory, 'phone', clock);
    await phone.engine.sync();
    const known = new Set<string>();
    const files = new Map<string, DeviceFeatures>();
    const laptop = createDeviceFeaturesEngine({
      transport,
      vault: { id: vaultId, key, deviceId: 'laptop' },
      mine: () => ({ reads: ['card:v2'], floors: [] }),
      known: () => known,
      onDevice: async (found) => {
        known.add(found);
      },
      onFile: (found, features) => {
        files.set(found, features);
      },
      now: () => clock.now,
    });
    await laptop.sync();
    assert.equal(files.has('laptop'), false);
    assert.equal(known.has('phone'), false);
    refuse = false;
    await laptop.sync();
    assert.equal(known.has('phone'), true);
    assert.equal(files.get('phone')?.at, clock.now);
    assert.equal(files.get('laptop')?.at, clock.now);
  });

  it('keeps a device’s newest file when an older one comes back', async () => {
    const transport = createMemoryTransport();
    const clock = { now: Date.UTC(2026, 11, 1) };
    const phoneReads = ['card:v2', 'wrap:v2'];
    const phone = device(transport, 'phone', clock, phoneReads);
    const laptop = device(transport, 'laptop', clock);
    const path = 'devices/phone/features.bin';
    await phone.engine.sync();
    const older = await transport.read(path, 1 << 16);
    assert.ok(older);
    phoneReads.pop();
    clock.now += day;
    await phone.engine.sync();
    await laptop.engine.sync();
    await transport.write(path, older);
    await laptop.engine.sync();
    assert.deepEqual(laptop.files.get('phone'), {
      reads: ['card:v2'],
      floors: [],
      at: clock.now,
    });
  });

  it('writes again as soon as a new device folder shows up', async () => {
    const transport = createMemoryTransport();
    const clock = { now: Date.UTC(2026, 11, 1) };
    const laptop = device(transport, 'laptop', clock);
    await laptop.engine.sync();
    const first = clock.now;
    clock.now += day;
    await laptop.engine.sync();
    assert.equal(laptop.files.get('laptop')?.at, first);
    const phone = device(transport, 'phone', clock);
    await phone.engine.sync();
    await laptop.engine.sync();
    assert.equal(laptop.files.get('laptop')?.at, first + day);
  });

  it('ignores a time ahead of its clock, so a fixed clock is heard again', async () => {
    const transport = createMemoryTransport();
    const clock = { now: Date.UTC(2026, 11, 1) };
    const ahead = { now: clock.now + 30 * day };
    const phone = device(transport, 'phone', ahead);
    const laptop = device(transport, 'laptop', clock);
    await phone.engine.sync();
    await laptop.engine.sync();
    assert.equal(laptop.files.has('phone'), false);
    const fixed = device(transport, 'phone', clock, ['card:v2', 'wrap:v2']);
    await fixed.engine.sync();
    await laptop.engine.sync();
    assert.deepEqual(laptop.files.get('phone')?.reads, ['card:v2', 'wrap:v2']);
  });

  it('reports a closed device whose folder changed after it closed', async () => {
    const transport = createMemoryTransport();
    const clock = { now: Date.UTC(2026, 11, 1) };
    const fileKey = fileKeyOf(key);
    await transport.write(
      meetingPath('phone', 'm1'),
      seal(
        fileKey,
        new Uint8Array([1]),
        meetingContext(vaultId, 'phone', 'm1'),
      ),
    );
    const listed = await transport.list('devices/');
    const changedAt = listed[0]?.changedAt ?? 0;
    const proofs = new Map<string, number>();
    const engine = createDeviceFeaturesEngine({
      transport,
      vault: { id: vaultId, key, deviceId: 'laptop' },
      mine: () => ({ reads: [], floors: [] }),
      known: () => new Set(['laptop', 'phone']),
      closed: () => new Map([['phone', changedAt - 1]]),
      onProof: (found, at) => {
        proofs.set(found, at);
      },
      onDevice: async () => {},
      onFile: () => {},
      now: () => clock.now,
    });
    await engine.sync();
    assert.deepEqual([...proofs], [['phone', changedAt]]);
    const before = new Map<string, number>();
    await createDeviceFeaturesEngine({
      transport,
      vault: { id: vaultId, key, deviceId: 'laptop' },
      mine: () => ({ reads: [], floors: [] }),
      known: () => new Set(['laptop', 'phone']),
      closed: () => new Map([['phone', changedAt]]),
      onProof: (found, at) => {
        before.set(found, at);
      },
      onDevice: async () => {},
      onFile: () => {},
      now: () => clock.now,
    }).sync();
    assert.deepEqual([...before], []);
  });

  it('opens one file a folder to prove a device, however many it holds', async () => {
    const memory = createMemoryTransport();
    const clock = { now: Date.UTC(2026, 11, 1) };
    const fileKey = fileKeyOf(key);
    for (const id of ['m1', 'm2', 'm3', 'm4', 'm5']) {
      await memory.write(
        meetingPath('phone', id),
        seal(
          fileKey,
          new Uint8Array([1]),
          meetingContext(vaultId, 'phone', id),
        ),
      );
    }
    const reads: string[] = [];
    const found: string[] = [];
    const engine = createDeviceFeaturesEngine({
      transport: {
        ...memory,
        read: async (path, max) => {
          reads.push(path);
          return memory.read(path, max);
        },
      },
      vault: { id: vaultId, key, deviceId: 'laptop' },
      mine: () => ({ reads: [], floors: [] }),
      known: () => new Set(),
      onDevice: async (device) => {
        found.push(device);
      },
      onFile: () => {},
      now: () => clock.now,
    });
    await engine.sync();
    assert.equal(reads.filter((path) => path.includes('/phone/')).length, 1);
    assert.deepEqual(found, ['phone']);
  });

  it('reports a device that said it left once its folder changes after', async () => {
    const memory = createMemoryTransport();
    const clock = { now: Date.UTC(2026, 11, 1) };
    await memory.write(
      'devices/phone/features.bin',
      farewellFile({ id: vaultId, key, deviceId: 'phone' }, 1_000),
    );
    const proofs: Array<[string, number]> = [];
    const engine = createDeviceFeaturesEngine({
      transport: memory,
      vault: { id: vaultId, key, deviceId: 'laptop' },
      mine: () => ({ reads: [], floors: [] }),
      known: () => new Set(['laptop', 'phone']),
      onProof: (device, at) => {
        proofs.push([device, at]);
      },
      onDevice: async () => {},
      onFile: () => {},
      now: () => clock.now,
    });
    await engine.sync();
    assert.deepEqual(proofs, []);
    await memory.write(
      meetingPath('phone', 'm1'),
      seal(
        fileKeyOf(key),
        new Uint8Array([1]),
        meetingContext(vaultId, 'phone', 'm1'),
      ),
    );
    await engine.sync();
    assert.equal(proofs.length, 1);
    assert.equal(proofs[0]?.[0], 'phone');
  });

  it('writes its file again at once when another device took it away', async () => {
    const memory = createMemoryTransport();
    const clock = { now: Date.UTC(2026, 11, 1) };
    const engine = createDeviceFeaturesEngine({
      transport: memory,
      vault: { id: vaultId, key, deviceId: 'laptop' },
      mine: () => ({ reads: ['card:v2'], floors: [] }),
      known: () => new Set(['laptop']),
      onDevice: async () => {},
      onFile: () => {},
      now: () => clock.now,
    });
    await engine.sync();
    assert.ok(await memory.read('devices/laptop/features.bin', 4096));
    await memory.remove('devices/laptop/features.bin');
    clock.now += 60_000;
    await engine.sync();
    assert.ok(await memory.read('devices/laptop/features.bin', 4096));
  });
});
