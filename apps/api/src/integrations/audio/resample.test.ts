import { describe, expect, it } from 'vitest';

import { linearToMulaw, mulawToLinear } from './g711';
import { UPSAMPLE_DELAY, Upsample8kTo16k, mulawTo16k, mulawToFloat } from './resample';

/** An 8 kHz μ-law sine wave. */
function sine8k(frequencyHz: number, seconds: number, amplitude = 12_000): Uint8Array {
  const n = Math.round(8_000 * seconds);
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) out[i] = linearToMulaw(amplitude * Math.sin((2 * Math.PI * frequencyHz * i) / 8_000));
  return out;
}

/** The level of one frequency in 16 kHz samples, as the amplitude of a sine there. */
function levelAt(samples: Float32Array, frequencyHz: number, skip = 200): number {
  let re = 0;
  let im = 0;
  let n = 0;
  for (let i = skip; i < samples.length; i += 1) {
    const angle = (2 * Math.PI * frequencyHz * i) / 16_000;
    re += samples[i]! * Math.cos(angle);
    im += samples[i]! * Math.sin(angle);
    n += 1;
  }
  return (2 * Math.hypot(re, im)) / n;
}

describe('8 kHz to 16 kHz', () => {
  it('decodes μ-law to floats on the 16-bit scale', () => {
    const bytes = Uint8Array.from([0x00, 0x7f, 0x80, 0xff, 0x55]);
    const floats = mulawToFloat(bytes);
    bytes.forEach((byte, i) => expect(floats[i]).toBeCloseTo(mulawToLinear(byte) / 32_768, 6));
    expect(Math.max(...Array.from(floats, Math.abs))).toBeLessThanOrEqual(1);
  });

  it('gives two samples for every one', () => {
    expect(mulawTo16k(sine8k(440, 0.5)).length).toBe(8_000);
  });

  it('keeps a tone in the voice band at its level', () => {
    for (const hz of [300, 1_000, 3_000]) {
      const out = mulawTo16k(sine8k(hz, 0.5));
      expect(levelAt(out, hz)).toBeCloseTo(12_000 / 32_768, 1);
    }
  });

  it('adds no mirror image above 4 kHz', () => {
    const out = mulawTo16k(sine8k(1_000, 0.5));
    // Zero-stuffing alone puts a copy of a 1 kHz tone at 7 kHz, as loud as the tone.
    expect(levelAt(out, 7_000)).toBeLessThan(levelAt(out, 1_000) * 0.01);
  });

  it('gives the same samples fed frame by frame as fed at once', () => {
    const input = mulawToFloat(sine8k(700, 0.3));
    const whole = new Upsample8kTo16k().push(input);
    const stream = new Upsample8kTo16k();
    const parts: number[] = [];
    for (let at = 0; at < input.length; at += 160) parts.push(...stream.push(input.subarray(at, at + 160)));
    expect(parts.length).toBe(whole.length);
    parts.forEach((value, i) => expect(value).toBe(whole[i]));
  });

  it('carries each input sample through after the filter delay', () => {
    // An impulse comes out at twice its position plus the delay, at full height.
    const input = new Float32Array(100);
    input[10] = 1;
    const out = new Upsample8kTo16k().push(input);
    let peak = 0;
    out.forEach((value, i) => {
      if (Math.abs(value) > Math.abs(out[peak]!)) peak = i;
    });
    expect(peak).toBe(20 + UPSAMPLE_DELAY);
    expect(out[peak]).toBeCloseTo(1, 1);
  });
});
