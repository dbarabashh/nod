import type {
  SharingPeerInfo,
  TeamInfo,
  VaultProtection,
} from '@nod/core/sharing';

const namedAtMost = 3;

function listOf(names: string[]): string {
  if (names.length > namedAtMost) {
    const others = names.length - namedAtMost;
    return `${names.slice(0, namedAtMost).join(', ')} and ${others} ${others === 1 ? 'other' : 'others'}`;
  }
  if (names.length < 2) {
    return names.join('');
  }
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

function describe(protection: VaultProtection, waiting: string[]): string {
  if (protection.postQuantum) {
    return 'Post-quantum protected';
  }
  if (protection.relaySupports === false) {
    return 'This relay doesn’t support post-quantum protection yet';
  }
  if (waiting.length === 0) {
    return 'Not yet post-quantum protected';
  }
  return `Not yet post-quantum protected — waiting for ${listOf(waiting)}`;
}

// Core lists this person among those a team waits for when one of their own
// devices runs an older Nod; the snapshot gives only their code to find them.
export function teamProtection(
  team: Pick<TeamInfo, 'protection' | 'members' | 'role' | 'pending'>,
  myCode: string,
): string | null {
  if (team.role === null || team.pending) {
    return null;
  }
  const waiting = team.protection.waitingFor.flatMap((identity) => {
    const member = team.members.find((entry) => entry.identity === identity);
    if (!member) {
      return [];
    }
    return member.code === myCode ? ['you'] : [member.name ?? member.code];
  });
  return describe(team.protection, waiting);
}

// One to one, the only identities core can wait for are the other person
// and this one.
export function peerProtection(
  peer: Pick<SharingPeerInfo, 'protection' | 'identity' | 'code'>,
): string {
  const waiting = peer.protection.waitingFor.map((identity) =>
    identity === peer.identity ? peer.code : 'you',
  );
  return describe(peer.protection, waiting);
}
