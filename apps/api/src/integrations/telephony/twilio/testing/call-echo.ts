/**
 * The receptionist's own voice coming back on the caller's line, measured
 * on recorded calls, and what an echo-aware voice test would make of it.
 *
 * ENVELOPES. Echo that has crossed the phone network has been through two
 * codecs, the handset's own echo canceller and whatever the network does: it
 * keeps the shape of the loudness, not the waveform. So the caller's audio
 * and what was played are each reduced to their energy in 20 ms frames, in
 * dB, and those are correlated (Pearson) at lags from 0 to 2,500 ms.
 *
 * WHAT WAS PLAYED, AND WHEN. `played` (call-turns.ts `loadCall`) is the
 * receptionist audio sent, placed where `receptionistTimeline` puts it:
 * the sends played back to back as Twilio queues them, cleared where a
 * `clear` cut them, and the whole moved later by the median trip measured
 * from Twilio's mark echoes. That is the playback timeline as the journal
 * can know it; any further delay (the network to the handset and back, the
 * handset) is what the lag found here is.
 *
 * PER CALL. Each stretch of playback of a second or more, with the caller's
 * own turns left out, gives its best lag; the call's echo is the median of
 * those that correlate (r >= 0.5), with their spread, and the echo level is
 * the median of (caller energy - played energy) at that lag over the loud
 * frames of what was played. The greeting is measured alone as well.
 *
 * ECHO-AWARE VOICE. A frame is voice only if its energy is above what the
 * played audio, delayed and attenuated as measured, would explain, plus a
 * margin M.
 */

import type { JournalEntry } from '../../../realtime/journal/call-journal';
import { SPEECH_PROBABILITY } from '../../../realtime/turn-models';
import { phantomSegment, turnsOf, type CallData, type PhantomSegment, type WayResult } from './call-turns';

export const FRAME_MS = 20;
const MAX_LAG_FRAMES = 2_500 / FRAME_MS;
/** A stretch of playback whose envelope correlates this well with the caller's line at some lag has echo. */
export const ECHO_CORRELATION = 0.5;
/** Played frames quieter than this predict no echo. */
const PLAYED_FLOOR_DB = -60;
/** Played frames louder than this measure the echo level. */
const PLAYED_LOUD_DB = -35;

const dataOf = (entry: JournalEntry) => (entry.data ?? {}) as Record<string, unknown>;
const record = (value: unknown): Record<string, unknown> => (typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {});
const num = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);

/** Energy of each 20 ms frame, dB below full scale, floored at -90. */
export function envelope(samples: Int16Array): Float64Array {
  const frames = Math.floor(samples.length / 160);
  const out = new Float64Array(frames);
  for (let f = 0; f < frames; f += 1) {
    let sum = 0;
    for (let i = f * 160; i < f * 160 + 160; i += 1) sum += samples[i]! * samples[i]!;
    out[f] = Math.max(-90, 10 * Math.log10(sum / 160 / (32_768 * 32_768) + 1e-12));
  }
  return out;
}

export function pearson(x: readonly number[], y: readonly number[]): number {
  const n = x.length;
  if (n < 3) return 0;
  let mx = 0;
  let my = 0;
  for (let i = 0; i < n; i += 1) {
    mx += x[i]!;
    my += y[i]!;
  }
  mx /= n;
  my /= n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i += 1) {
    sxy += (x[i]! - mx) * (y[i]! - my);
    sxx += (x[i]! - mx) ** 2;
    syy += (y[i]! - my) ** 2;
  }
  return sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : 0;
}

const median = (values: readonly number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length === 0 ? NaN : sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};
const quantile = (values: readonly number[], q: number): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length === 0 ? NaN : sorted[Math.min(sorted.length - 1, Math.round((sorted.length - 1) * q))]!;
};

export interface StretchEcho {
  fromMs: number;
  toMs: number;
  lagMs: number;
  r: number;
  levelDb: number;
  greeting: boolean;
}

