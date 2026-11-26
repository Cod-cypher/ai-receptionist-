/**
 * What a call journal says about WHERE in the caller's audio things were, and
 * how long the end of each turn took to reach the gateway.
 *
 * Three counts of the same audio are in a journal with provider metadata:
 *
 *  - the gateway's: every `twilio media` frame, in order, each with its level.
 *    This is the timeline everything else is checked against.
 *  - OpenAI's: `audioStartMs` / `audioEndMs` on `model onSpeechStopped`,
 *    counted from the first audio the session was sent.
 *  - Deepgram's: `startMs` / `endMs` and each word's on `stt` results,
 *    counted from the first audio it was sent.
 *
 * The two providers' counts are never set against each other here. Each is
 * set against the gateway's timeline on its own: where its stream begins in
 * that timeline (its origin) is found from the sound itself, by sliding the
 * provider's positions along the timeline until they sit on the loud frames,
 * and then every position is checked at that one origin. A provider whose
 * positions map by a constant origin sits on the sound throughout; one whose
 * count has slipped (audio dropped before a socket opened, a count in other
 * units) does not, and it shows as words in silence.
 *
 * WHAT THIS DOES NOT SAY. Where the origin is found from the sound, it is an
 * estimate good to the step it was searched in (`ORIGIN_STEP_MS`) and to the
 * frame length. And the time between the caller's last sound and the gateway
 * hearing that their turn has ended is measured here in two parts that can be
 * told apart (audio the detector let pass before it decided; the time from
 * that audio arriving here to the word of the decision arriving here), but
 * the second part is one figure: how much of it is OpenAI's own working and
 * how much the network, in either direction, no timestamp in a journal says.
 */

import type { JournalEntry } from '../../../realtime/journal/call-journal';

/** A frame at or above this level is sound. As `call-timing.ts`. */
export const POSITION_VOICED_RMS = 120;
/**
 * How far a provider's origin is looked for, and in what steps: from a second
 * before the start of the call to twelve seconds into it. A provider's count
 * begins where its stream began, and a session that was slow to come up has
 * lost audio from before that: on a real call (18120637) OpenAI's session was
 * ready six seconds in, three seconds of early audio were let go, and its
 * count began 3.4 s into the call.
 */
const ORIGIN_SEARCH_BACK_MS = 1_000;
const ORIGIN_SEARCH_MS = 12_000;
const ORIGIN_STEP_MS = 20;
/** A word is on sound when a frame within this of its middle is sound. */
const WORD_SLACK_MS = 60;
/** OpenAI's turn detector, as the session is configured: audio kept before speech, and the quiet that ends a turn. */
const PREFIX_PADDING_MS = 300;
const TURN_SILENCE_MS = 450;
/**
 * The level from which a frame is a voice, for the check of OpenAI's turns:
 * the gateway's own bar for a caller's voice (`MIN_VOICED_RMS`). A turn
 * detector ends a turn on quiet as IT hears quiet, which is not the absence
 * of every sound: at the lower bar the timings are measured at, a breath or
 * the line's own noise in the last half second of a turn reads as sound.
 */
const VOICE_RMS = 250;
/** How far past the audio received a position may be before it is out of range. */
const AHEAD_SLACK_MS = 100;

interface Frame {
  /** When it arrived, by the gateway's clock. */
  t: number;
  /** Where it begins in the caller audio, in ms from the first frame. */
  at: number;
  ms: number;
  loud: boolean;
}

export interface ProviderCheck {
  /** Events that carried a position, and those that did not. */
  placed: number;
  unplaced: number;
  /** Where the provider's count begins in the gateway's timeline, found from the sound; null when there was nothing to find it by. */
  originMs: number | null;
  /** Of what was checked at that origin (words, or milliseconds of turn), the share that lies on sound. 0 to 1; null with nothing to check. */
  onSound: number | null;
  /** The same share with the origin 200 ms earlier and later: how sharply the sound picks the origin out. */
  onSoundNearby: [number, number] | null;
  /** Positions that lie past the audio the gateway had received when they arrived. */
  outOfRange: number;
  /** Settled results for a stretch already settled with the same text. */
  duplicated: number;
  /** Running texts that arrived for a stretch already settled. */
  stale: number;
  /** Results across the edge of a turn with no word positions to divide them by. */
  ambiguous: number;
}

