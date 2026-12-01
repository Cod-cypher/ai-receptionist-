/**
 * Opening and ending the caller's turns on our own, with no OpenAI behind
 * it, on recorded calls (`npm run call:gate`).
 *
 * SEGMENTS. Silero's speech as variant (g) hears it (call-turns.ts EARLY:
 * while the receptionist plays, a window is speech only with a voiced frame
 * of the gauge in it): a segment is speech up to 128 ms of quiet, once the
 * turn so far holds 96 ms of speech. Smart Turn is asked there.
 *
 * THE GATE. A segment opens a turn when EITHER
 *   a) the live transcriber has a word placed in it (interim words count),
 *      arriving within WORD_WITHIN_MS of the segment's last speech; OR
 *   b) it is strong voice: Silero's mean probability over it >= P, it is at
 *      least L ms long, and its loudest 20 ms frame is within D dB of this
 *      caller's speech level. The level is known once 500 ms of counted
 *      voice (the gauge's) has been heard in segments the words opened
 *      before this one; until then the floor is -35 dBFS.
 * A turn opened by any of its segments stays open until it ends.
 *
 * THE END. At each segment's ask: Smart Turn's end when it says complete
 * (150 ms to answer, and at least 250 ms of quiet), or the ceiling for the
 * question being answered, counted from the last speech; whichever is first,
 * and not before the turn is open. Speech before then cancels it, and the
 * next segment's ask sets a new one.
 */

import type { JournalEntry } from '../../../realtime/journal/call-journal';
import { envelope, FRAME_MS } from './call-echo';
import { EARLY, speechWindow, wordsIn, type CallData, type SmartTurnCache, type Turn } from './call-turns';

const WINDOW_MS = 32;
/** The early ask of (g): four Silero windows of quiet. */
const ASK_AFTER_QUIET_MS = EARLY.askAfterMs;
const SPEECH_BEFORE_ASKING_MS = 96;
/** Smart Turn's complete ends the turn no sooner than this much quiet. */
export const SMART_TURN_END_QUIET_MS = 250;
/** Smart Turn not answered this long after it was asked: the ceiling ends the turn. */
export const SMART_TURN_WAIT_MS = 400;
/** A word arriving later than this after the sound it is placed in does not open it: the transcriber has stalled. */
export const WORD_WITHIN_MS = 2_000;
/** The caller's level is known after this many counted 20 ms frames in turns the words opened. */
const LEVEL_FRAMES = 25;
/** Strong voice before the caller's level is known: peak at least this loud. */
export const FIXED_FLOOR_DB = -35;

export interface StrongVoice {
  /** Silero mean probability over the segment, at least. */
  p: number;
  /** Segment length, ms, at least. */
  l: number;
  /** Peak within this many dB of the caller's speech level. */
  d: number;
  /** A shorter length that is enough when Silero's mean is at least `shortP`. */
  shortL?: number;
  shortP?: number;
}
export interface Gate {
  words: boolean;
  strong: StrongVoice | null;
}

export interface Segment {
  call: string;
  startMs: number;
  lastSpeechMs: number;
  askMs: number;
  bufferFromMs: number;
  lengthMs: number;
  sileroMean: number;
  peakDb: number;
  /** When the first live word placed in it arrived; null: none ever did. */
  firstWordMs: number | null;
  words: string;
  /** The caller's speech level known when it was heard, or null. */
  levelDb: number | null;
}

export interface Ceilings {
  name: string;
  yesNo: number;
  default: number;
  long: number;
}
export const CEILINGS_A: Ceilings = { name: 'A', yesNo: 800, default: 1_000, long: 1_500 };
export const CEILINGS_B: Ceilings = { name: 'B', yesNo: 800, default: 1_200, long: 1_800 };

export function ceilingFor(ceilings: Ceilings, action: string | null): number {
  if (action === 'ASK_LOCATION' || action === 'ASK_LOCATION_DETAIL' || action === 'ASK_CALLBACK_NUMBER') return ceilings.long;
  if (action === 'CONFIRM_CALLBACK_NUMBER' || action === 'AWAIT_CONFIRMATION') return ceilings.yesNo;
  return ceilings.default;
}

/** The question being answered at a moment: the action noted before the turn OpenAI committed next. */
export function actionAt(data: CallData, ms: number): string | null {
  return (data.commits.find((commit) => commit.atMs >= ms) ?? data.commits.at(-1))?.action ?? null;
}

/* ---------------------------------------------------------- segments */