export interface EchoModel {
  call: string;
  /** Null when the receptionist's audio was not kept. */
  stretches: StretchEcho[] | null;
  /** From the stretches that correlate; null when none does. */
  lagMs: number | null;
  lagSpread: [number, number, number, number] | null;
  levelDb: number | null;
  greeting: StretchEcho | null;
  /** When the lag and level came from this many phantom segments rather than from whole stretches of playback. */
  fromSegments?: number;
  /** The caller's line when nothing is playing and they are not speaking: its 10th percentile. */
  noiseFloorDb: number;
  /** The caller's own voice: median energy of the frames the gauge counted as speech in their turns. */
  speechLevelDb: number;
  caller: Float64Array;
  played: Float64Array | null;
}

/** Frames of the caller's own turns, as OpenAI made them (from 300 ms before its start of each). */
function inTurns(data: CallData): Uint8Array {
  const mask = new Uint8Array(Math.floor(data.caller8k.length / 160));
  for (const turn of turnsOf(data)) {
    for (let f = Math.max(0, Math.floor((turn.startMs - 300) / FRAME_MS)); f < Math.min(mask.length, Math.ceil(turn.openAiEndMs / FRAME_MS)); f += 1) mask[f] = 1;
  }
  return mask;
}

function echoOfStretch(caller: Float64Array, played: Float64Array, turns: Uint8Array, fromMs: number, toMs: number): Omit<StretchEcho, 'greeting'> | null {
  const from = Math.floor(fromMs / FRAME_MS);
  const to = Math.min(played.length, Math.ceil(toMs / FRAME_MS));
  let best: { lag: number; r: number } | null = null;
  for (let lag = 0; lag <= MAX_LAG_FRAMES; lag += 1) {
    const x: number[] = [];
    const y: number[] = [];
    for (let p = from; p < to; p += 1) {
      const c = p + lag;
      if (c >= caller.length || turns[c]) continue;
      x.push(caller[c]!);
      y.push(played[p]!);
    }
    if (x.length < 25) continue;
    const r = pearson(x, y);
    if (!best || r > best.r) best = { lag, r };
  }
  if (!best) return null;
  const level: number[] = [];
  for (let p = from; p < to; p += 1) {
    const c = p + best.lag;
    if (c < caller.length && !turns[c] && played[p]! > PLAYED_LOUD_DB) level.push(caller[c]! - played[p]!);
  }
  return { fromMs, toMs, lagMs: best.lag * FRAME_MS, r: best.r, levelDb: level.length > 0 ? median(level) : NaN };
}

/** The echo of one call: per stretch of playback, and for the call. */
export function echoModel(data: CallData): EchoModel {
  const caller = envelope(data.caller8k);
  const turns = inTurns(data);
  const counted = new Set(data.frames.filter((frame) => frame.counted).map((frame) => Math.floor(frame.atMs / FRAME_MS)));
  const speech = [...counted].filter((f) => turns[f]).map((f) => caller[f]!);
  const played = data.played ? envelope(data.played) : null;
  const quiet: number[] = [];
  for (let f = 0; f < caller.length; f += 1) {
    const playingNear = played ? played.subarray(Math.max(0, f - MAX_LAG_FRAMES), f + 1).some((db) => db > PLAYED_FLOOR_DB) : false;
    if (!turns[f] && !playingNear) quiet.push(caller[f]!);
  }
  const base = { call: data.call, noiseFloorDb: quantile(quiet.length > 0 ? quiet : [...caller], 0.1), speechLevelDb: median(speech), caller, played };
  if (!played) return { ...base, stretches: null, lagMs: null, lagSpread: null, levelDb: null, greeting: null };

  // Stretches of playback: what played with gaps under 300 ms joined, a second or longer.
  const merged: Array<[number, number]> = [];
  for (const [from, to] of data.playing) {
    const last = merged.at(-1);
    if (last && from - last[1] < 300) last[1] = Math.max(last[1], to);
    else merged.push([from, to]);
  }
  const firstTurn = turnsOf(data)[0]?.startMs ?? Infinity;
  const stretches: StretchEcho[] = [];
  merged.forEach(([from, to], i) => {
    if (to - from < 1_000) return;
    const echo = echoOfStretch(caller, played, turns, from, to);
    if (echo) stretches.push({ ...echo, greeting: i === 0 && from < firstTurn });
  });
  const echoing = stretches.filter((stretch) => stretch.r >= ECHO_CORRELATION && !stretch.greeting);
  const lags = echoing.map((stretch) => stretch.lagMs);
  return {
    ...base,
    stretches,
    lagMs: lags.length > 0 ? median(lags) : null,
    lagSpread: lags.length > 0 ? [Math.min(...lags), quantile(lags, 0.25), quantile(lags, 0.75), Math.max(...lags)] : null,
    levelDb: echoing.length > 0 ? median(echoing.map((stretch) => stretch.levelDb).filter(Number.isFinite)) : null,
    greeting: stretches.find((stretch) => stretch.greeting) ?? null,
  };
}