export interface TurnEnd {
  turn: number;
  itemId: string | null;
  /** By the gateway's clock, ms from the call's first frame; null where the journal does not have it. */
  lastSoundAt: number | null;
  speechStoppedAt: number | null;
  committedAt: number | null;
  /** The gateway asked the backend for the turn's state: the turn was handed on. */
  handedOnAt: number | null;
  sessionTranscriptAt: number | null;
  liveSettledAt: number | null;
  replyRequestedAt: number | null;
  firstReplyAudioAt: number | null;
  /**
   * With OpenAI's positions and its origin: how much audio after the last
   * sound lies inside the turn (the quiet the detector let pass before it
   * decided), and how long after that audio had arrived here the word of the
   * decision arrived. Null without positions.
   */
  quietInsideTurnMs: number | null;
  decisionToWordMs: number | null;
}

export interface PositionReport {
  callId: string;
  audioMs: number;
  openai: ProviderCheck;
  deepgram: ProviderCheck;
  turns: TurnEnd[];
}

const fields = (value: unknown): Record<string, unknown> => (value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {});
const num = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const isIn = (entry: JournalEntry, source: string, name: string) => entry.dir === 'in' && entry.source === source && entry.name === name;
const isOut = (entry: JournalEntry, source: string, name: string) => entry.dir === 'out' && entry.source === source && entry.name === name;

function framesOf(entries: readonly JournalEntry[], bar: number): Frame[] {
  const frames: Frame[] = [];
  let at = 0;
  for (const entry of entries) {
    if (!isIn(entry, 'twilio', 'media')) continue;
    const data = fields(entry.data);
    const ms = (num(data.bytes) ?? 0) / 8;
    frames.push({ t: entry.t, at, ms, loud: (num(data.rms) ?? 0) >= bar });
    at += ms;
  }
  return frames;
}

/** Whether the timeline is sound anywhere within `slack` of `at`. */
function soundNear(frames: readonly Frame[], at: number, slack: number): boolean {
  if (frames.length === 0) return false;
  const ms = frames[0]!.ms || 20;
  const from = Math.max(0, Math.floor((at - slack) / ms));
  const to = Math.min(frames.length - 1, Math.ceil((at + slack) / ms));
  for (let i = from; i <= to; i += 1) if (frames[i]!.loud) return true;
  return false;
}

/** The audio received by the time `t`, in ms. */
function receivedBy(frames: readonly Frame[], t: number): number {
  let low = 0;
  let high = frames.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (frames[mid]!.t <= t) low = mid + 1;
    else high = mid;
  }
  const last = frames[low - 1];
  return last ? last.at + last.ms : 0;
}

/** When the audio at position `at` had all arrived, by the gateway's clock; null past the end of it. */
function arrivedAt(frames: readonly Frame[], at: number): number | null {
  const frame = frames.find((candidate) => candidate.at + candidate.ms >= at);
  return frame ? frame.t : null;
}

/** The origin, of those searched, at which `score` is greatest; and the scores there and 200 ms either side. */
function bestOrigin(score: (origin: number) => number | null): { origin: number; at: number; nearby: [number, number] } | null {
  const scores: Array<{ origin: number; at: number }> = [];
  for (let origin = -ORIGIN_SEARCH_BACK_MS; origin <= ORIGIN_SEARCH_MS; origin += ORIGIN_STEP_MS) {
    const at = score(origin);
    if (at === null) return null;
    scores.push({ origin, at });
  }
  const top = Math.max(...scores.map((one) => one.at));
  // Long, unbroken speech fits a range of origins equally well: the middle of the widest such range, not its edge.
  let run: number[] = [];
  let widest: number[] = [];
  for (const one of scores) {
    if (one.at >= top - 1e-9) run.push(one.origin);
    else run = [];
    if (run.length > widest.length) widest = [...run];
  }
  if (widest.length === 0) return null;
  const best = { origin: widest[Math.floor(widest.length / 2)]!, at: top };
  return { ...best, nearby: [score(best.origin - 200) ?? 0, score(best.origin + 200) ?? 0] };
}

