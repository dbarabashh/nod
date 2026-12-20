import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import type { SpeechGpu, WorkerEvent, WorkerRequest } from './protocol.ts';
import { createTranscriber, type WorkerProcess } from './service.ts';

type FakeWorker = {
  gpu: SpeechGpu;
  requests: WorkerRequest[];
  killed: boolean;
  emit: (event: WorkerEvent) => void;
  exit: () => void;
};

function harness(gpu: SpeechGpu) {
  const workers: FakeWorker[] = [];
  const failures: string[] = [];
  const quiet: string[] = [];
  let gpuFailures = 0;
  const fork = (workerGpu: SpeechGpu): WorkerProcess => {
    let message: (event: WorkerEvent) => void = () => {};
    let exit: () => void = () => {};
    const fake: FakeWorker = {
      gpu: workerGpu,
      requests: [],
      killed: false,
      emit: (event) => message(event),
      exit: () => exit(),
    };
    workers.push(fake);
    return {
      post: (request) => fake.requests.push(request),
      kill: () => {
        fake.killed = true;
      },
      onMessage: (listener) => {
        message = listener;
      },
      onExit: (listener) => {
        exit = listener;
      },
    };
  };
  const transcriber = createTranscriber({
    fork,
    gpu,
    onGpuFailed: () => {
      gpuFailures += 1;
    },
    onLines: () => {},
    onBacklog: () => {},
    onQuiet: (meetingId, quietMs) => {
      quiet.push(`${meetingId} ${String(quietMs)}`);
    },
    onFailure: (meetingId, trouble, message, current) => {
      failures.push(`${meetingId} ${trouble} ${message} ${String(current)}`);
    },
  });
  const start = () =>
    transcriber.start('m1', 0, {
      engine: 'parakeet',
      modelPath: '/models/parakeet.bin',
      vadPath: '/models/vad.bin',
    });
  return {
    transcriber,
    start,
    workers,
    failures,
    quiet,
    gpuFailures: () => gpuFailures,
  };
}

function unloadable(segment: number): WorkerEvent {
  return {
    type: 'trouble',
    meetingId: 'm1',
    segment,
    kind: 'unloadable',
    message: 'no device',
  };
}

describe('createTranscriber on the GPU', () => {
  it('starts the worker on the build it was given', () => {
    const run = harness('vulkan');
    run.start();
    assert.equal(run.workers[0]?.gpu, 'vulkan');
  });

  it('moves to the CPU build when the model will not load on the GPU, without remembering it', () => {
    const run = harness('vulkan');
    run.start();
    run.workers[0]?.emit(unloadable(1));
    assert.equal(run.workers[0]?.killed, true);
    assert.deepEqual(run.failures, []);
    run.workers[0]?.exit();
    assert.deepEqual(run.failures, [
      'm1 crashed Transcription stopped unexpectedly true',
    ]);
    assert.equal(run.gpuFailures(), 0);
    run.start();
    assert.equal(run.workers.length, 2);
    assert.equal(run.workers[1]?.gpu, 'default');
  });

  it('remembers a crash while transcribing and restarts on the CPU build', () => {
    const run = harness('vulkan');
    run.start();
    run.workers[0]?.exit();
    assert.equal(run.gpuFailures(), 1);
    assert.deepEqual(run.failures, [
      'm1 crashed Transcription stopped unexpectedly true',
    ]);
    run.start();
    assert.equal(run.workers[1]?.gpu, 'default');
    run.workers[1]?.exit();
    assert.equal(run.gpuFailures(), 1);
  });

  it('keeps the GPU when the worker exits with nothing to transcribe', async () => {
    const run = harness('vulkan');
    run.start();
    const flushed = run.transcriber.flush();
    const flush = run.workers[0]?.requests.find((r) => r.type === 'flush');
    assert.equal(flush?.type, 'flush');
    if (flush?.type === 'flush') {
      run.workers[0]?.emit({ type: 'flushed', requestId: flush.requestId });
    }
    await flushed;
    run.workers[0]?.exit();
    assert.equal(run.gpuFailures(), 0);
    run.start();
    assert.equal(run.workers[1]?.gpu, 'vulkan');
  });

  it('reports a model that fails while a stopped meeting finishes, without leaving the GPU', async () => {
    const run = harness('vulkan');
    run.start();
    const flushed = run.transcriber.flush();
    run.workers[0]?.emit(unloadable(1));
    assert.equal(run.workers[0]?.killed, false);
    assert.deepEqual(run.failures, ['m1 unloadable no device false']);
    const flush = run.workers[0]?.requests.find((r) => r.type === 'flush');
    if (flush?.type === 'flush') {
      run.workers[0]?.emit({ type: 'flushed', requestId: flush.requestId });
    }
    await flushed;
    run.start();
    assert.equal(run.workers.length, 1);
  });

  it('reports a model that will not load on the CPU build to the user', () => {
    const run = harness('default');
    run.start();
    run.workers[0]?.emit(unloadable(1));
    assert.equal(run.workers[0]?.killed, false);
    assert.deepEqual(run.failures, ['m1 unloadable no device true']);
    assert.equal(run.gpuFailures(), 0);
  });
});

