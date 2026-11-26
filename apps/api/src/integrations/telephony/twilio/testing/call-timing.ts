/**
 * How long each step of a caller turn took, read from a call's journal: the
 * same reading for a real call and for a simulated one, so the two can be
 * set side by side (`real-call-timing.ts`, `realistic-calls.test.ts`).
 *
 * A turn is not one moment. Between the caller's last sound and the first
 * sound of the reply there are a dozen, and on a real call they lie far
 * apart: the turn detector deciding, the gateway being told, the turn, each
 * transcriber's word on it, the backend's state, the request, the reply
 * starting, its first audio, that audio going out. Each is kept apart here.
 *
 * WHAT A JOURNAL CAN AND CANNOT SAY
 *
 * It has when every frame of the caller's audio arrived and how loud it was,
 * and when everything else reached the gateway or left it. So everything
 * here is measured at the gateway, on the gateway's clock.
 *
 * It does not have when the turn detector decided anything, only when its
 * word arrived: how much of the wait is the detector and how much the way
 * back cannot be read from it. Nor does it have when the caller heard
 * anything: audio that leaves the gateway still has Twilio and the phone
 * network to cross. `lastSoundToReplySent` is the gateway's share of what
 * the caller waits, and no more.
 *
 * "Sound" is a frame at least `voicedRms` loud, the bar of the gateway's own
 * gauge for a quiet caller. It is not what OpenAI's detector calls speech.
 */

import type { JournalEntry } from '../../../realtime/journal/call-journal';

/** The quietest a frame may be and still count as the caller's voice: the gateway's own lower bar (`QUIET_VOICED_RMS`). */
export const TIMING_VOICED_RMS = 120;
/** A quiet shorter than this between two sounds is the texture of speech, not a pause. */
export const TIMING_MIN_PAUSE_MS = 200;
const FRAME_MS = 20;

/** Every stage measured, by name. */
export const STAGES = [
  'firstSoundToSpeechStarted',
  'lastSoundToSpeechStopped',
  'speechStoppedToCommitted',
  'committedToTranscript',
  'lastSoundToLiveSettled',
  'committedToLiveSettled',
  'stateRead',
  'committedToRequest',
  'requestToResponseStarted',
  'responseStartedToFirstAudio',
  'requestToFirstAudio',
  'firstAudioToMediaSent',
  'responseStartedToToolCall',
  'toolCallToResponseDone',
  'lastSoundToReplySent',
  'pauseThatEndedATurn',
  'pauseInsideATurn',
  'resumedBeforeSpeechStopped',
] as const;
export type StageName = (typeof STAGES)[number];

/** What each stage is, in words. */
export const STAGE_MEANS: Record<StageName, string> = {
  firstSoundToSpeechStarted: "the caller's first sound, to the gateway being told speech has begun",
  lastSoundToSpeechStopped: "the caller's last sound, to the gateway being told speech has stopped",
  speechStoppedToCommitted: 'being told speech has stopped, to being given the turn',
  committedToTranscript: "the turn, to the session's transcript of it",
  lastSoundToLiveSettled: "the caller's last sound, to the live transcriber's last settled text for the turn",
  committedToLiveSettled: 'the turn, to that settled text (below zero: it came first)',
  stateRead: "the backend's answer to a read of the call's state",
  committedToRequest: 'the turn, to the first request for a reply to it',
  requestToResponseStarted: 'a request, to the reply being reported started',
  responseStartedToFirstAudio: 'a reply starting, to its first audio',
  requestToFirstAudio: 'a request, to the first audio of its reply',
  firstAudioToMediaSent: "a reply's first audio, to it leaving for the caller's line",
  responseStartedToToolCall: 'a reply starting, to its tool call beginning',
  toolCallToResponseDone: 'a tool call beginning, to its reply being done',
  lastSoundToReplySent: "the caller's last sound, to the first of the model's own audio leaving for their line",
  pauseThatEndedATurn: 'a pause in their sound that ended a turn, where they went on afterwards',
  pauseInsideATurn: 'a pause in their sound that did not end the turn',
  resumedBeforeSpeechStopped: 'how long the caller had been talking again when the gateway was told their speech had stopped',
};

