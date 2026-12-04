import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import {
  encodeDeviceFeatures,
  encodePersonFeatures,
  memberReads,
  newestDeviceAt,
  nextStatement,
  parseDeviceFeatures,
  parseFeaturesPath,
  parsePersonFeatures,
  personReads,
  vaultReads,
  type DeviceFeatures,
} from './features.ts';

const day = 24 * 60 * 60 * 1000;
const now = Date.UTC(2026, 11, 1);
const text = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value));
const floor = `${'a'.repeat(32)}:${'b'.repeat(64)}`;

describe('features files', () => {
  it('reads back what a device wrote, sorted and once each', () => {
    const encoded = encodeDeviceFeatures({
      reads: ['wrap:v2', 'card:v2', 'card:v2'],
      floors: [floor],
      at: now,
    });
    assert.equal(
      new TextDecoder().decode(encoded),
      `{"schema":1,"reads":["card:v2","wrap:v2"],"floors":["${floor}"],"at":${now}}`,
    );
    assert.deepEqual(parseDeviceFeatures(encoded), {
      reads: ['card:v2', 'wrap:v2'],
      floors: [floor],
      at: now,
    });
    const waiting = encodeDeviceFeatures({
      reads: ['card:v2'],
      floors: [],
      at: now,
      waiting: now - 7,
    });
    assert.equal(
      new TextDecoder().decode(waiting),
      `{"schema":1,"reads":["card:v2"],"floors":[],"at":${now},"waiting":${now - 7}}`,
    );
    assert.deepEqual(parseDeviceFeatures(waiting), {
      reads: ['card:v2'],
      floors: [],
      at: now,
      waiting: now - 7,
    });
    assert.deepEqual(
      parsePersonFeatures(encodePersonFeatures({ reads: ['card:v2'], at: 5 })),
      { reads: ['card:v2'], at: 5 },
    );
  });

  it('refuses a file it can’t trust, and ignores fields it doesn’t know', () => {
    const good = { schema: 1, reads: ['card:v2'], floors: [], at: now };
    assert.deepEqual(parseDeviceFeatures(text({ ...good, later: true })), {
      reads: ['card:v2'],
      floors: [],
      at: now,
    });
    assert.deepEqual(parseDeviceFeatures(text({ ...good, waiting: 1.5 })), {
      reads: ['card:v2'],
      floors: [],
      at: now,
    });
    for (const bad of [
      { ...good, schema: 2 },
      { ...good, reads: ['Card:v2'] },
      { ...good, reads: 'card:v2' },
      { ...good, floors: ['a:b'] },
      { ...good, at: -1 },
      { ...good, at: 1.5 },
      { ...good, reads: Array.from({ length: 65 }, (_, i) => `n${i}:v1`) },
    ]) {
      assert.equal(parseDeviceFeatures(text(bad)), null, JSON.stringify(bad));
    }
    assert.equal(parseDeviceFeatures(new Uint8Array([0xff])), null);
    assert.equal(parseFeaturesPath('devices/laptop/features.bin'), 'laptop');
    assert.equal(parseFeaturesPath('devices/laptop/notes/features.bin'), null);
  });
});

