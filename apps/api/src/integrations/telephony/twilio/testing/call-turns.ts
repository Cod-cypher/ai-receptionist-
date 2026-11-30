/**
 * When each way of ending a caller's turn would have ended it, on recorded
 * calls: from the journal and the caller's audio kept beside it, on this
 * machine, nothing sent anywhere.
 *
 *   a  OpenAI's server VAD: when its end of the turn reached the gateway.
 *   b  kernel/endpoint.ts as it is (call-endpoint.ts replays it): the
 *      first time it is `sure`.
 *   c  Silero VAD and Smart Turn (realtime/turn-models.ts): the first time
 *      Smart Turn, asked at a quiet of about 200 ms after speech, says the
 *      turn is complete, plus the time it took to say so. An answer that
 *      comes after Silero has heard speech again is about a turn that went
 *      on, and is not taken: Smart Turn is asked again at the next quiet.
 *   d  b and c together: b's `sure`, or c's complete while the detector's
 *      words for the stretch are `other` or `none`, whichever comes first.
 *
 * Every time is a position in the caller's audio, counted from their last
 * voiced frame in the turn (endpoint.ts's gauge: a run of voice of at
 * least 120 ms, not a click). A turn is OpenAI's: from where its own
 * detector heard the speech begin (`audioStartMs`, placed in the caller's
 * audio by call-positions.ts, plus the 300 ms of `prefix_padding_ms` it
 * includes) to where its end of the turn reached the gateway. Only turns
 * with speech in them count, and a Smart Turn ask belongs to a turn only
 * when the speech it followed is the turn's own.
 *
 * An end a way would have made after OpenAI's turn before and before this
 * one began is on sound OpenAI never took for speech (the receptionist's
 * own voice coming back, a noise, words over the reply): it is counted
 * apart, as an end of a turn that OpenAI never had.
 *
 * A FALSE END: the caller voiced more of the turn after the moment a way
 * would have ended it, before OpenAI ended it. A way that never ended a
 * turn itself is left to OpenAI's end there, as it would be on a call.
 */

import { classifyCallerWords } from '../../../realtime/caller-words';
import type { JournalEntry } from '../../../realtime/journal/call-journal';
import { receptionistTimeline } from '../../../realtime/journal/receptionist-audio';
import { shapeOf, SPEECH_RUN_MS, type WordsShape } from '../../../realtime/kernel/endpoint';
import { SPEECH_PROBABILITY, TurnListener, type SmartTurnRunner, type TurnModelsOfTurn } from '../../../realtime/turn-models';
import type { SileroStream } from '../../../audio/silero-vad';
import { callEndpoints } from './call-endpoint';
import { checkPositions } from './call-positions';

export type Way = 'a' | 'b' | 'c' | 'd';
export const WAYS: Record<Way, string> = {
  a: "OpenAI's server VAD",
  b: 'endpoint.ts as it is (sure)',
  c: 'Silero quiet + Smart Turn',
  d: 'b, or c on other/none words',
};

export interface TurnEnds {
  call: string;
  turn: number;
  /** OpenAI's transcript of the turn. */
  transcript: string | null;
  action: string | null;
  /** In the caller's audio, ms: where OpenAI put the start of the turn's speech (or, unplaced, where its turn before ended). */
  startMs: number;
  /** Whether OpenAI's start of the turn could be placed in the caller's audio. */
  placed: boolean;
  /** Ways that would have ended a turn between OpenAI's turn before and this one, on sound OpenAI did not take for speech. */
  endedBefore: Way[];
  /** For c's end before the turn: whether the speech Silero heard just before it was while the receptionist's audio was playing. */
  endedBeforeOverPlayback?: boolean;
  /** For c's end before the turn: its last speech, how far before OpenAI's start of this turn, and the live words placed within 1.5 s of it. */
  endedBeforeDetail?: { speechBeforeStartMs: number; words: string };
  openAiEndMs: number;
  lastVoicedMs: number;
  /** Where each way would have ended the turn; null: it did not, before OpenAI. */
  ends: Record<Way, number | null>;
  /** What d went by, when it ended the turn itself. */
  dBy?: 'endpoint' | 'smart turn';
  /** The voiced frames of the turn, [start, end) each, for telling whether the caller went on. */
  voiced: Array<[number, number]>;
  /** Every Smart Turn answer of the turn: where it was asked, its probability, when it would have been known. */
  asked: Array<{ atMs: number; lastSpeechMs: number; resumed: boolean; probability: number; knownAtMs: number; shape: WordsShape }>;
  /** The live transcriber's settled words, each placed in the caller's audio by its own timing. */
  liveWords: Array<{ fromMs: number; toMs: number; text: string }>;
}

