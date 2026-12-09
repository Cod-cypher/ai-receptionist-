/**
 * Noise for the audio rehearsal: a steady bed under the whole call (road, wind, an engine idling, a TV), and short
 * wordless bursts (a cough, a door, a truck passing, and sounds cut from real calls) put on the line while the
 * receptionist is speaking.
 *
 * The beds and the cough, door and truck are MADE here from filtered noise and tones, the same every run (seeded):
 * they are not recordings, and stand in for the real thing only roughly. The TV is a voice model reading the news in
 * another voice. The real sounds are the wordless stretches kept from real calls (CALL_JOURNAL_DIR/phantoms-*).
 *
 * Three levels, as the root-mean-square of 16-bit samples (a caller's speech on these lines is 2,000 to 6,000):
 *   1  bed 150,   bursts 1,200
 *   2  bed 500,   bursts 3,000
 *   3  bed 1,500, bursts 7,000
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { linearToMulaw, mulawToLinear } from '../../../../audio/g711';
import { mulawOfWav } from '../../../../realtime/journal/caller-audio';
import type { Span } from './counts';

export type NoiseLevel = 0 | 1 | 2 | 3;
export type Bed = 'road' | 'wind' | 'engine' | 'tv';
export type Burst = 'cough' | 'door' | 'truck' | 'real';

export const BED_RMS: Record<NoiseLevel, number> = { 0: 0, 1: 150, 2: 500, 3: 1_500 };
export const BURST_RMS: Record<NoiseLevel, number> = { 0: 0, 1: 1_200, 2: 3_000, 3: 7_000 };

const RATE = 8_000;

/** The same numbers every run. */
function seeded(seed: number): () => number {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 0xffffffff;
  };
}

function lowPass(samples: Float64Array, hz: number): Float64Array {
  const a = Math.exp((-2 * Math.PI * hz) / RATE);
  let last = 0;
  return samples.map((sample) => (last = (1 - a) * sample + a * last));
}

function highPass(samples: Float64Array, hz: number): Float64Array {
  const low = lowPass(samples, hz);
  return samples.map((sample, i) => sample - low[i]!);
}

function white(n: number, random: () => number): Float64Array {
  return Float64Array.from({ length: n }, () => random() * 2 - 1);
}

const rmsOf = (samples: ArrayLike<number>): number => {
  let sum = 0;
  for (let i = 0; i < samples.length; i += 1) sum += samples[i]! * samples[i]!;
  return Math.sqrt(sum / Math.max(1, samples.length));
};

function toLevel(samples: Float64Array | Int16Array, rms: number): Int16Array {
  // Of its loud part: a burst's quiet tail does not count against it.
  const loud = Array.from(samples).map(Math.abs).sort((a, b) => b - a);
  const top = loud.slice(0, Math.max(1, Math.floor(loud.length / 2)));
  const now = rmsOf(top) || 1;
  return Int16Array.from(samples, (sample) => Math.max(-32_000, Math.min(32_000, Math.round((sample * rms) / now))));
}

function engineTone(n: number, hz: number, random: () => number): Float64Array {
  const out = new Float64Array(n);
  const phases = Array.from({ length: 10 }, () => random() * Math.PI * 2);
  for (let i = 0; i < n; i += 1) {
    const wobble = 1 + 0.02 * Math.sin((2 * Math.PI * 3 * i) / RATE);
    let sample = 0;
    for (let k = 1; k <= 10; k += 1) sample += Math.sin((2 * Math.PI * hz * k * wobble * i) / RATE + phases[k - 1]!) / k;
    out[i] = sample;
  }
  return out;
}

/** Ten seconds of a bed, to be looped. */
export function makeBed(bed: Exclude<Bed, 'tv'>, seed = 7): Float64Array {
  const random = seeded(seed + bed.length);
  const n = RATE * 10;
  if (bed === 'road') {
    const hiss = lowPass(white(n, random), 900);
    return hiss.map((sample, i) => sample * (1 + 0.25 * Math.sin((2 * Math.PI * 0.3 * i) / RATE)));
  }
  if (bed === 'wind') {
    const low = lowPass(white(n, random), 350);
    const gusts = lowPass(white(n, random), 0.6);
    const peak = Math.max(...Array.from(gusts).map(Math.abs)) || 1;
    return low.map((sample, i) => sample * (0.35 + 0.65 * Math.abs(gusts[i]! / peak)));
  }
  const tone = engineTone(n, 42, random);
  const rumble = lowPass(white(n, random), 200);
  return tone.map((sample, i) => sample + 0.8 * rumble[i]!);
}

