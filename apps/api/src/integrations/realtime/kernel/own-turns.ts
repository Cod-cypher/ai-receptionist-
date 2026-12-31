/**
 * The caller's turns, opened and ended by the gateway itself
 * (AI_REALTIME_ENDPOINT=own): one machine of the call kernel. Pure, like the
 * others: `stepOwnTurns(state, event)` gives the next state and what the
 * shell must do. No clock of its own: every time is a position in the
 * caller's audio, in milliseconds, so a journal of its inputs plays back the
 * same.
 *
 * WHAT IT HEARS
 *
 *   window   Silero's verdict on 32 ms of the caller's audio, with what the
 *            shell knows of the same stretch: whether the receptionist was
 *            playing, whether the gauge heard voice in it, how loud it was,
 *            and the question on the table.
 *   words    the live transcriber placed a result in the audio.
 *   answer   Smart Turn's answer to an ask.
 *
 * SPEECH. A window is speech when Silero says so (0.5), and, while the
 * receptionist's audio is playing, the gauge heard voice in it too: the
 * receptionist's own voice coming back is not the caller. A segment is speech
 * up to 128 ms of quiet (below 0.35). `speech.started` goes to the floor
 * once a stretch holds 96 ms of speech; `speech.stopped` after 300 ms of
 * quiet, or as the turn ends.
 *
 * THE GATE. A turn is only a candidate until it is opened, and nothing of it
 * goes to the model before then. It opens on EITHER
 *   - a word the live transcriber places in it (a running text counts), even
 *     where Silero heard no speech; OR
 *   - strong voice: a segment whose Silero mean is at least 0.6, whose
 *     loudest window is within 6 dB of this caller's speech level (a floor of
 *     -35 dBFS until that is known), and which is 250 ms long, or 150 ms when
 *     Silero's mean is 0.9 or more.
 * The caller's level is learned from the speech windows of segments the
 * words opened: words are what say it was the caller.
 *
 * THE END. At 128 ms of quiet after a segment Smart Turn is asked about the
 * turn so far. It ends when Smart Turn says complete and the caller is still
 * quiet 250 ms after their last speech; otherwise at the ceiling for the
 * question, counted from Silero's last speech. An answer later than 400 ms
 * after the ask is not waited for: the ceiling stands. Never before the turn
 * has opened: a turn that opens late (its word came late) ends as it opens.
 *
 * NEVER WHILE THE LINE IS LOUD. Smart Turn's complete ends a turn only once
 * the gauge too has heard no voice for 250 ms (LOUD_QUIET_MS): Silero can
 * call a stretch quiet that the line is still loud in. A ceiling waits for the
 * same, up to LOUD_DEFER_MAX_MS past it, so a line with a steady sound on it
 * still has its turns ended.
 *
 * SHORT COMPLETE LINES. Settled words that are a line check, a yes, a no or a
 * backchannel ("Hello", "Yes.", "No, no.", "Okay") end the turn 500 ms after
 * the last speech (SHORT_LINE_END_MS), whatever Smart Turn says of them: it
 * took "Hello" for unfinished on a real call (151e1a32), and the caller
 * waited for the 1 s ceiling.
 *
 * THE EXTRA WAIT (CASCADE_TURN_HOLD_MS, `holdMs`: 650 ms on a call unless set
 * otherwise; none where the shell passes none). Smart Turn's
 * complete then ends the turn only once the caller has been quiet that long
 * since their last speech. Speech in the wait cancels the end like any other,
 * and Smart Turn is asked again after the next quiet. The ceiling, and a short
 * complete line's 500 ms, still end the turn when they come first. On 8
 * recorded calls Smart Turn alone ended the turn in 15 of 47 pauses the caller
 * went on from; counted afterwards with 650 ms of quiet required, in 1.
 *
 * ENDED BY ITS WORDS (sound isolation, `wordlessEndMs`; off where the shell
 * passes none). Silero hears speech in a television, a second voice, a long
 * cough, and while it does, no end above can come: on a real call (babb4c39)
 * a sound with no words in it, begun as the caller finished, kept their turn
 * open for 8 s. With this set, a turn that has words ends once the
 * transcriber has listened, past the turn's last word, to the question's
 * ceiling and `wordlessEndMs` more of sound and placed no word in any of it
 * (`heardToMs`: how far it has got; late words are not missing words, so
 * where that cannot be told nothing is ended this way). It ends as of that
 * last word; the sound still going is the next candidate turn, and opens only
 * as any other.
 *
 * Stalls of the live transcriber are not this machine's: the shell judges
 * them from the transcriber's own account of how far it has got.
 */

