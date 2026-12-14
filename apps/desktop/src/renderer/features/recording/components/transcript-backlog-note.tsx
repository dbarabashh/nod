import type { MeetingSummary } from '../../../../shared/ipc.ts';
import { useTranscriptLeft } from '../use-recording.ts';
import {
  behindNoticeMs,
  finishingNoticeMs,
  timeLeft,
} from '../lib/time-left.ts';

export function TranscriptBacklogNote({
  meetingId,
  status,
}: {
  meetingId: string;
  status: MeetingSummary['status'];
}) {
  const left = useTranscriptLeft(meetingId);
  if (left < (status === 'recording' ? behindNoticeMs : finishingNoticeMs)) {
    return null;
  }
  return (
    <p className="transcript-backlog" role="status">
      {status === 'recording'
        ? `The transcript is ${timeLeft(left)} behind: this computer transcribes slower than people talk. Every line still arrives.`
        : `Finishing the transcript: ${timeLeft(left)} of audio left. Lines keep arriving until it’s done.`}
    </p>
  );
}