export type CallTiming = Record<StageName, number[]> & {
  /** Caller turns in the call. */
  turns: number;
  /** Turns the live transcriber had settled before they were committed, had some words for by then, and never settled. */
  liveSettledFirst: number;
  liveHadWords: number;
  liveNeverSettled: number;
};

const data = (entry: JournalEntry) => (entry.data ?? {}) as Record<string, unknown>;
const isIn = (entry: JournalEntry, source: string, name: string) => entry.dir === 'in' && entry.source === source && entry.name === name;
const isOut = (entry: JournalEntry, source: string, name: string) => entry.dir === 'out' && entry.source === source && entry.name === name;

/** The stages of every caller turn in a journal. */
export function callTiming(entries: readonly JournalEntry[], voicedRms = TIMING_VOICED_RMS): CallTiming {
  const timing = Object.fromEntries(STAGES.map((stage) => [stage, [] as number[]])) as unknown as CallTiming;
  timing.turns = 0;
  timing.liveSettledFirst = 0;
  timing.liveHadWords = 0;
  timing.liveNeverSettled = 0;

  // When the caller made sound, and the pauses between.
  const loud: number[] = [];
  for (const entry of entries) if (isIn(entry, 'twilio', 'media') && Number(data(entry).rms) >= voicedRms) loud.push(entry.t);
  const pauses: Array<{ from: number; to: number; ms: number }> = [];
  for (let i = 1; i < loud.length; i += 1) {
    const ms = loud[i]! - loud[i - 1]! - FRAME_MS;
    if (ms >= TIMING_MIN_PAUSE_MS) pauses.push({ from: loud[i - 1]!, to: loud[i]!, ms });
  }
  const lastLoud = loud.at(-1);
  const sent = entries.filter((entry) => isOut(entry, 'twilio', 'media'));
  const sentBetween = (from: number, to: number) => sent.some((entry) => entry.t >= from && entry.t <= to);

  const starts = entries.filter((entry) => isIn(entry, 'model', 'onSpeechStarted')).map((entry) => entry.t);
  const stops = entries.filter((entry) => isIn(entry, 'model', 'onSpeechStopped'));
  const commits = entries.filter((entry) => isIn(entry, 'model', 'onCallerTurn'));

  // Speech beginning: from the first sound after a quiet of 400 ms or more.
  for (const at of starts) {
    let first: number | null = null;
    for (let i = loud.length - 1; i >= 0; i -= 1) {
      if (loud[i]! > at) continue;
      first = loud[i]!;
      if (i === 0 || loud[i]! - loud[i - 1]! >= 400) break;
    }
    if (first !== null && at - first <= 1_500) timing.firstSoundToSpeechStarted.push(at - first);
  }

  // Speech ending: the pause that caused each, when the gateway heard of it, and whether the caller had gone on by then.
  const caused = new Set<number>();
  const lastSoundOf = new Map<number, number>();
  for (const stop of stops) {
    let cause: { from: number; to: number; ms: number } | null = null;
    // The word cannot come sooner than the silence it reports; a pause much older than that is another turn's.
    for (const pause of pauses) if (pause.from <= stop.t - 250 && pause.from >= stop.t - 2_500) cause = pause;
    const trailing = lastLoud !== undefined && lastLoud <= stop.t - 250 && (!cause || lastLoud > cause.from) ? { from: lastLoud, to: Infinity, ms: Infinity } : null;
    const pause = trailing ?? cause;
    if (!pause) continue;
    caused.add(pause.from);
    lastSoundOf.set(stop.seq, pause.from);
    timing.lastSoundToSpeechStopped.push(stop.t - pause.from);
    if (Number.isFinite(pause.ms)) {
      timing.pauseThatEndedATurn.push(pause.ms);
      if (pause.to < stop.t) timing.resumedBeforeSpeechStopped.push(stop.t - pause.to);
    }
  }
  // Pauses the detector heard through: inside one stretch of speech, with nothing of the receptionist's going out.
  for (const pause of pauses) {
    if (caused.has(pause.from)) continue;
    const begun = [...starts].reverse().find((at) => at <= pause.from + 400);
    const ended = stops.find((stop) => stop.t >= pause.to);
    if (begun === undefined || ended === undefined || stops.some((stop) => stop.t > begun && stop.t < pause.to)) continue;
    if (sentBetween(pause.from - 200, pause.to)) continue;
    timing.pauseInsideATurn.push(pause.ms);
  }

  // The backend, and what the model was asked for.
  const asked = new Map<number, JournalEntry>();
  for (const entry of entries) {
    if (entry.dir === 'out' && entry.source === 'call') asked.set(entry.seq, entry);
    if (entry.dir !== 'in' || entry.source !== 'result') continue;
    const call = asked.get(Number(data(entry).of));
    const op = call && call.name === 'callSession.applyIntakeOperation' ? ((data(call).args as { op?: { kind?: string } } | undefined)?.op?.kind ?? null) : null;
    if (call && op === 'state') timing.stateRead.push(entry.t - call.t);
  }
  let request: number | null = null;
  let begun: number | null = null;
  let audio = false;
  const toolAt = new Map<string, number>();
  for (const entry of entries) {
    if (isOut(entry, 'model', 'requestResponse') || (isOut(entry, 'model', 'submitToolResults') && data(entry).request !== null)) {
      request = entry.t;
      begun = null;
      audio = false;
    } else if (isIn(entry, 'model', 'onResponseStarted')) {
      if (request !== null) timing.requestToResponseStarted.push(entry.t - request);
      begun = entry.t;
    } else if (isIn(entry, 'model', 'onAudio') && begun !== null && !audio) {
      audio = true;
      timing.responseStartedToFirstAudio.push(entry.t - begun);
      if (request !== null) timing.requestToFirstAudio.push(entry.t - request);
      const out = entries.find((later) => later.seq > entry.seq && isOut(later, 'twilio', 'media'));
      if (out) timing.firstAudioToMediaSent.push(out.t - entry.t);
    } else if (isIn(entry, 'model', 'onToolCallStarted') && begun !== null) {
      timing.responseStartedToToolCall.push(entry.t - begun);
      toolAt.set(String(data(entry).responseId), entry.t);
    } else if (isIn(entry, 'model', 'onResponseDone')) {
      const started = toolAt.get(String((data(entry).response as { id?: string } | undefined)?.id));
      if (started !== undefined) timing.toolCallToResponseDone.push(entry.t - started);
    }
  }

  // Turn by turn.
  const transcripts = entries.filter((entry) => isIn(entry, 'model', 'onCallerTranscript'));
  const live = entries.filter((entry) => entry.dir === 'in' && entry.source === 'stt');
  // The model's own audio: fillers and recorded lines are sent under ids of their own.
  const modelAudio = new Set(entries.filter((entry) => isIn(entry, 'model', 'onAudio')).map((entry) => String(data(entry).itemId)));
  timing.turns = commits.length;
  for (let i = 0; i < commits.length; i += 1) {
    const commit = commits[i]!;
    const next = commits[i + 1]?.t ?? Infinity;
    const stop = [...stops].reverse().find((entry) => entry.seq < commit.seq);
    if (stop) timing.speechStoppedToCommitted.push(commit.t - stop.t);
    const lastSound = stop ? lastSoundOf.get(stop.seq) : undefined;

    const transcript = transcripts.find((entry) => data(entry).itemId === data(commit).itemId);
    if (transcript) timing.committedToTranscript.push(transcript.t - commit.t);

    const request = entries.find((entry) => entry.seq > commit.seq && entry.t < next && (isOut(entry, 'model', 'requestResponse') || (isOut(entry, 'model', 'submitToolResults') && data(entry).request !== null)));
    if (request) timing.committedToRequest.push(request.t - commit.t);

    if (lastSound !== undefined) {
      const reply = sent.find((entry) => entry.seq > commit.seq && entry.t < next && modelAudio.has(String(data(entry).item)));
      if (reply) timing.lastSoundToReplySent.push(reply.t - lastSound);
    }

    // The live transcriber's words for this turn: from its speech beginning to the next turn's.
    const previous = commits[i - 1]?.t ?? 0;
    const began = starts.find((at) => at > previous && at < commit.t) ?? previous;
    const nextBegan = starts.find((at) => at > commit.t) ?? Infinity;
    const mine = live.filter((entry) => entry.t >= began - 500 && entry.t < Math.min(nextBegan, commit.t + 4_000));
    const settled = mine.filter((entry) => entry.name === 'onSettledSegment').at(-1);
    if (mine.some((entry) => entry.t <= commit.t && (entry.name === 'onInterimTranscript' || entry.name === 'onSettledSegment'))) timing.liveHadWords += 1;
    if (!settled) {
      if (live.length > 0) timing.liveNeverSettled += 1;
      continue;
    }
    timing.committedToLiveSettled.push(settled.t - commit.t);
    if (lastSound !== undefined) timing.lastSoundToLiveSettled.push(settled.t - lastSound);
    if (settled.t <= commit.t) timing.liveSettledFirst += 1;
  }
  return timing;
}