/**
 * The echo of one stretch of the caller's line, searched for on its own: its
 * envelope (with 100 ms each side) against what was played at each lag from
 * 0 to 2,500 ms. `farR`, the best at lags of 5 to 7.5 s, is what a stretch
 * that short scores against audio that cannot be its echo.
 */
export function segmentEcho(model: EchoModel, fromMs: number, toMs: number): { lagMs: number; r: number; farR: number; levelDb: number } | null {
  const played = model.played;
  if (!played) return null;
  const from = Math.max(0, Math.floor(fromMs / FRAME_MS) - 5);
  const to = Math.min(model.caller.length, Math.ceil(toMs / FRAME_MS) + 5);
  const best = (minLag: number, maxLag: number) => {
    let top = { lag: 0, r: -1 };
    for (let lag = minLag; lag <= maxLag; lag += 1) {
      const x: number[] = [];
      const y: number[] = [];
      for (let f = from; f < to; f += 1) {
        if (f - lag < 0) continue;
        x.push(model.caller[f]!);
        y.push(played[f - lag] ?? -90);
      }
      if (x.length < 8) continue;
      const r = pearson(x, y);
      if (r > top.r) top = { lag, r };
    }
    return top;
  };
  const near = best(0, MAX_LAG_FRAMES);
  const far = best(250, 375);
  const level: number[] = [];
  for (let f = from; f < to; f += 1) {
    const p = played[f - near.lag];
    if (p !== undefined && p > -45) level.push(model.caller[f]! - p);
  }
  return { lagMs: near.lag * FRAME_MS, r: near.r, farR: far.r, levelDb: level.length > 0 ? median(level) : NaN };
}

/** A segment's search found echo: it correlates well at some lag, and clearly better than against audio that cannot be its echo. */
export function isEchoSearch(found: { r: number; farR: number } | null): boolean {
  return found !== null && found.r >= 0.7 && found.r - found.farR >= 0.2;
}

/** The call's echo from the segments whose search found it, where the stretches of playback found none: their median lag and level. */
export function withSegmentEcho(model: EchoModel, found: ReadonlyArray<{ lagMs: number; r: number; farR: number; levelDb: number }>): EchoModel {
  const echoing = found.filter((item) => isEchoSearch(item) && Number.isFinite(item.levelDb));
  if (model.lagMs !== null || echoing.length === 0) return model;
  const lags = echoing.map((item) => item.lagMs);
  return {
    ...model,
    lagMs: median(lags),
    lagSpread: [Math.min(...lags), quantile(lags, 0.25), quantile(lags, 0.75), Math.max(...lags)],
    levelDb: median(echoing.map((item) => item.levelDb)),
    fromSegments: echoing.length,
  };
}

/** What the played audio would put on the caller's line in each frame, by the call's echo; -Infinity where nothing would. */
export function predictedEcho(model: EchoModel): Float64Array {
  const out = new Float64Array(model.caller.length).fill(-Infinity);
  if (!model.played || model.lagMs === null || model.levelDb === null) return out;
  const lag = Math.round(model.lagMs / FRAME_MS);
  for (let f = lag; f < out.length; f += 1) {
    const p = model.played[f - lag];
    if (p !== undefined && p > PLAYED_FLOOR_DB) out[f] = p + model.levelDb;
  }
  return out;
}

