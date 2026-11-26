/**
 * Is the caller actually talking, and for how long?
 *
 * OpenAI's voice activity detection says when speech starts, but not whether
 * it is a real interruption ("wait, it's actually a Ford") or a word of
 * acknowledgement ("okay", "uh-huh") that a good listener talks straight
 * through. From speech onset the gateway asks this gauge, frame by frame,
 * which of the two it is hearing, and pauses the receptionist's audio only
 * once the sound has gone on.
 *
 * Pure energy measurement on the μ-law frames Twilio already delivers: a frame
 * is voiced when its level stands well above the line's own noise floor, which
 * is learned from the quietest recent frames so a hissy line does not read as
 * speech.
 */

import { mulawToLinear } from './g711';

/** μ-law at 8 kHz: 8 bytes per millisecond. */
const BYTES_PER_MS = 8;
/**
 * A frame must be this loud in absolute terms, whatever the floor. Phone
 * speech at normal level is 1,000-5,000 RMS on this scale; a quiet caller on
 * a handset can sit near 300. The first real call used 700 and missed the
 * caller's voice, so the receptionist talked over them. A caller heard to
 * speak more quietly still gets a lower bar (`VoiceLevel`).
 */
export const MIN_VOICED_RMS = 250;
/** The lowest bar for a quiet caller: well above a quiet line, and the receptionist's own echo on most phones. */
export const QUIET_VOICED_RMS = 120;
/** A frame counts as the caller's voice at this share of their usual speaking level. */
const VOICE_SHARE = 0.5;
/** Frames of a caller speaking alone (20 ms each) before their level is trusted: half a second. */
const VOICE_FRAMES_NEEDED = 25;
/** Frames of a caller's speech kept to judge their level: about five seconds. */
const VOICE_HISTORY = 250;
/** And this many times louder than the noise floor. */
const FLOOR_RATIO = 2.5;
/** Frames of history used to estimate the noise floor. */
const HISTORY = 50;

const LINEAR = new Int16Array(256);
for (let byte = 0; byte < 256; byte += 1) LINEAR[byte] = mulawToLinear(byte);

/** Root mean square level of one μ-law frame, on the 16-bit scale. */
export function frameRms(frame: Buffer): number {
  if (frame.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < frame.length; i += 1) {
    const sample = LINEAR[frame[i]!]!;
    sum += sample * sample;
  }
  return Math.sqrt(sum / frame.length);
}

/* -------------------------------------------------------------------------- */
/*  The gauges as plain data                                                  */
/* -------------------------------------------------------------------------- */

/**
 * What a gauge has heard so far, as plain data. The call kernel's machines
 * are pure and keep their state as data, so the arithmetic lives in the
 * functions below, which never write to the state they are given. The
 * classes further down hold one of these and hand every frame to the same
 * functions: there is one implementation.
 */
export interface GaugeState {
  /** Milliseconds of voiced audio heard since the gauge was started. */
  readonly voicedMs: number;
  /** Milliseconds heard in total. */
  readonly totalMs: number;
  /** Milliseconds of unvoiced audio since the last voiced frame (or since the start). */
  readonly trailingSilenceMs: number;
  /** The loudest frame heard, for the trail: how near a missed voice came to counting. */
  readonly loudestRms: number;
  /** The levels of the latest quiet frames, oldest first: what the noise floor is read from. */
  readonly recent: readonly number[];
  /** How loud a frame must be to count, for this caller. */
  readonly minVoicedRms: number;
}

/**
 * A gauge that has heard nothing yet. It starts from a typical quiet phone
 * line; the floor adapts from there.
 */
export function newGauge(initialFloor = 60, minVoicedRms = MIN_VOICED_RMS): GaugeState {
  return { voicedMs: 0, totalMs: 0, trailingSilenceMs: 0, loudestRms: 0, recent: [initialFloor], minVoicedRms };
}

/**
 * The same gauge, having already heard `voicedMs` of voice: what a caller
 * said before the gauge was started for them. Nothing else of it changes.
 */
export function gaugeHavingHeard(gauge: GaugeState, voicedMs: number): GaugeState {
  return voicedMs > 0 ? { ...gauge, voicedMs: gauge.voicedMs + voicedMs, totalMs: gauge.totalMs + voicedMs } : gauge;
}

/** The noise floor: the quietest fifth of recent frames. */
export function gaugeFloor(gauge: GaugeState): number {
  const sorted = [...gauge.recent].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 5)] ?? sorted[0] ?? 0;
}

/**
 * One frame of caller audio, already measured: `rms` is its level and `ms`
 * its length. Gives the gauge as it stands after the frame, and whether the
 * frame was voiced. `minVoicedRms`: the bar for this frame, for a gauge that
 * outlives what is known of the caller's level.
 */
export function feedGauge(gauge: GaugeState, rms: number, ms: number, minVoicedRms = gauge.minVoicedRms): { gauge: GaugeState; voiced: boolean } {
  const voiced = rms >= minVoicedRms && rms >= gaugeFloor(gauge) * FLOOR_RATIO;
  const totalMs = gauge.totalMs + ms;
  const loudestRms = Math.max(gauge.loudestRms, rms);
  if (voiced) {
    return { gauge: { ...gauge, voicedMs: gauge.voicedMs + ms, totalMs, trailingSilenceMs: 0, loudestRms }, voiced };
  }
  // Only quiet frames shape the floor, so a long utterance cannot raise it
  // until speech itself stops counting as speech.
  const recent = gauge.recent.slice(gauge.recent.length + 1 > HISTORY ? 1 : 0);
  recent.push(rms);
  return { gauge: { ...gauge, totalMs, trailingSilenceMs: gauge.trailingSilenceMs + ms, loudestRms, recent }, voiced };
}

