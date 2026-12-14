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
