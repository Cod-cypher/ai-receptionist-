/**
 * Smart Turn v3.2: has the caller finished speaking?
 *
 * The model (BSD 2-clause, huggingface.co/pipecat-ai/smart-turn-v3, file
 * `smart-turn-v3.2-cpu.onnx`, 8.68 MB, int8-quantised; a 32.4 MB fp32
 * `-gpu` file is published beside it) is a Whisper Tiny encoder with a
 * small classifier on top. It takes up to the last 8 s of the current turn
 * as 16 kHz mono PCM, zeros in front when there is less, as Whisper log-mel
 * features `input_features` [1, 80, 800] (whisper-features.ts). Out: one
 * value [1, 1], named `logits` in the file, which the reference code reads
 * as a probability already ("ONNX model returns sigmoid probabilities") and
 * calls the turn complete above 0.5.
 *
 * Inference takes tens of milliseconds of CPU. On a call it is run in a
 * worker thread (`SmartTurnWorker`), so it can never hold up the media
 * frames of this or any other call; `SmartTurnModel` is the model itself,
 * for the worker and for offline tools.
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';

import { InferenceSession, Tensor } from 'onnxruntime-node';

import { N_FRAMES, N_MELS, lastEightSeconds, whisperFeatures } from './whisper-features';

/** Above this the turn is taken to be complete: the reference code's "1 if probability > 0.5". */
export const SMART_TURN_COMPLETE = 0.5;

export interface SmartTurnResult {
  probability: number;
  complete: boolean;
  /** Time making the features, and running the model, in milliseconds. */
  featuresMs: number;
  inferenceMs: number;
}

export class SmartTurnModel {
  private constructor(private readonly session: InferenceSession) {}

  static async load(path: string, threads = 1): Promise<SmartTurnModel> {
    const session = await InferenceSession.create(path, { intraOpNumThreads: threads, interOpNumThreads: 1, executionMode: 'sequential', graphOptimizationLevel: 'all' });
    return new SmartTurnModel(session);
  }

  /** The turn so far, 16 kHz floats in [-1, 1): only its last 8 s are looked at. */
  async predict(turn: Float32Array): Promise<SmartTurnResult> {
    const started = performance.now();
    const features = whisperFeatures(lastEightSeconds(turn));
    const featured = performance.now();
    const result = await this.session.run({ input_features: new Tensor('float32', features, [1, N_MELS, N_FRAMES]) });
    const output = result[this.session.outputNames[0]!]!;
    const probability = (output.data as Float32Array)[0]!;
    return { probability, complete: probability > SMART_TURN_COMPLETE, featuresMs: featured - started, inferenceMs: performance.now() - featured };
  }

  async close(): Promise<void> {
    await this.session.release();
  }
}

/** What the worker is sent, and sends back. */
export type SmartTurnRequest = { id: number; samples: Float32Array };
export type SmartTurnReply = { id: number; result?: SmartTurnResult; error?: string };

/** The worker's file beside this one: compiled JavaScript in a build, TypeScript under tsx or vitest. */
function workerFile(): { file: string; execArgv?: string[] } {
  const js = join(__dirname, 'smart-turn.worker.js');
  if (existsSync(js)) return { file: js };
  return { file: join(__dirname, 'smart-turn.worker.ts'), execArgv: ['--import', 'tsx'] };
}

/**
 * Smart Turn in a worker thread, shared by every call of the process. Asks
 * are answered in order; one that comes while another is being worked out
 * waits behind it.
 */
export class SmartTurnWorker {
  private readonly worker: Worker;
  private next = 0;
  private readonly waiting = new Map<number, { resolve: (result: SmartTurnResult) => void; reject: (error: Error) => void }>();
  private failed: Error | null = null;

  private constructor(modelPath: string, threads: number) {
    const { file, execArgv } = workerFile();
    this.worker = new Worker(file, { workerData: { modelPath, threads }, ...(execArgv ? { execArgv } : {}) });
    // The worker never keeps the process alive.
    this.worker.unref();
    this.worker.on('message', (reply: SmartTurnReply | { ready: true }) => {
      if ('ready' in reply) return;
      const waiter = this.waiting.get(reply.id);
      if (!waiter) return;
      this.waiting.delete(reply.id);
      if (reply.result) waiter.resolve(reply.result);
      else waiter.reject(new Error(reply.error ?? 'Smart Turn failed'));
    });
    const fail = (error: Error) => {
      this.failed = error;
      for (const waiter of this.waiting.values()) waiter.reject(error);
      this.waiting.clear();
    };
    this.worker.on('error', fail);
    this.worker.on('exit', (code) => fail(new Error(`Smart Turn worker exited (${code})`)));
  }

  /** Starts the worker and waits until its model is loaded. `threads`: onnxruntime's for the model (2: about 140 ms on a 4-core laptop; 4: about 95 ms). */
  static start(modelPath: string, threads = 2): Promise<SmartTurnWorker> {
    const made = new SmartTurnWorker(modelPath, threads);
    return new Promise((resolve, reject) => {
      const onMessage = (message: unknown) => {
        if (typeof message === 'object' && message !== null && 'ready' in message) {
          made.worker.off('message', onMessage);
          resolve(made);
        }
      };
      made.worker.on('message', onMessage);
      made.worker.once('error', reject);
    });
  }

  /** The turn so far, 16 kHz floats. The samples are copied, so the caller may keep adding to its own buffer. */
  predict(turn: Float32Array): Promise<SmartTurnResult> {
    if (this.failed) return Promise.reject(this.failed);
    const id = ++this.next;
    const samples = turn.slice(Math.max(0, turn.length - 8 * 16_000));
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.worker.postMessage({ id, samples } satisfies SmartTurnRequest, [samples.buffer]);
    });
  }

  async close(): Promise<void> {
    await this.worker.terminate();
  }
}