export interface CallTurns {
  call: string;
  turns: TurnEnds[];
  /** Frames heard while the receptionist's audio was playing, by what the gauge and Silero said of them. */
  whilePlaying: { frames: number; both: number; gaugeOnly: number; sileroOnly: number; neither: number };
  /** Model timings on this machine. */
  sileroMs: number[];
  smartTurnMs: number[];
  /** The caller's audio held as much as the journal says was received. */
  audioMatches: boolean;
}

/** OpenAI's `audioStartMs` includes this much audio before the speech it detected (turn_detection prefix_padding_ms, openai-realtime-conversation.ts). */
const PREFIX_PADDING_MS = 300;

const dataOf = (entry: JournalEntry) => (entry.data ?? {}) as Record<string, unknown>;
const record = (value: unknown): Record<string, unknown> => (typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {});
const num = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);

/** The models to measure with: Silero for the call, and Smart Turn run in this thread. */
export interface Models {
  silero: () => SileroStream;
  smartTurn: SmartTurnRunner;
}

/** Measures one call. `mulaw`: the caller's audio as kept beside the journal. */
export async function callTurns(call: string, entries: readonly JournalEntry[], mulaw: Uint8Array, models: Models): Promise<CallTurns> {
  // b, and what the detector heard: every frame voiced or not, and the shape of its words at every moment.
  const frames: Array<{ atMs: number; voiced: boolean; counted: boolean }> = [];
  const shapes: Array<{ atMs: number; shape: WordsShape; band: string }> = [];
  callEndpoints(call, entries, (event, atMs, state) => {
    if (event.type === 'frame') frames.push({ atMs: event.atMs, voiced: state.runMs > 0, counted: state.runMs >= SPEECH_RUN_MS });
    shapes.push({ atMs, shape: shapeOf(state.action, state.words), band: state.open ? state.band : 'wait' });
  });

  // OpenAI's turns: where each ended in the caller's audio, its transcript, the question on the table.
  let callerBytes = 0;
  let action: string | null = null;
  let sttOrigin: number | null = null;
  /** Word by word, where the transcriber gave word timings; a whole segment where it did not. */
  const live: Array<{ fromMs: number; toMs: number; text: string }> = [];
  const commits: Array<{ atMs: number; itemId: string | null; action: string | null }> = [];
  const transcripts = new Map<string, string>();
  /** OpenAI's own span of each turn's speech, in its count of the audio. */
  const spans = new Map<string, { startMs: number; endMs: number }>();
  const origin = checkPositions(entries, call).openai.originMs;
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
      const meta = record(data.meta);
      const text = typeof data.text === 'string' ? data.text.trim() : '';
      if (entry.name === 'onSettledSegment' && text && sttOrigin !== null && num(meta.startMs) !== undefined && num(meta.endMs) !== undefined) {
        const words = (Array.isArray(meta.words) ? meta.words : []).map(record).filter((word) => typeof word.word === 'string' && num(word.startMs) !== undefined && num(word.endMs) !== undefined);
        if (words.length > 0) for (const word of words) live.push({ fromMs: sttOrigin + num(word.startMs)!, toMs: sttOrigin + num(word.endMs)!, text: String(word.word) });
        else live.push({ fromMs: sttOrigin + num(meta.startMs)!, toMs: sttOrigin + num(meta.endMs)!, text });
      }
    } else if (entry.dir === 'out' && entry.source === 'call' && entry.name === 'callSession.logCallEvent') {
      const args = record(data.args);
      const payload = record(args.payload);
      if (args.type === 'MODEL_NOTE' && typeof payload.action === 'string') action = payload.action;
    }
  }
  const audioMatches = mulaw.length === callerBytes;

  // c: the two models over the caller's audio, told where OpenAI ended each turn.
  const windows: Array<{ endMs: number; probability: number }> = [];
  const sileroMs: number[] = [];
  const listener = new TurnListener(models.silero(), models.smartTurn, null, (window) => {
    windows.push({ endMs: window.endMs, probability: window.probability });
    sileroMs.push(window.ms);
  });
  const modelTurns: TurnModelsOfTurn[] = [];
  let next = 0;
  const usable = Math.min(mulaw.length, callerBytes);
  for (let at = 0; at + 160 <= usable; at += 160) {
    const atMs = at / 8;
    while (next < commits.length && commits[next]!.atMs <= atMs) modelTurns.push(listener.turnEnded(commits[next++]!.atMs));
    await listener.frame(mulaw.subarray(at, at + 160), atMs);
  }
  while (next < commits.length) modelTurns.push(listener.turnEnded(commits[next++]!.atMs));
  const smartTurnMs = modelTurns.flatMap((turn) => turn.asked.flatMap((asked) => (asked.result ? [asked.result.featuresMs + asked.result.inferenceMs] : [])));

  const playing = receptionistTimeline({ entries: [...entries] }).stretches.map((stretch) => [stretch.atMs, stretch.atMs + stretch.bytes / 8] as const);
  const isPlaying = (ms: number) => playing.some(([from, to]) => from <= ms && ms < to);
  /** Silero heard speech in a window ending after `from` and beginning before `to`. */
  const spokeBetween = (from: number, to: number) => windows.some((window) => window.probability >= SPEECH_PROBABILITY && window.endMs > from && window.endMs - 32 < to);
  const shapeAt = (ms: number): { shape: WordsShape; band: string } => {
    let lo = 0;
    let hi = shapes.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (shapes[mid]!.atMs <= ms) {
        found = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return found >= 0 ? shapes[found]! : { shape: 'none', band: 'wait' };
  };

  const turns: TurnEnds[] = [];
  commits.forEach((commit, i) => {
    const previousEnd = i === 0 ? 0 : commits[i - 1]!.atMs;
    const span = commit.itemId ? spans.get(commit.itemId) : undefined;
    const placed = origin !== null && span !== undefined;
    const startMs = placed ? Math.max(previousEnd, Math.min(commit.atMs, origin + span.startMs + PREFIX_PADDING_MS)) : previousEnd;
    const inTurn = frames.filter((frame) => frame.atMs >= startMs && frame.atMs < commit.atMs);
    const counted = inTurn.filter((frame) => frame.counted);
    if (counted.length === 0) return;
    const lastVoicedMs = counted.at(-1)!.atMs + 20;
    // Each voiced run that counted as speech, from its first frame.
    const voiced: Array<[number, number]> = [];
    for (let k = 0; k < inTurn.length; k += 1) {
      if (!inTurn[k]!.voiced) continue;
      let end = k;
      while (end + 1 < inTurn.length && inTurn[end + 1]!.voiced) end += 1;
      if (inTurn.slice(k, end + 1).some((frame) => frame.counted)) voiced.push([inTurn[k]!.atMs, inTurn[end]!.atMs + 20]);
      k = end;
    }
    const sureBefore = shapes.some((point) => point.atMs > previousEnd && point.atMs <= startMs && point.band === 'sure');
    const firstSure = shapes.find((point) => point.atMs > startMs && point.atMs <= commit.atMs && point.band === 'sure')?.atMs ?? null;
    const models = modelTurns[i];
    const asked = (models?.asked ?? []).flatMap((item) =>
      item.result ? [{ atMs: item.atMs, lastSpeechMs: item.atMs - item.quietMs, resumed: spokeBetween(item.atMs, item.atMs + item.result.featuresMs + item.result.inferenceMs), probability: item.result.probability, knownAtMs: item.atMs + item.result.featuresMs + item.result.inferenceMs, shape: shapeAt(item.atMs + item.result.featuresMs + item.result.inferenceMs).shape }] : [],
    );
    const before = (ms: number | null) => (ms !== null && ms < commit.atMs ? ms : null);
    // Asked of the quiet after sound that came before OpenAI's turn began: an end of a turn OpenAI never had.
    const early = asked.filter((item) => item.lastSpeechMs <= startMs && item.knownAtMs < commit.atMs && !item.resumed);
    const inside = asked.filter((item) => item.lastSpeechMs > startMs);
    const taken = inside.filter((item) => !item.resumed);
    const c = before(taken.find((item) => item.probability > 0.5)?.knownAtMs ?? null);
    const smartTurnOnOther = before(taken.find((item) => item.probability > 0.5 && (item.shape === 'other' || item.shape === 'none'))?.knownAtMs ?? null);
    const cBefore = early.some((item) => item.probability > 0.5);
    const dBefore = sureBefore || early.some((item) => item.probability > 0.5 && (item.shape === 'other' || item.shape === 'none'));
    const b = before(firstSure);
    const d = b !== null && (smartTurnOnOther === null || b <= smartTurnOnOther) ? b : smartTurnOnOther;
    turns.push({
      call,
      turn: i + 1,
      transcript: commit.itemId ? (transcripts.get(commit.itemId) ?? null) : null,
      action: commit.action,
      startMs,
      placed,
      ...(cBefore
        ? (() => {
            const first = early.find((item) => item.probability > 0.5)!;
            const near = live.filter((words) => words.toMs > first.lastSpeechMs - 1_500 && words.fromMs < first.lastSpeechMs + 100).map((words) => words.text);
            return {
              endedBeforeOverPlayback: isPlaying(first.lastSpeechMs - 16),
              endedBeforeDetail: { speechBeforeStartMs: Math.round(startMs - first.lastSpeechMs), words: near.join(' ') },
            };
          })()
        : {}),
      endedBefore: [...(sureBefore ? (['b'] as Way[]) : []), ...(cBefore ? (['c'] as Way[]) : []), ...(dBefore ? (['d'] as Way[]) : [])],
      openAiEndMs: commit.atMs,
      lastVoicedMs,
      ends: { a: commit.atMs, b, c, d },
      ...(d !== null ? { dBy: d === b ? ('endpoint' as const) : ('smart turn' as const) } : {}),
      voiced,
      asked: inside,
      liveWords: live.filter((words) => words.toMs > startMs && words.fromMs < commit.atMs),
    });
  });

  // Silero against the gauge, frame by frame, while the receptionist was playing.
  const whilePlaying = { frames: 0, both: 0, gaugeOnly: 0, sileroOnly: 0, neither: 0 };
  let p = 0;
  let w = 0;
  for (const frame of frames) {
    const mid = frame.atMs + 10;
    while (p < playing.length && playing[p]![1] <= mid) p += 1;
    if (p >= playing.length || playing[p]![0] > mid) continue;
    while (w < windows.length && windows[w]!.endMs <= mid) w += 1;
    const window = windows[w];
    if (!window || window.endMs - 32 > mid) continue;
    const silero = window.probability >= SPEECH_PROBABILITY;
    whilePlaying.frames += 1;
    if (frame.voiced && silero) whilePlaying.both += 1;
    else if (frame.voiced) whilePlaying.gaugeOnly += 1;
    else if (silero) whilePlaying.sileroOnly += 1;
    else whilePlaying.neither += 1;
  }

  return { call, turns, whilePlaying, sileroMs, smartTurnMs, audioMatches };
}

