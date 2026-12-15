import { utilityProcess } from 'electron';
import type { SpeechGpu } from './protocol.ts';
import type { WorkerProcess } from './service.ts';

export function forkWorker(workerPath: string, gpu: SpeechGpu): WorkerProcess {
  const child = utilityProcess.fork(workerPath, [`--gpu=${gpu}`], {
    serviceName: 'Transcription',
  });
  return {
    post: (request) => child.postMessage(request),
    kill: () => {
      child.kill();
    },
    onMessage: (listener) => {
      child.on('message', listener);
    },
    onExit: (listener) => {
      child.on('exit', listener);
    },
  };
}
