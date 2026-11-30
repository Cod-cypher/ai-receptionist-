import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { SILERO_WINDOW, SileroVad } from './silero-vad';
import { SmartTurnModel, SmartTurnWorker } from './smart-turn';
import { MEL_FILTERS, N_FRAMES, N_MELS, WINDOW_SAMPLES, lastEightSeconds, powerSpectrum, whisperFeatures } from './whisper-features';

const MODELS = join(__dirname, '..', '..', '..', '.cache', 'models');
const SILERO = join(MODELS, 'silero_vad.onnx');
const SMART_TURN = join(MODELS, 'smart-turn-v3.2-cpu.onnx');

/**
 * The signal the reference values below were made from, by transformers'
 * WhisperFeatureExtractor(chunk_length=8) with do_normalize=True (numpy path,
 * transformers 4.x) and onnxruntime 1.x in Python, on 1 December 2026.
 */
function referenceSignal(): Float32Array {
  const x = new Float32Array(32_000);
  for (let n = 0; n < x.length; n += 1) {
    x[n] = 0.1 * Math.sin((2 * Math.PI * 440 * n) / 16_000) + (n % 3_200 < 1_600 ? 0.05 * Math.sin((2 * Math.PI * 2_500 * n) / 16_000) : 0);
  }
  return x;
}
const REFERENCE: Array<[mel: number, frame: number, value: number]> = [
  [0, 0, -0.19829893112182617],
  [0, 799, 0.841191291809082],
  [10, 700, 1.712235927581787],
  [40, 750, 0.8033702373504639],
  [79, 780, 0.3762112259864807],
  [20, 600, 0.9851803779602051],
];
const REFERENCE_MEAN = -0.12574096024036407;
const REFERENCE_SMART_TURN = 0.9540347456932068;

describe('Whisper features', () => {
  it('transforms a frame as a plain DFT does', () => {
    const frame = Float64Array.from({ length: 400 }, (_, n) => Math.sin(n * 0.37) + 0.3 * Math.cos(n * 1.9) + ((n * 7919) % 13) / 13);
    const fast = powerSpectrum(frame);
    for (const k of [0, 1, 7, 16, 25, 99, 100, 150, 200]) {
      let re = 0;
      let im = 0;
      for (let n = 0; n < 400; n += 1) {
        re += frame[n]! * Math.cos((2 * Math.PI * n * k) / 400);
        im -= frame[n]! * Math.sin((2 * Math.PI * n * k) / 400);
      }
      expect(fast[k]).toBeCloseTo(re * re + im * im, 6);
    }
  });

  it('has 80 triangular filters from 0 to 8 kHz', () => {
    expect(MEL_FILTERS).toHaveLength(80);
    expect(MEL_FILTERS.every((row) => row.length === 201 && row.some((value) => value > 0))).toBe(true);
    expect(MEL_FILTERS[0]![0]).toBe(0);
  });

  it('pads a short turn with zeros in front and keeps the last 8 s of a long one', () => {
    const short = lastEightSeconds(Float32Array.from([1, 2, 3]));
    expect(short.length).toBe(WINDOW_SAMPLES);
    expect(Array.from(short.subarray(-3))).toEqual([1, 2, 3]);
    expect(short[0]).toBe(0);
    const long = Float32Array.from({ length: WINDOW_SAMPLES + 5 }, (_, i) => i);
    expect(lastEightSeconds(long)[0]).toBe(5);
  });

  it('gives what transformers gives', () => {
    const features = whisperFeatures(lastEightSeconds(referenceSignal()));
    expect(features.length).toBe(N_MELS * N_FRAMES);
    for (const [mel, frame, value] of REFERENCE) expect(features[mel * N_FRAMES + frame]).toBeCloseTo(value, 4);
    expect(features.reduce((sum, value) => sum + value, 0) / features.length).toBeCloseTo(REFERENCE_MEAN, 5);
  });
});

describe.skipIf(!existsSync(SMART_TURN))('Smart Turn v3.2 (model in .cache/models)', () => {
  it('gives what the reference code gives', async () => {
    const model = await SmartTurnModel.load(SMART_TURN);
    const result = await model.predict(referenceSignal());
    expect(result.probability).toBeCloseTo(REFERENCE_SMART_TURN, 4);
    expect(result.complete).toBe(true);
    await model.close();
  });

  it('gives the same in its worker thread', async () => {
    const worker = await SmartTurnWorker.start(SMART_TURN);
    const result = await worker.predict(referenceSignal());
    expect(result.probability).toBeCloseTo(REFERENCE_SMART_TURN, 4);
    await worker.close();
  }, 30_000);
});

describe.skipIf(!existsSync(SILERO))('Silero VAD (model in .cache/models)', () => {
  it('runs a window per 256 samples, frames of 160 gathered, and hears no speech in silence', async () => {
    const vad = await SileroVad.load(SILERO);
    const stream = vad.stream();
    const silence = new Float32Array(160);
    const results = [];
    for (let i = 0; i < 25; i += 1) results.push(...(await stream.push(silence)));
    // 25 frames of 160 are 4 000 samples: 15 windows of 256.
    expect(results.map((window) => window.index)).toEqual(Array.from({ length: Math.floor(4_000 / SILERO_WINDOW) }, (_, i) => i));
    expect(Math.max(...results.map((window) => window.probability))).toBeLessThan(0.5);
    await vad.close();
  });
});