/** Whether a way's end of a turn came before the caller had finished it: voice of the turn after it. */
export function falseEnd(turn: TurnEnds, way: Way): boolean {
  const end = turn.ends[way];
  return end !== null && turn.voiced.some(([, voicedEnd]) => voicedEnd > end + 20);
}

/** What the caller said after a way's false end: the live transcriber's words that begin after it. */
export function wordsAfter(turn: TurnEnds, way: Way): string {
  const end = turn.ends[way]!;
  const after = turn.liveWords.filter((words) => words.fromMs >= end).map((words) => words.text);
  const through = turn.liveWords.filter((words) => words.fromMs < end && words.toMs > end).map((words) => words.text);
  return [through.length > 0 ? `word under the end: "${through.join(' ')}"` : '', after.length > 0 ? `words after: "${after.join(' ')}"` : 'no live word begins after it'].filter(Boolean).join('; ');
}

/** How the caller went on after a false end: after a pause, or with voice the gauge heard right through the end. */
export function wentOn(turn: TurnEnds, way: Way): { afterMs: number; voicedAfterMs: number } {
  const end = turn.ends[way]!;
  const after = turn.voiced.filter(([, voicedEnd]) => voicedEnd > end + 20);
  return { afterMs: Math.max(0, Math.round(after[0]![0] - end)), voicedAfterMs: Math.round(after.reduce((sum, [from, to]) => sum + to - Math.max(from, end), 0)) };
}

