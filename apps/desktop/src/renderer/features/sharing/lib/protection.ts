import type { VaultProtection } from '../../../../shared/ipc.ts';

const namedAtMost = 3;
const list = new Intl.ListFormat('en', { type: 'conjunction' });

function listOf(labels: string[]): string {
  const shown = labels.slice(0, namedAtMost);
  const rest = labels.length - shown.length;
  return list.format(rest > 0 ? [...shown, `${rest} more`] : shown);
}

// Classical protection is still today's protection, so no state reads as a
// warning.
export function protectionLine(
  protection: VaultProtection,
  labelOf: (identity: string) => string,
): string {
  if (protection.postQuantum) {
    return 'Post-quantum protected.';
  }
  if (protection.relaySupports === false) {
    return 'Encrypted end to end. This relay doesn’t support post-quantum protection yet.';
  }
  const waiting = [...new Set(protection.waitingFor.map(labelOf))];
  if (waiting.length === 0) {
    return 'Encrypted end to end. Not yet post-quantum protected.';
  }
  return `Encrypted end to end. Not yet post-quantum protected: waiting to hear from ${listOf(waiting)}.`;
}
