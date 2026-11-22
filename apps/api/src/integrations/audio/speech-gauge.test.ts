import { isDeepStrictEqual } from 'node:util';
import { describe, expect, it } from 'vitest';

import { linearToMulaw } from './g711';
import {
  MIN_VOICED_RMS,
  QUIET_VOICED_RMS,
  SpeechGauge,
  VoiceLevel,
  feedGauge,
  feedVoiceLevel,
  frameRms,
  gaugeFloor,
  newGauge,
  newVoiceLevel,
  type GaugeState,
  type VoiceLevelState,
} from './speech-gauge';

/** 20 ms of μ-law at a sine wave of the given amplitude (16-bit scale). */
function tone(amplitude: number, frames = 1): Buffer {
  const out = Buffer.alloc(160 * frames);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = linearToMulaw(amplitude * Math.sin((2 * Math.PI * 440 * i) / 8000));
  }
  return out;
}

const SILENCE = Buffer.alloc(160, 0xff);

describe('SpeechGauge', () => {
  it('measures μ-law silence as silence and a loud tone as loud', () => {
    expect(frameRms(SILENCE)).toBeLessThan(10);
    expect(frameRms(tone(8000))).toBeGreaterThan(4000);
  });

  it('counts voiced milliseconds and the silence after them', () => {
    const gauge = new SpeechGauge();
    for (let i = 0; i < 15; i += 1) gauge.feed(tone(6000)); // 300 ms of speech
    expect(gauge.voicedMs).toBe(300);
    expect(gauge.trailingSilenceMs).toBe(0);

    for (let i = 0; i < 12; i += 1) gauge.feed(SILENCE); // 240 ms of quiet
    expect(gauge.voicedMs).toBe(300);
    expect(gauge.trailingSilenceMs).toBe(240);
    expect(gauge.totalMs).toBe(540);
  });

  it('does not mistake line noise for speech', () => {
    const gauge = new SpeechGauge();
    for (let i = 0; i < 25; i += 1) gauge.feed(tone(200)); // hiss well below speech level
    expect(gauge.voicedMs).toBe(0);
    expect(gauge.trailingSilenceMs).toBe(500);
  });

  it('hears a quiet caller', () => {
    const gauge = new SpeechGauge();
    expect(gauge.feed(tone(500))).toBe(true); // RMS ~350: soft speech on a handset
  });

  it('raises the bar on a noisy line so speech must stand out from it', () => {
    const gauge = new SpeechGauge();
    for (let i = 0; i < 50; i += 1) gauge.feed(tone(320)); // constant noise just under the absolute threshold
    const floor = gauge.floor;
    expect(floor).toBeGreaterThan(200);
    expect(gauge.feed(tone(600))).toBe(false); // above the absolute minimum, but not above the line's noise
    expect(gauge.feed(tone(6000))).toBe(true);
  });

  it('hears a caller quieter than the usual bar when told their level', () => {
    // A real call: the caller's voice sat under the usual bar, the gauge heard 0 ms, and the reply talked over them.
    const soft = tone(280); // RMS ~200
    expect(new SpeechGauge().feed(soft)).toBe(false);
    expect(new SpeechGauge(undefined, QUIET_VOICED_RMS).feed(soft)).toBe(true);
    // A quiet line still is not a voice.
    expect(new SpeechGauge(undefined, QUIET_VOICED_RMS).feed(tone(150))).toBe(false);
  });

  it('keeps the loudest frame, for the trail', () => {
    const gauge = new SpeechGauge();
    gauge.feed(tone(280));
    gauge.feed(SILENCE);
    expect(Math.round(gauge.loudestRms)).toBe(Math.round(frameRms(tone(280))));
  });

  it('judges a frame it is given the level of exactly as it judges the frame', () => {
    // The gateway measures each frame once and tells its gauges the level; a
    // call replayed from its journal has only the levels. Speech, hiss, a
    // quiet voice, pauses, a short frame, and a noisy stretch that raises the floor.
    const frames = [
      ...Array.from({ length: 12 }, () => tone(6000)),
      ...Array.from({ length: 20 }, () => SILENCE),
      ...Array.from({ length: 60 }, () => tone(320)),
      tone(600),
      tone(280),
      tone(500).subarray(0, 80),
      ...Array.from({ length: 8 }, () => tone(4000)),
      SILENCE,
    ];
    const reading = (gauge: SpeechGauge) => ({
      voicedMs: gauge.voicedMs,
      totalMs: gauge.totalMs,
      trailingSilenceMs: gauge.trailingSilenceMs,
      loudestRms: gauge.loudestRms,
      floor: gauge.floor,
    });

    for (const bar of [undefined, QUIET_VOICED_RMS]) {
      const byFrame = new SpeechGauge(undefined, bar);
      const byLevel = new SpeechGauge(undefined, bar);
      for (const frame of frames) {
        expect(byLevel.feedLevel(frameRms(frame), frame.length / 8)).toBe(byFrame.feed(frame));
        expect(reading(byLevel)).toEqual(reading(byFrame));
      }
      expect(byFrame.voicedMs).toBeGreaterThan(0);
    }

    // The bar given with one frame, as for the gauge that listens for the whole call.
    const byFrame = new SpeechGauge();
    const byLevel = new SpeechGauge();
    for (const frame of frames) {
      expect(byLevel.feedLevel(frameRms(frame), frame.length / 8, QUIET_VOICED_RMS)).toBe(byFrame.feed(frame, QUIET_VOICED_RMS));
    }
    expect(reading(byLevel)).toEqual(reading(byFrame));
  });
});

