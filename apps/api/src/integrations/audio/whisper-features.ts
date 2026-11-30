/**
 * Whisper's log-mel features, as Smart Turn takes them.
 *
 * Smart Turn's encoder is Whisper Tiny's, and its reference code makes its
 * input with transformers' WhisperFeatureExtractor(chunk_length=8), called
 * with do_normalize=True on 8 s of 16 kHz audio. This is that extractor's
 * numpy path, step for step:
 *
 *   1. zero-mean, unit-variance normalisation of the whole 8 s window
 *      (padding included): (x - mean) / sqrt(var + 1e-7);
 *   2. a short-time Fourier transform: 400-sample periodic Hann window, hop
 *      160, centred with 200 samples of reflect padding at each end, power
 *      |X|^2 of the 201 one-sided bins;
 *   3. 80 Slaney-scale, Slaney-normalised triangular mel filters, 0 to
 *      8 kHz; floor at 1e-10; log10;
 *   4. the last of the 801 frames dropped; everything clamped to 8 below the
 *      loudest value; (x + 4) / 4.
 *
 * Out: 80 x 800 floats, mel band by band (row-major), as the model's
 * `input_features` [1, 80, 800] wants them.
 */

export const SAMPLE_RATE = 16_000;
export const N_FFT = 400;
export const HOP = 160;
export const N_MELS = 80;
/** Smart Turn looks at the last 8 s. */
export const WINDOW_SAMPLES = 8 * SAMPLE_RATE;
export const N_FRAMES = WINDOW_SAMPLES / HOP;
const N_BINS = N_FFT / 2 + 1;

/* ---------------------------------------------------------------- mel bank */

function hertzToMel(hz: number): number {
  return hz >= 1_000 ? 15 + (Math.log(hz / 1_000) * 27) / Math.log(6.4) : (3 * hz) / 200;
}

function melToHertz(mel: number): number {
  return mel >= 15 ? 1_000 * Math.exp((Math.log(6.4) / 27) * (mel - 15)) : (200 * mel) / 3;
}

/** The filters, [mel][bin]. */
export const MEL_FILTERS: Float64Array[] = (() => {
  const fftFreqs = Array.from({ length: N_BINS }, (_, i) => (i * (SAMPLE_RATE / 2)) / (N_BINS - 1));
  const melMax = hertzToMel(SAMPLE_RATE / 2);
  const edges = Array.from({ length: N_MELS + 2 }, (_, i) => melToHertz((i * melMax) / (N_MELS + 1)));
  const filters: Float64Array[] = [];
  for (let m = 0; m < N_MELS; m += 1) {
    const [low, centre, high] = [edges[m]!, edges[m + 1]!, edges[m + 2]!];
    const norm = 2 / (high - low);
    const row = new Float64Array(N_BINS);
    for (let b = 0; b < N_BINS; b += 1) {
      const down = (fftFreqs[b]! - low) / (centre - low);
      const up = (high - fftFreqs[b]!) / (high - centre);
      row[b] = Math.max(0, Math.min(down, up)) * norm;
    }
    filters.push(row);
  }
  return filters;
})();

/** The bins each filter is not zero over: the sum skips the rest. */
const MEL_SPANS: Array<[number, number]> = MEL_FILTERS.map((row) => {
  let from = 0;
  while (from < N_BINS && row[from] === 0) from += 1;
  let to = N_BINS;
  while (to > from && row[to - 1] === 0) to -= 1;
  return [from, to];
});

/* --------------------------------------------------------------------- FFT */

/** Periodic Hann, as numpy's hanning(n + 1) without its last point. */
const WINDOW: Float64Array = Float64Array.from({ length: N_FFT }, (_, n) => 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / N_FFT));

/*
 * 400 = 16 x 25. A transform of that length is 25 transforms of 16 points,
 * a twiddle, then 16 transforms of 25 points (Cooley-Tukey with two
 * factors): about 17 000 multiplications a frame instead of 160 000.
 * Input n = 25 n1 + n2, output k = k1 + 16 k2.
 */
const N1 = 16;
const N2 = 25;
/** e^(-2 pi i n k / N) for each (k, n) of a stage, as flat [k * N + n] tables, twiddle folded into stage 1. */
const STAGE1_RE = new Float64Array(N2 * N1 * N1);
const STAGE1_IM = new Float64Array(N2 * N1 * N1);
for (let n2 = 0; n2 < N2; n2 += 1) {
  for (let k1 = 0; k1 < N1; k1 += 1) {
    for (let n1 = 0; n1 < N1; n1 += 1) {
      // W_16^(n1 k1) x W_400^(n2 k1) = W_400^(25 n1 k1 + n2 k1)
      const angle = (-2 * Math.PI * (N2 * n1 * k1 + n2 * k1)) / N_FFT;
      STAGE1_RE[(n2 * N1 + k1) * N1 + n1] = Math.cos(angle);
      STAGE1_IM[(n2 * N1 + k1) * N1 + n1] = Math.sin(angle);
    }
  }
}
const STAGE2_RE = new Float64Array(N2 * N2);
const STAGE2_IM = new Float64Array(N2 * N2);
for (let k2 = 0; k2 < N2; k2 += 1) {
  for (let n2 = 0; n2 < N2; n2 += 1) {
    const angle = (-2 * Math.PI * n2 * k2) / N2;
    STAGE2_RE[k2 * N2 + n2] = Math.cos(angle);
    STAGE2_IM[k2 * N2 + n2] = Math.sin(angle);
  }
}
const A_RE = new Float64Array(N_FFT);
const A_IM = new Float64Array(N_FFT);
const COLUMN = new Float64Array(N1);

