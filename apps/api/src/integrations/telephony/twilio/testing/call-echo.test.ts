import { describe, expect, it } from 'vitest';

import { echoAwareMask, envelope, isEchoSearch, pearson, predictedEcho, segmentEcho, type EchoModel } from './call-echo';

/** A model of a call with no OpenAI or gauge in it: envelopes only. */
function model(caller: Float64Array, played: Float64Array | null, lagMs: number | null, levelDb: number | null): EchoModel {
  return { call: 'test', stretches: [], lagMs, lagSpread: null, levelDb, greeting: null, noiseFloorDb: -90, speechLevelDb: -20, caller, played };
}

/** A played envelope that rises and falls like speech, and the line hearing it `lagFrames` later, `lossDb` quieter. */
function speechLike(frames: number, seed: number): Float64Array {
  return Float64Array.from({ length: frames }, (_, i) => {
    const h = Math.sin(i * 12.9898 + seed * 78.233) * 43_758.5453;
    return -30 - 25 * (h - Math.floor(h)) * (Math.sin(i / 3) > 0 ? 1 : 0.2);
  });
}

describe('the echo measures', () => {
  it('reduces audio to its energy per 20 ms frame, in dB below full scale', () => {
    const loud = new Int16Array(320).fill(16_384);
    const env = envelope(loud);
    expect(env).toHaveLength(2);
    expect(env[0]).toBeCloseTo(-6.02, 1);
    expect(envelope(new Int16Array(160))[0]).toBe(-90);
  });

  it('correlates like Pearson', () => {
    expect(pearson([1, 2, 3, 4], [2, 4, 6, 8])).toBeCloseTo(1, 6);
    expect(pearson([1, 2, 3, 4], [4, 3, 2, 1])).toBeCloseTo(-1, 6);
  });

  it("finds a segment's echo at its lag and level, and not against unrelated audio", () => {
    const played = speechLike(600, 1);
    const caller = new Float64Array(600).fill(-90);
    for (let f = 25; f < 600; f += 1) caller[f] = played[f - 25]! - 20;
    const found = segmentEcho(model(caller, played, null, null), 4_000, 4_600);
    expect(found?.lagMs).toBe(500);
    expect(found?.levelDb).toBeCloseTo(-20, 1);
    expect(isEchoSearch(found)).toBe(true);
    const unrelated = segmentEcho(model(speechLike(600, 7), played, null, null), 4_000, 4_600);
    expect(isEchoSearch(unrelated)).toBe(false);
  });

  it('lets through only what is louder than the predicted echo by the margin', () => {
    const played = new Float64Array(20).fill(-30);
    const caller = new Float64Array(20).fill(-50);
    caller[10] = -30;
    const echo = model(caller, played, 100, -20);
    // Echo is predicted at -50 dB from frame 5 on; before that nothing is played into the line.
    expect(predictedEcho(echo)[4]).toBe(-Infinity);
    expect(predictedEcho(echo)[6]).toBe(-50);
    const mask = echoAwareMask(echo, 6);
    expect(mask[2]).toBe(1);
    expect(mask[6]).toBe(0);
    expect(mask[10]).toBe(1);
  });
});