describe('VoiceLevel', () => {
  it('keeps the usual bar until it has heard half a second of the caller', () => {
    const voice = new VoiceLevel();
    for (let i = 0; i < 10; i += 1) voice.feed(tone(280));
    expect(voice.minVoicedRms).toBe(MIN_VOICED_RMS);
  });

  it('lowers the bar for a quiet caller, never below the quiet minimum, and ignores the pauses between words', () => {
    const voice = new VoiceLevel();
    for (let i = 0; i < 40; i += 1) {
      voice.feed(tone(280)); // RMS ~200
      voice.feed(SILENCE);
    }
    expect(voice.minVoicedRms).toBe(QUIET_VOICED_RMS);

    const louder = new VoiceLevel();
    for (let i = 0; i < 40; i += 1) louder.feed(tone(560)); // RMS ~400
    expect(louder.minVoicedRms).toBeGreaterThan(QUIET_VOICED_RMS);
    expect(louder.minVoicedRms).toBeLessThan(MIN_VOICED_RMS);
  });

  it('never raises the bar for a loud caller', () => {
    const voice = new VoiceLevel();
    for (let i = 0; i < 40; i += 1) voice.feed(tone(6000));
    expect(voice.minVoicedRms).toBe(MIN_VOICED_RMS);
  });

  it('learns the same level from the levels of the frames as from the frames', () => {
    const byFrame = new VoiceLevel();
    const byLevel = new VoiceLevel();
    for (let i = 0; i < 40; i += 1) {
      for (const frame of [tone(560), SILENCE, tone(i % 2 ? 400 : 700)]) {
        byFrame.feed(frame);
        byLevel.feedLevel(frameRms(frame));
        expect(byLevel.minVoicedRms).toBe(byFrame.minVoicedRms);
      }
    }
    expect(byFrame.minVoicedRms).toBeLessThan(MIN_VOICED_RMS);
  });
});

/* -------------------------------------------------------------------------- */
/*  The gauges as plain data                                                  */
/* -------------------------------------------------------------------------- */

/**
 * The two gauges as they were written before their arithmetic moved into
 * functions over plain state, copied here word for word. The functions, and
 * the classes that now hand every frame to them, are held to these: the same
 * answer for every frame, in every figure.
 */
class GaugeAsWritten {
  voicedMs = 0;
  totalMs = 0;
  trailingSilenceMs = 0;
  loudestRms = 0;

  private readonly recent: number[] = [];

  constructor(
    initialFloor = 60,
    readonly minVoicedRms = 250,
  ) {
    this.recent.push(initialFloor);
  }

  get floor(): number {
    const sorted = [...this.recent].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 5)] ?? sorted[0] ?? 0;
  }

  feedLevel(rms: number, ms: number, minVoicedRms = this.minVoicedRms): boolean {
    const voiced = rms >= minVoicedRms && rms >= this.floor * 2.5;

    this.totalMs += ms;
    this.loudestRms = Math.max(this.loudestRms, rms);
    if (voiced) {
      this.voicedMs += ms;
      this.trailingSilenceMs = 0;
    } else {
      this.trailingSilenceMs += ms;
      this.recent.push(rms);
      if (this.recent.length > 50) this.recent.shift();
    }
    return voiced;
  }
}

class VoiceLevelAsWritten {
  private readonly levels: number[] = [];

