/**
 * When each way of ending a caller's turn would have ended it, on recorded
 * calls: from the journal and the caller's audio kept beside it, on this
 * machine, nothing sent anywhere.
 *
 *   a  OpenAI's server VAD: when its end of the turn reached the gateway.
 *   b  kernel/endpoint.ts as it is (call-endpoint.ts replays it): the
 *      first time it is `sure`.
 *   c  Silero VAD and Smart Turn (realtime/turn-models.ts): Smart Turn
 *      asked at 224 ms of quiet after speech (seven 32 ms windows), the turn
 *      ended when it says complete. An answer that comes after Silero has
 *      heard speech again is about a turn that went on, and is not taken.
 *   d  b and c together: b's `sure`, or c's complete while the detector's
 *      words for the stretch are `other` or `none`, whichever comes first.
 *   e  c, and no words, no turn: a stretch of speech ends a turn only once
 *      the live transcriber has at least one word placed in it (interim
 *      words count); an end Smart Turn gave earlier waits for that word.
 *   f  e, and while the receptionist's audio is playing, speech needs Silero
 *      AND the gauge (a Silero window with no voiced frame of the gauge in it
 *      is quiet).
 *   g  f, asked early: Smart Turn at 128 ms of quiet (four windows), the turn
 *      ended at 250 ms of quiet when it says complete and the caller is
 *      still quiet.
 *   h  g with holds, or endpoint.ts's `sure`, whichever is earlier. No end
 *      by either while: the words are "don't know" or unsure on a question
 *      people think over (THOUGHT_OVER); their shape is hesitation or
 *      unfinished; or the question is ASK_CALLBACK_NUMBER and they hold
 *      some digits but not a whole number.
 *
 * Every time is a position in the caller's audio, counted from their last
 * voiced frame in the turn (endpoint.ts's gauge: a run of voice of at
 * least 120 ms, not a click). A turn is OpenAI's: from where its own
 * detector heard the speech begin (`audioStartMs`, placed in the caller's
 * audio by call-positions.ts, plus the 300 ms of `prefix_padding_ms` it
 * includes) to where its end of the turn reached the gateway. Only turns
 * with speech in them count.
 *
 * A FALSE END: the caller voiced more of the turn after it. "More words" when
 * the live transcriber placed a word beginning after it, in the turn;
 * "wordless sound" otherwise. A PHANTOM TURN: an end made of sound before
 * OpenAI's turn began (sound it never took for speech). A way that never
 * ended a turn itself is left to OpenAI's end there, as it would be today.
 */

import { comparable, saysDoesNotKnow, saysUnsure } from '../../../realtime/caller-words';
import type { JournalEntry } from '../../../realtime/journal/call-journal';
import { receptionistSamples, receptionistTimeline } from '../../../realtime/journal/receptionist-audio';
import { shapeOf, SPEECH_RUN_MS, type WordsShape } from '../../../realtime/kernel/endpoint';
import { QUIET_PROBABILITY, SPEECH_BEFORE_ASKING_MS, SPEECH_PROBABILITY } from '../../../realtime/turn-models';
import { Upsample8kTo16k, mulawToFloat } from '../../../audio/resample';
import { mulawToLinear } from '../../../audio/g711';
import type { SileroStream } from '../../../audio/silero-vad';
import type { SmartTurnResult } from '../../../audio/smart-turn';
import { THOUGHT_OVER } from '../../../../conversation/next-action';
import { callEndpoints } from './call-endpoint';
import { checkPositions } from './call-positions';

export type Way = 'a' | 'b' | 'c' | 'd' | 'e' | 'f' | 'g' | 'h';
export const WAYS: Record<Way, string> = {
  a: "OpenAI's server VAD",
  b: 'endpoint.ts as it is (sure)',
  c: 'Silero 224 ms + Smart Turn',
  d: 'b, or c on other/none words',
  e: 'c, no words no turn',
  f: 'e, Silero AND gauge over playback',
  g: 'f, asked at 128, ended at 250 ms',
  h: 'g with holds, or endpoint sure',
};
export const ALL_WAYS = Object.keys(WAYS) as Way[];

/** OpenAI's `audioStartMs` includes this much audio before the speech it detected (turn_detection prefix_padding_ms). */
const PREFIX_PADDING_MS = 300;
const WINDOW_MS = 32;
/** A word is placed in a stretch when its middle is within it, give or take this. */
const PLACE_SLACK_MS = 120;
/** Part B's ceilings, from the caller's last voiced frame. */
export const CEILING_MS = { yesNo: 800, default: 1_200, long: 1_800 } as const;
/** Part B: Smart Turn not answered this long after it was asked is not waited for. */
export const SMART_TURN_TIMEOUT_MS = 400;