/** The four Silero windows of quiet at which Smart Turn is asked (variant g). */
export const ASK_AFTER_QUIET_MS = 128;
/** Speech a turn must hold before its quiet is worth asking about: three windows, not a click. */
export const SPEECH_BEFORE_ASKING_MS = 96;
/** Smart Turn's complete ends the turn no sooner than this after the last speech. */
export const SMART_TURN_END_QUIET_MS = 250;
/** Smart Turn not answered this long after the ask: the ceiling ends the turn. */
export const SMART_TURN_WAIT_MS = 400;
/** Quiet that ends a stretch of speech for the floor. */
export const SPEECH_STOPPED_QUIET_MS = 300;
/** Speech that starts a stretch for the floor. */
export const SPEECH_STARTED_MS = 96;
/** A word this much later than the sound it is placed in has come from a stalled transcriber, and opens nothing. */
export const WORD_LATE_MS = 2_000;
/** The gauge's quiet a turn's end waits for. */
export const LOUD_QUIET_MS = 250;
/** How far past its planned end a turn waits for the line to go quiet. */
export const LOUD_DEFER_MAX_MS = 2_000;
/** Where settled words are a short complete line, the turn ends this long after the last speech. */
export const SHORT_LINE_END_MS = 500;
/** A short complete line is the turn's last words when no speech came more than this after them. */
const SHORT_LINE_SLACK_MS = 300;

export const SILERO_WINDOW_MS = 32;
const SPEECH = 0.5;
const QUIET = 0.35;

/** What makes a segment strong voice (Part B, item 2). */
export const STRONG = { meanAtLeast: 0.6, withinDb: 6, floorDb: -35, lengthMs: 250, shortLengthMs: 150, shortMeanAtLeast: 0.9 } as const;
/** Speech windows of word-opened segments before the caller's level is known: about half a second. */
const LEVEL_WINDOWS = 16;
const LEVEL_KEPT = 400;

/** Ceilings counted from the last speech, by the question being answered (Part B, item 3). */
export const CEILING_MS = { yesNo: 800, long: 1_500, default: 1_000 } as const;
export function ceilingFor(action: string | null): number {
  if (action === 'CONFIRM_CALLBACK_NUMBER' || action === 'AWAIT_CONFIRMATION') return CEILING_MS.yesNo;
  if (action === 'ASK_LOCATION' || action === 'ASK_LOCATION_DETAIL' || action === 'ASK_CALLBACK_NUMBER') return CEILING_MS.long;
  return CEILING_MS.default;
}

export type OpenedBy = 'words' | 'strong voice';
export type EndedBy = 'smart turn' | 'ceiling' | 'short line' | 'words';

export type OwnTurnsEvent =
  | {
      type: 'window';
      /** Where the window ends in the caller's audio. */
      endMs: number;
      probability: number;
      /** Receptionist audio was playing over it. */
      playing: boolean;
      /** The gauge heard voice in a frame of it. */
      gaugeVoiced: boolean;
      /** Its loudest frame, dBFS. */
      peakDb: number;
      /** The question on the table. */
      action: string | null;
      /** How far into the caller's audio the live transcriber has reported, words or none (sound isolation); absent where that is not known. */
      heardToMs?: number;
    }
  /** `short`: they are settled, and a line check, a yes, a no or a backchannel. */
  | { type: 'words'; fromMs: number; toMs: number; atMs: number; short?: boolean }
  | { type: 'answer'; id: number; probability: number; complete: boolean; atMs: number };