/** Several calls' stages as one. */
export function mergeTimings(timings: readonly CallTiming[]): CallTiming {
  const merged = Object.fromEntries(STAGES.map((stage) => [stage, timings.flatMap((timing) => timing[stage])])) as unknown as CallTiming;
  merged.turns = timings.reduce((sum, timing) => sum + timing.turns, 0);
  merged.liveSettledFirst = timings.reduce((sum, timing) => sum + timing.liveSettledFirst, 0);
  merged.liveHadWords = timings.reduce((sum, timing) => sum + timing.liveHadWords, 0);
  merged.liveNeverSettled = timings.reduce((sum, timing) => sum + timing.liveNeverSettled, 0);
  return merged;
}

/** A list of durations as the few figures that describe it; null for an empty list. */
export interface Spread {
  n: number;
  min: number;
  p10: number;
  median: number;
  p90: number;
  max: number;
}

export function spread(values: readonly number[]): Spread | null {
  const sorted = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const at = (share: number) => Math.round(sorted[Math.min(sorted.length - 1, Math.floor(share * (sorted.length - 1) + 0.5))]!);
  return { n: sorted.length, min: Math.round(sorted[0]!), p10: at(0.1), median: at(0.5), p90: at(0.9), max: Math.round(sorted.at(-1)!) };
}

/** The stages as a table, one line each, for a report. */
export function describeTiming(timing: CallTiming): string {
  const lines = [`${timing.turns} caller turns`];
  for (const stage of STAGES) {
    const figures = spread(timing[stage]);
    lines.push(
      figures
        ? `${stage.padEnd(30)} n ${String(figures.n).padStart(4)}   p10 ${String(figures.p10).padStart(5)}   median ${String(figures.median).padStart(5)}   p90 ${String(figures.p90).padStart(5)}   (${figures.min} to ${figures.max})`
        : `${stage.padEnd(30)} n    0`,
    );
  }
  lines.push(`live transcriber: settled before the turn was committed on ${timing.liveSettledFirst}, some words by then on ${timing.liveHadWords}, never settled on ${timing.liveNeverSettled}`);
  return lines.join('\n');
}