/* ------------------------------------------------------------------ data */

interface Frame {
  atMs: number;
  voiced: boolean;
  counted: boolean;
}
interface Moment {
  atMs: number;
  shape: WordsShape;
  band: string;
  words: string;
}
export interface PlacedWord {
  fromMs: number;
  toMs: number;
  text: string;
  /** Where the caller's audio had got to when the transcriber sent it. */
  arrivedMs: number;
  final: boolean;
}
interface Commit {
  atMs: number;
  itemId: string | null;
  action: string | null;
}

/** One call, read once: everything the ways are played over. */
export interface CallData {
  call: string;
  audioMatches: boolean;
  frames: Frame[];
  moments: Moment[];
  commits: Commit[];
  transcripts: Map<string, string>;
  spans: Map<string, { startMs: number; endMs: number }>;
  origin: number | null;
  words: PlacedWord[];
  playing: Array<readonly [number, number]>;
  windows: Array<{ endMs: number; probability: number }>;
  sileroMs: number[];
  /** The caller's audio at 8 kHz (linear) and 16 kHz (floats, for Smart Turn). */
  caller8k: Int16Array;
  caller16k: Float32Array;
  /** What was played to the caller, on the caller's timeline; null when it was not kept. */
  played: Int16Array | null;
  /**
   * The echo-aware voice test (call-echo.ts), per 20 ms frame: 1 where the
   * caller's energy is above what the played audio would explain. When set,
   * a Silero window is speech only if one of its frames passes.
   */
  voiceMask?: Uint8Array;
}

const dataOf = (entry: JournalEntry) => (entry.data ?? {}) as Record<string, unknown>;
const record = (value: unknown): Record<string, unknown> => (typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {});
const num = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);

/** Reads a call: the journal, the caller's audio, what was sent to them (when kept), and Silero over all of it. */
export async function loadCall(call: string, entries: readonly JournalEntry[], mulaw: Uint8Array, sent: Buffer | null, silero: SileroStream): Promise<CallData> {
  const frames: Frame[] = [];
  const moments: Moment[] = [];
  callEndpoints(call, entries, (event, atMs, state) => {
    if (event.type === 'frame') frames.push({ atMs: event.atMs, voiced: state.runMs > 0, counted: state.runMs >= SPEECH_RUN_MS });
    moments.push({ atMs, shape: shapeOf(state.action, state.words), band: state.open ? state.band : 'wait', words: state.words?.text ?? '' });
  });

  let callerBytes = 0;
  let action: string | null = null;
  let sttOrigin: number | null = null;
  const words: PlacedWord[] = [];
  const commits: Commit[] = [];
  const transcripts = new Map<string, string>();
  const spans = new Map<string, { startMs: number; endMs: number }>();
  for (const entry of entries) {
    const data = dataOf(entry);
    if (entry.dir === 'in' && entry.source === 'twilio' && entry.name === 'media') callerBytes += num(data.bytes) ?? 0;
    else if (entry.dir === 'in' && entry.source === 'model' && entry.name === 'onCallerTurn') {
      commits.push({ atMs: callerBytes / 8, itemId: typeof data.itemId === 'string' ? data.itemId : null, action });
    } else if (entry.dir === 'in' && entry.source === 'model' && entry.name === 'onSpeechStopped') {
      const meta = record(data.meta);
      if (typeof meta.itemId === 'string' && num(meta.audioStartMs) !== undefined && num(meta.audioEndMs) !== undefined) {
        spans.set(meta.itemId, { startMs: num(meta.audioStartMs)!, endMs: num(meta.audioEndMs)! });
      }
    } else if (entry.dir === 'in' && entry.source === 'model' && entry.name === 'onCallerTranscript' && typeof data.itemId === 'string') {
      transcripts.set(data.itemId, typeof data.text === 'string' ? data.text.trim() : '');
    } else if (entry.dir === 'in' && entry.source === 'stt') {
      if (entry.name === 'opened' && sttOrigin === null) sttOrigin = callerBytes / 8;
      const final = entry.name === 'onSettledSegment';
      if (!final && entry.name !== 'onInterimTranscript') continue;
      const meta = record(data.meta);
      const text = typeof data.text === 'string' ? data.text.trim() : '';
      if (!text || sttOrigin === null || num(meta.startMs) === undefined || num(meta.endMs) === undefined) continue;
      const timed = (Array.isArray(meta.words) ? meta.words : []).map(record).filter((word) => typeof word.word === 'string' && num(word.startMs) !== undefined && num(word.endMs) !== undefined);
      const arrivedMs = callerBytes / 8;
      if (timed.length > 0) for (const word of timed) words.push({ fromMs: sttOrigin + num(word.startMs)!, toMs: sttOrigin + num(word.endMs)!, text: String(word.word), arrivedMs, final });
      else words.push({ fromMs: sttOrigin + num(meta.startMs)!, toMs: sttOrigin + num(meta.endMs)!, text, arrivedMs, final });
    } else if (entry.dir === 'out' && entry.source === 'call' && entry.name === 'callSession.logCallEvent') {
      const args = record(data.args);
      const payload = record(args.payload);
      if (args.type === 'MODEL_NOTE' && typeof payload.action === 'string') action = payload.action;
    }
  }

  const usable = Math.min(mulaw.length, callerBytes) - (Math.min(mulaw.length, callerBytes) % 160);
  const audio = mulaw.subarray(0, usable);
  const caller8k = Int16Array.from(audio, (byte) => mulawToLinear(byte));
  const caller16k = new Upsample8kTo16k().push(mulawToFloat(audio));
  const windows: CallData['windows'] = [];
  const sileroMs: number[] = [];
  for (let at = 0; at < usable; at += 160) {
    for (const window of await silero.push(mulawToFloat(audio.subarray(at, at + 160)))) {
      windows.push({ endMs: (window.index + 1) * WINDOW_MS, probability: window.probability });
      sileroMs.push(window.ms);
    }
  }
  const timeline = receptionistTimeline({ entries: [...entries] });
  const playing = timeline.stretches.map((stretch) => [stretch.atMs, stretch.atMs + stretch.bytes / 8] as const);
  const played = sent ? receptionistSamples(sent, timeline.stretches, caller8k.length) : null;
  return {
    call,
    audioMatches: mulaw.length === callerBytes,
    frames,
    moments,
    commits,
    transcripts,
    spans,
    origin: checkPositions(entries, call).openai.originMs,
    words,
    playing,
    windows,
    sileroMs,
    caller8k,
    caller16k,
    played,
  };
}

