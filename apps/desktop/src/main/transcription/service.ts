import type { Speaker, TranscriptLine } from '@nod/core/meetings';
import {
  sampleRate,
  type SpeechEngine,
  type SpeechGpu,
  type WorkerEvent,
  type WorkerRequest,
} from './protocol.ts';
import { createSpeechFirst, Preempted } from './speech-first.ts';

const maxEarlySamples = 10 * sampleRate;

export type SpeechSetup = {
  engine: SpeechEngine;
  modelPath: string;
  vadPath: string;
};

export type WorkerProcess = {
  post: (request: WorkerRequest) => void;
  kill: () => void;
  onMessage: (listener: (event: WorkerEvent) => void) => void;
  onExit: (listener: () => void) => void;
};

export type Transcriber = {
  start: (meetingId: string, offsetMs: number, setup: SpeechSetup) => void;
  audio: (speaker: Speaker, samples: Int16Array) => void;
  flush: () => Promise<void>;
  summarize: (
    modelPath: string,
    contextTokens: number,
    transcript: string,
  ) => Promise<{ summary: string; title: string }>;
};

export type TranscriptionTrouble = 'part-lost' | 'unloadable' | 'crashed';

type Pending = {
  resolve: (event: WorkerEvent) => void;
  reject: (error: Error) => void;
};

export function createTranscriber(options: {
  fork: (gpu: SpeechGpu) => WorkerProcess;
  gpu: SpeechGpu;
  onGpuFailed: () => void;
  onLines: (meetingId: string, lines: TranscriptLine[]) => void;
  onBacklog: (meetingId: string, leftMs: number) => void;
  // How long nobody has spoken in the meeting being recorded, or null when
  // that isn't known.
  onQuiet: (meetingId: string, quietMs: number | null) => void;
  onFailure: (
    meetingId: string,
    trouble: TranscriptionTrouble,
    message: string,
    current: boolean,
  ) => void;
}): Transcriber {
  const { fork, onGpuFailed, onLines, onBacklog, onQuiet, onFailure } = options;
  let gpu = options.gpu;
  const behind = new Set<string>();
  let worker: WorkerProcess | null = null;
  let listening: { meetingId: string; segment: number } | null = null;
  let segments = 0;
  const finishing = new Set<number>();
  let early: Array<{ speaker: Speaker; samples: Int16Array }> = [];
  let earlySamples = 0;
  let nextRequest = 1;
  const pending = new Map<number, Pending>();
  const turns = createSpeechFirst();

  function speechSettled() {
    if (listening === null && finishing.size === 0) {
      turns.speechEnded();
    }
  }

  // whisper.node loads one build per process, so leaving the GPU takes a new
  // worker; the session restarts transcription when this one exits. Only a
  // crash is remembered: a model that won't load may be a damaged file, which
  // the user fixes by downloading it again.
  function leaveGpu(remember: boolean): boolean {
    if (gpu === 'default') {
      return false;
    }
    gpu = 'default';
    if (remember) {
      onGpuFailed();
    }
    return true;
  }

  function spawn(): WorkerProcess {
    if (worker) {
      return worker;
    }
    const child = fork(gpu);
    child.onMessage((event) => {
      if (event.type === 'lines') {
        onLines(event.meetingId, event.lines);
        return;
      }
      if (event.type === 'backlog') {
        if (event.leftMs > 0) {
          behind.add(event.meetingId);
        } else {
          behind.delete(event.meetingId);
        }
        onBacklog(event.meetingId, event.leftMs);
        return;
      }
      if (event.type === 'quiet') {
        if (listening?.segment === event.segment) {
          onQuiet(listening.meetingId, event.quietMs);
        }
        return;
      }
      if (event.type === 'trouble') {
        const current = listening?.segment === event.segment;
        if (event.kind === 'unloadable' && current && leaveGpu(false)) {
          child.kill();
          return;
        }
        if (current || finishing.has(event.segment)) {
          onFailure(event.meetingId, event.kind, event.message, current);
        }
        return;
      }
      pending.get(event.requestId)?.resolve(event);
      pending.delete(event.requestId);
    });
    child.onExit(() => {
      worker = null;
      if (listening !== null || finishing.size > 0) {
        leaveGpu(true);
      }
      for (const meetingId of behind) {
        onBacklog(meetingId, 0);
      }
      behind.clear();
      for (const request of pending.values()) {
        request.reject(new Error('Transcription stopped unexpectedly'));
      }
      pending.clear();
      if (listening !== null) {
        const { meetingId } = listening;
        listening = null;
        onFailure(
          meetingId,
          'crashed',
          'Transcription stopped unexpectedly',
          true,
        );
      }
    });
    worker = child;
    return child;
  }

  function ask(
    build: (requestId: number) => WorkerRequest,
  ): Promise<WorkerEvent> {
    const requestId = nextRequest++;
    return new Promise((resolve, reject) => {
      pending.set(requestId, { resolve, reject });
      spawn().post(build(requestId));
    });
  }

  // A summary gets a process of its own, because stopping it is the only way
  // to interrupt llama.node while it reads a long transcript.
  function summarizeOnce(
    request: { modelPath: string; contextTokens: number; transcript: string },
    onStop: (stop: () => void) => void,
  ): Promise<{ summary: string; title: string }> {
    return new Promise((resolve, reject) => {
      const child = fork('default');
      let stopped = false;
      let settled = false;
      onStop(() => {
        stopped = true;
        child.kill();
      });
      child.onMessage((event) => {
        if (event.type === 'summary') {
          settled = true;
          resolve({ summary: event.text, title: event.title });
          child.kill();
        } else if (event.type === 'failed') {
          settled = true;
          reject(new Error(event.message));
          child.kill();
        }
      });
      child.onExit(() => {
        if (!settled) {
          reject(
            stopped
              ? new Preempted()
              : new Error('Summary stopped unexpectedly'),
          );
        }
      });
      child.post({ type: 'summarize', requestId: 0, ...request });
    });
  }

  function forgetEarly() {
    early = [];
    earlySamples = 0;
  }

  return {
    start: (meetingId, offsetMs, setup) => {
      turns.speechStarted();
      const child = spawn();
      segments += 1;
      const segment = segments;
      child.post({
        type: 'start',
        meetingId,
        segment,
        offsetMs,
        ...setup,
      });
      for (const { speaker, samples } of early) {
        child.post({ type: 'audio', speaker, samples });
      }
      forgetEarly();
      listening = { meetingId, segment };
    },
    // Audio that arrives while the model is being picked is kept for a few
    // seconds, so the first words of a meeting aren't lost.
    audio: (speaker, samples) => {
      if (listening !== null && worker) {
        worker.post({ type: 'audio', speaker, samples });
      } else if (earlySamples + samples.length <= maxEarlySamples) {
        early.push({ speaker, samples });
        earlySamples += samples.length;
      }
    },
    flush: async () => {
      forgetEarly();
      if (listening === null || !worker) {
        speechSettled();
        return;
      }
      const { segment } = listening;
      listening = null;
      finishing.add(segment);
      try {
        const event = await ask((requestId) => ({ type: 'flush', requestId }));
        if (event.type === 'failed') {
          throw new Error(event.message);
        }
      } finally {
        finishing.delete(segment);
        speechSettled();
      }
    },
    summarize: (modelPath, contextTokens, transcript) =>
      turns.run((onStop) =>
        summarizeOnce({ modelPath, contextTokens, transcript }, onStop),
      ),
  };
}
