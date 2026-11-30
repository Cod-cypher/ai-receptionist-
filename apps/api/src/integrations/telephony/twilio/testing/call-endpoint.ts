/**
 * What the gateway's own end-of-turn detector (kernel/endpoint.ts) would
 * have said on a recorded call, set against what happened: when OpenAI's
 * detector ended each turn, and whether the caller went on.
 *
 * From the journal alone. It has the level of every frame of the caller's
 * audio, everything the live transcriber said and when, the question on the
 * table, and every event of OpenAI's: nothing is sent anywhere, and nothing
 * here changes a call.
 *
 * A FALSE END is a moment the detector called a stretch of speech over when
 * it was not. Two kinds are counted, each by how long the caller had been
 * quiet when they went on (0.5, 1, 2, 3 and 5 s), so that a long pause to
 * think is counted and not hidden by a short window:
 *
 *   certain  they spoke again before OpenAI had ended the turn.
 *   likely   OpenAI ended the turn, nothing was said to them, and they went
 *            on with it: what they had said broke off, or what they said
 *            next begins "and", "but", "so", "actually", "no,", "I mean".
 */

import { classifyCallerWords } from '../../../realtime/caller-words';
import type { JournalEntry } from '../../../realtime/journal/call-journal';
import { initialEndpoint, rhythmMs, step, type EndpointBand, type EndpointEffect, type EndpointState, type EndpointWords, type WordsShape } from '../../../realtime/kernel/endpoint';

/** The quiet before a caller went on, in the steps a false end is counted by. */
export const RESUMED_WITHIN_MS = [500, 1_000, 2_000, 3_000, 5_000] as const;

export type AnswerType = 'yes or no' | 'name' | 'vehicle' | 'address' | 'open' | 'question to us' | 'other';

interface Decision {
  band: Exclude<EndpointBand, 'wait'>;
  /** When the gateway would have known, by its clock. */
  t: number;
  quietMs: number;
  shape: WordsShape;
  words: string;
}

export interface Stretch {
  epoch: number;
  startMs: number;
  lastVoicedMs: number;
  voicedMs: number;
  action: string | null;
  decisions: Decision[];
  /** They spoke again inside the stretch after it had been judged over: the quiet before, and the band it had reached. */
  resumed: Array<{ afterQuietMs: number; band: EndpointBand }>;
  closedBy: 'turn' | 'quiet' | null;
  /** When OpenAI's end of the turn reached the gateway. */
  commitT: number | null;
  /** What OpenAI's transcriber wrote for the turn it was committed as. */
  transcript: string | null;
  /** The quiet before their next stretch, when nothing was said to them in between; null otherwise. */
  nextAfterMs: number | null;
  nextTranscript: string | null;
}

export interface CallEndpoints {
  file: string;
  stretches: Stretch[];
  /** This caller's usual pause in the middle of speaking, and what the detector added for it by the end of the call. */
  medianPauseMs: number | null;
  rhythmMs: number;
}

const dataOf = (entry: JournalEntry) => (entry.data ?? {}) as Record<string, unknown>;
const record = (value: unknown): Record<string, unknown> => (typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {});
const num = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);

const CONTINUES = /^(?:and|but|so|or|actually|no,|i mean|because|then)\b/i;
const CORRECTS = /\b(?:actually|i mean|no,|not |sorry,|wait)\b/i;

/** What kind of answer a stretch was, by the question it answered and what was said. */
export function answerType(action: string | null, transcript: string | null): AnswerType {
  if (transcript && classifyCallerWords(transcript) === 'question') return 'question to us';
  if (!action) return 'other';
  if (/^(?:CONFIRM_|AWAIT_CONFIRMATION|ASK_VEHICLE_MOVABLE|HANDLE_SAFETY)/.test(action)) return 'yes or no';
  if (action === 'ASK_CUSTOMER_NAME') return 'name';
  if (action.startsWith('ASK_VEHICLE')) return 'vehicle';
  if (action.startsWith('ASK_LOCATION')) return 'address';
  if (/^(?:ASK_SERVICE_TYPE|ASK_DESTINATION)/.test(action)) return 'open';
  return 'other';
}