/* ----------------------------------------------------------- the helpers */

function isPlaying(data: CallData, ms: number): boolean {
  return data.playing.some(([from, to]) => from <= ms && ms < to);
}

function playingMs(data: CallData, from: number, to: number): number {
  return data.playing.reduce((sum, [a, b]) => sum + Math.max(0, Math.min(b, to) - Math.max(a, from)), 0);
}

function gaugeVoicedIn(data: CallData, from: number, to: number): number {
  let voiced = 0;
  for (const frame of data.frames) if (frame.voiced && frame.atMs + 20 > from && frame.atMs < to) voiced += 20;
  return voiced;
}

function momentAt(data: CallData, ms: number): Moment {
  let lo = 0;
  let hi = data.moments.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (data.moments[mid]!.atMs <= ms) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found >= 0 ? data.moments[found]! : { atMs: 0, shape: 'none', band: 'wait', words: '' };
}

/** Words placed in [from, to], by the middle of each. */
export function wordsIn(data: CallData, from: number, to: number): PlacedWord[] {
  return data.words.filter((word) => {
    const mid = (word.fromMs + word.toMs) / 2;
    return mid >= from - PLACE_SLACK_MS && mid <= to + PLACE_SLACK_MS;
  });
}

/** What the live transcriber had placed in [from, to] by `byMs`, as text: of words over the same audio, the last to arrive. */
function textBy(data: CallData, from: number, to: number, byMs: number): string {
  const known = wordsIn(data, from, to).filter((word) => word.arrivedMs <= byMs);
  const kept: PlacedWord[] = [];
  for (const word of [...known].sort((x, y) => x.arrivedMs - y.arrivedMs)) {
    for (let i = kept.length - 1; i >= 0; i -= 1) if (kept[i]!.fromMs < word.toMs && word.fromMs < kept[i]!.toMs) kept.splice(i, 1);
    kept.push(word);
  }
  return kept
    .sort((x, y) => x.fromMs - y.fromMs)
    .map((word) => word.text)
    .join(' ');
}

/* ------------------------------------------------------------- the asks */

export interface AskRule {
  /** While playing, speech needs Silero and the gauge. */
  gatedSpeech: boolean;
  /** Quiet after speech at which Smart Turn is asked. */
  askAfterMs: number;
}

export interface Ask {
  /** Where the quiet reached the rule's mark. */
  atMs: number;
  /** The end of the last speech window before it. */
  lastSpeechMs: number;
  /** Where the speech it followed began (after a quiet that long or longer). */
  segmentStartMs: number;
  /** Where the turn's audio given to Smart Turn begins: OpenAI's end of the turn before. */
  bufferFromMs: number;
}