  feedLevel(rms: number): void {
    if (rms < 120) return;
    this.levels.push(rms);
    if (this.levels.length > 250) this.levels.shift();
  }

  get minVoicedRms(): number {
    if (this.levels.length < 25) return 250;
    const sorted = [...this.levels].sort((a, b) => a - b);
    const usual = sorted[Math.floor(sorted.length / 2)]!;
    return Math.round(Math.min(250, Math.max(120, usual * 0.5)));
  }
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const inner of Array.isArray(value) ? value : Object.values(value)) {
      if (inner && typeof inner === 'object') deepFreeze(inner);
    }
  }
  return value;
}

/**
 * `expect(actual).toEqual(expected)`, for a comparison made on every frame of
 * a long line: the quick look first, and the matcher, with its account of the
 * difference, only when there is one.
 */
function same(actual: unknown, expected: unknown): void {
  if (!isDeepStrictEqual(actual, expected)) expect(actual).toEqual(expected);
}

/** A small fixed generator: the same seed gives the same line. */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * A made-up phone line, frame by frame: stretches of quiet, of hiss that
 * drifts, of a soft voice and a loud one, clicks, and now and then a frame of
 * an odd length or of no length at all. Each frame as its level and its length.
 */
function madeUpLine(seed: number, frames: number): Array<{ rms: number; ms: number }> {
  const next = random(seed);
  const line: Array<{ rms: number; ms: number }> = [];
  let hiss = 20 + next() * 300;
  while (line.length < frames) {
    const kind = next();
    const length = 1 + Math.floor(next() * 40);
    if (next() < 0.2) hiss = 5 + next() * 400;
    for (let i = 0; i < length && line.length < frames; i += 1) {
      const ms = next() < 0.03 ? [0, 10, 12.5, 40][Math.floor(next() * 4)]! : 20;
      const rms =
        kind < 0.3
          ? 0 // digital silence
          : kind < 0.55
            ? hiss * (0.7 + next() * 0.6)
            : kind < 0.75
              ? 110 + next() * 250 // a soft voice, on either side of both bars
              : kind < 0.95
                ? 800 + next() * 6000
                : next() < 0.5
                  ? 32124 // full scale
                  : 119 + Math.floor(next() * 3); // on the quiet bar, to the unit
      line.push({ rms, ms });
    }
  }
  return line;
}

const reading = (gauge: { voicedMs: number; totalMs: number; trailingSilenceMs: number; loudestRms: number; minVoicedRms: number }, floor: number) => ({
  voicedMs: gauge.voicedMs,
  totalMs: gauge.totalMs,
  trailingSilenceMs: gauge.trailingSilenceMs,
  loudestRms: gauge.loudestRms,
  minVoicedRms: gauge.minVoicedRms,
  floor,
});