/** Keeps the caller's speech level as it would be known live: from counted voice in segments the words opened, once their word had come. */
export class CallerLevel {
  private readonly heard: Array<{ knownAtMs: number; db: number }> = [];
  constructor(
    private readonly data: CallData,
    private readonly env: Float64Array,
  ) {}
  add(segment: Segment): void {
    if (segment.firstWordMs === null) return;
    for (const frame of this.data.frames) {
      if (frame.counted && frame.atMs >= segment.startMs && frame.atMs < segment.lastSpeechMs) {
        const db = this.env[Math.floor(frame.atMs / FRAME_MS)];
        if (db !== undefined) this.heard.push({ knownAtMs: Math.max(segment.firstWordMs, segment.askMs), db });
      }
    }
  }
  at(ms: number): number | null {
    const known = this.heard.filter((item) => item.knownAtMs <= ms).map((item) => item.db);
    if (known.length < LEVEL_FRAMES) return null;
    const sorted = known.sort((x, y) => x - y);
    return sorted[Math.floor(sorted.length / 2)]!;
  }
}

export function describeSegment(data: CallData, env: Float64Array, level: CallerLevel, startMs: number, lastSpeechMs: number, askMs: number, bufferFromMs: number): Segment {
  const windows = data.windows.filter((window) => window.endMs > startMs && window.endMs <= lastSpeechMs);
  const frames = Array.from(env.subarray(Math.floor(startMs / FRAME_MS), Math.max(Math.floor(startMs / FRAME_MS) + 1, Math.ceil(lastSpeechMs / FRAME_MS))));
  const placed = wordsIn(data, startMs, lastSpeechMs);
  return {
    call: data.call,
    startMs,
    lastSpeechMs,
    askMs,
    bufferFromMs,
    lengthMs: lastSpeechMs - startMs,
    sileroMean: windows.length > 0 ? windows.reduce((sum, window) => sum + window.probability, 0) / windows.length : 0,
    peakDb: Math.max(...frames),
    firstWordMs: placed.length > 0 ? Math.min(...placed.map((word) => word.arrivedMs)) : null,
    words: [...new Set(placed.map((word) => `${word.final ? '' : '~'}${word.text}`))].join(' '),
    levelDb: level.at(startMs),
  };
}

/** Every segment of a call, cut where OpenAI committed (to judge the gate alone, with nothing ended by us). */
export function segmentsOf(data: CallData): Segment[] {
  const env = envelope(data.caller8k);
  const level = new CallerLevel(data, env);
  const out: Segment[] = [];
  let commit = 0;
  let bufferFrom = 0;
  let speechMs = 0;
  let lastSpeech: number | null = null;
  let quietMs = 0;
  let armed = false;
  let segmentStart = 0;
  for (const window of data.windows) {
    while (commit < data.commits.length && data.commits[commit]!.atMs <= window.endMs - WINDOW_MS / 2) {
      bufferFrom = data.commits[commit]!.atMs;
      commit += 1;
      speechMs = 0;
      lastSpeech = null;
      quietMs = 0;
      armed = false;
    }
    const kind = speechWindow(data, EARLY, window);
    if (kind === 'speech') {
      if (lastSpeech === null || quietMs >= ASK_AFTER_QUIET_MS) segmentStart = window.endMs - WINDOW_MS;
      speechMs += WINDOW_MS;
      lastSpeech = window.endMs;
      quietMs = 0;
      armed = true;
    } else if (kind === 'quiet' && lastSpeech !== null) {
      quietMs += WINDOW_MS;
      if (armed && quietMs >= ASK_AFTER_QUIET_MS && speechMs >= SPEECH_BEFORE_ASKING_MS) {
        armed = false;
        const segment = describeSegment(data, env, level, segmentStart, lastSpeech, window.endMs, bufferFrom);
        out.push(segment);
        level.add(segment);
      }
    }
  }
  return out;
}

export function isStrongVoice(segment: Segment, strong: StrongVoice): boolean {
  const longEnough = segment.lengthMs >= strong.l || (strong.shortL !== undefined && segment.lengthMs >= strong.shortL && segment.sileroMean >= (strong.shortP ?? 1));
  if (segment.sileroMean < strong.p || !longEnough) return false;
  return segment.peakDb >= (segment.levelDb === null ? FIXED_FLOOR_DB : segment.levelDb - strong.d);
}

/** When the gate opens a segment, and by what; null: it never does. */
export function openOf(segment: Segment, gate: Gate): { atMs: number; by: 'words' | 'strong voice' } | null {
  const strong = gate.strong !== null && isStrongVoice(segment, gate.strong) ? segment.askMs : null;
  const word = gate.words && segment.firstWordMs !== null && segment.firstWordMs <= segment.lastSpeechMs + WORD_WITHIN_MS ? segment.firstWordMs : null;
  if (strong === null && word === null) return null;
  if (word !== null && (strong === null || word <= strong)) return { atMs: word, by: 'words' };
  return { atMs: strong!, by: 'strong voice' };
}

