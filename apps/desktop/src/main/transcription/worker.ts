import { randomUUID } from 'node:crypto';
import {
  loadModel,
  type CompletionResult,
  type LlamaCompletionOptions,
} from '@fugood/llama.node';
import {
  initParakeet,
  initWhisper,
  initWhisperVad,
  type ParakeetContext,
  type WhisperContext,
  type WhisperVadContext,
} from '@fugood/whisper.node';
import type { Speaker, TranscriptLine } from '@nod/core/meetings';
import {
  append,
  drainSpeech,
  emptyBuffer,
  heardAfter,
  quietMs,
  startHearing,
  type AudioBuffer,
  type Heard,
} from '@nod/core/transcription';
import { ignoreClosedOutput } from '../closed-output.ts';
import { backlogChanges } from './backlog.ts';
import {
  sampleRate,
  type SpeechEngine,
  type SpeechGpu,
  type WorkerEvent,
  type WorkerRequest,
} from './protocol.ts';

ignoreClosedOutput();

const samplesPerMs = sampleRate / 1000;
const processEveryMs = 2_000;
const backlogEveryMs = 1_000;
const lineBatchMs = 250;
const summaryReplyTokens = 1_024;
const summaryPromptTokens = 512;

type Engine = {
  key: string;
  vad: WhisperVadContext;
  transcribe: (pcm: ArrayBuffer) => Promise<string>;
  release: () => Promise<void>;
};

type Stream = {
  meetingId: string;
  segment: number;
  speaker: Speaker;
  buffer: AudioBuffer;
  unprocessedMs: number;
  doneMs: number;
  audioAt: number | null;
  heard: Heard;
};

let engine: Engine | null = null;
let streams = new Map<Speaker, Stream>();
const finishing = new Set<Stream>();
let reported = new Map<string, number>();
let reportedQuiet: number | null = null;
let backlogTimer: ReturnType<typeof setInterval> | null = null;
const unsent = new Map<string, TranscriptLine[]>();
let lineTimer: ReturnType<typeof setTimeout> | null = null;
const speakers: Speaker[] = ['me', 'others'];

function serial() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(job: () => Promise<T>): Promise<T> => {
    const result = tail.then(job);
    tail = result.catch(() => undefined);
    return result;
  };
}

// The drains of a meeting's two speakers share one engine, so they take turns.
const transcription = serial();

function post(event: WorkerEvent) {
  process.parentPort.postMessage(event);
}

function sendLines() {
  if (lineTimer !== null) {
    clearTimeout(lineTimer);
    lineTimer = null;
  }
  for (const [meetingId, lines] of unsent) {
    post({ type: 'lines', meetingId, lines });
  }
  unsent.clear();
}

function queueLine(meetingId: string, line: TranscriptLine) {
  unsent.set(meetingId, [...(unsent.get(meetingId) ?? []), line]);
  lineTimer ??= setTimeout(sendLines, lineBatchMs);
}

// Also on the timer: with no audio arriving nothing is drained, and the last
// quiet reported would stand for good.
function reportBacklog() {
  reportQuiet();
  const live = [...streams.values(), ...finishing];
  const { changes, reported: next } = backlogChanges(
    live.map((stream) => ({
      meetingId: stream.meetingId,
      endMs: endMs(stream),
      doneMs: Math.max(stream.buffer.baseMs, stream.doneMs),
    })),
    reported,
  );
  reported = next;
  for (const change of changes) {
    post({ type: 'backlog', ...change });
  }
  if (live.length === 0 && reported.size === 0 && backlogTimer !== null) {
    clearInterval(backlogTimer);
    backlogTimer = null;
  }
}

function endMs(stream: Stream): number {
  return stream.buffer.baseMs + stream.buffer.samples / samplesPerMs;
}

function reportQuiet() {
  const [first] = streams.values();
  if (!first) {
    return;
  }
  const now = performance.now();
  const quiet = quietMs(
    [...streams.values()].flatMap((stream) =>
      stream.audioAt === null
        ? []
        : [
            {
              ...stream.heard,
              receivedMs: endMs(stream),
              idleMs: now - stream.audioAt,
            },
          ],
    ),
  );
  if (quiet !== reportedQuiet) {
    reportedQuiet = quiet;
    post({ type: 'quiet', segment: first.segment, quietMs: quiet });
  }
}

function watchBacklog() {
  backlogTimer ??= setInterval(reportBacklog, backlogEveryMs);
}