/** How loudly a caller speaks, as plain data: see `VoiceLevel`. */
export interface VoiceLevelState {
  /** The levels of the latest frames of the caller speaking alone, oldest first. */
  readonly levels: readonly number[];
  /**
   * How loud a frame must be to count as this caller's voice, by those
   * levels. Worked out as each level is taken, since it is asked for on every
   * frame of the call and changes only on some.
   */
  readonly minVoicedRms: number;
}

export function newVoiceLevel(): VoiceLevelState {
  return { levels: [], minVoicedRms: MIN_VOICED_RMS };
}

/** The bar a caller's levels set. Never above the usual bar, only below it. */
function voiceBar(levels: readonly number[]): number {
  if (levels.length < VOICE_FRAMES_NEEDED) return MIN_VOICED_RMS;
  const sorted = [...levels].sort((a, b) => a - b);
  const usual = sorted[Math.floor(sorted.length / 2)]!;
  return Math.round(Math.min(MIN_VOICED_RMS, Math.max(QUIET_VOICED_RMS, usual * VOICE_SHARE)));
}

/**
 * One frame, already measured, while the caller is speaking alone. Pauses
 * between words are left out: a frame too quiet to be a voice changes nothing,
 * and the state given is the state returned.
 */
export function feedVoiceLevel(voice: VoiceLevelState, rms: number): VoiceLevelState {
  if (rms < QUIET_VOICED_RMS) return voice;
  const levels = voice.levels.slice(voice.levels.length + 1 > VOICE_HISTORY ? 1 : 0);
  levels.push(rms);
  return { levels, minVoicedRms: voiceBar(levels) };
}

/* -------------------------------------------------------------------------- */
/*  The gauges the gateway holds                                              */
/* -------------------------------------------------------------------------- */

export class SpeechGauge {
  private state: GaugeState;

  /**
   * Starts from a typical quiet phone line; the floor adapts from there.
   * `minVoicedRms`: how loud a frame must be to count, for this caller.
   */
  constructor(
    initialFloor = 60,
    readonly minVoicedRms = MIN_VOICED_RMS,
  ) {
    this.state = newGauge(initialFloor, minVoicedRms);
  }

  /** Counts `voicedMs` of voice as already heard (`gaugeHavingHeard`). */
  heardAlready(voicedMs: number): void {
    this.state = gaugeHavingHeard(this.state, voicedMs);
  }

  /** Milliseconds of voiced audio heard since the gauge was created. */
  get voicedMs(): number {
    return this.state.voicedMs;
  }

  /** Milliseconds heard in total. */
  get totalMs(): number {
    return this.state.totalMs;
  }

  /** Milliseconds of unvoiced audio since the last voiced frame (or since the start). */
  get trailingSilenceMs(): number {
    return this.state.trailingSilenceMs;
  }

  /** The loudest frame heard, for the trail: how near a missed voice came to counting. */
  get loudestRms(): number {
    return this.state.loudestRms;
  }

  /** The noise floor: the quietest fifth of recent frames. */
  get floor(): number {
    return gaugeFloor(this.state);
  }

  /**
   * Feeds one frame of caller audio; returns whether it was voiced.
   * `minVoicedRms`: the bar for this frame, for a gauge that outlives what is
   * known of the caller's level (the one that listens for the whole call).
   */
  feed(frame: Buffer, minVoicedRms = this.minVoicedRms): boolean {
    return this.feedLevel(frameRms(frame), frame.length / BYTES_PER_MS, minVoicedRms);
  }

  /**
   * The same, for a frame already measured: `rms` is its level and `ms` its
   * length. The gateway measures each frame once and tells every gauge, and a
   * call replayed from its journal has the levels and no audio.
   */
  feedLevel(rms: number, ms: number, minVoicedRms = this.minVoicedRms): boolean {
    const heard = feedGauge(this.state, rms, ms, minVoicedRms);
    this.state = heard.gauge;
    return heard.voiced;
  }
}

/**
 * How loudly this caller speaks, learned while they talk and the receptionist
 * is silent, so the receptionist's own voice is not in it. On a real call the
 * caller's voice sat under `MIN_VOICED_RMS`: each time they spoke over a reply
 * the gauge heard 0 ms of voice, the reply carried on, and it talked over
 * them for two seconds while OpenAI heard them speaking.
 */
export class VoiceLevel {
  private state = newVoiceLevel();

  /** One frame while the caller is speaking alone. Pauses between words are left out. */
  feed(frame: Buffer): void {
    this.feedLevel(frameRms(frame));
  }

  /** The same, for a frame already measured. */
  feedLevel(rms: number): void {
    this.state = feedVoiceLevel(this.state, rms);
  }

  /** How loud a frame must be to count as this caller's voice. Never above the usual bar, only below it. */
  get minVoicedRms(): number {
    return this.state.minVoicedRms;
  }
}
