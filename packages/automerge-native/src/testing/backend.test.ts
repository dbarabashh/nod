import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import * as Automerge from '@automerge/automerge';
import { createBackend } from '../backend.ts';
import { loadWasmCore } from './wasm-core.ts';
import { scenarioFixtures } from './scenario-fixtures.ts';
import {
  compareWithFixtures,
  fingerprintScenarios,
  runScenario,
  runScenarios,
} from './scenarios.ts';

const alice = 'aa'.repeat(16);
const firstHash =
  '37571a9e9664c91328351c7b71f51ae3f811b5bebeab9b98d7240a18d8d1012c';
const setsHash =
  '6a56f857b851449c2156d165f2beac58b16bc89a3a086fcc161dbac295036b30';
const empty = { $datatype: 'map' };
const sharesJson = {
  schema: 1,
  peers: empty,
  teams: empty,
  devices: empty,
  closedDevices: empty,
  moved: empty,
  peerKems: empty,
  teamFloors: empty,
  $datatype: 'map',
};

// What @nod/core's shares document relies on, checked by value on each backend
// rather than only by agreement between them.
function assertSharedChanges(applied: unknown, queued: unknown): void {
  assert.deepEqual(Reflect.get(Object(applied), 'heads'), [setsHash]);
  assert.deepEqual(Reflect.get(Object(applied), 'json'), sharesJson);
  assert.deepEqual(Reflect.get(Object(applied), 'extra'), {
    firstHeads: [firstHash],
    firstJson: { schema: 1, peers: empty, teams: empty, $datatype: 'map' },
    missingWhenApplied: [],
    missingWhenDependency: [],
    missingWhenAbsent: [setsHash],
  });
  assert.deepEqual(Reflect.get(Object(queued), 'heads'), []);
  assert.deepEqual(Reflect.get(Object(queued), 'json'), empty);
  assert.deepEqual(Reflect.get(Object(queued), 'extra'), {
    missing: [firstHash],
    missingAtItsHash: [firstHash],
    unrelatedHeadsKept: true,
    unrelatedJson: { x: 1, $datatype: 'map' },
    unrelatedMissing: [firstHash],
    completedHeads: [setsHash],
    completedJson: sharesJson,
    completedMissing: [],
  });
}

const wasmResults = runScenarios();
const wasmHandleMethods = new Set(
  Object.getOwnPropertyNames(
    Object.getPrototypeOf(Automerge.getBackend(Automerge.init())),
  ).filter((name) => name !== 'constructor' && !name.startsWith('__')),
);
const wasmSaved = Automerge.save(
  Automerge.from(
    { text: 'from wasm', n: 0, list: [new Date(5)] },
    { actor: alice },
  ),
);

describe('the scenario fixtures', () => {
  it('still describe what the wasm backend writes', () => {
    assert.deepEqual(fingerprintScenarios(wasmResults), scenarioFixtures);
  });

  it('pin how wasm applies changes encoded elsewhere', () => {
    assertSharedChanges(
      wasmResults['changes encoded elsewhere applied to an empty document'],
      wasmResults['a change whose dependency is missing waits in a queue'],
    );
  });
});

describe('the native Automerge backend', () => {
  Automerge.use(createBackend(loadWasmCore()));

  for (const name of Object.keys(scenarioFixtures)) {
    it(`matches the wasm backend: ${name}`, () => {
      assert.deepEqual(runScenario(name), wasmResults[name]);
    });
  }

  it('applies changes encoded elsewhere as core expects', () => {
    assertSharedChanges(
      runScenario('changes encoded elsewhere applied to an empty document'),
      runScenario('a change whose dependency is missing waits in a queue'),
    );
  });

  it('passes the check the phone runs against the fixtures', () => {
    const results = compareWithFixtures(runScenarios(), scenarioFixtures);
    assert.deepEqual(
      results.filter((result) => !result.ok),
      [],
    );
    assert.equal(results.length, Object.keys(scenarioFixtures).length);
  });

  it('reads what the wasm backend saved and saves it back identically', () => {
    const doc = Automerge.load(wasmSaved);
    assert.deepEqual(Automerge.toJS(doc), {
      text: 'from wasm',
      n: 0,
      list: [new Date(5)],
    });
    assert.deepEqual([...Automerge.save(doc)], [...wasmSaved]);
  });

  it('has every method of the wasm document handle', () => {
    const native = Automerge.getBackend(Automerge.init());
    const missing = [...wasmHandleMethods].filter(
      (name) => typeof Reflect.get(native, name) !== 'function',
    );
    assert.deepEqual(missing, []);
  });

  it('refuses what it does not implement instead of guessing', () => {
    assert.throws(
      () => Automerge.decodeChange(new Uint8Array([1])),
      /not supported by the native Automerge backend/,
    );
  });

  it('reports a corrupt document as an error', () => {
    assert.throws(() => Automerge.load(new Uint8Array([1, 2, 3])));
  });
});