export function speechWindow(data: CallData, rule: AskRule, window: { endMs: number; probability: number }): 'speech' | 'quiet' | 'neither' {
  if (window.probability >= SPEECH_PROBABILITY) {
    if (data.voiceMask) {
      const first = Math.floor((window.endMs - WINDOW_MS) / 20);
      const last = Math.floor((window.endMs - 1) / 20);
      let passes = false;
      for (let f = first; f <= last; f += 1) if (data.voiceMask[f] === 1) passes = true;
      if (!passes) return 'quiet';
    }
    if (rule.gatedSpeech && isPlaying(data, window.endMs - WINDOW_MS / 2) && gaugeVoicedIn(data, window.endMs - WINDOW_MS, window.endMs) === 0) return 'quiet';
    return 'speech';
  }
  return window.probability < QUIET_PROBABILITY ? 'quiet' : 'neither';
}

/** When Smart Turn would be asked, over the whole call: the live listener's rules, with the rule's speech and quiet. */
export function asksOf(data: CallData, rule: AskRule): Ask[] {
  const asks: Ask[] = [];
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
    const kind = speechWindow(data, rule, window);
    if (kind === 'speech') {
      if (lastSpeech === null || quietMs >= rule.askAfterMs) segmentStart = window.endMs - WINDOW_MS;
      speechMs += WINDOW_MS;
      lastSpeech = window.endMs;
      quietMs = 0;
      armed = true;
    } else if (kind === 'quiet' && lastSpeech !== null) {
      quietMs += WINDOW_MS;
      if (armed && quietMs >= rule.askAfterMs && speechMs >= SPEECH_BEFORE_ASKING_MS) {
        armed = false;
        asks.push({ atMs: window.endMs, lastSpeechMs: lastSpeech, segmentStartMs: segmentStart, bufferFromMs: bufferFrom });
      }
    }
  }
  return asks;
}

/** Whether speech (by the rule) was heard in a window ending after `from` and beginning before `to`. */
export function spokeBetween(data: CallData, rule: AskRule, from: number, to: number): boolean {
  return data.windows.some((window) => window.endMs > from && window.endMs - WINDOW_MS < to && speechWindow(data, rule, window) === 'speech');
}

/** Smart Turn, and a cache: the same ask made by two ways is answered once. */
export type Predict = (turn: Float32Array) => Promise<SmartTurnResult>;
export class SmartTurnCache {
  private readonly answers = new Map<string, SmartTurnResult>();
  /**
   * `fixedMs`: the time each answer is taken to have taken, in place of the
   * time it took here. The measured time changes with the machine's load (81
   * to 215 ms medians on the same laptop on the same day), and with it which
   * ends come in time: a fixed figure makes runs comparable. The measured
   * times are kept in `measured()`.
   */
  constructor(
    private readonly predict: Predict,
    private readonly fixedMs: number | null = null,
  ) {}
  async answer(data: CallData, ask: Ask): Promise<SmartTurnResult> {
    const key = `${data.call}:${ask.bufferFromMs}:${ask.atMs}`;
    const known = this.answers.get(key);
    if (known) return this.timed(known);
    const result = await this.predict(data.caller16k.subarray(Math.round(ask.bufferFromMs * 16), Math.round(ask.atMs * 16)));
    this.answers.set(key, result);
    return this.timed(result);
  }
  private timed(result: SmartTurnResult): SmartTurnResult {
    return this.fixedMs === null ? result : { ...result, featuresMs: 0, inferenceMs: this.fixedMs };
  }
  measured(): SmartTurnResult[] {
    return [...this.answers.values()];
  }
}

/* ------------------------------------------------------------ the turns */

export interface Turn {
  call: string;
  index: number;
  transcript: string | null;
  action: string | null;
  previousEndMs: number;
  startMs: number;
  openAiEndMs: number;
  placed: boolean;
  lastVoicedMs: number;
  voiced: Array<[number, number]>;
  /** When the first live word placed in the turn arrived; null: none ever did. */
  firstWordMs: number | null;
}