const gpu: SpeechGpu = process.argv.includes('--gpu=vulkan')
  ? 'vulkan'
  : 'default';

async function loadEngine(
  kind: SpeechEngine,
  modelPath: string,
  vadPath: string,
): Promise<void> {
  const key = `${kind}:${modelPath}`;
  if (engine?.key === key) {
    return;
  }
  await releaseEngine();
  // Silero is tiny and its GPU path crashes on Metal; the CPU is fast enough.
  const vad = await initWhisperVad(
    { filePath: vadPath, useGpu: false, nThreads: 2 },
    gpu,
  );
  let model: WhisperContext | ParakeetContext;
  let transcribe: Engine['transcribe'];
  try {
    if (kind === 'whisper') {
      const whisper = await initWhisper(
        { filePath: modelPath, useGpu: true },
        gpu,
      );
      model = whisper;
      transcribe = async (pcm) =>
        (await whisper.transcribeData(pcm, { language: 'auto' }).promise)
          .result;
    } else {
      const parakeet = await initParakeet(
        { filePath: modelPath, useGpu: true },
        gpu,
      );
      model = parakeet;
      transcribe = async (pcm) =>
        (await parakeet.transcribeData(pcm).promise).result;
    }
  } catch (error) {
    await vad.release();
    throw error;
  }
  engine = {
    key,
    vad,
    transcribe,
    release: async () => {
      await model.release();
      await vad.release();
    },
  };
}

async function releaseEngine(): Promise<void> {
  const current = engine;
  engine = null;
  await current?.release();
}

// Lines go out a few times a second while a drain runs, so a long one shows
// its progress and keeps what it had done if it fails halfway.
async function drain(stream: Stream, final: boolean): Promise<void> {
  const current = engine;
  try {
    await drainSpeech({
      buffer: stream.buffer,
      speaker: stream.speaker,
      final,
      newId: randomUUID,
      engine: current && {
        detectSpeech: async (audio) => {
          const baseMs = stream.buffer.baseMs;
          const speech = (await current.vad.detectSpeechData(audio.buffer)).map(
            (segment) => ({
              startMs: segment.t0 * 10,
              endMs: segment.t1 * 10,
            }),
          );
          stream.heard = heardAfter(
            stream.heard,
            baseMs,
            audio.length / samplesPerMs,
            speech,
          );
          // Before the speech is transcribed, which can take a while, so a
          // warning about silence goes as soon as someone is heard.
          if (streams.get(stream.speaker) === stream) {
            reportQuiet();
          }
          return speech;
        },
        transcribe: (pcm) => current.transcribe(pcm.buffer),
      },
      onLine: async (line) => {
        stream.doneMs = Math.max(stream.doneMs, line.endMs);
        queueLine(stream.meetingId, line);
      },
    });
  } finally {
    sendLines();
    if (streams.get(stream.speaker) === stream) {
      reportQuiet();
    }
  }
}

const summaryInstructions = [
  'You summarize meeting transcripts.',
  'Write the whole summary in the language most of the transcript is in, even when that is not English; only the two section headings stay as given.',
  'Start with two to four sentences that sum up the meeting, with no heading above them. Then add a "Key points" section (bullets) and an "Action items" section (bullets), each under a Markdown heading.',
  'Lines marked "Me" are the person who recorded the meeting; "Others" are everyone else. Speakers are not told apart beyond that, so a person exists only when the transcript says their name.',
  'An action item ends with "(Owner: <name>)" only when the transcript gives that person the task or they take it on, with their name as the transcript says it. It ends with "(Owner: Me)" only when a line marked "Me" takes the task on. Otherwise leave the owner out. Never guess an owner, and never give one to "Me" because "Me" recorded the meeting.',
  'Only use what the transcript says. If it is too short to summarize, say so in one sentence.',
].join(' ');

const titleInstructions = [
  'You name meetings from their summary.',
  'Reply with only a title of three to seven words, in the language of the summary, naming what the meeting was mainly about.',
  'No quotes, no label, no full stop at the end.',
].join(' ');

const titleReplyTokens = 32;

// Some models reason before they answer unless told not to, which is slower
// and could leave the reasoning in the summary.
const answerOnly = {
  enable_thinking: false,
  reasoning_format: 'auto',
} satisfies Pick<
  LlamaCompletionOptions,
  'enable_thinking' | 'reasoning_format'
>;

// A reply that went into reasoning has no answer; its raw text would put the
// reasoning in the note.
function answer(result: CompletionResult): string {
  return (
    result.reasoning_content
      ? (result.content ?? '')
      : (result.content ?? result.text)
  ).trim();
}