/** Frames that are voice by the echo-aware test: energy above the predicted echo plus `marginDb` (all frames where none is predicted). */
export function echoAwareMask(model: EchoModel, marginDb: number): Uint8Array {
  const predicted = predictedEcho(model);
  return Uint8Array.from(model.caller, (db, f) => (db > predicted[f]! + marginDb ? 1 : 0));
}

/* ------------------------------------------------------------- phantoms */

export type PhantomLabel = 'echo' | 'faint noise' | 'caller speech' | 'mix' | 'faint noise (echo not testable)' | 'caller speech (echo not testable)';

export interface LabelledPhantom extends PhantomSegment {
  /** The segment's own echo search: best lag and r at 0 to 2.5 s, and the best r at 5 to 7.5 s. */
  search: { lagMs: number; r: number; farR: number; levelDb: number } | null;
  /** Envelope correlation with the played audio at the call's lag, over the segment and 300 ms each side; null without a model. */
  r: number | null;
  /** Of the segment's frames above the noise floor, the share the predicted echo explains within 6 dB; null without a model. */
  echoShare: number | null;
  peakDb: number;
  meanDb: number;
  speechLevelDb: number;
  label: PhantomLabel;
  /** Which requirements leave it less than 96 ms of speech, so that it is never asked about. */
  removedBy: Record<string, boolean>;
}

/** Above this many dB below the caller's own voice, sound is faint. */
export const FAINT_BELOW_SPEECH_DB = 10;

export function labelPhantom(data: CallData, model: EchoModel, phantom: WayResult['phantoms'][number], masks: Record<string, Uint8Array>): LabelledPhantom {
  const segment = phantomSegment(data, phantom);
  const from = Math.floor(segment.startMs / FRAME_MS);
  const to = Math.max(from + 1, Math.ceil((segment.startMs + segment.durationMs) / FRAME_MS));
  const levels = Array.from(model.caller.subarray(from, to));
  const peakDb = Math.max(...levels);
  const meanDb = 10 * Math.log10(levels.reduce((sum, db) => sum + 10 ** (db / 10), 0) / levels.length);
  let r: number | null = null;
  let echoShare: number | null = null;
  if (model.played && model.lagMs !== null) {
    const lag = Math.round(model.lagMs / FRAME_MS);
    const x: number[] = [];
    const y: number[] = [];
    for (let f = Math.max(lag, from - 15); f < Math.min(model.caller.length, to + 15); f += 1) {
      x.push(model.caller[f]!);
      y.push(model.played[f - lag] ?? -90);
    }
    r = pearson(x, y);
    const predicted = predictedEcho(model);
    const loud = levels.map((db, i) => ({ db, p: predicted[from + i]! })).filter((frame) => frame.db > model.noiseFloorDb + 6);
    echoShare = loud.length > 0 ? loud.filter((frame) => frame.db <= frame.p + 6).length / loud.length : 0;
  }
  const search = segmentEcho(model, segment.startMs, segment.startMs + segment.durationMs);
  const faint = peakDb < model.speechLevelDb - FAINT_BELOW_SPEECH_DB;
  const partly = search !== null && search.r >= 0.5 && search.r - search.farR >= 0.15;
  let label: PhantomLabel;
  if (echoShare === null && search === null) label = faint ? 'faint noise (echo not testable)' : 'caller speech (echo not testable)';
  else if (isEchoSearch(search) || (echoShare ?? 0) >= 0.7) label = 'echo';
  else if (partly || (echoShare ?? 0) >= 0.3) label = 'mix';
  else label = faint ? 'faint noise' : 'caller speech';

  // The requirements: how much of the segment's Silero speech each lets through.
  const windows = data.windows.filter((window) => window.endMs > segment.startMs && window.endMs <= segment.startMs + segment.durationMs + 32 && window.probability >= SPEECH_PROBABILITY);
  const framesOf = (window: { endMs: number }) => [Math.floor((window.endMs - 32) / FRAME_MS), Math.floor((window.endMs - 1) / FRAME_MS)];
  const gauge = new Set(data.frames.filter((frame) => frame.voiced).map((frame) => Math.floor(frame.atMs / FRAME_MS)));
  const passes = (test: (f: number) => boolean) => windows.filter((window) => framesOf(window).some(test)).length * 32 >= 96;
  const removedBy: Record<string, boolean> = { gauge: !passes((f) => gauge.has(f)) };
  for (const [name, mask] of Object.entries(masks)) {
    removedBy[name] = !passes((f) => mask[f] === 1);
    removedBy[`gauge + ${name}`] = !passes((f) => mask[f] === 1 && gauge.has(f));
  }
  return { ...segment, search, r, echoShare, peakDb, meanDb, speechLevelDb: model.speechLevelDb, label, removedBy };
}