export function turnsOf(data: CallData): Turn[] {
  const turns: Turn[] = [];
  data.commits.forEach((commit, i) => {
    const previousEnd = i === 0 ? 0 : data.commits[i - 1]!.atMs;
    const span = commit.itemId ? data.spans.get(commit.itemId) : undefined;
    const placed = data.origin !== null && span !== undefined;
    const startMs = placed ? Math.max(previousEnd, Math.min(commit.atMs, data.origin! + span.startMs + PREFIX_PADDING_MS)) : previousEnd;
    const inTurn = data.frames.filter((frame) => frame.atMs >= startMs && frame.atMs < commit.atMs);
    const counted = inTurn.filter((frame) => frame.counted);
    if (counted.length === 0) return;
    const voiced: Array<[number, number]> = [];
    for (let k = 0; k < inTurn.length; k += 1) {
      if (!inTurn[k]!.voiced) continue;
      let end = k;
      while (end + 1 < inTurn.length && inTurn[end + 1]!.voiced) end += 1;
      if (inTurn.slice(k, end + 1).some((frame) => frame.counted)) voiced.push([inTurn[k]!.atMs, inTurn[end]!.atMs + 20]);
      k = end;
    }
    const nextEnd = data.commits[i + 1]?.atMs ?? Infinity;
    const placedWords = wordsIn(data, startMs - PREFIX_PADDING_MS, commit.atMs).filter((word) => word.arrivedMs < nextEnd);
    turns.push({
      call: data.call,
      index: i + 1,
      transcript: commit.itemId ? (data.transcripts.get(commit.itemId) ?? null) : null,
      action: commit.action,
      previousEndMs: previousEnd,
      startMs,
      openAiEndMs: commit.atMs,
      placed,
      lastVoicedMs: counted.at(-1)!.atMs + 20,
      voiced,
      firstWordMs: placedWords.length > 0 ? Math.min(...placedWords.map((word) => word.arrivedMs)) : null,
    });
  });
  return turns;
}

/** A way's end of a stretch of sound: of a turn, or of sound before one. */
export interface Candidate {
  atMs: number;
  /** The end of the speech it ends. */
  lastSpeechMs: number;
  by: 'smart turn' | 'endpoint';
  probability?: number;
  /** What the end would have been without the words gate, to tell how late the gate made it. */
  ungatedMs?: number;
}

/** The holds of (h): a reason not to end the turn early on what is known, or null. */
export function holdOf(action: string | null, words: string, shape: WordsShape): string | null {
  if (shape === 'hesitation' || shape === 'unfinished') return shape;
  if (action && THOUGHT_OVER.has(action) && words && (saysUnsure(words) || saysDoesNotKnow(words))) return "don't know";
  if (action === 'ASK_CALLBACK_NUMBER') {
    const digits = comparable(words).join('').replace(/\D/g, '').length;
    if (digits > 0 && digits < 10) return 'part of a number';
  }
  return null;
}

interface WayRule {
  ask: AskRule;
  gate: boolean;
  endAtQuietMs: number | null;
  holds: boolean;
  sure: boolean;
  /** d: Smart Turn only while the words are other or none. */
  otherOnly: boolean;
  smartTurn: boolean;
}

const PLAIN: AskRule = { gatedSpeech: false, askAfterMs: 224 };
const GATED: AskRule = { gatedSpeech: true, askAfterMs: 224 };
export const EARLY: AskRule ={ gatedSpeech: true, askAfterMs: 128 };
const RULES: Record<Exclude<Way, 'a'>, WayRule> = {
  b: { ask: PLAIN, gate: false, endAtQuietMs: null, holds: false, sure: true, otherOnly: false, smartTurn: false },
  c: { ask: PLAIN, gate: false, endAtQuietMs: null, holds: false, sure: false, otherOnly: false, smartTurn: true },
  d: { ask: PLAIN, gate: false, endAtQuietMs: null, holds: false, sure: true, otherOnly: true, smartTurn: true },
  e: { ask: PLAIN, gate: true, endAtQuietMs: null, holds: false, sure: false, otherOnly: false, smartTurn: true },
  f: { ask: GATED, gate: true, endAtQuietMs: null, holds: false, sure: false, otherOnly: false, smartTurn: true },
  g: { ask: EARLY, gate: true, endAtQuietMs: 250, holds: false, sure: false, otherOnly: false, smartTurn: true },
  h: { ask: EARLY, gate: true, endAtQuietMs: 250, holds: true, sure: true, otherOnly: false, smartTurn: true },
};

export interface WayTurn {
  turn: Turn;
  /** The way's own end of the turn, or null: left to OpenAI. */
  endMs: number | null;
  by?: Candidate['by'];
  probability?: number;
  /** How much later the words gate made the end than it would have been without it. */
  lateMs?: number;
  /** What held the turn open, the first time something did. */
  heldBy?: string;
  /** Smart Turn took longer than the 400 ms Part B allows, on an ask of this turn. */
  slow?: boolean;
}

export interface WayResult {
  way: Way;
  turns: WayTurn[];
  /** Ends of sound before OpenAI's turn began. */
  phantoms: Array<{ call: string; beforeTurn: number; turnStartMs: number; candidate: Candidate; asked?: Ask }>;
}