/** The segments that are a turn's: their last speech inside OpenAI's span of it. */
export function inTurn(turn: Turn, ms: number): boolean {
  return ms > turn.startMs && ms <= turn.openAiEndMs;
}

/* ---------------------------------------------------------- standalone */

export interface OwnEnd {
  call: string;
  endMs: number;
  lastSpeechMs: number;
  /** Where the first segment of the turn it ends began. */
  turnFromMs: number;
  by: 'smart turn' | 'ceiling';
  /** Smart Turn's probability at the ask that set this end. */
  probability: number;
  openedBy: 'words' | 'strong voice';
  /** The ask that set it, for labelling a phantom. */
  segment: Segment;
}

export interface Standalone {
  ends: OwnEnd[];
  segments: Array<Segment & { opened: boolean }>;
}

/** Ends the caller's turns over the whole call with nothing but Silero, Smart Turn, the gate and the ceilings. */
export async function standalone(data: CallData, gate: Gate, ceilings: Ceilings, cache: SmartTurnCache): Promise<Standalone> {
  const env = envelope(data.caller8k);
  const level = new CallerLevel(data, env);
  const ends: OwnEnd[] = [];
  const segments: Standalone['segments'] = [];
  let bufferFrom = 0;
  let speechMs = 0;
  let lastSpeech: number | null = null;
  let quietMs = 0;
  let armed = false;
  let segmentStart = 0;
  let turnFrom: number | null = null;
  let open: { atMs: number; by: 'words' | 'strong voice' } | null = null;
  let pending: Omit<OwnEnd, 'call' | 'turnFromMs' | 'openedBy'> | null = null;
  /** The end the last ask set, before the turn was open: taken up when a word opens it later. */
  let unopened: Omit<OwnEnd, 'call' | 'turnFromMs' | 'openedBy'> | null = null;
  /** A turn of words alone (no Silero speech in it): where its last word ends. */
  let wordsTo: number | null = null;
  const words = [...data.words].sort((x, y) => x.arrivedMs - y.arrivedMs);
  let nextWord = 0;
  const settle = (atMs: number) => {
    if (!pending || pending.endMs > atMs) return;
    ends.push({ call: data.call, ...pending, turnFromMs: turnFrom ?? pending.segment.startMs, openedBy: open!.by });
    bufferFrom = pending.endMs;
    speechMs = 0;
    lastSpeech = null;
    quietMs = 0;
    armed = false;
    turnFrom = null;
    open = null;
    pending = null;
    unopened = null;
    wordsTo = null;
  };
  /** Words that arrive by `atMs`: each opens the turn, even where Silero heard no speech. */
  const hear = (atMs: number) => {
    while (nextWord < words.length && words[nextWord]!.arrivedMs <= atMs) {
      const word = words[nextWord]!;
      nextWord += 1;
      settle(word.arrivedMs);
      // A word of a turn already ended, or one so late the transcriber has stalled, opens nothing.
      if ((word.fromMs + word.toMs) / 2 < bufferFrom || word.arrivedMs - word.toMs > WORD_WITHIN_MS) continue;
      if (open === null) open = { atMs: word.arrivedMs, by: 'words' };
      if (lastSpeech === null) {
        // No speech from Silero in this turn: it ends at the ceiling from the last word.
        wordsTo = Math.max(wordsTo ?? 0, word.toMs);
        turnFrom ??= word.fromMs;
        const segment = describeSegment(data, env, level, turnFrom, wordsTo, word.arrivedMs, bufferFrom);
        pending = { endMs: Math.max(wordsTo + ceilingFor(ceilings, actionAt(data, wordsTo)), word.arrivedMs), lastSpeechMs: wordsTo, by: 'ceiling', probability: NaN, segment };
      } else if (pending) pending.endMs = Math.max(pending.endMs, open.atMs);
      else if (unopened) {
        pending = { ...unopened, endMs: Math.max(unopened.endMs, open.atMs) };
        unopened = null;
      }
    }
  };
  for (const window of data.windows) {
    settle(window.endMs - WINDOW_MS);
    hear(window.endMs - WINDOW_MS);
    const kind = speechWindow(data, EARLY, window);
    if (kind === 'speech') {
      pending = null;
      unopened = null;
      wordsTo = null;
      if (lastSpeech === null || quietMs >= ASK_AFTER_QUIET_MS) segmentStart = window.endMs - WINDOW_MS;
      turnFrom ??= segmentStart;
      speechMs += WINDOW_MS;
      lastSpeech = window.endMs;
      quietMs = 0;
      armed = true;
    } else if (kind === 'quiet' && lastSpeech !== null) {
      quietMs += WINDOW_MS;
      if (armed && quietMs >= ASK_AFTER_QUIET_MS && speechMs >= SPEECH_BEFORE_ASKING_MS) {
        armed = false;
        const segment = describeSegment(data, env, level, segmentStart, lastSpeech, window.endMs, bufferFrom);
        level.add(segment);
        const opens = openOf(segment, gate);
        segments.push({ ...segment, opened: opens !== null });
        if (opens && (open === null || opens.atMs < open.atMs)) open = opens;
        const answer = await cache.answer(data, { atMs: window.endMs, lastSpeechMs: lastSpeech, segmentStartMs: segmentStart, bufferFromMs: bufferFrom });
        let endMs = lastSpeech + ceilingFor(ceilings, actionAt(data, lastSpeech));
        let by: OwnEnd['by'] = 'ceiling';
        const answeredIn = answer.featuresMs + answer.inferenceMs;
        if (answer.complete && answeredIn <= SMART_TURN_WAIT_MS) {
          const smart = Math.max(window.endMs + answeredIn, lastSpeech + SMART_TURN_END_QUIET_MS);
          if (smart <= endMs) {
            endMs = smart;
            by = 'smart turn';
          }
        }
        const end = { endMs, lastSpeechMs: lastSpeech, by, probability: answer.probability, segment };
        pending = open ? { ...end, endMs: Math.max(endMs, open.atMs) } : null;
        unopened = open ? null : end;
      }
    }
  }
  hear(Infinity);
  settle(Infinity);
  return { ends, segments };
}