interface Word {
  startMs: number;
  endMs: number;
}
interface SttResult {
  entry: JournalEntry;
  final: boolean;
  text: string;
  startMs: number | null;
  endMs: number | null;
  words: Word[];
}

function sttResults(entries: readonly JournalEntry[]): SttResult[] {
  const results: SttResult[] = [];
  for (const entry of entries) {
    const final = isIn(entry, 'stt', 'onSettledSegment');
    if (!final && !isIn(entry, 'stt', 'onInterimTranscript')) continue;
    const data = fields(entry.data);
    const meta = fields(data.meta);
    const words = (Array.isArray(meta.words) ? meta.words : []).flatMap((word): Word[] => {
      const start = num(fields(word).startMs);
      const end = num(fields(word).endMs);
      return start !== null && end !== null ? [{ startMs: start, endMs: end }] : [];
    });
    results.push({ entry, final, text: String(data.text ?? ''), startMs: num(meta.startMs), endMs: num(meta.endMs), words });
  }
  return results;
}

interface ModelTurn {
  stopped: JournalEntry;
  itemId: string | null;
  startMs: number | null;
  endMs: number | null;
}

function modelTurns(entries: readonly JournalEntry[]): ModelTurn[] {
  return entries
    .filter((entry) => isIn(entry, 'model', 'onSpeechStopped'))
    .map((stopped) => {
      const meta = fields(fields(stopped.data).meta);
      return { stopped, itemId: typeof meta.itemId === 'string' ? meta.itemId : null, startMs: num(meta.audioStartMs), endMs: num(meta.audioEndMs) };
    });
}

/**
 * OpenAI's turns against the timeline. What a turn's positions claim is
 * narrow, and that is what is checked: the turn ends on the quiet that ended
 * it (the last `TURN_SILENCE_MS` of it holds no voice), and there is voice
 * before that quiet. A turn's span is not all speech (people pause), so how
 * much of it is sound says little; where its closing quiet falls says a lot,
 * since moved a few hundred milliseconds either way it falls on their last
 * word or leaves voice unaccounted for after it. `onSound` here is the share
 * of that closing quiet that is in fact quiet.
 */
function checkOpenAi(entries: readonly JournalEntry[], all: readonly Frame[], voice: readonly Frame[]): { check: ProviderCheck; origin: number | null } {
  const frames = voice;
  const turns = modelTurns(entries);
  const placed = turns.filter((turn) => turn.startMs !== null && turn.endMs !== null);
  const empty: ProviderCheck = { placed: placed.length, unplaced: turns.length - placed.length, originMs: null, onSound: null, onSoundNearby: null, outOfRange: 0, duplicated: 0, stale: 0, ambiguous: 0 };
  if (placed.length === 0 || frames.length === 0) return { check: empty, origin: null };
  const ms = frames[0]!.ms || 20;
  // The closing quiet of each turn, less a frame or two at its start where the last word dies away.
  const QUIET_MS = TURN_SILENCE_MS - 60;
  /** The share of the turns' closing quiet that is quiet at this origin. */
  const quiet = (origin: number): number => {
    let total = 0;
    let silent = 0;
    for (const turn of placed) {
      const to = turn.endMs! + origin;
      for (let at = to - QUIET_MS; at < to; at += ms) {
        total += 1;
        silent += soundNear(frames, at, 0) ? 0 : 1;
      }
    }
    return total === 0 ? 0 : silent / total;
  };
  /** The share of the turns that have voice in the 300 ms before their closing quiet: the quiet follows speech, and is not just any quiet. */
  const afterVoice = (origin: number): number =>
    placed.filter((turn) => {
      const edge = turn.endMs! + origin - TURN_SILENCE_MS;
      for (let at = edge - 300; at < edge + 60; at += ms) if (soundNear(frames, at, 0)) return true;
      return false;
    }).length / placed.length;
  // An origin is as good as both hold at it: quiet where the detector says the turn ended, straight after voice.
  const best = bestOrigin((origin) => quiet(origin) * afterVoice(origin));
  if (!best) return { check: empty, origin: null };
  const outOfRange = placed.filter((turn) => turn.endMs! + best.origin > receivedBy(all, turn.stopped.t) + AHEAD_SLACK_MS).length;
  return {
    check: {
      ...empty,
      originMs: best.origin,
      onSound: quiet(best.origin) * afterVoice(best.origin),
      onSoundNearby: [quiet(best.origin - 200) * afterVoice(best.origin - 200), quiet(best.origin + 200) * afterVoice(best.origin + 200)],
      outOfRange,
    },
    origin: best.origin,
  };
}