/** Plays one way over one call. */
export async function playWay(data: CallData, way: Way, cache: SmartTurnCache, turns = turnsOf(data)): Promise<WayResult> {
  if (way === 'a') return { way, turns: turns.map((turn) => ({ turn, endMs: null })), phantoms: [] };
  const rule = RULES[way];
  const asks = rule.smartTurn ? asksOf(data, rule.ask) : [];
  const result: WayResult = { way, turns: [], phantoms: [] };
  for (const turn of turns) {
    const candidates: Array<Candidate & { asked?: Ask }> = [];
    let heldBy: string | undefined;
    let slow = false;
    const hold = (atMs: number): string | null => {
      if (!rule.holds) return null;
      const moment = momentAt(data, atMs);
      const words = textBy(data, turn.previousEndMs, atMs, atMs) || moment.words;
      const why = holdOf(turn.action, words, moment.shape);
      return why ? `${why} on "${moment.words || words}"` : null;
    };
    for (const ask of asks.filter((item) => item.bufferFromMs === turn.previousEndMs)) {
      const answer = await cache.answer(data, ask);
      if (ask.lastSpeechMs > turn.startMs && answer.featuresMs + answer.inferenceMs > SMART_TURN_TIMEOUT_MS) slow = true;
      if (!answer.complete) continue;
      const known = ask.atMs + answer.featuresMs + answer.inferenceMs;
      let end = rule.endAtQuietMs === null ? known : Math.max(known, ask.lastSpeechMs + rule.endAtQuietMs);
      if (end >= turn.openAiEndMs) continue;
      if (spokeBetween(data, rule.ask, ask.atMs, end)) continue;
      if (rule.otherOnly && !['other', 'none'].includes(momentAt(data, end).shape)) continue;
      const ungated = end;
      if (rule.gate) {
        const placed = wordsIn(data, ask.segmentStartMs, ask.lastSpeechMs).filter((word) => word.arrivedMs < turn.openAiEndMs);
        if (placed.length === 0) continue;
        const first = Math.min(...placed.map((word) => word.arrivedMs));
        if (first > end) {
          if (first >= turn.openAiEndMs || spokeBetween(data, rule.ask, end, first)) continue;
          end = first;
        }
      }
      const held = hold(end);
      if (held) {
        if (ask.lastSpeechMs > turn.startMs) heldBy ??= held;
        continue;
      }
      candidates.push({ atMs: end, lastSpeechMs: ask.lastSpeechMs, by: 'smart turn', probability: answer.probability, ungatedMs: ungated, asked: ask });
    }
    if (rule.sure) {
      let before = 'wait';
      for (const moment of data.moments) {
        if (moment.atMs <= turn.previousEndMs || moment.atMs >= turn.openAiEndMs) continue;
        if (moment.band === 'sure' && before !== 'sure') {
          const held = hold(moment.atMs);
          if (held) heldBy ??= held;
          else candidates.push({ atMs: moment.atMs, lastSpeechMs: lastVoicedBefore(data, moment.atMs), by: 'endpoint' });
        }
        before = moment.band;
      }
    }
    candidates.sort((x, y) => x.atMs - y.atMs);
    let own: (typeof candidates)[number] | null = null;
    for (const candidate of candidates) {
      if (candidate.lastSpeechMs <= turn.startMs) {
        result.phantoms.push({ call: data.call, beforeTurn: turn.index, turnStartMs: turn.startMs, candidate, ...(candidate.asked ? { asked: candidate.asked } : {}) });
        continue;
      }
      own = candidate;
      break;
    }
    result.turns.push({
      turn,
      endMs: own?.atMs ?? null,
      ...(own ? { by: own.by } : {}),
      ...(own?.probability !== undefined ? { probability: own.probability } : {}),
      ...(own?.ungatedMs !== undefined && own.atMs > own.ungatedMs ? { lateMs: Math.round(own.atMs - own.ungatedMs) } : {}),
      ...(heldBy ? { heldBy } : {}),
      ...(slow ? { slow } : {}),
    });
  }
  return result;
}

function lastVoicedBefore(data: CallData, ms: number): number {
  for (let i = data.frames.length - 1; i >= 0; i -= 1) {
    const frame = data.frames[i]!;
    if (frame.atMs < ms && frame.counted) return frame.atMs + 20;
  }
  return 0;
}

/* --------------------------------------------------------- judging ends */

export function endOf(item: WayTurn): number {
  return item.endMs ?? item.turn.openAiEndMs;
}