const pct = (values: readonly number[], p: number): number | null => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((x, y) => x - y);
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p + 0.5))]!);
};
const median = (values: readonly number[]): number | null => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((x, y) => x - y);
  const mid = Math.floor(sorted.length / 2);
  return Math.round(sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2);
};
const ms = (value: number | null) => (value === null ? '  n/a' : `${String(value).padStart(5)}`);

export interface WaySummary {
  turns: number;
  ownEnds: number;
  falseEnds: number;
  /** From the last voiced frame to the end, on turns it did not end falsely: its own end, or OpenAI's where it left the turn to OpenAI. */
  endedMs: number[];
  /** The same, on the turns it ended itself and truly. */
  ownEndedMs: number[];
}

export function summarise(calls: readonly CallTurns[], way: Way): WaySummary {
  const out: WaySummary = { turns: 0, ownEnds: 0, falseEnds: 0, endedMs: [], ownEndedMs: [] };
  for (const turn of calls.flatMap((call) => call.turns)) {
    out.turns += 1;
    const end = turn.ends[way];
    if (end !== null && way !== 'a') out.ownEnds += 1;
    if (falseEnd(turn, way)) {
      out.falseEnds += 1;
      continue;
    }
    out.endedMs.push((end ?? turn.ends.a!) - turn.lastVoicedMs);
    if (end !== null && way !== 'a') out.ownEndedMs.push(end - turn.lastVoicedMs);
  }
  return out;
}

