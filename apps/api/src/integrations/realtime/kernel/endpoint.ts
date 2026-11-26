/**
 * The gateway's own judgment of when a caller has finished speaking.
 *
 * OpenAI's turn detector says so about a second after their last sound: 450 ms
 * of silence it is set to wait for, a little it adds, and the trip there and
 * back. The gateway hears every frame as it arrives and has the live
 * transcriber's words, so it can know sooner. What it knows sooner is used
 * to get a reply ready and to check it, never to cut the caller's audio:
 * only OpenAI's detector ends a turn in the conversation (the plan's
 * sections 1 and 7).
 *
 * A pure machine, like the others of the kernel: a frame or a fact in, the
 * state after it and what changed out. No clock of its own: time is the
 * position in the caller's audio, in milliseconds.
 *
 * WHAT IT WEIGHS
 *
 *   sound     each frame voiced or not, against this caller's own level and
 *             the line's noise floor (speech-gauge.ts); how long the stretch
 *             of speech has been; whether it trailed off or stopped dead.
 *   rhythm    the pauses this caller has made in the middle of speaking,
 *             earlier in the call: someone who stops for half a second
 *             between words is given longer than someone who does not.
 *   words     what the live transcriber has for the stretch, whether that
 *             is settled, whether the transcriber itself marked the end of
 *             an utterance, and what the words are: a whole answer to the
 *             question asked, a sentence broken off, a sound of thinking.
 *   question  the one on the table: an open one is thought over.
 *
 * WHAT IT SAYS, as the quiet after their last sound grows:
 *
 *   wait      not over, or not for the gateway to say: words that break
 *             off, a sound of thinking, no words yet, a noise.
 *   likely    probably over: enough to get a reply ready.
 *   sure      over, as far as can be told without OpenAI's word.
 */

import { feedGauge, feedVoiceLevel, newGauge, newVoiceLevel, type GaugeState, type VoiceLevelState } from '../../audio/speech-gauge';
import { classifyCallerWords, completeAnswer, isHesitation } from '../caller-words';

export type EndpointBand = 'wait' | 'likely' | 'sure';

/** What the words of the stretch are, for the purpose of telling whether it is over. */
export type WordsShape = 'none' | 'whole' | 'unfinished' | 'hesitation' | 'other';

export interface EndpointWords {
  text: string;
  /** The transcriber will not change them. */
  settled: boolean;
  /** The transcriber itself took the caller to have finished an utterance. */
  utteranceEnd: boolean;
}

/** A run of voiced frames this long opens a stretch of speech: a word, not a click. */
export const SPEECH_RUN_MS = 120;
/** Quiet shorter than this inside speech is the gap inside a word, not a pause. */
export const PAUSE_MIN_MS = 150;
/** Quiet this long closes a stretch whether or not anyone said it was over. */
export const STRETCH_CLOSE_MS = 1_500;
/** Pauses kept of the caller's rhythm. */
const PAUSES_KEPT = 30;
/** Pauses needed before the rhythm is read from them. */
const PAUSES_NEEDED = 3;
/** The most a slow speaker's rhythm adds to the quiet asked for. */
const RHYTHM_MAX_MS = 300;
/** A caller whose usual pause is no longer than this is given nothing extra. */
const RHYTHM_FREE_MS = 250;
/** Added after a question people think over. */
const OPEN_QUESTION_MS = 150;
/** Added when the speech stopped dead at full level instead of trailing off. */
const STOPPED_DEAD_MS = 80;
/** The last voiced frames whose level says how the speech ended. */
const TAIL_FRAMES = 5;

/** Quiet asked for before a stretch is SURE to be over, by what its words are; nothing else is ever sure. */
const SURE_MS = { wholeSettled: 220, whole: 320, utteranceEnd: 350 } as const;
/** And before it is LIKELY over. */
const LIKELY_MS = { whole: 140, settled: 300, running: 400 } as const;

/** Questions whose answer people stop and think over. */
export const OPEN_QUESTIONS: ReadonlySet<string> = new Set(['ASK_SERVICE_TYPE', 'ASK_LOCATION', 'ASK_LOCATION_DETAIL', 'ASK_VEHICLE_CONDITION', 'ASK_DESTINATION']);

export interface EndpointState {
  readonly gauge: GaugeState;
  readonly voice: VoiceLevelState;
  /** Counts the stretches of speech: one more each time a new one opens. */
  readonly epoch: number;
  /** A stretch is open: they have spoken, and nothing has closed it. */
  readonly open: boolean;
  /** The run of voiced frames under way, before or inside a stretch. */
  readonly runMs: number;
  /** Where the open stretch began, and its last voiced frame ended, in the caller's audio. */
  readonly startedAtMs: number | null;
  readonly lastVoicedAtMs: number | null;
  /** Voice in the open stretch. */
  readonly voicedMs: number;
  /** The loudest frame of the open stretch, and the levels of its last voiced frames. */
  readonly peakRms: number;
  readonly tail: readonly number[];
  /** The pauses this caller has made in the middle of speaking, oldest first. */
  readonly pauses: readonly number[];
  readonly words: EndpointWords | null;
  readonly action: string | null;
  /** The furthest the open stretch has got. */
  readonly band: EndpointBand;
}