/** The caller voiced more of the turn after this end. */
export function isFalseEnd(item: WayTurn): boolean {
  const end = item.endMs;
  return end !== null && item.turn.voiced.some(([, voicedEnd]) => voicedEnd > end + 20);
}

/** "words" when the live transcriber placed a word beginning after the end, in the turn; "sound" otherwise. */
export function falseEndKind(data: CallData, item: WayTurn): 'words' | 'sound' {
  const end = item.endMs!;
  return data.words.some((word) => word.fromMs >= end && word.fromMs < item.turn.openAiEndMs) ? 'words' : 'sound';
}

export function wordsAfterEnd(data: CallData, item: WayTurn): string {
  return textBy(data, item.endMs!, item.turn.openAiEndMs, Infinity);
}

/** Part B's ceiling for a turn, by its question and any hold. */
export function ceilingOf(action: string | null, held: boolean): number {
  if (held || action === 'ASK_LOCATION' || action === 'ASK_LOCATION_DETAIL' || action === 'ASK_CALLBACK_NUMBER') return CEILING_MS.long;
  if (action === 'CONFIRM_CALLBACK_NUMBER' || action === 'AWAIT_CONFIRMATION') return CEILING_MS.yesNo;
  return CEILING_MS.default;
}

/**
 * h as Part B would run it, with no OpenAI behind it: h's own end when
 * Smart Turn answered within 400 ms, or else the first quiet of the turn
 * that reaches the ceiling, counted from the last voiced frame before it.
 */
export function withCeiling(item: WayTurn): WayTurn {
  const ceiling = ceilingOf(item.turn.action, item.heldBy !== undefined);
  const runs = item.turn.voiced;
  let ceilingEnd = item.turn.lastVoicedMs + ceiling;
  for (let i = 0; i + 1 < runs.length; i += 1) {
    if (runs[i + 1]![0] - runs[i]![1] >= ceiling) {
      ceilingEnd = runs[i]![1] + ceiling;
      break;
    }
  }
  const own = item.endMs !== null && !item.slow ? item.endMs : null;
  return { ...item, endMs: own !== null ? Math.min(own, ceilingEnd) : ceilingEnd };
}

/* ------------------------------------------------------------ summaries */

export interface WaySummary {
  turns: number;
  ownEnds: number;
  falseWords: number;
  falseSound: number;
  phantoms: number;
  /** Ends, from the last voiced frame, of turns not ended falsely. */
  endedMs: number[];
  /** Turns with no live word placed in them at all: the words gate never opens them. */
  missed: number;
  /** Turns whose end the words gate made later, and by how much. */
  lateMs: number[];
  /** Turns that had no live word by the time this way ended them. */
  noWordByEnd: number;
}

export function summarise(calls: ReadonlyArray<{ data: CallData; result: WayResult }>, gated: boolean): WaySummary {
  const out: WaySummary = { turns: 0, ownEnds: 0, falseWords: 0, falseSound: 0, phantoms: 0, endedMs: [], missed: 0, lateMs: [], noWordByEnd: 0 };
  for (const { data, result } of calls) {
    out.phantoms += result.phantoms.length;
    for (const item of result.turns) {
      out.turns += 1;
      if (item.endMs !== null) out.ownEnds += 1;
      if (gated && item.turn.firstWordMs === null) out.missed += 1;
      if (item.lateMs !== undefined) out.lateMs.push(item.lateMs);
      if (item.turn.firstWordMs === null || item.turn.firstWordMs > endOf(item)) out.noWordByEnd += 1;
      if (isFalseEnd(item)) {
        if (falseEndKind(data, item) === 'words') out.falseWords += 1;
        else out.falseSound += 1;
        continue;
      }
      out.endedMs.push(endOf(item) - item.turn.lastVoicedMs);
    }
  }
  return out;
}

export const median = (values: readonly number[]): number | null => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((x, y) => x - y);
  const mid = Math.floor(sorted.length / 2);
  return Math.round(sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2);
};
export const pct = (values: readonly number[], p: number): number | null => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((x, y) => x - y);
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p + 0.5))]!);
};

/* ------------------------------------------------------ phantom segments */

export interface PhantomSegment {
  call: string;
  beforeTurn: number;
  startMs: number;
  durationMs: number;
  sileroMean: number;
  sileroMax: number;
  gaugeVoicedMs: number;
  playingMs: number;
  /** Receptionist audio playing in the 800 ms before the segment, ms. */
  playedBeforeMs: number;
  /** Live words placed in it or within 200 ms of it, interim (~) and final, as they came. */
  words: string[];
  /** The best normalised cross-correlation with what was played 0 to 800 ms before; null when it was not kept. */
  echo: { ncc: number; lagMs: number; baseline: number } | null;
  /** How long before OpenAI's start of the next turn the segment ended. */
  beforeOpenAiMs: number;
}