/** The report, as printed. */
export function describeTurns(calls: readonly CallTurns[]): string {
  const out: string[] = [];
  const turns = calls.flatMap((call) => call.turns);
  out.push(`${calls.length} calls with the caller's audio kept, ${turns.length} OpenAI turns with speech in them.`);
  const unplaced = turns.filter((turn) => !turn.placed).length;
  if (unplaced > 0) out.push(`${unplaced} turns could not be placed by OpenAI's own start of the speech, and run from its end of the turn before.`);
  const mismatched = calls.filter((call) => !call.audioMatches).map((call) => call.call);
  if (mismatched.length > 0) out.push(`Caller audio shorter or longer than the journal says on: ${mismatched.join(', ')} (measured as far as both go).`);
  out.push('');
  out.push('Time from the caller\'s last voiced frame to the end of the turn, ms. Ends that were false are counted, not timed;');
  out.push('a way that never ended a turn itself is timed at OpenAI\'s end there.');
  out.push('');
  out.push(`${'way'.padEnd(34)} ${'median'.padStart(6)} ${'p90'.padStart(6)}   false ends          ended it itself: n, median, p90`);
  for (const way of Object.keys(WAYS) as Way[]) {
    const s = summarise(calls, way);
    const rate = s.turns > 0 ? ((100 * s.falseEnds) / s.turns).toFixed(1) : '0.0';
    const own = way === 'a' ? '' : `${String(s.ownEnds).padStart(4)}, ${ms(median(s.ownEndedMs))}, ${ms(pct(s.ownEndedMs, 0.9))}`;
    out.push(`${`${way}) ${WAYS[way]}`.padEnd(34)} ${ms(median(s.endedMs)).padStart(6)} ${ms(pct(s.endedMs, 0.9)).padStart(6)}   ${String(s.falseEnds).padStart(3)} of ${String(s.turns).padEnd(4)} ${`(${rate}%)`.padEnd(8)}  ${own}`);
  }
  const dSmart = turns.filter((turn) => turn.dBy === 'smart turn').length;
  out.push(`   d ended ${turns.filter((turn) => turn.dBy === 'endpoint').length} turns by endpoint.ts's sure and ${dSmart} by Smart Turn.`);

  out.push('');
  out.push("ENDS OF A TURN OPENAI NEVER HAD: between OpenAI's turn before and the start of this one's speech, on sound it did not take for speech.");
  for (const way of ['b', 'c', 'd'] as Way[]) {
    const where = turns.filter((turn) => turn.endedBefore.includes(way));
    out.push(`  ${way}) ${WAYS[way]}: ${where.length}${where.length > 0 ? ` (before ${where.map((turn) => `${turn.call} ${turn.turn}`).join(', ')})` : ''}`);
  }
  const overPlayback = turns.filter((turn) => turn.endedBeforeOverPlayback === true).length;
  const cBefore = turns.filter((turn) => turn.endedBefore.includes('c')).length;
  if (cBefore > 0) out.push(`  Of c's ${cBefore}, ${overPlayback} came after speech Silero heard while the receptionist's audio was playing:`);
  for (const turn of turns.filter((item) => item.endedBeforeDetail)) {
    const detail = turn.endedBeforeDetail!;
    out.push(
      `     ${turn.call} before turn ${String(turn.turn).padStart(2)}: speech ending ${detail.speechBeforeStartMs} ms before OpenAI's start${turn.endedBeforeOverPlayback ? ', over playback' : ''}; live words there: ${detail.words ? `"${detail.words}"` : 'none'}`,
    );
  }

  out.push('');
  out.push('EVERY FALSE END, with what the caller went on to say:');
  for (const way of ['a', 'b', 'c', 'd'] as Way[]) {
    const wrong = turns.filter((turn) => falseEnd(turn, way));
    const through = wrong.filter((turn) => wentOn(turn, way).afterMs === 0).length;
    out.push(`  ${way}) ${WAYS[way]}: ${wrong.length}${wrong.length > 0 ? ` (${wrong.length - through} went on after a pause; ${through} had voice the gauge heard running through the end)` : ''}`);
    for (const turn of wrong) {
      const end = turn.ends[way]!;
      const went = wentOn(turn, way);
      const extra = way === 'c' || (way === 'd' && turn.dBy === 'smart turn') ? `, Smart Turn ${turn.asked.find((item) => item.knownAtMs === end)?.probability.toFixed(2) ?? '?'}` : '';
      out.push(
        `     ${turn.call} turn ${String(turn.turn).padStart(2)} ${(turn.action ?? '-').padEnd(24)} ended ${Math.round(end - turn.startMs)} ms into the turn${extra}; ${went.afterMs > 0 ? `they went on ${went.afterMs} ms later` : 'voice ran through the end'}, ${went.voicedAfterMs} ms voiced after it. ${wordsAfter(turn, way)}`,
      );
      out.push(`        whole turn: "${turn.transcript ?? ''}"${turn.transcript && classifyCallerWords(turn.transcript) === 'unfinished' ? ' (reads as broken off)' : ''}`);
    }
  }

  out.push('');
  const play = calls.reduce(
    (sum, call) => ({
      frames: sum.frames + call.whilePlaying.frames,
      both: sum.both + call.whilePlaying.both,
      gaugeOnly: sum.gaugeOnly + call.whilePlaying.gaugeOnly,
      sileroOnly: sum.sileroOnly + call.whilePlaying.sileroOnly,
      neither: sum.neither + call.whilePlaying.neither,
    }),
    { frames: 0, both: 0, gaugeOnly: 0, sileroOnly: 0, neither: 0 },
  );
  const share = (n: number) => (play.frames > 0 ? `${((100 * n) / play.frames).toFixed(1)}%` : 'n/a');
  out.push(`WHILE THE RECEPTIONIST WAS PLAYING: ${play.frames} caller frames (20 ms).`);
  out.push(`  both voice ${play.both} (${share(play.both)}), neither ${play.neither} (${share(play.neither)})`);
  out.push(`  DISAGREE: gauge voice, Silero not ${play.gaugeOnly} (${share(play.gaugeOnly)}); Silero speech, gauge not ${play.sileroOnly} (${share(play.sileroOnly)})`);
  for (const call of calls) {
    const w = call.whilePlaying;
    if (w.frames > 0) out.push(`    ${call.call}: ${String(w.frames).padStart(5)} frames, gauge only ${String(w.gaugeOnly).padStart(4)}, Silero only ${String(w.sileroOnly).padStart(4)}`);
  }

  const silero = calls.flatMap((call) => call.sileroMs);
  const smart = calls.flatMap((call) => call.smartTurnMs);
  out.push('');
  out.push(`ON THIS MACHINE: Silero ${silero.length} windows, median ${(median(silero.map((v) => v * 100)) ?? 0) / 100} ms, p90 ${(pct(silero.map((v) => v * 100), 0.9) ?? 0) / 100} ms; Smart Turn ${smart.length} asks, features + model median ${ms(median(smart))} ms, p90 ${ms(pct(smart, 0.9))} ms.`);
  return out.join('\n');
}