/* ------------------------------------------------------- events on calls */

export interface CallEvent {
  kind: 'interrupted' | 'hold resumed' | 'clear';
  /** Where the caller's audio had got to. */
  atMs: number;
  /** The caller's sound the floor was judging: from this far back. */
  windowMs: number;
  paused: boolean;
  payload: Record<string, unknown>;
}

/** The floor's interruptions and holds, and every clear sent to Twilio, placed in the caller's audio. */
export function floorEvents(entries: readonly JournalEntry[]): CallEvent[] {
  const events: CallEvent[] = [];
  let callerBytes = 0;
  for (const entry of entries) {
    const data = dataOf(entry);
    if (entry.dir === 'in' && entry.source === 'twilio' && entry.name === 'media') callerBytes += num(data.bytes) ?? 0;
    else if (entry.dir === 'out' && entry.source === 'twilio' && entry.name === 'clear') {
      events.push({ kind: 'clear', atMs: callerBytes / 8, windowMs: 600, paused: true, payload: {} });
    } else if (entry.dir === 'out' && entry.source === 'call' && entry.name === 'callSession.logCallEvent') {
      const args = record(data.args);
      const payload = record(args.payload);
      if (args.type !== 'AI_INTERRUPTED' && args.type !== 'HOLD_RESUMED') continue;
      const held = Math.max(num(payload.holdMs) ?? 0, num(payload.voicedMs) ?? 0);
      events.push({
        kind: args.type === 'AI_INTERRUPTED' ? 'interrupted' : 'hold resumed',
        atMs: callerBytes / 8,
        windowMs: held + 300,
        paused: args.type === 'AI_INTERRUPTED' || num(payload.pausedMs) !== undefined,
        payload,
      });
    }
  }
  return events;
}

/** The gauge's voiced frames in an event's window, and how many of them the predicted echo explains within 6 dB. */
export function eventVoice(data: CallData, model: EchoModel, event: CallEvent): { voicedMs: number; echoMs: number } {
  const predicted = predictedEcho(model);
  let voicedMs = 0;
  let echoMs = 0;
  for (const frame of data.frames) {
    if (!frame.voiced || frame.atMs < event.atMs - event.windowMs || frame.atMs > event.atMs + FRAME_MS) continue;
    voicedMs += FRAME_MS;
    const f = Math.floor(frame.atMs / FRAME_MS);
    if (model.caller[f]! <= predicted[f]! + 6) echoMs += FRAME_MS;
  }
  return { voicedMs, echoMs };
}

/** Whether OpenAI heard the caller say something around an event: a turn of theirs with words, overlapping it. */
export function callerSpokeThen(data: CallData, event: CallEvent): string | null {
  for (const turn of turnsOf(data)) {
    if (turn.startMs - 300 < event.atMs + 1_500 && turn.openAiEndMs > event.atMs - event.windowMs && turn.transcript) return turn.transcript;
  }
  return null;
}

/** Voice the echo-aware test still hears in an event's window: gauge-voiced frames the mask lets through. */
export function maskedVoiceMs(data: CallData, mask: Uint8Array, event: CallEvent): number {
  let ms = 0;
  for (const frame of data.frames) {
    if (!frame.voiced || frame.atMs < event.atMs - event.windowMs || frame.atMs > event.atMs + FRAME_MS) continue;
    if (mask[Math.floor(frame.atMs / FRAME_MS)] === 1) ms += FRAME_MS;
  }
  return ms;
}