export type EndpointEvent =
  /** One frame of caller audio, already measured. `atMs`: where it begins in the caller's audio. */
  | { type: 'frame'; atMs: number; rms: number; ms: number }
  /** What the live transcriber has for the open stretch, as it stands. */
  | { type: 'words'; words: EndpointWords | null }
  /** The question on the table. */
  | { type: 'question'; action: string | null }
  /** OpenAI's detector has ended the turn. `atMs`: the caller's audio received by then. */
  | { type: 'turn.ended'; atMs: number };

/** Why a judgment was what it was: every figure that went into it. */
export interface EndpointJudgment {
  band: EndpointBand;
  shape: WordsShape;
  quietMs: number;
  /** The quiet asked for before `likely` and before `sure`; null where the words allow neither. */
  likelyAfterMs: number | null;
  sureAfterMs: number | null;
  /** What was added to the bare figures, and why. */
  rhythmMs: number;
  openQuestionMs: number;
  stoppedDeadMs: number;
}

export type EndpointEffect =
  /** The open stretch has got to a new band. Once for each band of a stretch. */
  | ({ type: 'endpoint'; epoch: number; atMs: number; lastVoicedAtMs: number; voicedMs: number } & EndpointJudgment)
  /** They spoke again after the stretch had been judged likely or sure over, before anything closed it. */
  | { type: 'resumed'; epoch: number; atMs: number; afterQuietMs: number; band: EndpointBand }
  /** A stretch opened. */
  | { type: 'speech'; epoch: number; atMs: number }
  /** The stretch is closed: by OpenAI's end of turn, or by a long quiet. */
  | { type: 'closed'; epoch: number; atMs: number; by: 'turn' | 'quiet'; band: EndpointBand };

export interface EndpointStep {
  state: EndpointState;
  effects: EndpointEffect[];
}

export function initialEndpoint(): EndpointState {
  return {
    gauge: newGauge(),
    voice: newVoiceLevel(),
    epoch: 0,
    open: false,
    runMs: 0,
    startedAtMs: null,
    lastVoicedAtMs: null,
    voicedMs: 0,
    peakRms: 0,
    tail: [],
    pauses: [],
    words: null,
    action: null,
    band: 'wait',
  };
}

/** What a line is, for telling whether the caller has finished it. */
export function shapeOf(action: string | null, words: EndpointWords | null): WordsShape {
  const text = words?.text.trim() ?? '';
  if (!text) return 'none';
  if (isHesitation(text)) return 'hesitation';
  if (classifyCallerWords(text) === 'unfinished') return 'unfinished';
  return completeAnswer(action ?? '', text) ? 'whole' : 'other';
}

/** What this caller's rhythm adds: how far their usual longer pause runs past a quick speaker's. */
export function rhythmMs(pauses: readonly number[]): number {
  if (pauses.length < PAUSES_NEEDED) return 0;
  const sorted = [...pauses].sort((a, b) => a - b);
  const longer = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.75))]!;
  return Math.max(0, Math.min(RHYTHM_MAX_MS, longer - RHYTHM_FREE_MS));
}

/** Whether the speech stopped at something like its full level, with no trailing off. */
function stoppedDead(state: Pick<EndpointState, 'tail' | 'peakRms'>): boolean {
  if (state.tail.length < TAIL_FRAMES || state.peakRms <= 0) return false;
  const last = state.tail.slice(-2).reduce((sum, level) => sum + level, 0) / 2;
  return last >= state.peakRms * 0.6;
}

/** The judgment of the open stretch with `quietMs` of quiet after its last sound. */
export function judge(state: EndpointState, quietMs: number): EndpointJudgment {
  const shape = shapeOf(state.action, state.words);
  const rhythm = rhythmMs(state.pauses);
  const open = state.action !== null && OPEN_QUESTIONS.has(state.action) ? OPEN_QUESTION_MS : 0;
  const dead = stoppedDead(state) ? STOPPED_DEAD_MS : 0;
  const settled = state.words?.settled === true;
  let likely: number | null = null;
  let sure: number | null = null;
  if (shape === 'whole') {
    likely = LIKELY_MS.whole;
    sure = settled ? SURE_MS.wholeSettled : SURE_MS.whole;
  } else if (shape === 'other') {
    likely = settled ? LIKELY_MS.settled : LIKELY_MS.running;
    // Words that are not plainly an answer are sure to be over only on the transcriber's own word that they are.
    if (settled && state.words?.utteranceEnd) sure = SURE_MS.utteranceEnd;
  }
  const likelyAfterMs = likely === null ? null : likely + rhythm + open;
  const sureAfterMs = sure === null ? null : sure + rhythm + open + dead;
  const band: EndpointBand = sureAfterMs !== null && quietMs >= sureAfterMs ? 'sure' : likelyAfterMs !== null && quietMs >= likelyAfterMs ? 'likely' : 'wait';
  return { band, shape, quietMs, likelyAfterMs, sureAfterMs, rhythmMs: rhythm, openQuestionMs: open, stoppedDeadMs: dead };
}