async function summarize(
  modelPath: string,
  contextTokens: number,
  transcript: string,
): Promise<{ summary: string; title: string }> {
  const llama = await loadModel({
    model: modelPath,
    n_ctx: contextTokens,
    n_gpu_layers: 99,
  });
  try {
    const budget = contextTokens - summaryReplyTokens - summaryPromptTokens;
    const { tokens } = await llama.tokenize(transcript);
    const fitted =
      tokens.length > budget
        ? await llama.detokenize(Array.from(tokens.subarray(-budget)))
        : transcript;
    const result = await llama.completion({
      messages: [
        { role: 'system', content: summaryInstructions },
        { role: 'user', content: fitted },
      ],
      n_predict: summaryReplyTokens,
      temperature: 0.3,
      ...answerOnly,
    });
    const summary = answer(result);
    if (!summary) {
      throw new Error('No summary');
    }
    // The model is already loaded and the summary is far shorter than the
    // transcript, so naming the meeting costs little; if naming fails, the
    // summary is kept and the meeting keeps its name.
    const title = await llama
      .completion({
        messages: [
          { role: 'system', content: titleInstructions },
          { role: 'user', content: summary },
        ],
        n_predict: titleReplyTokens,
        temperature: 0.2,
        ...answerOnly,
      })
      .then(
        (named) => answer(named),
        () => '',
      );
    return { summary, title };
  } finally {
    await llama.release();
  }
}

const unloadable =
  'If this keeps happening, delete it in Settings → Transcription and download it again.';

function failure(requestId: number, error: unknown): WorkerEvent {
  return { type: 'failed', requestId, message: messageOf(error) };
}

function trouble(
  stream: Pick<Stream, 'meetingId' | 'segment'>,
  kind: 'part-lost' | 'unloadable',
  message: string,
): WorkerEvent {
  return {
    type: 'trouble',
    meetingId: stream.meetingId,
    segment: stream.segment,
    kind,
    message,
  };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function handle(request: WorkerRequest) {
  switch (request.type) {
    case 'start': {
      streams = new Map(
        speakers.map((speaker) => [
          speaker,
          {
            meetingId: request.meetingId,
            segment: request.segment,
            speaker,
            buffer: emptyBuffer(request.offsetMs),
            unprocessedMs: 0,
            doneMs: request.offsetMs,
            audioAt: null,
            heard: startHearing(request.offsetMs),
          },
        ]),
      );
      reportedQuiet = null;
      watchBacklog();
      void transcription(() =>
        loadEngine(request.engine, request.modelPath, request.vadPath),
      ).catch((error: unknown) =>
        post(
          trouble(
            request,
            'unloadable',
            `The speech model couldn’t be loaded (${messageOf(error)}). ${unloadable}`,
          ),
        ),
      );
      break;
    }
    case 'audio': {
      const stream = streams.get(request.speaker);
      if (!stream) {
        return;
      }
      append(stream.buffer, request.samples);
      stream.audioAt = performance.now();
      stream.unprocessedMs += request.samples.length / samplesPerMs;
      if (stream.unprocessedMs >= processEveryMs) {
        stream.unprocessedMs = 0;
        void transcription(() => drain(stream, false)).catch((error: unknown) =>
          post(trouble(stream, 'part-lost', messageOf(error))),
        );
      }
      break;
    }
    case 'flush': {
      const current = [...streams.values()];
      streams = new Map();
      for (const stream of current) {
        finishing.add(stream);
      }
      void transcription(async () => {
        const errors: unknown[] = [];
        for (const stream of current) {
          await drain(stream, true).catch((error: unknown) => {
            errors.push(error);
          });
        }
        await releaseEngine();
        if (errors.length > 0) {
          throw errors[0];
        }
      })
        .finally(() => {
          for (const stream of current) {
            finishing.delete(stream);
          }
          reportBacklog();
        })
        .then(
          () => post({ type: 'flushed', requestId: request.requestId }),
          (error: unknown) => post(failure(request.requestId, error)),
        );
      break;
    }
    case 'summarize':
      void transcription(() =>
        summarize(request.modelPath, request.contextTokens, request.transcript),
      ).then(
        ({ summary, title }) =>
          post({
            type: 'summary',
            requestId: request.requestId,
            text: summary,
            title,
          }),
        (error: unknown) => post(failure(request.requestId, error)),
      );
      break;
  }
}

process.parentPort.on('message', (event) => handle(event.data));
