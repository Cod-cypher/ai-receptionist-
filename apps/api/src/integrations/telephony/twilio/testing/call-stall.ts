/**
 * The stall rule of the live transcriber (AI_REALTIME_ENDPOINT=own), played
 * over recorded journals: Deepgram's own audio position more than
 * STALL_BEHIND_MS behind the audio sent to it, or more than
 * STALL_BACKLOG_BYTES waiting in the socket.
 *
 * What a journal can say of Deepgram's position. It keeps the results that
 * have words, its speech onsets, and (calls in own mode) a health entry once
 * a second with the position as the provider last reported it, empty results
 * included. Each places Deepgram: the end of the audio a result is about, or
 * where speech began. When one arrives, the audio sent by then less that
 * place is how far behind Deepgram is. Between them a journal of an older
 * call knows nothing, so the rule is judged at each arrival, and from the
 * health entries where there are any.
 */

import type { JournalEntry } from '../../../realtime/journal/call-journal';

/** Deepgram this far behind the audio sent to it has stalled. */
export const STALL_BEHIND_MS = 3_000;
/** Audio waiting in the socket past which it has stalled: 2 s of μ-law. */
export const STALL_BACKLOG_BYTES = 16_000;

const record = (value: unknown): Record<string, unknown> => (typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {});
const num = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);

export interface Placing {
  /** Where the caller's audio had got to when it arrived. */
  atMs: number;
  /** Where Deepgram had got to, in the caller's audio. */
  heardMs: number;
  behindMs: number;
  backlogBytes: number | null;
  what: string;
}

/** Every time the journal places Deepgram in the audio, in order. */
export function placings(entries: readonly JournalEntry[]): Placing[] {
  const out: Placing[] = [];
  let callerBytes = 0;
  let origin: number | null = null;
  for (const entry of entries) {
    const data = record(entry.data);
    if (entry.dir === 'in' && entry.source === 'twilio' && entry.name === 'media') callerBytes += num(data.bytes) ?? 0;
    if (entry.dir !== 'in' || entry.source !== 'stt') continue;
    const atMs = callerBytes / 8;
    if (entry.name === 'opened') {
      // A connection opened again after a stall counts from the frames it was sent first.
      origin = origin === null ? atMs : atMs - num(data.replayMs)! || atMs;
      continue;
    }
    if (entry.name === 'health') {
      const sent = num(data.sentMs);
      const heard = num(data.heardMs);
      if (sent !== undefined && heard !== undefined) out.push({ atMs, heardMs: atMs - (sent - heard), behindMs: sent - heard, backlogBytes: num(data.backlogBytes) ?? null, what: 'health' });
      continue;
    }
    if (origin === null) continue;
    const meta = record(data.meta);
    const end = entry.name === 'onSpeechStarted' ? num(meta.atMs) : num(meta.endMs);
    if (end === undefined) continue;
    out.push({ atMs, heardMs: origin + end, behindMs: atMs - (origin + end), backlogBytes: null, what: entry.name });
  }
  return out;
}

/** Deepgram this close behind the audio sent has worked through what was queued while its connection opened. */
export const CAUGHT_UP_MS = 1_000;

/**
 * The times the rule fires: each time Deepgram goes from within the bounds
 * to past one of them. Nothing is judged on a connection until it has
 * caught up once (`CAUGHT_UP_MS`): what is queued while it opens is sent
 * the instant it opens, and Deepgram works through it for some seconds
 * after (2 to 3.5 s behind at the start of real calls, and on time by 15 s).
 * A connection opened again starts over. The health entries' own figure of
 * how far behind is not used: it counts only results with words, and runs
 * behind through every silence.
 */
export function stallsFired(placed: readonly Placing[], openings: readonly number[] = []): Placing[] {
  const fired: Placing[] = [];
  let stalled = false;
  let caughtUp = false;
  let opening = 0;
  for (const placing of placed) {
    while (opening < openings.length && openings[opening]! <= placing.atMs) {
      opening += 1;
      caughtUp = false;
    }
    // A speech onset says where speech began, which Deepgram can say some time after: not how far it has got.
    if (placing.what === 'onSpeechStarted') continue;
    if (placing.what !== 'health' && placing.behindMs <= CAUGHT_UP_MS) caughtUp = true;
    if (!caughtUp) continue;
    const behind = placing.what === 'health' ? 0 : placing.behindMs;
    const over = behind > STALL_BEHIND_MS || (placing.backlogBytes ?? 0) > STALL_BACKLOG_BYTES;
    if (over && !stalled) fired.push(placing);
    stalled = over;
  }
  return fired;
}

/** Where each connection after the first was opened, in the caller's audio. */
export function openingsOf(entries: readonly JournalEntry[]): number[] {
  const out: number[] = [];
  let callerBytes = 0;
  let first = true;
  for (const entry of entries) {
    if (entry.dir === 'in' && entry.source === 'twilio' && entry.name === 'media') callerBytes += num(record(entry.data).bytes) ?? 0;
    if (entry.dir === 'in' && entry.source === 'stt' && entry.name === 'opened') {
      if (!first) out.push(callerBytes / 8);
      first = false;
    }
  }
  return out;
}