const RANK: Record<EndpointBand, number> = { wait: 0, likely: 1, sure: 2 };

export function step(state: EndpointState, event: EndpointEvent): EndpointStep {
  switch (event.type) {
    case 'frame':
      return frame(state, event);
    case 'words': {
      const next = { ...state, words: event.words };
      // Words that have just come can carry a stretch already quiet over the line.
      return state.open && state.lastVoicedAtMs !== null ? rise(next, state.lastVoicedAtMs + state.gauge.trailingSilenceMs, []) : { state: next, effects: [] };
    }
    case 'question':
      return { state: { ...state, action: event.action }, effects: [] };
    case 'turn.ended':
      return state.open ? close(state, event.atMs, 'turn', []) : { state, effects: [] };
  }
}

function frame(state: EndpointState, event: Extract<EndpointEvent, { type: 'frame' }>): EndpointStep {
  const heard = feedGauge(state.gauge, event.rms, event.ms, state.voice.minVoicedRms);
  const endMs = event.atMs + event.ms;
  const effects: EndpointEffect[] = [];

  if (heard.voiced) {
    const runMs = state.runMs + event.ms;
    let next: EndpointState = { ...state, gauge: heard.gauge, runMs };
    if (!state.open) {
      // A click is not speech: a stretch opens on a run long enough to be a word.
      if (runMs < SPEECH_RUN_MS) return { state: next, effects };
      const epoch = state.epoch + 1;
      next = { ...next, epoch, open: true, startedAtMs: endMs - runMs, lastVoicedAtMs: endMs, voicedMs: runMs, peakRms: event.rms, tail: [event.rms], words: null, band: 'wait' };
      effects.push({ type: 'speech', epoch, atMs: endMs - runMs });
      return { state: next, effects };
    }
    // Speech again inside an open stretch: the quiet before it was a pause of theirs, and whatever was judged of it was early.
    // Measured to where this run of voice began, not to the frame that made it long enough to count.
    const quiet = state.lastVoicedAtMs === null ? 0 : endMs - runMs - state.lastVoicedAtMs;
    let pauses = state.pauses;
    if (quiet >= PAUSE_MIN_MS && runMs >= SPEECH_RUN_MS && runMs - event.ms < SPEECH_RUN_MS) {
      pauses = [...state.pauses.slice(state.pauses.length + 1 > PAUSES_KEPT ? 1 : 0), quiet];
      if (state.band !== 'wait') effects.push({ type: 'resumed', epoch: state.epoch, atMs: event.atMs, afterQuietMs: quiet, band: state.band });
    }
    // A sound too short to be a word, inside a stretch, does not carry its end forward.
    const counted = runMs >= SPEECH_RUN_MS;
    next = {
      ...next,
      pauses,
      lastVoicedAtMs: counted ? endMs : state.lastVoicedAtMs,
      voicedMs: state.voicedMs + event.ms,
      peakRms: Math.max(state.peakRms, event.rms),
      tail: [...state.tail.slice(state.tail.length + 1 > TAIL_FRAMES ? 1 : 0), event.rms],
      band: counted && pauses !== state.pauses ? 'wait' : state.band,
      voice: feedVoiceLevel(state.voice, event.rms),
    };
    return { state: next, effects };
  }

  const next: EndpointState = { ...state, gauge: heard.gauge, runMs: 0 };
  if (!state.open || state.lastVoicedAtMs === null) return { state: next, effects };
  const quietMs = endMs - state.lastVoicedAtMs;
  if (quietMs >= STRETCH_CLOSE_MS) return close(next, endMs, 'quiet', effects);
  return rise(next, endMs, effects);
}

/** Judges the open stretch at `atMs`, and says so if it has got to a band it had not reached. */
function rise(state: EndpointState, atMs: number, effects: EndpointEffect[]): EndpointStep {
  if (!state.open || state.lastVoicedAtMs === null) return { state, effects };
  const judged = judge(state, Math.max(0, atMs - state.lastVoicedAtMs));
  if (RANK[judged.band] <= RANK[state.band]) return { state, effects };
  effects.push({ type: 'endpoint', epoch: state.epoch, atMs, lastVoicedAtMs: state.lastVoicedAtMs, voicedMs: state.voicedMs, ...judged });
  return { state: { ...state, band: judged.band }, effects };
}

function close(state: EndpointState, atMs: number, by: 'turn' | 'quiet', effects: EndpointEffect[]): EndpointStep {
  effects.push({ type: 'closed', epoch: state.epoch, atMs, by, band: state.band });
  return { state: { ...state, open: false, runMs: 0, startedAtMs: null, lastVoicedAtMs: null, voicedMs: 0, peakRms: 0, tail: [], words: null, band: 'wait' }, effects };
}