/** Deepgram's words against the timeline: each lies on sound. And its results against each other, and against OpenAI's turns in the gateway's count. */
function checkDeepgram(entries: readonly JournalEntry[], frames: readonly Frame[], turnEdges: readonly number[]): ProviderCheck {
  const results = sttResults(entries);
  const placed = results.filter((result) => result.startMs !== null && result.endMs !== null);
  const finals = placed.filter((result) => result.final);
  const words = finals.flatMap((result) => result.words);
  const check: ProviderCheck = { placed: placed.length, unplaced: results.length - placed.length, originMs: null, onSound: null, onSoundNearby: null, outOfRange: 0, duplicated: 0, stale: 0, ambiguous: 0 };
  // The same settled text for the same stretch twice; a running text for a stretch already settled.
  const settled: SttResult[] = [];
  for (const result of placed) {
    const covered = settled.find((before) => Math.abs(before.startMs! - result.startMs!) <= 50 && before.endMs! >= result.endMs! - 50);
    if (result.final) {
      if (covered && covered.text === result.text) check.duplicated += 1;
      else settled.push(result);
    } else if (covered) check.stale += 1;
  }
  if (words.length === 0 || frames.length === 0) return check;
  const share = (origin: number): number => words.filter((word) => soundNear(frames, (word.startMs + word.endMs) / 2 + origin, WORD_SLACK_MS)).length / words.length;
  const best = bestOrigin(share);
  if (!best) return check;
  check.originMs = best.origin;
  check.onSound = best.at;
  check.onSoundNearby = best.nearby;
  check.outOfRange = placed.filter((result) => result.endMs! + best.origin > receivedBy(frames, result.entry.t) + AHEAD_SLACK_MS).length;
  // A settled result with no words of its own to divide it by, lying across the end of a turn.
  check.ambiguous = finals.filter((result) => result.words.length === 0 && turnEdges.some((edge) => result.startMs! + best.origin < edge - 100 && result.endMs! + best.origin > edge + 100)).length;
  return check;
}

