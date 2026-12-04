import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import type { TeamInfo, VaultProtection } from '@nod/core/sharing';
import { peerProtection, teamProtection } from './protection.ts';

const mine = 'aa'.repeat(32);
const anna = 'bb'.repeat(32);
const ben = 'cc'.repeat(32);
const cleo = 'dd'.repeat(32);
const dan = 'ee'.repeat(32);
const stranger = 'ff'.repeat(32);
const myCode = 'MINE-CODE';

function member(
  identity: string,
  code: string,
  name: string | null,
): TeamInfo['members'][number] {
  return { identity, code, name, role: 'writer', leaving: false };
}

const members = [
  member(mine, myCode, 'Me'),
  member(anna, 'ANNA-CODE', 'Anna'),
  member(ben, 'BENN-CODE', null),
  member(cleo, 'CLEO-CODE', 'Cleo'),
  member(dan, 'DANN-CODE', 'Dan'),
];

function team(
  protection: VaultProtection,
  standing: Partial<Pick<TeamInfo, 'role' | 'pending'>> = {},
): Pick<TeamInfo, 'protection' | 'members' | 'role' | 'pending'> {
  return {
    protection,
    members,
    role: standing.role === undefined ? 'writer' : standing.role,
    pending: standing.pending ?? false,
  };
}

describe('teamProtection', () => {
  it('says a team after its post-quantum rotation is protected', () => {
    assert.equal(
      teamProtection(
        team({ postQuantum: true, relaySupports: true, waitingFor: [] }),
        myCode,
      ),
      'Post-quantum protected',
    );
  });

  it('blames a relay that refuses the new formats before any member', () => {
    assert.equal(
      teamProtection(
        team({ postQuantum: false, relaySupports: false, waitingFor: [anna] }),
        myCode,
      ),
      'This relay doesn’t support post-quantum protection yet',
    );
  });

  it('names members by name, by code without one, and this person as you', () => {
    assert.equal(
      teamProtection(
        team({ postQuantum: false, relaySupports: true, waitingFor: [anna] }),
        myCode,
      ),
      'Not yet post-quantum protected — waiting for Anna',
    );
    assert.equal(
      teamProtection(
        team({
          postQuantum: false,
          relaySupports: null,
          waitingFor: [mine, ben, anna],
        }),
        myCode,
      ),
      'Not yet post-quantum protected — waiting for you, BENN-CODE and Anna',
    );
  });

  it('counts the members past the third instead of naming them', () => {
    assert.equal(
      teamProtection(
        team({
          postQuantum: false,
          relaySupports: true,
          waitingFor: [anna, ben, cleo, dan],
        }),
        myCode,
      ),
      'Not yet post-quantum protected — waiting for Anna, BENN-CODE, Cleo and 1 other',
    );
  });

  it('leaves out an identity that is no longer a member', () => {
    assert.equal(
      teamProtection(
        team({
          postQuantum: false,
          relaySupports: true,
          waitingFor: [stranger],
        }),
        myCode,
      ),
      'Not yet post-quantum protected',
    );
  });

  it('says nothing while the person is not in the team yet', () => {
    const waiting = { postQuantum: false, relaySupports: true, waitingFor: [] };
    assert.equal(teamProtection(team(waiting, { role: null }), myCode), null);
    assert.equal(
      teamProtection(team(waiting, { pending: true }), myCode),
      null,
    );
  });
});

describe('peerProtection', () => {
  it('names the other person by code and this one as you', () => {
    assert.equal(
      peerProtection({
        identity: anna,
        code: 'ANNA-CODE',
        protection: {
          postQuantum: false,
          relaySupports: null,
          waitingFor: [mine, anna],
        },
      }),
      'Not yet post-quantum protected — waiting for you and ANNA-CODE',
    );
  });

  it('says a moved one-to-one vault is protected', () => {
    assert.equal(
      peerProtection({
        identity: anna,
        code: 'ANNA-CODE',
        protection: { postQuantum: true, relaySupports: null, waitingFor: [] },
      }),
      'Post-quantum protected',
    );
  });
});