/**
 * Runs the detector over one journal. `observe`, when given, is shown the
 * detector after every event it is given, and where the caller's audio had
 * got to by then: for measures that want its state at every moment.
 */
export function callEndpoints(
  file: string,
  entries: readonly JournalEntry[],
  observe?: (event: Parameters<typeof step>[1], atMs: number, state: EndpointState) => void,
): CallEndpoints {
  let state: EndpointState = initialEndpoint();
  let callerBytes = 0;
  const stretches: Stretch[] = [];
  let open: Stretch | null = null;
  /** The last stretch closed by OpenAI's turn, still waiting for that turn's transcript. */
  const byItem = new Map<string, Stretch>();
  let awaitingItem: Stretch | null = null;
  /** The live transcriber's results, placed in the caller's audio where it said where, and when each came. */
  let sttOrigin: number | null = null;
  const settled: Array<{ fromMs: number; toMs: number; t: number; text: string; end: boolean }> = [];
  let running: { fromMs: number; toMs: number; t: number; text: string } | null = null;
  /** When anything of the receptionist's was last sent to the caller. */
  let lastSaidT = -Infinity;
  /** When each frame of the caller's arrived: a position in their audio to a time. */
  const frameT: number[] = [];
  const timeAt = (ms: number) => frameT[Math.max(0, Math.min(frameT.length - 1, Math.floor(ms / 20)))] ?? 0;

  const wordsNow = (): EndpointWords | null => {
    if (!open) return null;
    const from = open.startMs - 200;
    const since = timeAt(open.startMs);
    const mine = settled.filter((segment) => (sttOrigin !== null && Number.isFinite(segment.toMs) ? segment.toMs > from : segment.t >= since));
    const live = running && (sttOrigin !== null && Number.isFinite(running.toMs) ? running.toMs > from : running.t >= since) ? running : null;
    const text = [...mine.map((segment) => segment.text), live?.text ?? ''].join(' ').replace(/\s+/g, ' ').trim();
    if (!text) return null;
    return { text, settled: live === null, utteranceEnd: live === null && mine.at(-1)?.end === true };
  };

  const take = (effects: readonly EndpointEffect[], t: number): void => {
    for (const effect of effects) {
      if (effect.type === 'speech') {
        const before = stretches.at(-1);
        // Their next stretch after one OpenAI ended, with nothing said to them in between.
        if (before && before.closedBy === 'turn' && lastSaidT < timeAt(before.lastVoicedMs)) before.nextAfterMs = effect.atMs - before.lastVoicedMs;
        open = { epoch: effect.epoch, startMs: effect.atMs, lastVoicedMs: effect.atMs, voicedMs: 0, action: state.action, decisions: [], resumed: [], closedBy: null, commitT: null, transcript: null, nextAfterMs: null, nextTranscript: null };
        stretches.push(open);
      } else if (effect.type === 'endpoint' && open) {
        open.lastVoicedMs = effect.lastVoicedAtMs;
        open.voicedMs = effect.voicedMs;
        open.decisions.push({ band: effect.band as 'likely' | 'sure', t, quietMs: effect.quietMs, shape: effect.shape, words: state.words?.text ?? '' });
      } else if (effect.type === 'resumed' && open) {
        open.resumed.push({ afterQuietMs: effect.afterQuietMs, band: effect.band });
      } else if (effect.type === 'closed' && open) {
        open.closedBy = effect.by;
        if (state.lastVoicedAtMs !== null) open.lastVoicedMs = state.lastVoicedAtMs;
        if (effect.by === 'turn') {
          open.commitT = t;
          awaitingItem = open;
        }
        open = null;
      }
    }
  };

  const send = (event: Parameters<typeof step>[1], t: number): void => {
    const before = state;
    const next = step(state, event);
    // What the stretch was when it closed is read before the machine forgets it.
    state = next.effects.some((effect) => effect.type === 'closed') ? before : next.state;
    if (open && before.lastVoicedAtMs !== null) {
      open.lastVoicedMs = before.lastVoicedAtMs;
      open.voicedMs = before.voicedMs;
    }
    take(next.effects, t);
    state = next.state;
    observe?.(event, callerBytes / 8, state);
  };

  for (const entry of entries) {
    const data = dataOf(entry);
    if (entry.dir === 'in' && entry.source === 'twilio' && entry.name === 'media') {
      const bytes = num(data.bytes) ?? 0;
      const ms = bytes / 8;
      const atMs = callerBytes / 8;
      for (let filled = frameT.length; filled <= Math.floor(atMs / 20); filled += 1) frameT.push(entry.t);
      callerBytes += bytes;
      const wasOpen = open !== null;
      send({ type: 'frame', atMs, rms: num(data.rms) ?? 0, ms }, entry.t);
      // A stretch that has just opened takes whatever the transcriber already has for it.
      if (!wasOpen && open) send({ type: 'words', words: wordsNow() }, entry.t);
    } else if (entry.dir === 'in' && entry.source === 'stt') {
      if (entry.name === 'opened' && sttOrigin === null) sttOrigin = callerBytes / 8;
      const text = typeof data.text === 'string' ? data.text.trim() : '';
      const meta = record(data.meta);
      const fromMs = sttOrigin !== null && num(meta.startMs) !== undefined ? sttOrigin + num(meta.startMs)! : NaN;
      const toMs = sttOrigin !== null && num(meta.endMs) !== undefined ? sttOrigin + num(meta.endMs)! : NaN;
      if (entry.name === 'onInterimTranscript') running = text ? { fromMs, toMs, t: entry.t, text } : null;
      else if (entry.name === 'onSettledSegment' && text) {
        settled.push({ fromMs, toMs, t: entry.t, text, end: meta.speechFinal === true });
        running = null;
      } else if (entry.name === 'onUtteranceEnd' && settled.length > 0) settled[settled.length - 1]!.end = true;
      else continue;
      if (open) send({ type: 'words', words: wordsNow() }, entry.t);
    } else if (entry.dir === 'in' && entry.source === 'model' && entry.name === 'onCallerTurn') {
      send({ type: 'turn.ended', atMs: callerBytes / 8 }, entry.t);
      if (awaitingItem && typeof data.itemId === 'string') byItem.set(data.itemId, awaitingItem);
      awaitingItem = null;
    } else if (entry.dir === 'in' && entry.source === 'model' && entry.name === 'onCallerTranscript' && typeof data.itemId === 'string') {
      const stretch = byItem.get(data.itemId);
      if (stretch) stretch.transcript = typeof data.text === 'string' ? data.text.trim() : '';
    } else if (entry.dir === 'out' && entry.source === 'twilio' && entry.name === 'media') {
      lastSaidT = entry.t;
    } else if (entry.dir === 'out' && entry.source === 'call' && entry.name === 'callSession.logCallEvent') {
      const args = record(data.args);
      const payload = record(args.payload);
      if (args.type === 'MODEL_NOTE' && typeof payload.action === 'string') send({ type: 'question', action: payload.action }, entry.t);
    }
  }
  stretches.forEach((stretch, i) => {
    stretch.nextTranscript = stretch.nextAfterMs !== null ? (stretches[i + 1]?.transcript ?? null) : null;
  });
  const pauses = [...state.pauses].sort((a, b) => a - b);
  return { file, stretches, medianPauseMs: pauses.length > 0 ? pauses[Math.floor(pauses.length / 2)]! : null, rhythmMs: rhythmMs(state.pauses) };
}

