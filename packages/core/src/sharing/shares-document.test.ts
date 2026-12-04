import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import * as Automerge from '@automerge/automerge';
import {
  identityCard,
  identityCodeOf,
  identityHex,
  identityOf,
} from '../crypto/index.ts';
import { fixedActor } from '../meetings/index.ts';
import {
  sharesFirstChange,
  sharesFirstChangeHash,
  sharesSetsChange,
  sharesSetsChangeHash,
} from './shares-changes.ts';
import {
  addClosedDevice,
  addMovedPeer,
  addPeer,
  addPeerKem,
  addSharesDevice,
  addTeam,
  addDroppedFloor,
  addTeamFloor,
  leaveTeam,
  createSharesDocument,
  loadSharesDocument,
  mergeSharesDocuments,
  readSharesDocument,
  readSharesSets,
  saveSharesDocument,
  recordPeerEvent,
  stopPeer,
  type SharesDocument,
} from './shares-document.ts';

const bob = identityOf(new Uint8Array(32).fill(2));
const carol = identityOf(new Uint8Array(32).fill(3));
const bobCard = identityCard(bob);
const carolCard = identityCard(carol);

describe('shares document', () => {
  it('keeps the people a person shares with, with the code to show for each', () => {
    let shares = addPeer(createSharesDocument(), bobCard);
    assert.deepEqual(readSharesDocument(shares), {
      peers: [
        {
          identity: identityHex(bob.publicKey),
          code: identityCodeOf(bob.publicKey),
          card: bobCard,
          stoppedAt: null,
          epoch: 1,
        },
      ],
      teams: [],
    });
    shares = stopPeer(shares, identityHex(bob.publicKey), 5_000);
    const read = readSharesDocument(saveAndLoad(shares));
    assert.equal(read?.peers[0]?.stoppedAt, 5_000);
    assert.equal(read?.peers[0]?.epoch, 2);
    shares = addPeer(shares, bobCard);
    const again = readSharesDocument(saveAndLoad(shares))?.peers[0];
    assert.equal(again?.stoppedAt, null);
    assert.equal(again?.epoch, 3);
    shares = addPeer(shares, bobCard);
    assert.equal(readSharesDocument(shares)?.peers[0]?.epoch, 3);
    assert.equal(
      Automerge.load<Fields>(Automerge.save(shares)).peers[
        identityHex(bob.publicKey)
      ]?.card,
      bobCard,
    );
    assert.throws(() => addPeer(shares, 'nod-id:v1:junk'), /identity card/);
  });

  it('reads teams, and leaves out an entry with no team vault id or relay', () => {
    const vaultId = 'ab'.repeat(16);
    const shares = Automerge.change(
      addTeam(createSharesDocument(), vaultId, {
        host: 'https://relay.example/',
        request: null,
        invitedBy: null,
        replaces: null,
      }),
      (fields) => {
        fields.teams['vault-t'] = { host: 'relay.example', leftAt: 6_000 };
        fields.teams['ef'.repeat(16)] = { host: '', leftAt: null };
        fields.teams['12'.repeat(16)] = {
          host: 'http://relay.example/',
          leftAt: null,
        };
      },
    );
    assert.deepEqual(readSharesDocument(saveAndLoad(shares))?.teams, [
      {
        vaultId,
        host: 'https://relay.example/',
        leftAt: null,
        request: null,
        invitedBy: null,
        replaces: null,
      },
    ]);
    const asked = addTeam(shares, 'cd'.repeat(16), {
      host: 'https://other.example/',
      request: 'ef'.repeat(32),
      invitedBy: { invite: 'ab'.repeat(32), identity: '12'.repeat(32) },
      replaces: '34'.repeat(32),
    });
    assert.deepEqual(readSharesDocument(asked)?.teams[1], {
      vaultId: 'cd'.repeat(16),
      host: 'https://other.example/',
      leftAt: null,
      request: 'ef'.repeat(32),
      invitedBy: { invite: 'ab'.repeat(32), identity: '12'.repeat(32) },
      replaces: '34'.repeat(32),
    });
    const left = leaveTeam(asked, vaultId, 7_000);
    assert.deepEqual(readSharesDocument(left)?.teams[0], {
      vaultId,
      host: 'https://relay.example/',
      leftAt: 7_000,
      request: null,
      invitedBy: null,
      replaces: null,
    });
  });

  it('keeps shares two devices added at once, and a stop either made', () => {
    const base = createSharesDocument();
    const laptop = addPeer(Automerge.clone(base), bobCard);
    const phone = addPeer(Automerge.clone(base), carolCard);
    const merged = readSharesDocument(mergeSharesDocuments(laptop, phone));
    assert.deepEqual(
      merged?.peers.map((peer) => peer.identity).sort(),
      [identityHex(bob.publicKey), identityHex(carol.publicKey)].sort(),
    );
    const stopped = stopPeer(
      Automerge.clone(laptop),
      identityHex(bob.publicKey),
      9_000,
    );
    assert.equal(
      readSharesDocument(mergeSharesDocuments(laptop, stopped))?.peers[0]
        ?.stoppedAt,
      9_000,
    );
  });

  it('drops a card that doesn’t verify or sits under another identity', () => {
    const planted = Automerge.change(
      addPeer(createSharesDocument(), bobCard),
      (fields) => {
        fields.peers['deadbeef'] = { card: carolCard, stoppedAt: null };
        fields.peers['bad'] = { card: 'nod-id:v1:AAAA', stoppedAt: null };
      },
    );
    assert.deepEqual(
      readSharesDocument(planted)?.peers.map((peer) => peer.identity),
      [identityHex(bob.publicKey)],
    );
    assert.equal(
      readSharesDocument(
        Automerge.change(createSharesDocument(), (fields) => {
          fields.schema = 2;
        }),
      ),
      null,
    );
  });
});