/** What the journal has of each caller turn's end, by the gateway's clock, and by OpenAI's positions where it gave them. */
function turnEnds(entries: readonly JournalEntry[], frames: readonly Frame[], origin: number | null): TurnEnd[] {
  const t0 = frames[0]?.t ?? entries[0]?.t ?? 0;
  const rel = (t: number | undefined | null): number | null => (t === undefined || t === null ? null : t - t0);
  const committed = entries.filter((entry) => isIn(entry, 'model', 'onCallerTurn'));
  const stops = modelTurns(entries);
  return committed.map((commit, index): TurnEnd => {
    const itemId = String(fields(commit.data).itemId ?? '') || null;
    const next = committed[index + 1];
    const until = next ? next.seq : Infinity;
    const after = (find: (entry: JournalEntry) => boolean) => entries.find((entry) => entry.seq > commit.seq && entry.seq < until && find(entry));
    const stop = stops.filter((turn) => turn.stopped.seq <= commit.seq).at(-1);
    // The last frame of sound the gateway had received when it was told the turn's speech had stopped, inside the turn where its span is known.
    const upTo = stop && origin !== null && stop.endMs !== null ? stop.endMs + origin : stop ? receivedBy(frames, stop.stopped.t) : 0;
    const from = stop && origin !== null && stop.startMs !== null ? stop.startMs + origin : 0;
    const lastLoud = [...frames].reverse().find((frame) => frame.loud && frame.at < upTo && frame.at >= from);
    const transcript = entries.find((entry) => entry.seq > commit.seq && isIn(entry, 'model', 'onCallerTranscript') && fields(entry.data).itemId === itemId);
    const settled = after((entry) => isIn(entry, 'stt', 'onSettledSegment')) ?? [...entries].reverse().find((entry) => entry.seq < commit.seq && stop !== undefined && entry.t >= (lastLoud?.t ?? commit.t) && isIn(entry, 'stt', 'onSettledSegment'));
    const request = after((entry) => isOut(entry, 'model', 'requestResponse'));
    const audio = request ? entries.find((entry) => entry.seq > request.seq && entry.seq < until && isIn(entry, 'model', 'onAudio')) : undefined;
    const handedOn = after((entry) => isOut(entry, 'call', 'callSession.applyIntakeOperation') && fields(fields(fields(entry.data).args).op).kind === 'state');
    const endAudioAt = stop && origin !== null && stop.endMs !== null ? arrivedAt(frames, stop.endMs + origin) : null;
    return {
      turn: index + 1,
      itemId,
      lastSoundAt: rel(lastLoud ? lastLoud.t + lastLoud.ms : null),
      speechStoppedAt: rel(stop?.stopped.t),
      committedAt: rel(commit.t),
      handedOnAt: rel(handedOn?.t),
      sessionTranscriptAt: rel(transcript?.t),
      liveSettledAt: rel(settled?.t),
      replyRequestedAt: rel(request?.t),
      firstReplyAudioAt: rel(audio?.t),
      quietInsideTurnMs: stop && origin !== null && stop.endMs !== null && lastLoud ? Math.round(stop.endMs + origin - (lastLoud.at + lastLoud.ms)) : null,
      decisionToWordMs: stop && endAudioAt !== null ? stop.stopped.t - endAudioAt : null,
    };
  });
}

export function checkPositions(entries: readonly JournalEntry[], callId: string, bar = POSITION_VOICED_RMS): PositionReport {
  const frames = framesOf(entries, bar);
  const openai = checkOpenAi(entries, frames, framesOf(entries, Math.max(bar, VOICE_RMS)));
  const edges = openai.origin === null ? [] : modelTurns(entries).flatMap((turn) => (turn.endMs === null ? [] : [turn.endMs + openai.origin!]));
  const last = frames.at(-1);
  return {
    callId,
    audioMs: last ? last.at + last.ms : 0,
    openai: openai.check,
    deepgram: checkDeepgram(entries, frames, edges),
    turns: turnEnds(entries, frames, openai.origin),
  };
}

const pct = (share: number | null): string => (share === null ? 'n/a' : `${(share * 100).toFixed(0)}%`);
const cell = (value: number | null, width = 7): string => (value === null ? '-' : String(Math.round(value))).padStart(width);
const median = (values: number[]): number | null => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
};

/**
 * What the figures support, and no more. `consistent`: nearly everything checked lies where one constant origin puts
 * it, and nothing is out of range. `roughly`: most of it does, and the fit falls away on both sides of that origin,
 * so there is one origin, known less exactly. Otherwise the positions do not map by one origin on this call.
 */
export function positionVerdict(check: ProviderCheck): 'consistent' | 'roughly' | 'not' | 'unchecked' {
  if (check.onSound === null || check.onSoundNearby === null) return 'unchecked';
  if (check.outOfRange > 0) return 'not';
  if (check.onSound >= 0.85) return 'consistent';
  const peaked = check.onSoundNearby.every((nearby) => nearby <= check.onSound! - 0.1);
  return check.onSound >= 0.7 && peaked ? 'roughly' : 'not';
}