describe('the speech gauge as plain data', () => {
  it('starts as the class starts: nothing heard, a quiet line, the usual bar', () => {
    const gauge = newGauge();
    const asWritten = new GaugeAsWritten();
    expect(reading(gauge, gaugeFloor(gauge))).toEqual(reading(asWritten, asWritten.floor));
    expect(gauge.recent).toEqual([60]);

    const quiet = newGauge(200, QUIET_VOICED_RMS);
    const quietAsWritten = new GaugeAsWritten(200, QUIET_VOICED_RMS);
    expect(reading(quiet, gaugeFloor(quiet))).toEqual(reading(quietAsWritten, quietAsWritten.floor));
  });

  it('judges every frame of a made-up line exactly as the gauge did before, in every figure, and so does the class', () => {
    let voicedFrames = 0;
    let quietFrames = 0;
    for (let seed = 1; seed <= 12; seed += 1) {
      const next = random(seed * 7919);
      const initialFloor = seed % 3 === 0 ? 20 + next() * 300 : undefined;
      const bar = seed % 2 === 0 ? QUIET_VOICED_RMS + Math.floor(next() * 130) : undefined;
      // Every third line is heard with a bar given frame by frame, as the gauge that listens for the whole call is.
      const barByFrame = seed % 3 === 1;

      const asWritten = new GaugeAsWritten(initialFloor, bar);
      const held = new SpeechGauge(initialFloor, bar);
      let gauge: GaugeState = newGauge(initialFloor, bar);

      for (const { rms, ms } of madeUpLine(seed, 600)) {
        const frameBar = barByFrame ? QUIET_VOICED_RMS + Math.floor(next() * 130) : undefined;
        const expected = asWritten.feedLevel(rms, ms, frameBar);

        deepFreeze(gauge);
        const heard = feedGauge(gauge, rms, ms, frameBar);
        // The same state and frame give the same answer, and the state given is left as it was.
        same(feedGauge(gauge, rms, ms, frameBar), heard);
        gauge = heard.gauge;

        same([heard.voiced, held.feedLevel(rms, ms, frameBar)], [expected, expected]);
        same(reading(gauge, gaugeFloor(gauge)), reading(asWritten, asWritten.floor));
        same(reading(held, held.floor), reading(asWritten, asWritten.floor));
        if (expected) voicedFrames += 1;
        else quietFrames += 1;
      }
      // The floor is read from the latest fifty quiet frames and no more.
      expect(gauge.recent.length).toBeLessThanOrEqual(50);
    }
    expect(voicedFrames).toBeGreaterThan(1_000);
    expect(quietFrames).toBeGreaterThan(1_000);
  });

  it('only copies the history of quiet frames when a quiet frame is added to it', () => {
    const gauge = deepFreeze(newGauge());
    const voiced = feedGauge(gauge, 4_000, 20);
    expect(voiced.voiced).toBe(true);
    expect(voiced.gauge.recent).toBe(gauge.recent);

    const quiet = feedGauge(gauge, 30, 20);
    expect(quiet.voiced).toBe(false);
    expect(quiet.gauge.recent).toEqual([60, 30]);
    expect(gauge.recent).toEqual([60]);
  });

  it('carries the floor and the bar of one gauge into the next, as the gateway does after a brief sound', () => {
    // `new SpeechGauge(gauge.floor, gauge.minVoicedRms)`: a fresh count over the same line.
    let gauge = newGauge(undefined, QUIET_VOICED_RMS);
    for (let i = 0; i < 50; i += 1) gauge = feedGauge(gauge, 100, 20).gauge;
    const fresh = newGauge(gaugeFloor(gauge), gauge.minVoicedRms);
    expect(gaugeFloor(fresh)).toBe(100);
    expect(fresh).toEqual({ voicedMs: 0, totalMs: 0, trailingSilenceMs: 0, loudestRms: 0, recent: [100], minVoicedRms: QUIET_VOICED_RMS });
    // Above the bar, and still not a voice on a line this noisy.
    expect(feedGauge(fresh, 240, 20).voiced).toBe(false);
    expect(feedGauge(fresh, 250, 20).voiced).toBe(true);
  });
});

describe("the caller's level as plain data", () => {
  it('starts at the usual bar', () => {
    expect(newVoiceLevel()).toEqual({ levels: [], minVoicedRms: MIN_VOICED_RMS });
  });

  it('learns from every frame of a made-up line exactly as it did before, and so does the class', () => {
    const bars = new Set<number>();
    for (let seed = 1; seed <= 8; seed += 1) {
      const asWritten = new VoiceLevelAsWritten();
      const held = new VoiceLevel();
      let voice: VoiceLevelState = newVoiceLevel();
      for (const { rms } of madeUpLine(seed + 100, 600)) {
        asWritten.feedLevel(rms);
        held.feedLevel(rms);
        deepFreeze(voice);
        const next = feedVoiceLevel(voice, rms);
        same(feedVoiceLevel(voice, rms), next);
        voice = next;

        same([voice.minVoicedRms, held.minVoicedRms], [asWritten.minVoicedRms, asWritten.minVoicedRms]);
        bars.add(voice.minVoicedRms);
      }
      // About five seconds of the caller's speech and no more.
      expect(voice.levels.length).toBeLessThanOrEqual(250);
      expect(voice.levels.length).toBeGreaterThan(150);
    }
    // The usual bar, the quiet minimum, and levels in between were all reached.
    expect(bars.has(MIN_VOICED_RMS)).toBe(true);
    expect(bars.has(QUIET_VOICED_RMS)).toBe(true);
    expect(bars.size).toBeGreaterThan(10);
  });

  it('is left as it was by a frame too quiet to be a voice', () => {
    const voice = deepFreeze(feedVoiceLevel(newVoiceLevel(), 300));
    expect(feedVoiceLevel(voice, QUIET_VOICED_RMS - 1)).toBe(voice);
    expect(feedVoiceLevel(voice, QUIET_VOICED_RMS)).not.toBe(voice);
    expect(feedVoiceLevel(voice, QUIET_VOICED_RMS).levels).toEqual([300, QUIET_VOICED_RMS]);
  });
});
