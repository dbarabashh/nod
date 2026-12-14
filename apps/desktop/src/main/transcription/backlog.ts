export type StreamPosition = {
  meetingId: string;
  // Where the audio received so far ends, and where its transcript has got
  // to, both from the start of the meeting.
  endMs: number;
  doneMs: number;
};

export type BacklogChange = { meetingId: string; leftMs: number };

const stepMs = 1_000;
// A buffer always holds a few seconds that wait for the speaker to finish a
// phrase; only more than that is a lag worth telling about.
const floorMs = 5_000;

// The two speakers of a meeting are transcribed in turn, so a meeting lags by
// its slower one. Only changes are returned, and a meeting reported before
// that no longer lags is reported once more, at 0.
export function backlogChanges(
  streams: StreamPosition[],
  reported: ReadonlyMap<string, number>,
): { changes: BacklogChange[]; reported: Map<string, number> } {
  const left = new Map<string, number>();
  for (const stream of streams) {
    const lagMs = Math.max(0, stream.endMs - stream.doneMs);
    const ms = lagMs < floorMs ? 0 : Math.ceil(lagMs / stepMs) * stepMs;
    left.set(stream.meetingId, Math.max(left.get(stream.meetingId) ?? 0, ms));
  }
  for (const meetingId of reported.keys()) {
    if (!left.has(meetingId)) {
      left.set(meetingId, 0);
    }
  }
  const changes: BacklogChange[] = [];
  const next = new Map<string, number>();
  for (const [meetingId, leftMs] of left) {
    if ((reported.get(meetingId) ?? 0) !== leftMs) {
      changes.push({ meetingId, leftMs });
    }
    if (leftMs > 0) {
      next.set(meetingId, leftMs);
    }
  }
  return { changes, reported: next };
}