/* ---------------------------------------------------------- the live transcriber */

export interface SttLag {
  kind: 'interim' | 'final';
  /** Where the caller's audio had got to when it arrived. */
  arrivedMs: number;
  /** Where its last word ends in the caller's audio. */
  lastWordMs: number;
  lagMs: number;
  text: string;
}

const record = (value: unknown): Record<string, unknown> => (typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {});
const num = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);

/** Every interim and settled result of the live transcriber: how far behind the audio it arrived. */
export function sttLags(entries: readonly JournalEntry[]): SttLag[] {
  const out: SttLag[] = [];
  let callerBytes = 0;
  let origin: number | null = null;
  for (const entry of entries) {
    const data = record(entry.data);
    if (entry.dir === 'in' && entry.source === 'twilio' && entry.name === 'media') callerBytes += num(data.bytes) ?? 0;
    if (entry.dir !== 'in' || entry.source !== 'stt') continue;
    if (entry.name === 'opened' && origin === null) origin = callerBytes / 8;
    if (origin === null || (entry.name !== 'onInterimTranscript' && entry.name !== 'onSettledSegment')) continue;
    const meta = record(data.meta);
    const words = (Array.isArray(meta.words) ? meta.words : []).map(record).filter((word) => num(word.endMs) !== undefined);
    const end = words.length > 0 ? Math.max(...words.map((word) => num(word.endMs)!)) : num(meta.endMs);
    if (end === undefined) continue;
    const arrivedMs = callerBytes / 8;
    out.push({ kind: entry.name === 'onSettledSegment' ? 'final' : 'interim', arrivedMs, lastWordMs: origin + end, lagMs: arrivedMs - (origin + end), text: typeof data.text === 'string' ? data.text : '' });
  }
  return out;
}

/** A stretch where the transcriber fell behind by more than `overMs` and did not come back within 1 s: from the last result on time to the next on time (or the call's end). */
export function stalls(lags: readonly SttLag[], callEndMs: number, overMs = 5_000): Array<{ fromMs: number; toMs: number; worstMs: number }> {
  const out: Array<{ fromMs: number; toMs: number; worstMs: number }> = [];
  let lastOnTime = 0;
  let current: { fromMs: number; toMs: number; worstMs: number } | null = null;
  for (const lag of lags) {
    if (lag.lagMs > overMs) {
      current ??= { fromMs: lastOnTime, toMs: callEndMs, worstMs: 0 };
      current.worstMs = Math.max(current.worstMs, lag.lagMs);
    } else if (lag.lagMs <= 1_000) {
      if (current) {
        current.toMs = lag.lastWordMs;
        out.push(current);
        current = null;
      }
      lastOnTime = lag.lastWordMs;
    }
  }
  if (current) out.push(current);
  return out;
}