const VERDICT_SAYS = {
  consistent: 'CONSISTENT with one constant origin',
  roughly: 'ROUGHLY consistent with one constant origin: the fit is peaked there, and not clean; the origin is known to about 100 ms',
  not: 'NOT consistent with one constant origin: do not map its positions',
  unchecked: 'not checked',
} as const;

function describeProvider(name: string, unit: string, check: ProviderCheck): string {
  if (check.placed === 0) return `  ${name}: no positions in this journal (${check.unplaced} event(s) without one): nothing to check, and its words are put to turns by arrival.`;
  const verdict = positionVerdict(check);
  return [
    `  ${name}: ${check.placed} event(s) with positions, ${check.unplaced} without.`,
    `    origin found from the sound: ${check.originMs} ms into the call's audio (searched in ${ORIGIN_STEP_MS} ms steps)`,
    `    ${unit}, at that origin: ${pct(check.onSound)}   (fit 200 ms earlier ${pct(check.onSoundNearby?.[0] ?? null)}, 200 ms later ${pct(check.onSoundNearby?.[1] ?? null)})`,
    `    out of range ${check.outOfRange}, duplicated ${check.duplicated}, stale running texts ${check.stale}, ambiguous across a turn's edge ${check.ambiguous}`,
    `    → ${VERDICT_SAYS[verdict]}`,
  ].join('\n');
}

export function describePositions(report: PositionReport): string {
  const lines = [
    `Call ${report.callId}: ${(report.audioMs / 1000).toFixed(1)} s of caller audio`,
    'Audio positions, each provider against the gateway\'s own timeline (never against the other):',
    describeProvider('OpenAI turns', `turns that end in quiet straight after voice (voice from ${VOICE_RMS} RMS)`, report.openai),
    describeProvider('Deepgram words', 'words that lie on sound', report.deepgram),
    '',
    'Turn ends (ms from the first frame, gateway clock). MEASURED: every column but the last two.',
    '  turn  last-sound  stopped  commit  handed-on  transcript  live-settled  request  first-audio | quiet-in-turn  decision→word',
    ...report.turns.map(
      (turn) =>
        `  ${String(turn.turn).padStart(4)} ${cell(turn.lastSoundAt, 11)} ${cell(turn.speechStoppedAt, 8)} ${cell(turn.committedAt)} ${cell(turn.handedOnAt, 10)} ${cell(turn.sessionTranscriptAt, 11)} ${cell(turn.liveSettledAt, 13)} ${cell(turn.replyRequestedAt, 8)} ${cell(turn.firstReplyAudioAt, 12)} | ${cell(turn.quietInsideTurnMs, 13)} ${cell(turn.decisionToWordMs, 14)}`,
    ),
  ];
  const told = report.turns.flatMap((turn) => (turn.lastSoundAt !== null && turn.speechStoppedAt !== null ? [turn.speechStoppedAt - turn.lastSoundAt] : []));
  const quiet = report.turns.flatMap((turn) => (turn.quietInsideTurnMs !== null ? [turn.quietInsideTurnMs] : []));
  const word = report.turns.flatMap((turn) => (turn.decisionToWordMs !== null ? [turn.decisionToWordMs] : []));
  lines.push(
    '',
    `  Measured: the gateway was told a turn's speech had stopped a median ${cell(median(told), 0).trim()} ms after the last sound it had received (${told.length} turn(s)).`,
    quiet.length > 0
      ? `  From OpenAI's positions, at the origin found above: a median ${cell(median(quiet), 0).trim()} ms of that is quiet the detector kept inside the turn before deciding, and a median ${cell(median(word), 0).trim()} ms is from that audio arriving here to the word of the decision arriving here.`
      : '  No provider positions: the two parts of that time cannot be told apart in this journal.',
    '  Not known from any journal: how the second part divides between OpenAI\'s own working and the network, in either direction.',
  );
  return lines.join('\n');
}
