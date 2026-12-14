import { utilityProcess } from 'electron';
import type { WorkerEvent } from './protocol.ts';
import type { WorkerProcess } from './service.ts';

export function forkWorker(workerPath: string): WorkerProcess {
  const child = utilityProcess.fork(workerPath, [], {
    serviceName: 'Transcription',
  });
  return {
    post: (request) => child.postMessage(request),
    kill: () => {
      child.kill();
    },
    onMessage: (listener) => {
      child.on('message', (event: WorkerEvent) => listener(event));
    },
    onExit: (listener) => {
      child.on('exit', () => listener());
    },
  };
}
