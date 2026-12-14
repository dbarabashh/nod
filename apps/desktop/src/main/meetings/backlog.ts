import type { TranscriptBacklog } from '../../shared/ipc.ts';

export type Backlog = ReturnType<typeof createBacklog>;

export function createBacklog(onChange: (list: TranscriptBacklog[]) => void) {
  const left = new Map<string, number>();
  const list = (): TranscriptBacklog[] =>
    [...left].map(([meetingId, leftMs]) => ({ meetingId, leftMs }));
  return {
    report: (meetingId: string, leftMs: number) => {
      if ((left.get(meetingId) ?? 0) === leftMs) {
        return;
      }
      if (leftMs > 0) {
        left.set(meetingId, leftMs);
      } else {
        left.delete(meetingId);
      }
      onChange(list());
    },
    list,
    longestMs: () => Math.max(0, ...left.values()),
  };
}

export function timeLeft(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) {
    return 'less than a minute';
  }
  return minutes === 1 ? 'about a minute' : `about ${minutes} minutes`;
}
