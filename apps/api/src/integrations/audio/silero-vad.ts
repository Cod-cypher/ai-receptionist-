/**
 * Silero VAD: is there speech in this stretch of audio?
 *
 * The model (MIT licence, github.com/snakers4/silero-vad, file
 * `src/silero_vad/data/silero_vad.onnx`) takes 8 kHz audio in windows of 256
 * samples (32 ms), each with the last 32 samples of the window before it put
 * in front, and carries a state of [2, 1, 128] from window to window. Out: a
 * probability of speech for the window. These sizes are the reference
 * wrapper's (`OnnxWrapper` in utils_vad.py): "num_samples = 512 if sr ==
 * 16000 else 256", "context_size = 64 if sr == 16000 else 32".
 *
 * Twilio's frames are 160 samples (20 ms); `SileroStream` gathers them into
 * 256-sample windows, so a window's result comes every 32 ms, not every
 * frame. Samples are floats in [-1, 1) (`mulawToFloat`).
 *
 * One `SileroVad` per process holds the model; one `SileroStream` per call
 * holds that call's state. Windows of a stream are run one after another,
 * never two at once, since each needs the state the last one left.
 */

import { InferenceSession, Tensor } from 'onnxruntime-node';

export const SILERO_RATE = 8_000;
/** Samples a window, at 8 kHz. */
export const SILERO_WINDOW = 256;
/** Samples of the window before, put in front of each. */
export const SILERO_CONTEXT = 32;
/** The length of a window, in milliseconds. */
export const SILERO_WINDOW_MS = (SILERO_WINDOW / SILERO_RATE) * 1_000;
const STATE_SIZE = 2 * 1 * 128;

export interface SileroWindow {
  /** Which window of the stream, from 0: it covers samples [index * 256, (index + 1) * 256). */
  index: number;
  probability: number;
  /** How long the model took over it. */
  ms: number;
}

export class SileroVad {
  private constructor(private readonly session: InferenceSession) {}

  /** Loads the model. One thread: it is run 31 times a second per call, never needing more. */
  static async load(path: string): Promise<SileroVad> {
    const session = await InferenceSession.create(path, { intraOpNumThreads: 1, interOpNumThreads: 1, executionMode: 'sequential', graphOptimizationLevel: 'all' });
    return new SileroVad(session);
  }

  /** A stream for one call. */
  stream(): SileroStream {
    return new SileroStream(this.session);
  }

  async close(): Promise<void> {
    await this.session.release();
  }
}

export class SileroStream {
  private state = new Float32Array(STATE_SIZE);
  /** The context in front, then the window: what the model is given each time. */
  private readonly input = new Float32Array(SILERO_CONTEXT + SILERO_WINDOW);
  private readonly pending = new Float32Array(SILERO_WINDOW);
  private filled = 0;
  private windows = 0;
  private readonly sampleRate = new Tensor('int64', BigInt64Array.from([BigInt(SILERO_RATE)]), []);
  /** The windows waiting to be run, and the run under way. */
  private queue: Promise<unknown> = Promise.resolve();
  private closed = false;

  constructor(private readonly session: InferenceSession) {}

  /**
   * Adds samples. Each window they complete is run, in order, after the
   * windows before it; the promise gives the results of the windows these
   * samples completed (none, often: a frame is 160 samples, a window 256).
   */
  push(samples: Float32Array): Promise<SileroWindow[]> {
    const ready: Float32Array[] = [];
    let at = 0;
    while (at < samples.length) {
      const take = Math.min(SILERO_WINDOW - this.filled, samples.length - at);
      this.pending.set(samples.subarray(at, at + take), this.filled);
      this.filled += take;
      at += take;
      if (this.filled === SILERO_WINDOW) {
        ready.push(this.pending.slice());
        this.filled = 0;
      }
    }
    if (ready.length === 0) return Promise.resolve([]);
    const run = this.queue.then(async () => {
      const out: SileroWindow[] = [];
      for (const window of ready) {
        if (this.closed) break;
        out.push(await this.run(window));
      }
      return out;
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** No more windows are run; one under way finishes. */
  close(): void {
    this.closed = true;
  }

  private async run(window: Float32Array): Promise<SileroWindow> {
    const started = performance.now();
    this.input.set(window, SILERO_CONTEXT);
    const result = await this.session.run({
      input: new Tensor('float32', this.input.slice(), [1, SILERO_CONTEXT + SILERO_WINDOW]),
      state: new Tensor('float32', this.state, [2, 1, 128]),
      sr: this.sampleRate,
    });
    this.state = new Float32Array(result.stateN!.data as Float32Array);
    // The last 32 samples of this window go in front of the next.
    this.input.copyWithin(0, SILERO_WINDOW);
    const probability = (result.output!.data as Float32Array)[0]!;
    return { index: this.windows++, probability, ms: performance.now() - started };
  }
}