/** Power of the 201 one-sided bins of a 400-sample real frame. */
export function powerSpectrum(frame: Float64Array, out: Float64Array = new Float64Array(N_BINS)): Float64Array {
  // Stage 1: for each n2, a 16-point DFT over n1 of the real input, times the twiddle W_400^(n2 k1).
  for (let n2 = 0; n2 < N2; n2 += 1) {
    for (let n1 = 0; n1 < N1; n1 += 1) COLUMN[n1] = frame[N2 * n1 + n2]!;
    for (let k1 = 0; k1 < N1; k1 += 1) {
      const base = (n2 * N1 + k1) * N1;
      let re = 0;
      let im = 0;
      for (let n1 = 0; n1 < N1; n1 += 1) {
        const x = COLUMN[n1]!;
        re += x * STAGE1_RE[base + n1]!;
        im += x * STAGE1_IM[base + n1]!;
      }
      A_RE[k1 * N2 + n2] = re;
      A_IM[k1 * N2 + n2] = im;
    }
  }
  // Stage 2: for each k1, a 25-point DFT over n2, for the bins up to 200.
  for (let k1 = 0; k1 < N1; k1 += 1) {
    const row = k1 * N2;
    for (let k2 = 0; k2 < N2; k2 += 1) {
      const k = k1 + N1 * k2;
      if (k >= N_BINS) break;
      const base = k2 * N2;
      let re = 0;
      let im = 0;
      for (let n2 = 0; n2 < N2; n2 += 1) {
        const c = STAGE2_RE[base + n2]!;
        const s = STAGE2_IM[base + n2]!;
        const xr = A_RE[row + n2]!;
        const xi = A_IM[row + n2]!;
        re += xr * c - xi * s;
        im += xr * s + xi * c;
      }
      out[k] = re * re + im * im;
    }
  }
  return out;
}

/* ---------------------------------------------------------------- features */

/**
 * Smart Turn's rule for the audio it is given: the last 8 s, and when there
 * is less, zeros in front to make up 8 s.
 */
export function lastEightSeconds(samples: Float32Array): Float32Array {
  if (samples.length >= WINDOW_SAMPLES) return samples.slice(samples.length - WINDOW_SAMPLES);
  const out = new Float32Array(WINDOW_SAMPLES);
  out.set(samples, WINDOW_SAMPLES - samples.length);
  return out;
}

/** Features of exactly 8 s of 16 kHz audio (see `lastEightSeconds`): 80 x 800, row-major. */
export function whisperFeatures(window: Float32Array): Float32Array {
  if (window.length !== WINDOW_SAMPLES) throw new Error(`Whisper features need ${WINDOW_SAMPLES} samples, got ${window.length}`);

  // 1. Zero mean, unit variance, over the whole window.
  let mean = 0;
  for (let i = 0; i < window.length; i += 1) mean += window[i]!;
  mean /= window.length;
  let variance = 0;
  for (let i = 0; i < window.length; i += 1) variance += (window[i]! - mean) ** 2;
  variance /= window.length;
  const scale = 1 / Math.sqrt(variance + 1e-7);

  // 2. Centred: 200 samples of reflect padding at each end.
  const pad = N_FFT / 2;
  const padded = new Float64Array(window.length + 2 * pad);
  for (let i = 0; i < window.length; i += 1) padded[pad + i] = (window[i]! - mean) * scale;
  for (let i = 1; i <= pad; i += 1) {
    padded[pad - i] = padded[pad + i]!;
    padded[pad + window.length - 1 + i] = padded[pad + window.length - 1 - i]!;
  }

  // 3. Frames, power, mel, log10. Frame 800 of 801 is computed by numpy and dropped; here it is not computed.
  const logMel = new Float64Array(N_MELS * N_FRAMES);
  const frame = new Float64Array(N_FFT);
  const power = new Float64Array(N_BINS);
  let max = -Infinity;
  for (let f = 0; f < N_FRAMES; f += 1) {
    const start = f * HOP;
    for (let n = 0; n < N_FFT; n += 1) frame[n] = padded[start + n]! * WINDOW[n]!;
    powerSpectrum(frame, power);
    for (let m = 0; m < N_MELS; m += 1) {
      const row = MEL_FILTERS[m]!;
      const [from, to] = MEL_SPANS[m]!;
      let sum = 0;
      for (let b = from; b < to; b += 1) sum += row[b]! * power[b]!;
      const value = Math.log10(Math.max(sum, 1e-10));
      logMel[m * N_FRAMES + f] = value;
      if (value > max) max = value;
    }
  }

  // 4. Clamp and scale.
  const out = new Float32Array(N_MELS * N_FRAMES);
  for (let i = 0; i < out.length; i += 1) out[i] = (Math.max(logMel[i]!, max - 8) + 4) / 4;
  return out;
}
