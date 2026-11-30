/**
 * Telephone audio as the open turn models want it.
 *
 * Twilio carries the caller as 8 kHz G.711 μ-law. Silero VAD takes 8 kHz
 * float samples as they are; Smart Turn takes 16 kHz mono PCM. Doubling the
 * rate is zero-stuffing (a zero between every two samples) followed by a
 * low-pass filter at the old Nyquist frequency, 4 kHz, which removes the
 * mirror image of the voice band that zero-stuffing makes between 4 and
 * 8 kHz. Nothing above 4 kHz is invented: the 16 kHz audio holds what the
 * telephone line held, and nothing more.
 *
 * Samples are floats in [-1, 1): the 16-bit value over 32 768, as both
 * models were trained on.
 */

import { mulawToLinear } from './g711';

/** μ-law byte to a float sample in [-1, 1). */
const MULAW_FLOAT: Float32Array = (() => {
  const table = new Float32Array(256);
  for (let byte = 0; byte < 256; byte += 1) table[byte] = mulawToLinear(byte) / 32_768;
  return table;
})();

/** 8 kHz μ-law as float samples at the same rate. */
export function mulawToFloat(mulaw: Uint8Array): Float32Array {
  const out = new Float32Array(mulaw.length);
  for (let i = 0; i < mulaw.length; i += 1) out[i] = MULAW_FLOAT[mulaw[i]!]!;
  return out;
}

/** Taps of the interpolation filter: odd, so it has a centre and a whole-sample delay. */
export const UPSAMPLE_TAPS = 63;
/** The filter's delay, in output (16 kHz) samples. */
export const UPSAMPLE_DELAY = (UPSAMPLE_TAPS - 1) / 2;

/**
 * Windowed-sinc low-pass at 4 kHz for 16 kHz audio (Blackman window), scaled
 * by two: zero-stuffing halves the level, and the filter puts it back.
 */
const FILTER: Float64Array = (() => {
  const h = new Float64Array(UPSAMPLE_TAPS);
  const fc = 0.25; // 4 kHz of 16 kHz
  let sum = 0;
  for (let n = 0; n < UPSAMPLE_TAPS; n += 1) {
    const x = n - UPSAMPLE_DELAY;
    const sinc = x === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * x) / (Math.PI * x);
    const t = n / (UPSAMPLE_TAPS - 1);
    const window = 0.42 - 0.5 * Math.cos(2 * Math.PI * t) + 0.08 * Math.cos(4 * Math.PI * t);
    h[n] = sinc * window;
    sum += h[n]!;
  }
  for (let n = 0; n < UPSAMPLE_TAPS; n += 1) h[n] = (2 * h[n]!) / sum;
  return h;
})();

/** The taps that meet an input sample, split by the phase of the output sample: even and odd. */
const PHASES: [Float64Array, Float64Array] = (() => {
  const even: number[] = [];
  const odd: number[] = [];
  for (let n = 0; n < UPSAMPLE_TAPS; n += 1) (n % 2 === 0 ? even : odd).push(FILTER[n]!);
  return [Float64Array.from(even), Float64Array.from(odd)];
})();

/**
 * Streaming 8 kHz to 16 kHz. Two output samples for every input sample; the
 * filter's history is carried between calls, so feeding audio in one piece
 * or frame by frame gives the same samples. The output lags the input by
 * `UPSAMPLE_DELAY` samples at 16 kHz (just under 2 ms).
 */
export class Upsample8kTo16k {
  /** The last input samples, newest last: as many as one phase of the filter spans. */
  private readonly history = new Float64Array(Math.ceil(UPSAMPLE_TAPS / 2));

  /** 8 kHz float samples in, 16 kHz float samples out (twice as many). */
  push(input: Float32Array): Float32Array {
    const out = new Float32Array(input.length * 2);
    const history = this.history;
    const span = history.length;
    for (let i = 0; i < input.length; i += 1) {
      history.copyWithin(0, 1);
      history[span - 1] = input[i]!;
      // Output 2i takes the even taps against the inputs at even distances; 2i + 1 the odd taps.
      for (let phase = 0; phase < 2; phase += 1) {
        const taps = PHASES[phase as 0 | 1];
        let acc = 0;
        // Tap n of the full filter meets input sample (2i + phase - n) / 2 when that is whole.
        for (let k = 0; k < taps.length; k += 1) {
          const n = 2 * k + (phase === 0 ? 0 : 1);
          const back = (n - phase) / 2;
          acc += taps[k]! * history[span - 1 - back]!;
        }
        out[2 * i + phase] = acc;
      }
    }
    return out;
  }
}

/** 8 kHz μ-law to 16 kHz float samples, all at once. */
export function mulawTo16k(mulaw: Uint8Array): Float32Array {
  return new Upsample8kTo16k().push(mulawToFloat(mulaw));
}