export type OwnTurnsEffect =
  | { type: 'speech.started'; atMs: number }
  | { type: 'speech.stopped'; atMs: number; durationMs: number }
  /** The candidate turn is open: its audio, from `fromMs`, is the model's. */
  | { type: 'open'; atMs: number; fromMs: number; by: OpenedBy }
  /** Ask Smart Turn about the caller's audio from `fromMs` to `atMs`. */
  | { type: 'ask'; id: number; fromMs: number; atMs: number }
  | { type: 'end'; atMs: number; fromMs: number; lastSpeechMs: number; openedBy: OpenedBy; endedBy: EndedBy; probability: number | null; ceilingMs: number };

interface Segment {
  startMs: number;
  /** Probabilities and peaks of its windows, from its start. */
  probabilities: number[];
  peaks: number[];
  /** Its windows' peaks were taken into the caller's level. */
  levelled: boolean;
}

interface EndPlan {
  endMs: number;
  lastSpeechMs: number;
  endedBy: EndedBy;
  probability: number | null;
  ceilingMs: number;
}

export interface OwnTurnsState {
  /** Where the turn now gathering began to be listened to: the end of the turn before. */
  readonly bufferFromMs: number;
  readonly speechMs: number;
  readonly lastSpeechMs: number | null;
  readonly quietMs: number;
  readonly armed: boolean;
  readonly segment: Segment | null;
  /** The last segment asked about, for words that land in it after its ask. */
  readonly lastSegment: (Segment & { lastSpeechMs: number }) | null;
  readonly open: { atMs: number; fromMs: number; by: OpenedBy } | null;
  readonly pending: EndPlan | null;
  /** The end the last ask set, while the turn was not open. */
  readonly unopened: EndPlan | null;
  /** A turn of words alone: where its last word ends. */
  readonly wordsToMs: number | null;
  readonly asked: { id: number; atMs: number; lastSpeechMs: number; answered: boolean } | null;
  readonly asks: number;
  /** Words placed and not yet in a segment asked about, by where they lie. */
  readonly words: ReadonlyArray<{ fromMs: number; toMs: number; atMs: number }>;
  /** Peaks of speech windows in segments the words opened. */
  readonly levels: readonly number[];
  readonly action: string | null;
  // For the floor.
  readonly speaking: boolean;
  readonly stretchFromMs: number | null;
  readonly stretchSpeechMs: number;
  /** The end of the last window the gauge heard voice in. */
  readonly lastLoudMs: number | null;
  /** Where settled words of a short complete line end, in the turn gathering. */
  readonly shortToMs: number | null;
  /** Where the last word placed in the turn gathering ends; null while it has none. */
  readonly lastWordMs: number | null;
}

export function initialOwnTurns(): OwnTurnsState {
  return {
    bufferFromMs: 0,
    speechMs: 0,
    lastSpeechMs: null,
    quietMs: 0,
    armed: false,
    segment: null,
    lastSegment: null,
    open: null,
    pending: null,
    unopened: null,
    wordsToMs: null,
    asked: null,
    asks: 0,
    words: [],
    levels: [],
    action: null,
    speaking: false,
    stretchFromMs: null,
    stretchSpeechMs: 0,
    lastLoudMs: null,
    shortToMs: null,
    lastWordMs: null,
  };
}

type Draft = { -readonly [K in keyof OwnTurnsState]: OwnTurnsState[K] };

