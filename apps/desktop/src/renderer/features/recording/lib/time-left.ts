export const behindNoticeMs = 60_000;
export const finishingNoticeMs = 10_000;

export function timeLeft(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) {
    return 'less than a minute';
  }
  return minutes === 1 ? 'about a minute' : `about ${minutes} minutes`;
}

export function shortTimeLeft(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  return minutes < 1 ? '<1m' : `${minutes}m`;
}

export function finishedShare(leftMs: number, mostLeftMs: number): number {
  if (mostLeftMs <= 0) {
    return 1;
  }
  return Math.min(1, Math.max(0, 1 - leftMs / mostLeftMs));
}