/** How a decision turned out: the quiet before the caller went on, when they did, and how certain it is that they were going on. */
export function falseEnd(stretch: Stretch, decision: Decision): { afterMs: number; certain: boolean } | null {
  // Inside the stretch: OpenAI had not ended the turn.
  const inside = stretch.resumed.find((resumed) => resumed.afterQuietMs >= decision.quietMs && (resumed.band === 'sure' || decision.band === 'likely'));
  if (inside) return { afterMs: inside.afterQuietMs, certain: true };
  if (stretch.nextAfterMs === null) return null;
  const brokeOff = stretch.transcript !== null && classifyCallerWords(stretch.transcript) === 'unfinished';
  const goesOn = stretch.nextTranscript !== null && CONTINUES.test(stretch.nextTranscript);
  return brokeOff || goesOn ? { afterMs: stretch.nextAfterMs, certain: false } : null;
}

const pct = (values: readonly number[], p: number): number | null => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]!);
};
const ms = (value: number | null) => (value === null ? '   n/a' : `${String(value).padStart(5)} ms`);

interface Tally {
  stretches: number;
  decided: number;
  falseAt: number[];
  falseCertain: number;
  saved: number[];
}

function tally(calls: readonly CallEndpoints[], band: 'likely' | 'sure', keep: (stretch: Stretch, call: CallEndpoints) => boolean): Tally {
  const out: Tally = { stretches: 0, decided: 0, falseAt: RESUMED_WITHIN_MS.map(() => 0), falseCertain: 0, saved: [] };
  for (const call of calls) {
    for (const stretch of call.stretches) {
      if (!keep(stretch, call)) continue;
      out.stretches += 1;
      // Each time the stretch got to the band: once, or again after they went on.
      for (const decision of stretch.decisions.filter((made) => made.band === band)) {
        out.decided += 1;
        const wrong = falseEnd(stretch, decision);
        if (wrong) {
          RESUMED_WITHIN_MS.forEach((within, i) => {
            if (wrong.afterMs <= within) out.falseAt[i]! += 1;
          });
          if (wrong.certain) out.falseCertain += 1;
        } else if (stretch.commitT !== null && decision === stretch.decisions.filter((made) => made.band === band).at(-1)) {
          out.saved.push(stretch.commitT - decision.t);
        }
      }
    }
  }
  return out;
}