/** The speech a phantom end ended: from where Silero's speech began after a quiet of the ask's length, to its last speech window. */
export function phantomSegment(data: CallData, phantom: WayResult['phantoms'][number]): PhantomSegment {
  const end = phantom.candidate.lastSpeechMs;
  const start = phantom.asked?.segmentStartMs ?? end - WINDOW_MS;
  const inside = data.windows.filter((window) => window.endMs > start && window.endMs <= end && window.probability >= SPEECH_PROBABILITY);
  const probabilities = inside.map((window) => window.probability);
  const words = data.words.filter((word) => word.toMs > start - 200 && word.fromMs < end + 200).map((word) => `${word.final ? '' : '~'}${word.text}`);
  return {
    call: data.call,
    beforeTurn: phantom.beforeTurn,
    startMs: Math.round(start),
    durationMs: Math.round(end - start),
    sileroMean: probabilities.length > 0 ? probabilities.reduce((x, y) => x + y, 0) / probabilities.length : 0,
    sileroMax: probabilities.length > 0 ? Math.max(...probabilities) : 0,
    gaugeVoicedMs: gaugeVoicedIn(data, start, end),
    playingMs: Math.round(playingMs(data, start, end)),
    playedBeforeMs: Math.round(playingMs(data, start - 800, start)),
    words: [...new Set(words)],
    echo: data.played ? echoOf(data.caller8k, data.played, start, end) : null,
    beforeOpenAiMs: Math.round(phantom.turnStartMs - end),
  };
}

/**
 * The best normalised cross-correlation of the caller's audio in [from, to]
 * with what was played 0 to 800 ms before it, and at what lag; `baseline`,
 * the same against what was played 3 to 3.8 s before: what an unrelated
 * stretch of the receptionist's voice scores.
 */
export function echoOf(caller: Int16Array, played: Int16Array, fromMs: number, toMs: number): { ncc: number; lagMs: number; baseline: number } {
  const from = Math.max(0, Math.round(fromMs * 8));
  const to = Math.min(caller.length, Math.round(toMs * 8));
  let energyC = 0;
  for (let t = from; t < to; t += 1) energyC += caller[t]! * caller[t]!;
  const best = (minLag: number, maxLag: number) => {
    let top = 0;
    let at = 0;
    if (energyC === 0) return { ncc: 0, lag: 0 };
    for (let lag = minLag; lag <= maxLag; lag += 1) {
      let dot = 0;
      let energyP = 0;
      for (let t = from; t < to; t += 1) {
        const i = t - lag;
        const p = i >= 0 && i < played.length ? played[i]! : 0;
        dot += caller[t]! * p;
        energyP += p * p;
      }
      if (energyP === 0) continue;
      const ncc = Math.abs(dot) / Math.sqrt(energyC * energyP);
      if (ncc > top) {
        top = ncc;
        at = lag;
      }
    }
    return { ncc: top, lag: at };
  };
  const near = best(0, 6_400);
  const far = best(24_000, 30_400);
  return { ncc: near.ncc, lagMs: near.lag / 8, baseline: far.ncc };
}

/** The caller's audio and what was played over [fromMs, toMs]. */
export function clipOf(data: CallData, fromMs: number, toMs: number): { caller: Int16Array; played: Int16Array | null } {
  const from = Math.max(0, Math.round(fromMs * 8));
  const to = Math.min(data.caller8k.length, Math.round(toMs * 8));
  return { caller: data.caller8k.slice(from, to), played: data.played ? data.played.slice(from, to) : null };
}

/** Frames heard while the receptionist's audio played, by what the gauge and Silero said of them. */
export function disagreement(data: CallData): { frames: number; both: number; gaugeOnly: number; sileroOnly: number; neither: number } {
  const out = { frames: 0, both: 0, gaugeOnly: 0, sileroOnly: 0, neither: 0 };
  let w = 0;
  for (const frame of data.frames) {
    const mid = frame.atMs + 10;
    if (!isPlaying(data, mid)) continue;
    while (w < data.windows.length && data.windows[w]!.endMs <= mid) w += 1;
    const window = data.windows[w];
    if (!window || window.endMs - WINDOW_MS > mid) continue;
    const silero = window.probability >= SPEECH_PROBABILITY;
    out.frames += 1;
    if (frame.voiced && silero) out.both += 1;
    else if (frame.voiced) out.gaugeOnly += 1;
    else if (silero) out.sileroOnly += 1;
    else out.neither += 1;
  }
  return out;
}