describe('what a person reads', () => {
  const file = (reads: string[], at: number): DeviceFeatures => ({
    reads,
    floors: [],
    at,
  });

  it('is what every counted device reads, and nothing for one without a fresh file', () => {
    const files = new Map([
      ['laptop', file(['card:v2', 'wrap:v2'], now - day)],
      ['phone', file(['card:v2'], now - 2 * day)],
    ]);
    assert.deepEqual(
      personReads({ devices: ['laptop', 'phone'], closed: [], files, now }),
      ['card:v2'],
    );
    assert.deepEqual(
      personReads({
        devices: ['laptop', 'phone', 'tablet'],
        closed: [],
        files,
        now,
      }),
      [],
    );
    const stale = new Map([
      ...files,
      ['phone', file(['card:v2'], now - 31 * day)],
    ]);
    assert.deepEqual(
      personReads({
        devices: ['laptop', 'phone'],
        closed: [],
        files: stale,
        now,
      }),
      [],
    );
    const ahead = new Map([
      ...files,
      ['phone', file(['card:v2'], now + 6 * 60_000)],
    ]);
    assert.deepEqual(
      personReads({
        devices: ['laptop', 'phone'],
        closed: [],
        files: ahead,
        now,
      }),
      [],
    );
  });

  it('takes a closed device back when a file proves its folder was used after', () => {
    const files = new Map([
      ['laptop', file(['card:v2', 'wrap:v2'], now - day)],
    ]);
    const closed = [{ device: 'phone', at: now - 2 * day }];
    const devices = ['laptop', 'phone'];
    assert.deepEqual(personReads({ devices, closed, files, now }), [
      'card:v2',
      'wrap:v2',
    ]);
    assert.deepEqual(
      personReads({
        devices,
        closed,
        files,
        proofs: new Map([['phone', now - day]]),
        now,
      }),
      [],
    );
    assert.deepEqual(
      personReads({
        devices,
        closed,
        files,
        proofs: new Map([['phone', now - 3 * day]]),
        now,
      }),
      ['card:v2', 'wrap:v2'],
    );
  });

  it('counts the quiet week from the newest folder, leaving out times from a clock ahead', () => {
    assert.equal(
      newestDeviceAt(
        [
          { device: 'laptop', at: now - 3 * day },
          { device: 'phone', at: now - day },
          { device: 'tablet', at: now + 365 * day },
        ],
        now,
      ),
      now - day,
    );
    assert.equal(newestDeviceAt([], now), 0);
  });

  it('leaves out a device whose newest file says it left', () => {
    const left = parseDeviceFeatures(
      encodeDeviceFeatures({
        reads: [],
        floors: [],
        at: now - day,
        left: true,
      }),
    );
    assert.deepEqual(left, {
      reads: [],
      floors: [],
      at: now - day,
      left: true,
    });
    assert.ok(left);
    const files = new Map([
      ['laptop', file(['card:v2', 'wrap:v2'], now - day)],
      ['phone', left],
    ]);
    assert.deepEqual(
      personReads({ devices: ['laptop', 'phone'], closed: [], files, now }),
      ['card:v2', 'wrap:v2'],
    );
    assert.deepEqual(
      personReads({
        devices: ['laptop', 'phone'],
        closed: [],
        files,
        proofs: new Map([['phone', now]]),
        now,
      }),
      [],
    );
    assert.deepEqual(
      personReads({
        devices: ['laptop', 'phone'],
        closed: [],
        files,
        proofs: new Map([['phone', now - day + 60_000]]),
        now,
      }),
      ['card:v2', 'wrap:v2'],
    );
    assert.deepEqual(
      parseDeviceFeatures(
        text({ schema: 1, reads: [], floors: [], at: 5, left: 'yes' }),
      ),
      { reads: [], floors: [], at: 5 },
    );
  });

  it('leaves out a device that closed after its last file, and takes it back once it writes again', () => {
    const files = new Map([
      ['laptop', file(['card:v2', 'wrap:v2'], now - day)],
      ['phone', file([], now - 3 * day)],
    ]);
    const closed = [{ device: 'phone', at: now - 2 * day }];
    assert.deepEqual(
      personReads({ devices: ['laptop', 'phone'], closed, files, now }),
      ['card:v2', 'wrap:v2'],
    );
    const again = new Map([
      ...files,
      ['phone', file(['card:v2'], now - 60_000)],
    ]);
    assert.deepEqual(
      personReads({ devices: ['laptop', 'phone'], closed, files: again, now }),
      ['card:v2'],
    );
    const withinSlack = new Map([
      ...files,
      ['phone', file([], now - 2 * day + 60_000)],
    ]);
    assert.deepEqual(
      personReads({
        devices: ['laptop', 'phone'],
        closed,
        files: withinSlack,
        now,
      }),
      ['card:v2', 'wrap:v2'],
    );
  });

  it('states less at once, and more only after a quiet week', () => {
    assert.deepEqual(
      nextStatement({
        last: ['card:v2', 'wrap:v2'],
        computed: ['card:v2'],
        newestDeviceAt: now,
        now,
        quietMs: 7 * day,
      }),
      ['card:v2'],
    );
    assert.deepEqual(
      nextStatement({
        last: ['card:v2'],
        computed: ['card:v2', 'wrap:v2'],
        newestDeviceAt: now - 6 * day,
        now,
        quietMs: 7 * day,
      }),
      ['card:v2'],
    );
    assert.deepEqual(
      nextStatement({
        last: ['card:v2'],
        computed: ['card:v2', 'wrap:v2'],
        newestDeviceAt: now - 7 * day,
        now,
        quietMs: 7 * day,
      }),
      ['card:v2', 'wrap:v2'],
    );
    assert.deepEqual(
      nextStatement({
        last: null,
        computed: ['card:v2'],
        newestDeviceAt: now - day,
        now,
        quietMs: 7 * day,
      }),
      [],
    );
  });

  it('states more at once when no quiet period is kept', () => {
    assert.deepEqual(
      nextStatement({
        last: null,
        computed: ['card:v2'],
        newestDeviceAt: now,
        now,
        quietMs: 0,
      }),
      ['card:v2'],
    );
  });
});

describe('what a shared vault may use', () => {
  it('waits for every member whose fresh statements don’t all read it', () => {
    const statements = new Map([
      ['olga', [{ reads: ['card:v2'], at: now - day }]],
      [
        'sam',
        [
          { reads: ['card:v2'], at: now - day },
          { reads: [], at: now - 2 * day },
        ],
      ],
      ['kai', [{ reads: ['card:v2'], at: now - 40 * day }]],
      ['ana', [{ reads: ['card:v2'], at: now - 9 * day }]],
    ]);
    assert.deepEqual(memberReads(statements.get('olga') ?? [], now), [
      'card:v2',
    ]);
    assert.deepEqual(memberReads(statements.get('sam') ?? [], now), []);
    assert.deepEqual(vaultReads('card:v2', ['olga'], statements, now), {
      ready: true,
      waitingFor: [],
    });
    assert.deepEqual(
      vaultReads('card:v2', ['olga', 'sam', 'kai', 'lee'], statements, now),
      { ready: false, waitingFor: ['sam', 'kai', 'lee'] },
    );
    assert.deepEqual(vaultReads('card:v2', ['ana'], statements, now), {
      ready: false,
      waitingFor: ['ana'],
    });
    assert.deepEqual(vaultReads('card:v2', [], statements, now), {
      ready: false,
      waitingFor: [],
    });
  });
});