const line = (label: string, t: Tally): string =>
  `${label.padEnd(26)} ${String(t.stretches).padStart(4)} turns  ${String(t.decided).padStart(4)} ended early  false ends ${t.falseAt.map((n) => String(n).padStart(2)).join(' /')}  (${t.falseCertain} certain)  saved median ${ms(pct(t.saved, 0.5))}, 10th ${ms(pct(t.saved, 0.1))}, 90th ${ms(pct(t.saved, 0.9))}`;

/** The report, for people. */
export function describeEndpoints(calls: readonly CallEndpoints[]): string {
  const speech = (stretch: Stretch) => stretch.voicedMs >= 200 || stretch.decisions.length > 0;
  const out: string[] = [];
  const all = calls.flatMap((call) => call.stretches.filter(speech));
  const byTurn = all.filter((stretch) => stretch.closedBy === 'turn');
  out.push(`${calls.length} call(s), ${all.length} stretches of speech, ${byTurn.length} of them ended as a turn by OpenAI.`);
  out.push(`False ends are counted by how long the caller had been quiet when they went on: within ${RESUMED_WITHIN_MS.map((w) => `${w / 1000} s`).join(' / ')}.`);
  out.push('"Saved": how much sooner than OpenAI\'s end of turn reached the gateway the detector would have known.\n');

  for (const band of ['sure', 'likely'] as const) {
    out.push(`${band.toUpperCase()}`);
    out.push(line('  all', tally(calls, band, speech)));
    out.push('  by what was asked:');
    for (const type of ['yes or no', 'name', 'vehicle', 'address', 'open', 'question to us', 'other'] as const) {
      const t = tally(calls, band, (stretch) => speech(stretch) && answerType(stretch.action, stretch.transcript) === type);
      if (t.stretches > 0) out.push(line(`    ${type}`, t));
    }
    out.push("  by the caller's pace (their usual pause in the middle of speaking):");
    const paces: Array<[string, (pause: number | null) => boolean]> = [
      ['    quick (under 300 ms)', (pause) => pause !== null && pause < 300],
      ['    medium (300-500 ms)', (pause) => pause !== null && pause >= 300 && pause <= 500],
      ['    slow (over 500 ms)', (pause) => pause !== null && pause > 500],
      ['    too few pauses to say', (pause) => pause === null],
    ];
    for (const [label, fits] of paces) {
      const t = tally(calls, band, (stretch, call) => speech(stretch) && fits(call.medianPauseMs));
      if (t.stretches > 0) out.push(line(label, t));
    }
    out.push(line('  sentences that broke off', tally(calls, band, (stretch) => speech(stretch) && stretch.transcript !== null && classifyCallerWords(stretch.transcript) === 'unfinished')));
    out.push(line('  lines with a correction', tally(calls, band, (stretch) => speech(stretch) && stretch.transcript !== null && CORRECTS.test(stretch.transcript))));
    out.push('');
  }

  // Turns the caller had finished, which the detector left to OpenAI.
  const finished = byTurn.filter((stretch) => stretch.transcript && stretch.resumed.length === 0 && falseEnd(stretch, { band: 'likely', t: 0, quietMs: 0, shape: 'none', words: '' }) === null);
  const neverSure = finished.filter((stretch) => !stretch.decisions.some((made) => made.band === 'sure'));
  const neverLikely = finished.filter((stretch) => stretch.decisions.length === 0);
  out.push(`MISSED: of ${finished.length} turns the caller had finished, the detector never got to sure on ${neverSure.length}, and not even to likely on ${neverLikely.length}.`);
  const why = new Map<string, number>();
  for (const stretch of neverSure) {
    const reason = stretch.decisions.length === 0 ? 'no words from the live transcriber in time, or words that broke off' : `only likely: words "${stretch.decisions.at(-1)!.shape}"`;
    why.set(reason, (why.get(reason) ?? 0) + 1);
  }
  for (const [reason, count] of [...why].sort((a, b) => b[1] - a[1])) out.push(`  ${String(count).padStart(3)}  ${reason}`);
  return out.join('\n');
}

