import { useEffect, useState } from 'react';
import type { RecordingState } from '../../../shared/ipc.ts';
import { useAsync } from '../../lib/use-async.ts';
import {
  getRecording,
  getTranscriptBacklog,
  onRecordingChanged,
  onTranscriptBacklog,
} from './api.ts';
import { elapsedMs } from './lib/clock.ts';

export function useRecording(): RecordingState {
  return useLoadedRecording() ?? { status: 'idle' };
}

export function useLoadedRecording(): RecordingState | null {
  const { state } = useAsync(getRecording, onRecordingChanged);
  return state.status === 'ready' ? state.value : null;
}

export function useTranscriptLeft(meetingId: string): number {
  const { state } = useAsync(getTranscriptBacklog, onTranscriptBacklog);
  const backlog = state.status === 'ready' ? state.value : [];
  return backlog.find((entry) => entry.meetingId === meetingId)?.leftMs ?? 0;
}

export function useLongestTranscriptLeft(): number {
  const { state } = useAsync(getTranscriptBacklog, onTranscriptBacklog);
  const backlog = state.status === 'ready' ? state.value : [];
  return Math.max(0, ...backlog.map((entry) => entry.leftMs));
}

export function useElapsed(recording: RecordingState): number {
  const [now, setNow] = useState(() => Date.now());
  const recordingNow = recording.status === 'recording';
  useEffect(() => {
    if (!recordingNow) {
      return undefined;
    }
    const timer = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, [recordingNow]);
  return elapsedMs(recording, now);
}