/** The caller's speech level, once enough of it has been heard; null before. */
export function callerLevel(state: Pick<OwnTurnsState, 'levels'>): number | null {
  if (state.levels.length < LEVEL_WINDOWS) return null;
  const sorted = [...state.levels].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

/** Whether a segment of these windows is strong voice, at this caller's level. */
export function isStrongVoice(probabilities: readonly number[], peaks: readonly number[], levelDb: number | null): boolean {
  if (probabilities.length === 0) return false;
  const mean = probabilities.reduce((sum, p) => sum + p, 0) / probabilities.length;
  const lengthMs = probabilities.length * SILERO_WINDOW_MS;
  const longEnough = lengthMs >= STRONG.lengthMs || (lengthMs >= STRONG.shortLengthMs && mean >= STRONG.shortMeanAtLeast);
  const floor = levelDb === null ? STRONG.floorDb : levelDb - STRONG.withinDb;
  return mean >= STRONG.meanAtLeast && longEnough && Math.max(...peaks) >= floor;
}

const PLACE_SLACK_MS = 120;
const midOf = (word: { fromMs: number; toMs: number }) => (word.fromMs + word.toMs) / 2;

/** What the shell sets for the call. `holdMs`: the quiet since the last speech that Smart Turn's complete waits for. */
export interface OwnTurnsOptions {
  holdMs?: number;
  /** Sound after the turn's last word ends the turn once the transcriber has listened to the ceiling and this much more of it and placed no word. Absent or null: it keeps the turn open. */
  wordlessEndMs?: number | null;
}

export function stepOwnTurns(state: OwnTurnsState, event: OwnTurnsEvent, options: OwnTurnsOptions = {}): { state: OwnTurnsState; effects: OwnTurnsEffect[] } {
  const draft: Draft = { ...state };
  const effects: OwnTurnsEffect[] = [];
  if (event.type === 'window') window(draft, effects, event, options.wordlessEndMs ?? null);
  else if (event.type === 'words') words(draft, effects, event);
  else answer(draft, effects, event, Math.max(0, options.holdMs ?? 0));
  return { state: draft, effects };
}

function window(draft: Draft, effects: OwnTurnsEffect[], event: Extract<OwnTurnsEvent, { type: 'window' }>, wordlessEndMs: number | null): void {
  draft.action = event.action;
  const at = event.endMs;
  const from = at - SILERO_WINDOW_MS;
  const speech = event.probability >= SPEECH && (!event.playing || event.gaugeVoiced);
  const quiet = !speech && (event.probability < QUIET || event.probability >= SPEECH);

  // The line loud with the caller. While the receptionist plays, the gauge also hears its own voice coming back: that
  // counts only where Silero does not call the window quiet.
  if (event.gaugeVoiced && (!event.playing || event.probability >= QUIET)) draft.lastLoudMs = at;

  if (speech) {
    draft.pending = null;
    draft.unopened = null;
    draft.wordsToMs = null;
    if (draft.lastSpeechMs === null || draft.quietMs >= ASK_AFTER_QUIET_MS || draft.segment === null) {
      draft.segment = { startMs: from, probabilities: [], peaks: [], levelled: false };
    }
    draft.speechMs += SILERO_WINDOW_MS;
    draft.lastSpeechMs = at;
    draft.quietMs = 0;
    draft.armed = true;
    // For the floor: a stretch of speech, once it holds enough.
    if (draft.stretchFromMs === null) draft.stretchFromMs = from;
    draft.stretchSpeechMs += SILERO_WINDOW_MS;
    if (!draft.speaking && draft.stretchSpeechMs >= SPEECH_STARTED_MS) {
      draft.speaking = true;
      effects.push({ type: 'speech.started', atMs: draft.stretchFromMs });
    }
  } else if (quiet && draft.lastSpeechMs !== null) {
    draft.quietMs += SILERO_WINDOW_MS;
  }
  // The windows of the segment under way, up to its last speech (those after it are trimmed at the ask).
  if (draft.segment && draft.lastSpeechMs !== null && draft.armed) {
    draft.segment = { ...draft.segment, probabilities: [...draft.segment.probabilities, event.probability], peaks: [...draft.segment.peaks, event.peakDb] };
  }
  if (!speech && draft.stretchFromMs !== null && draft.quietMs >= SPEECH_STOPPED_QUIET_MS) {
    if (draft.speaking) effects.push({ type: 'speech.stopped', atMs: at, durationMs: (draft.lastSpeechMs ?? at) - draft.stretchFromMs });
    draft.speaking = false;
    draft.stretchFromMs = null;
    draft.stretchSpeechMs = 0;
  }

  if (quiet && draft.armed && draft.lastSpeechMs !== null && draft.quietMs >= ASK_AFTER_QUIET_MS && draft.speechMs >= SPEECH_BEFORE_ASKING_MS) {
    draft.armed = false;
    segmentOver(draft, effects, at);
  }
  settle(draft, effects, at);
  if (wordlessEndMs !== null && event.heardToMs !== undefined) endByWords(draft, effects, at, wordlessEndMs, event.heardToMs);
}

/**
 * The turn has words, speech has gone on since the last of them, and the
 * transcriber has listened to the ceiling and `wordlessEndMs` more of it and
 * placed no word there: that sound is not the caller going on. The turn ends
 * as of its last word.
 */
function endByWords(draft: Draft, effects: OwnTurnsEffect[], at: number, wordlessEndMs: number, heardToMs: number): void {
  const open = draft.open;
  const lastWordMs = draft.lastWordMs;
  if (!open || lastWordMs === null || draft.lastSpeechMs === null) return;
  // Only where speech since the words is what holds the turn open: quiet after them is the ordinary end's.
  if (draft.lastSpeechMs <= lastWordMs + PLACE_SLACK_MS) return;
  const ceilingMs = ceilingFor(draft.action);
  if (Math.min(heardToMs, at) - lastWordMs < ceilingMs + wordlessEndMs) return;
  draft.pending = { endMs: at, lastSpeechMs: Math.max(lastWordMs, open.fromMs), endedBy: 'words', probability: null, ceilingMs };
  endTurn(draft, effects, at, draft.pending, open);
}

/** A segment has had its 128 ms of quiet: the gate is tried on it, Smart Turn is asked, and the ceiling is set. */
function segmentOver(draft: Draft, effects: OwnTurnsEffect[], at: number): void {
  const lastSpeechMs = draft.lastSpeechMs!;
  const segment = draft.segment!;
  const count = Math.max(1, Math.round((lastSpeechMs - segment.startMs) / SILERO_WINDOW_MS));
  const asked = { ...segment, probabilities: segment.probabilities.slice(0, count), peaks: segment.peaks.slice(0, count), lastSpeechMs };
  draft.lastSegment = asked;
  // Words already here, placed in it: it is the caller's. Its speech says how loud they are.
  const placed = draft.words.filter((word) => midOf(word) >= asked.startMs - PLACE_SLACK_MS && midOf(word) <= lastSpeechMs + PLACE_SLACK_MS);
  if (placed.length > 0) levelFrom(draft, asked);
  const strong = isStrongVoice(asked.probabilities, asked.peaks, callerLevel(draft));
  const byWords = placed.length > 0 ? Math.min(...placed.map((word) => word.atMs)) : null;
  if (draft.open === null && (byWords !== null || strong)) openTurn(draft, effects, byWords !== null ? Math.min(byWords, at) : at, Math.min(asked.startMs, ...placed.map((word) => word.fromMs)), byWords !== null ? 'words' : 'strong voice');
  draft.words = draft.words.filter((word) => midOf(word) > lastSpeechMs + PLACE_SLACK_MS);

  draft.asks += 1;
  draft.asked = { id: draft.asks, atMs: at, lastSpeechMs, answered: false };
  effects.push({ type: 'ask', id: draft.asks, fromMs: draft.bufferFromMs, atMs: at });
  const ceilingMs = ceilingFor(draft.action);
  const plan: EndPlan = shortened(draft, { endMs: lastSpeechMs + ceilingMs, lastSpeechMs, endedBy: 'ceiling', probability: null, ceilingMs }, at);
  if (draft.open) {
    draft.pending = { ...plan, endMs: Math.max(plan.endMs, draft.open.atMs) };
    draft.unopened = null;
  } else {
    draft.pending = null;
    draft.unopened = plan;
  }
}

/** A plan that settled words of a short complete line, with no speech after them, bring forward to SHORT_LINE_END_MS. */
function shortened(draft: Draft, plan: EndPlan, at: number): EndPlan {
  if (draft.shortToMs === null || plan.lastSpeechMs > draft.shortToMs + SHORT_LINE_SLACK_MS) return plan;
  const endMs = Math.max(plan.lastSpeechMs + SHORT_LINE_END_MS, at);
  return endMs < plan.endMs ? { ...plan, endMs, endedBy: 'short line' } : plan;
}

function levelFrom(draft: Draft, segment: Segment): void {
  if (segment.levelled) return;
  segment.levelled = true;
  const speech = segment.peaks.filter((_, i) => (segment.probabilities[i] ?? 0) >= SPEECH);
  draft.levels = [...draft.levels, ...speech].slice(-LEVEL_KEPT);
}

function openTurn(draft: Draft, effects: OwnTurnsEffect[], atMs: number, fromMs: number, by: OpenedBy): void {
  draft.open = { atMs, fromMs: Math.max(draft.bufferFromMs, fromMs), by };
  effects.push({ type: 'open', atMs, fromMs: draft.open.fromMs, by });
}

function words(draft: Draft, effects: OwnTurnsEffect[], event: Extract<OwnTurnsEvent, { type: 'words' }>): void {
  // Of a turn already ended, or so late the transcriber has stalled: it opens nothing.
  if (midOf(event) < draft.bufferFromMs) return;
  if (event.atMs - event.toMs > WORD_LATE_MS) return;
  if (event.short) draft.shortToMs = Math.max(draft.shortToMs ?? 0, event.toMs);
  draft.lastWordMs = Math.max(draft.lastWordMs ?? 0, event.toMs);
  // A word in the segment last asked about: it was the caller, and their level is learned from it.
  const last = draft.lastSegment;
  if (last && midOf(event) >= last.startMs - PLACE_SLACK_MS && midOf(event) <= last.lastSpeechMs + PLACE_SLACK_MS) levelFrom(draft, last);
  if (draft.open === null) {
    // No Silero speech in the turn since the last end: a turn of words alone.
    const inLast = last !== null && last.lastSpeechMs > draft.bufferFromMs && midOf(event) <= last.lastSpeechMs + PLACE_SLACK_MS;
    openTurn(draft, effects, event.atMs, inLast ? Math.min(last.startMs, event.fromMs) : (draft.segment?.startMs ?? event.fromMs), 'words');
    if (draft.lastSpeechMs === null) {
      draft.wordsToMs = Math.max(draft.wordsToMs ?? 0, event.toMs);
      const ceilingMs = ceilingFor(draft.action);
      draft.pending = { endMs: Math.max(draft.wordsToMs + ceilingMs, event.atMs), lastSpeechMs: draft.wordsToMs, endedBy: 'ceiling', probability: null, ceilingMs };
    } else if (draft.unopened) {
      draft.pending = { ...draft.unopened, endMs: Math.max(draft.unopened.endMs, event.atMs) };
      draft.unopened = null;
    }
  } else if (draft.lastSpeechMs === null && draft.pending) {
    // More words of a turn of words alone.
    draft.wordsToMs = Math.max(draft.wordsToMs ?? 0, event.toMs);
    draft.pending = { ...draft.pending, endMs: Math.max(draft.wordsToMs + draft.pending.ceilingMs, event.atMs), lastSpeechMs: draft.wordsToMs };
  }
  if (draft.lastSpeechMs !== null || draft.segment !== null) draft.words = [...draft.words, { fromMs: event.fromMs, toMs: event.toMs, atMs: event.atMs }].slice(-40);
  if (event.short && draft.pending) draft.pending = shortened(draft, draft.pending, event.atMs);
  else if (event.short && draft.unopened) draft.unopened = shortened(draft, draft.unopened, event.atMs);
  settle(draft, effects, event.atMs);
}

function answer(draft: Draft, effects: OwnTurnsEffect[], event: Extract<OwnTurnsEvent, { type: 'answer' }>, holdMs: number): void {
  const asked = draft.asked;
  if (!asked || asked.id !== event.id || asked.answered) return;
  draft.asked = { ...asked, answered: true };
  const plan = draft.pending ?? draft.unopened;
  // They spoke again since the ask, or the turn has ended: the answer is about a turn that went on.
  if (!plan || plan.lastSpeechMs !== asked.lastSpeechMs) return;
  const withAnswer = { ...plan, probability: event.probability };
  if (event.complete && event.atMs - asked.atMs <= SMART_TURN_WAIT_MS) {
    // Quiet by Silero and by the gauge both, and for the extra wait where one is set.
    const endMs = Math.max(event.atMs, asked.lastSpeechMs + SMART_TURN_END_QUIET_MS, asked.lastSpeechMs + holdMs, (draft.lastLoudMs ?? -Infinity) + LOUD_QUIET_MS);
    if (endMs < plan.endMs) {
      withAnswer.endMs = draft.open ? Math.max(endMs, draft.open.atMs) : endMs;
      withAnswer.endedBy = 'smart turn';
    }
  }
  if (draft.pending) draft.pending = withAnswer;
  else draft.unopened = withAnswer;
  settle(draft, effects, event.atMs);
}

/** The end planned is due, with the caller quiet since their last speech: the turn ends. */
function settle(draft: Draft, effects: OwnTurnsEffect[], at: number): void {
  const plan = draft.pending;
  const open = draft.open;
  if (!plan || !open || plan.endMs > at) return;
  // Not while the line is loud: the gauge has heard voice in the last 250 ms. Waited for so long, and no longer.
  if (draft.lastLoudMs !== null && at - draft.lastLoudMs < LOUD_QUIET_MS && at - plan.endMs < LOUD_DEFER_MAX_MS) return;
  endTurn(draft, effects, at, plan, open);
}

function endTurn(draft: Draft, effects: OwnTurnsEffect[], at: number, plan: EndPlan, open: NonNullable<OwnTurnsState['open']>): void {
  if (draft.speaking) effects.push({ type: 'speech.stopped', atMs: at, durationMs: (draft.lastSpeechMs ?? at) - (draft.stretchFromMs ?? at) });
  effects.push({
    type: 'end',
    atMs: at,
    fromMs: open.fromMs,
    lastSpeechMs: plan.lastSpeechMs,
    openedBy: open.by,
    endedBy: plan.endedBy,
    probability: plan.probability,
    ceilingMs: plan.ceilingMs,
  });
  draft.bufferFromMs = at;
  draft.speechMs = 0;
  draft.lastSpeechMs = null;
  draft.quietMs = 0;
  draft.armed = false;
  draft.segment = null;
  draft.open = null;
  draft.pending = null;
  draft.unopened = null;
  draft.wordsToMs = null;
  draft.asked = null;
  draft.words = draft.words.filter((word) => midOf(word) >= at);
  draft.speaking = false;
  draft.stretchFromMs = null;
  draft.stretchSpeechMs = 0;
  draft.shortToMs = null;
  draft.lastWordMs = null;
}

/** The candidate turn is open: its audio is the model's. */
export const isOpen = (state: OwnTurnsState): boolean => state.open !== null;