type Fields = SharesDocument extends Automerge.Doc<infer T> ? T : never;

const firstHash =
  '37571a9e9664c91328351c7b71f51ae3f811b5bebeab9b98d7240a18d8d1012c';
const setsHash =
  '6a56f857b851449c2156d165f2beac58b16bc89a3a086fcc161dbac295036b30';
const noSets = {
  devices: [],
  seen: [],
  closedDevices: [],
  moved: [],
  movedAt: [],
  peerKems: [],
  secondKeys: [],
  teamFloors: [],
  droppedFloors: [],
};
const bobHex = identityHex(bob.publicKey);
const carolHex = identityHex(carol.publicKey);

function buildFirstChange(): SharesDocument {
  return Automerge.change(
    Automerge.init<Fields>({ actor: fixedActor('shares:1') }),
    { time: 0 },
    (fields) => {
      fields.schema = 1;
      fields.peers = {};
      fields.teams = {};
    },
  );
}

// What createSharesDocument made before the sets existed.
function documentOfOldBuild(): SharesDocument {
  return Automerge.clone(buildFirstChange());
}

describe('shares sets', () => {
  it('apply two committed changes with the hashes every device holds', () => {
    assert.equal(sharesFirstChangeHash, firstHash);
    assert.equal(sharesSetsChangeHash, setsHash);
    const [first] = Automerge.applyChanges(Automerge.init(), [
      sharesFirstChange,
    ]);
    assert.deepEqual(Automerge.getHeads(first), [firstHash]);
    const [both] = Automerge.applyChanges(first, [sharesSetsChange]);
    assert.deepEqual(Automerge.getHeads(both), [setsHash]);
    assert.deepEqual(Automerge.getHeads(createSharesDocument()), [setsHash]);
    assert.deepEqual(Automerge.toJS(createSharesDocument()), {
      schema: 1,
      peers: {},
      teams: {},
      devices: {},
      closedDevices: {},
      moved: {},
      peerKems: {},
      teamFloors: {},
    });
  });

  it('match a fresh build of both changes under the pinned Automerge', () => {
    const first = buildFirstChange();
    assert.deepEqual(Automerge.getLastLocalChange(first), sharesFirstChange);
    const [base] = Automerge.applyChanges(
      Automerge.init<Fields>({ actor: fixedActor('shares:1:sets') }),
      [sharesFirstChange],
    );
    const sets = Automerge.change(base, { time: 0 }, (fields) => {
      fields.devices = {};
      fields.closedDevices = {};
      fields.moved = {};
      fields.peerKems = {};
      fields.teamFloors = {};
    });
    assert.deepEqual(Automerge.getLastLocalChange(sets), sharesSetsChange);
  });

  it('come into a document made before them when it is loaded or merged', () => {
    const old = addPeer(documentOfOldBuild(), bobCard);
    assert.equal(Automerge.getHeads(old).includes(setsHash), false);
    assert.throws(() => addSharesDevice(old, 'laptop', 5), /no sets/);
    const loaded = saveAndLoad(old);
    assert.equal(Automerge.getHeads(loaded).includes(setsHash), true);
    assert.deepEqual(readSharesSets(loaded), noSets);
    assert.deepEqual(
      readSharesSets(addSharesDevice(loaded, 'laptop', 5)).devices,
      ['laptop'],
    );
    assert.deepEqual(readSharesDocument(loaded)?.peers[0]?.identity, bobHex);
    assert.deepEqual(
      readSharesSets(
        addSharesDevice(
          mergeSharesDocuments(documentOfOldBuild(), old),
          'laptop',
          5,
        ),
      ).devices,
      ['laptop'],
    );
  });

  it('merge to one set of maps across documents with different histories', () => {
    const laptop = addTeamFloor(
      addTeamFloor(
        addSharesDevice(addPeer(createSharesDocument(), bobCard), 'laptop', 7),
        'ab'.repeat(16),
        'cd'.repeat(32),
      ),
      'ab'.repeat(16),
      'ee'.repeat(32),
    );
    const phone = addPeerKem(
      addClosedDevice(
        addSharesDevice(
          saveAndLoad(addPeer(documentOfOldBuild(), carolCard)),
          'phone',
          9,
        ),
        'tablet',
        1_700_000_000_000,
      ),
      carolHex,
      'ef'.repeat(32),
    );
    const moved = addDroppedFloor(
      addMovedPeer(Automerge.clone(phone), bobHex, 11),
      'ab'.repeat(16),
      'ee'.repeat(32),
    );
    const merged = mergeSharesDocuments(
      mergeSharesDocuments(laptop, phone),
      moved,
    );
    assert.deepEqual(readSharesSets(merged), {
      devices: ['laptop', 'phone'],
      seen: [
        { device: 'laptop', at: 7 },
        { device: 'phone', at: 9 },
      ],
      closedDevices: [{ device: 'tablet', at: 1_700_000_000_000 }],
      moved: [bobHex],
      movedAt: [{ identity: bobHex, at: 11 }],
      peerKems: [{ identity: carolHex, kem: 'ef'.repeat(32) }],
      secondKeys: [],
      teamFloors: [{ vaultId: 'ab'.repeat(16), recordId: 'cd'.repeat(32) }],
      droppedFloors: [{ vaultId: 'ab'.repeat(16), recordId: 'ee'.repeat(32) }],
    });
    assert.deepEqual(
      readSharesSets(mergeSharesDocuments(moved, laptop)),
      readSharesSets(merged),
    );
  });

  it('refuse a document that doesn’t hold the change the sets depend on', () => {
    const unrelated = Automerge.from<Fields>({
      schema: 1,
      peers: {},
      teams: {},
    });
    assert.equal(loadSharesDocument(Automerge.save(unrelated)), null);
    assert.throws(
      () => mergeSharesDocuments(unrelated, Automerge.clone(unrelated)),
      /missing changes/,
    );
  });

  it('merges stops and re-adds made at once on two devices to the newest, whichever device wins', () => {
    const bobHexId = identityHex(bob.publicKey);
    const stoppedTwice = stopPeer(
      addPeer(createSharesDocument(), bobCard),
      bobHexId,
      10,
    );
    const laptop = stopPeer(
      addPeer(
        Automerge.clone(stoppedTwice, { actor: '01'.repeat(16) }),
        bobCard,
      ),
      bobHexId,
      40,
    );
    let phone = Automerge.clone(stoppedTwice, { actor: 'fe'.repeat(16) });
    phone = addPeer(phone, carolCard);
    phone = addPeer(phone, bobCard);
    for (const merged of [
      mergeSharesDocuments(laptop, phone),
      mergeSharesDocuments(phone, laptop),
    ]) {
      const read = readSharesDocument(merged)?.peers.find(
        (peer) => peer.identity === bobHexId,
      );
      assert.deepEqual([read?.stoppedAt, read?.epoch], [40, 4]);
    }

    const both = mergeSharesDocuments(
      addPeer(
        Automerge.clone(stoppedTwice, { actor: '01'.repeat(16) }),
        bobCard,
      ),
      addPeer(
        Automerge.clone(stoppedTwice, { actor: 'fe'.repeat(16) }),
        bobCard,
      ),
    );
    const again = readSharesDocument(both)?.peers[0];
    assert.deepEqual([again?.stoppedAt, again?.epoch], [null, 3]);
    assert.equal(
      readSharesDocument(stopPeer(both, bobHexId, 50))?.peers[0]?.epoch,
      4,
    );
    assert.equal(stopPeer(stoppedTwice, bobHexId, 60), stoppedTwice);

    const tied = Automerge.change(stoppedTwice, (fields) => {
      if (fields.moved) {
        fields.moved[`${bobHexId}:5:add`] = 0;
        fields.moved[`${bobHexId}:5:stop`] = 70;
        fields.moved[`${bobHexId}:6:other`] = 99;
        fields.moved[`${bobHexId}:07:stop`] = 99;
        fields.moved[`${bobHexId}:8:stop`] = -1;
      }
    });
    const read = readSharesDocument(tied)?.peers[0];
    assert.deepEqual([read?.stoppedAt, read?.epoch], [70, 5]);
    assert.deepEqual(readSharesSets(tied).moved, []);
  });

  it('keeps every stop and re-add when two devices make the first edits at once', () => {
    const bobHexId = identityHex(bob.publicKey);
    const legacy = Automerge.change(createSharesDocument(), (fields) => {
      fields.peers[bobHexId] = { card: bobCard, stoppedAt: null };
    });
    const laptop = addPeer(
      stopPeer(
        Automerge.clone(legacy, { actor: '01'.repeat(16) }),
        bobHexId,
        20,
      ),
      bobCard,
    );
    const phone = stopPeer(
      Automerge.clone(legacy, { actor: 'fe'.repeat(16) }),
      bobHexId,
      30,
    );
    const merged = [
      readSharesDocument(mergeSharesDocuments(laptop, phone))?.peers[0],
      readSharesDocument(mergeSharesDocuments(phone, laptop))?.peers[0],
    ];
    assert.deepEqual(
      merged.map((peer) => [peer?.stoppedAt, peer?.epoch]),
      [
        [null, 2],
        [null, 2],
      ],
    );

    const first = addPeer(
      Automerge.clone(createSharesDocument(), { actor: '01'.repeat(16) }),
      bobCard,
    );
    const second = stopPeer(
      addPeer(
        Automerge.clone(createSharesDocument(), { actor: 'fe'.repeat(16) }),
        bobCard,
      ),
      bobHexId,
      30,
    );
    const both = readSharesDocument(mergeSharesDocuments(first, second))
      ?.peers[0];
    assert.deepEqual([both?.stoppedAt, both?.epoch], [30, 2]);
  });

  it('keeps an older build’s change made while another device names the epoch it counted', () => {
    const bobHexId = identityHex(bob.publicKey);
    const counted = Automerge.change(
      stopPeer(addPeer(createSharesDocument(), bobCard), bobHexId, 10),
      (fields) => {
        fields.peers[bobHexId] = { card: bobCard, stoppedAt: null };
      },
    );
    const named = recordPeerEvent(
      Automerge.clone(counted, { actor: 'bb'.repeat(16) }),
      bobHexId,
      { stopped: false, at: 20, epoch: 3 },
    );
    const stoppedByOlder = Automerge.change(
      Automerge.clone(counted, { actor: 'aa'.repeat(16) }),
      (fields) => {
        fields.peers[bobHexId] = { card: bobCard, stoppedAt: 99 };
      },
    );
    for (const merged of [
      mergeSharesDocuments(named, stoppedByOlder),
      mergeSharesDocuments(stoppedByOlder, named),
    ]) {
      const peer = readSharesDocument(merged)?.peers[0];
      assert.deepEqual([peer?.stoppedAt, peer?.epoch], [99, 4]);
    }
  });

  it('keeps an older build’s stop made while another device takes in a re-add of a later epoch', () => {
    const bobHexId = identityHex(bob.publicKey);
    const live = addPeer(createSharesDocument(), bobCard);
    const echoed = recordPeerEvent(
      Automerge.clone(live, { actor: 'bb'.repeat(16) }),
      bobHexId,
      { stopped: false, at: 20, epoch: 3 },
    );
    const stoppedByOlder = Automerge.change(
      Automerge.clone(live, { actor: 'aa'.repeat(16) }),
      (fields) => {
        fields.peers[bobHexId] = { card: bobCard, stoppedAt: 99 };
      },
    );
    for (const merged of [
      mergeSharesDocuments(echoed, stoppedByOlder),
      mergeSharesDocuments(stoppedByOlder, echoed),
    ]) {
      const peer = readSharesDocument(merged)?.peers[0];
      assert.deepEqual([peer?.stoppedAt, peer?.epoch], [99, 4]);
    }
  });

  it('counts a stop or re-add an older build wrote over the newest event as one epoch later', () => {
    const bobHexId = identityHex(bob.publicKey);
    const olderBuild = (document: SharesDocument, stoppedAt: number | null) =>
      Automerge.change(Automerge.clone(document), (fields) => {
        fields.peers[bobHexId] = { card: bobCard, stoppedAt };
      });
    const live = addPeer(
      stopPeer(addPeer(createSharesDocument(), bobCard), bobHexId, 10),
      bobCard,
    );
    const read = (document: SharesDocument) => {
      const peer = readSharesDocument(document)?.peers[0];
      return [peer?.stoppedAt, peer?.epoch];
    };
    assert.deepEqual(read(olderBuild(live, null)), [null, 3]);
    const stoppedByOlder = olderBuild(live, 90);
    assert.deepEqual(read(stoppedByOlder), [90, 4]);
    assert.deepEqual(read(addPeer(Automerge.clone(stoppedByOlder), bobCard)), [
      null,
      5,
    ]);
    const stopped = stopPeer(Automerge.clone(live), bobHexId, 20);
    assert.deepEqual(read(olderBuild(stopped, 95)), [20, 4]);
    assert.deepEqual(read(olderBuild(stopped, null)), [null, 5]);

    const readdedByOlder = olderBuild(
      stopPeer(Automerge.clone(live), bobHexId, 20),
      null,
    );
    assert.deepEqual(read(addPeer(readdedByOlder, bobCard)), [null, 5]);

    const legacy = olderBuild(createSharesDocument(), 90);
    assert.deepEqual(read(legacy), [90, 0]);
    assert.deepEqual(read(addPeer(legacy, bobCard)), [null, 1]);
  });

  it('leave the fields older builds read as they were', () => {
    const shares = addSharesDevice(
      addTeam(addPeer(createSharesDocument(), bobCard), 'ab'.repeat(16), {
        host: 'https://relay.example/',
        request: null,
        invitedBy: null,
        replaces: null,
      }),
      'laptop',
      5,
    );
    const asOlderBuild = Automerge.load<Fields>(Automerge.save(shares));
    assert.equal(asOlderBuild.schema, 1);
    assert.deepEqual(Object.keys(asOlderBuild.peers), [bobHex]);
    assert.deepEqual(readSharesDocument(asOlderBuild), {
      peers: [
        {
          identity: bobHex,
          code: identityCodeOf(bob.publicKey),
          card: bobCard,
          stoppedAt: null,
          epoch: 1,
        },
      ],
      teams: [
        {
          vaultId: 'ab'.repeat(16),
          host: 'https://relay.example/',
          leftAt: null,
          request: null,
          invitedBy: null,
          replaces: null,
        },
      ],
    });
  });

  it('add a key once, and refuse one that doesn’t parse', () => {
    const once = addSharesDevice(createSharesDocument(), 'laptop', 5);
    const again = addSharesDevice(once, 'laptop', 8);
    assert.deepEqual(readSharesSets(again).seen, [{ device: 'laptop', at: 5 }]);
    assert.throws(() => addSharesDevice(once, 'a:b', 5), /device id/);
    assert.throws(() => addSharesDevice(once, 'tablet', -1), /device id/);
    assert.throws(() => addClosedDevice(once, 'laptop', -1), /closed device/);
    assert.throws(() => addClosedDevice(once, 'laptop', 1.5), /closed device/);
    assert.throws(() => addMovedPeer(once, 'ab', 1), /identity/);
    assert.throws(() => addMovedPeer(once, bobHex, -1), /identity/);
    assert.throws(() => addPeerKem(once, bobHex, 'AB'.repeat(32)), /KEM/);
    assert.throws(() => addTeamFloor(once, 'ab'.repeat(32), 'cd'), /floor/);
  });

  it('leave out planted keys and values that aren’t true', () => {
    const planted = Automerge.change(createSharesDocument(), (fields) => {
      const { devices, closedDevices, moved, peerKems, teamFloors } = fields;
      assert.ok(devices && closedDevices && moved && peerKems && teamFloors);
      devices['laptop'] = 3;
      devices['bad/device'] = 4;
      devices['phone'] = false;
      devices['tablet'] = 1.5;
      closedDevices['laptop:5'] = true;
      closedDevices['laptop:05'] = true;
      closedDevices['laptop'] = true;
      closedDevices['laptop:99999999999999999999'] = true;
      moved[bobHex] = true;
      moved['zz'] = true;
      moved[carolHex] = 9;
      moved['yy'] = 9;
      peerKems[`${bobHex}:${'ab'.repeat(32)}`] = true;
      peerKems[`${bobHex}:${'ab'.repeat(31)}`] = true;
      moved[`${carolHex}:${'ef'.repeat(32)}`] = 11;
      moved[`${carolHex}:${'ef'.repeat(31)}`] = 11;
      moved[`${bobHex}:${'ef'.repeat(32)}`] = true;
      moved[`zz:${'ef'.repeat(32)}`] = 11;
      teamFloors[`${'ab'.repeat(16)}:${'cd'.repeat(32)}`] = true;
      teamFloors[`${'ab'.repeat(32)}:${'cd'.repeat(32)}`] = true;
    });
    assert.deepEqual(readSharesSets(planted), {
      devices: ['laptop'],
      seen: [{ device: 'laptop', at: 3 }],
      closedDevices: [{ device: 'laptop', at: 5 }],
      moved: [bobHex, carolHex].sort(),
      movedAt: [{ identity: carolHex, at: 9 }],
      peerKems: [{ identity: bobHex, kem: 'ab'.repeat(32) }],
      secondKeys: [{ identity: carolHex, rootKey2: 'ef'.repeat(32) }],
      teamFloors: [{ vaultId: 'ab'.repeat(16), recordId: 'cd'.repeat(32) }],
      droppedFloors: [],
    });
  });
});

function saveAndLoad(document: SharesDocument) {
  const loaded = loadSharesDocument(saveSharesDocument(document));
  assert.ok(loaded);
  return loaded.document;
}