/** Every stretch of one call, a line each: for reading a call against its report. */
export function describeCall(call: CallEndpoints): string {
  const out = [`${call.file}: usual pause ${call.medianPauseMs ?? 'n/a'} ms, ${call.rhythmMs} ms added for rhythm by the end`];
  for (const stretch of call.stretches) {
    if (stretch.voicedMs < 200 && stretch.decisions.length === 0) continue;
    const made = stretch.decisions.map((decision) => `${decision.band}@${decision.quietMs}${stretch.commitT !== null ? ` (${stretch.commitT - decision.t} ms before OpenAI)` : ''}`).join(', ') || 'left to OpenAI';
    const wrong = stretch.decisions.map((decision) => falseEnd(stretch, decision)).find(Boolean);
    out.push(
      `  ${(stretch.startMs / 1000).toFixed(1).padStart(6)} s  ${(stretch.action ?? '-').padEnd(24)} "${stretch.transcript ?? ''}"  [${stretch.decisions.at(-1)?.shape ?? 'none'}: "${stretch.decisions.at(-1)?.words ?? ''}"]  ${made}${wrong ? `  FALSE END, went on after ${wrong.afterMs} ms${wrong.certain ? '' : ' (likely)'}` : ''}`,
    );
  }
  return out.join('\n');
}
