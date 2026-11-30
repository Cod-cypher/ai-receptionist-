/**
 * The worker thread that runs Smart Turn (smart-turn.ts), so that its tens
 * of milliseconds of CPU are never spent on the thread that moves calls'
 * audio. Loads the model once, then answers each turn it is sent, in order.
 */

import { parentPort, workerData } from 'node:worker_threads';

import { SmartTurnModel, type SmartTurnReply, type SmartTurnRequest } from './smart-turn';

const port = parentPort;
if (!port) throw new Error('smart-turn.worker runs only as a worker thread');

void (async () => {
  const { modelPath, threads } = workerData as { modelPath: string; threads?: number };
  const model = await SmartTurnModel.load(modelPath, threads ?? 2);
  let queue: Promise<void> = Promise.resolve();
  port.on('message', (request: SmartTurnRequest) => {
    queue = queue.then(async () => {
      try {
        const result = await model.predict(request.samples);
        port.postMessage({ id: request.id, result } satisfies SmartTurnReply);
      } catch (error) {
        port.postMessage({ id: request.id, error: error instanceof Error ? error.message : String(error) } satisfies SmartTurnReply);
      }
    });
  });
  port.postMessage({ ready: true });
})();