const tick = () => new Promise((resolve) => setImmediate(resolve));

function summarize(run: ReturnType<typeof harness>) {
  return run.transcriber.summarize(
    '/models/qwen.gguf',
    4_096,
    'Me: we ship on Friday',
  );
}

function summaryWorkers(run: ReturnType<typeof harness>): FakeWorker[] {
  return run.workers.filter((w) => w.requests[0]?.type === 'summarize');
}

async function finishMeeting(run: ReturnType<typeof harness>) {
  const flushed = run.transcriber.flush();
  const speech = run.workers.filter((w) =>
    w.requests.some((r) => r.type === 'start'),
  );
  const flush = speech.at(-1)?.requests.find((r) => r.type === 'flush');
  if (flush?.type === 'flush') {
    speech.at(-1)?.emit({ type: 'flushed', requestId: flush.requestId });
  }
  await flushed;
}

const written: WorkerEvent = {
  type: 'summary',
  requestId: 0,
  text: 'They ship on Friday.',
  title: 'Release plan',
};

describe('createTranscriber summaries', () => {
  it('writes a summary in a process of its own and closes it', async () => {
    const run = harness('vulkan');
    const summary = summarize(run);
    await tick();
    const [worker] = summaryWorkers(run);
    assert.equal(worker?.gpu, 'default');
    assert.deepEqual(worker?.requests, [
      {
        type: 'summarize',
        requestId: 0,
        modelPath: '/models/qwen.gguf',
        contextTokens: 4_096,
        transcript: 'Me: we ship on Friday',
      },
    ]);
    worker?.emit(written);
    assert.deepEqual(await summary, {
      summary: 'They ship on Friday.',
      title: 'Release plan',
    });
    assert.equal(worker?.killed, true);
  });

  it('stops a summary when a meeting starts and writes it again once the meeting ends', async () => {
    const run = harness('default');
    const summary = summarize(run);
    await tick();
    const first = summaryWorkers(run)[0];
    run.start();
    assert.equal(first?.killed, true);
    first?.exit();
    await tick();
    assert.equal(summaryWorkers(run).length, 1);
    await finishMeeting(run);
    await tick();
    const second = summaryWorkers(run)[1];
    second?.emit(written);
    assert.deepEqual(await summary, {
      summary: 'They ship on Friday.',
      title: 'Release plan',
    });
  });

  it('holds a summary asked for during a meeting until the meeting ends', async () => {
    const run = harness('default');
    run.start();
    const summary = summarize(run);
    await tick();
    assert.equal(summaryWorkers(run).length, 0);
    await finishMeeting(run);
    await tick();
    summaryWorkers(run)[0]?.emit(written);
    assert.equal((await summary).title, 'Release plan');
  });

  it('reports a summary process that dies on its own, without trying again', async () => {
    const run = harness('default');
    const summary = summarize(run);
    await tick();
    summaryWorkers(run)[0]?.exit();
    await assert.rejects(summary, { message: 'Summary stopped unexpectedly' });
    assert.equal(summaryWorkers(run).length, 1);
  });
});

describe('createTranscriber hearing silence', () => {
  it('passes on the quiet of the recording it is listening to', () => {
    const { start, workers, quiet } = harness('default');
    start();
    workers[0]?.emit({ type: 'quiet', segment: 1, quietMs: 42_000 });
    workers[0]?.emit({ type: 'quiet', segment: 1, quietMs: null });
    assert.deepEqual(quiet, ['m1 42000', 'm1 null']);
  });

  it('drops quiet reported for a recording that has stopped or was replaced', async () => {
    const { transcriber, start, workers, quiet } = harness('default');
    start();
    const flushed = transcriber.flush();
    workers[0]?.emit({ type: 'quiet', segment: 1, quietMs: 900_000 });
    workers[0]?.emit({ type: 'flushed', requestId: 1 });
    await flushed;
    start();
    workers[0]?.emit({ type: 'quiet', segment: 1, quietMs: 900_000 });
    assert.deepEqual(quiet, []);
    workers[0]?.emit({ type: 'quiet', segment: 2, quietMs: 3_000 });
    assert.deepEqual(quiet, ['m1 3000']);
  });
});