export function makeBurst(burst: Exclude<Burst, 'real'>, seed = 11): Float64Array {
  const random = seeded(seed + burst.length * 3);
  if (burst === 'cough') {
    const out = new Float64Array(Math.round(RATE * 0.95));
    for (const [at, length] of [
      [0, 0.22],
      [0.3, 0.18],
      [0.58, 0.26],
    ] as const) {
      const n = Math.round(RATE * length);
      const body = lowPass(highPass(white(n, random), 350), 2_600);
      for (let i = 0; i < n; i += 1) {
        const attack = Math.min(1, i / (RATE * 0.012));
        out[Math.round(at * RATE) + i] = body[i]! * attack * Math.exp(-i / (RATE * 0.07));
      }
    }
    return out;
  }
  if (burst === 'door') {
    const n = Math.round(RATE * 0.4);
    const click = highPass(white(n, random), 1_200);
    return Float64Array.from({ length: n }, (_, i) => Math.sin((2 * Math.PI * 85 * i) / RATE) * Math.exp(-i / (RATE * 0.06)) + 0.7 * click[i]! * Math.exp(-i / (RATE * 0.008)));
  }
  const n = Math.round(RATE * 2.6);
  const roar = lowPass(white(n, random), 700);
  const tone = engineTone(n, 62, random);
  return Float64Array.from({ length: n }, (_, i) => {
    const x = (i / n - 0.5) / 0.22;
    return (roar[i]! * 2 + 0.6 * tone[i]!) * Math.exp(-x * x);
  });
}

/** Wordless stretches kept from real calls, as 16-bit samples: those half a second to three seconds long. */
export function realSounds(journals: string, most = 6): Int16Array[] {
  if (!existsSync(journals)) return [];
  const out: Int16Array[] = [];
  for (const dir of readdirSync(journals).filter((name) => name.startsWith('phantoms-'))) {
    for (const name of readdirSync(join(journals, dir)).filter((one) => one.endsWith('-caller.wav')).sort()) {
      const mulaw = mulawOfWav(readFileSync(join(journals, dir, name)));
      if (mulaw.length < RATE * 0.4 || mulaw.length > RATE * 3) continue;
      const samples = Int16Array.from(mulaw, (byte) => mulawToLinear(byte));
      if (rmsOf(samples) < 150) continue;
      out.push(samples);
      if (out.length >= most) return out;
    }
  }
  return out;
}

export interface NoisePlan {
  level: NoiseLevel;
  bed: Bed;
  /** Wordless bursts while the receptionist is speaking. */
  bursts: boolean;
}

export interface NoiseSources {
  /** The TV: speech in another voice, mu-law, looped. */
  tv?: Buffer;
  real: Int16Array[];
}

/** The noise of one call: mixed into each of the caller's frames, and remembered as where the wordless sounds were. */
export class NoiseTrack {
  readonly noise: Span[] = [];
  private readonly bed: Int16Array | null;
  private readonly bursts: Array<{ name: string; samples: Int16Array }> = [];
  private at = 0;
  private burst: { samples: Int16Array; offset: number } | null = null;
  private burstCount = 0;
  private lastBurstMs = -10_000;
  private speakingMs = 0;
  /** The bursts wait for a reply that has been playing this long, and come at most this often. */
  private static readonly AFTER_SPEAKING_MS = 900;
  private static readonly EVERY_MS = 9_000;

  constructor(
    readonly plan: NoisePlan,
    sources: NoiseSources,
  ) {
    const level = plan.level;
    if (level === 0) this.bed = null;
    else if (plan.bed === 'tv') this.bed = sources.tv ? toLevel(Int16Array.from(sources.tv, (byte) => mulawToLinear(byte)), BED_RMS[level] * 1.5) : null;
    else this.bed = toLevel(makeBed(plan.bed), BED_RMS[level]);
    if (plan.bursts && level > 0) {
      for (const name of ['cough', 'door', 'truck'] as const) this.bursts.push({ name, samples: toLevel(makeBurst(name), BURST_RMS[level]) });
      sources.real.forEach((samples, i) => this.bursts.push({ name: `real ${i + 1}`, samples: toLevel(samples, BURST_RMS[level]) }));
    }
  }

  /** The next 20 ms of the caller's side: `frame` (mu-law) with the noise in it. `speaking`: a reply is playing now. */
  mix(frame: Buffer, atMs: number, speaking: boolean): Buffer {
    this.speakingMs = speaking ? this.speakingMs + 20 : 0;
    if (!this.burst && this.bursts.length > 0 && this.speakingMs >= NoiseTrack.AFTER_SPEAKING_MS && atMs - this.lastBurstMs >= NoiseTrack.EVERY_MS) {
      const next = this.bursts[this.burstCount % this.bursts.length]!;
      this.burstCount += 1;
      this.burst = { samples: next.samples, offset: 0 };
      this.lastBurstMs = atMs;
      this.noise.push({ fromMs: atMs, toMs: atMs + Math.round(next.samples.length / 8), text: next.name });
    }
    if (!this.bed && !this.burst) return frame;
    const out = Buffer.alloc(frame.length);
    for (let i = 0; i < frame.length; i += 1) {
      let sample = mulawToLinear(frame[i]!);
      if (this.bed) sample += this.bed[(this.at + i) % this.bed.length]!;
      if (this.burst && this.burst.offset + i < this.burst.samples.length) sample += this.burst.samples[this.burst.offset + i]!;
      out[i] = linearToMulaw(Math.max(-32_000, Math.min(32_000, sample)));
    }
    this.at += frame.length;
    if (this.burst) {
      this.burst.offset += frame.length;
      if (this.burst.offset >= this.burst.samples.length) this.burst = null;
    }
    return out;
  }
}

export const BEDS: readonly Bed[] = ['road', 'wind', 'engine', 'tv'];
export const TV_TEXT =
  'In local news tonight, the city council has voted to approve next year’s budget after a long debate. Crews will begin work on the bridge on Monday, and drivers should expect delays through the end of the month. And in sports, the home team came back in the final minutes to win by three.';
