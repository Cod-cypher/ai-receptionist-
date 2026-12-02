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

/** The times the rule fires: each time Deepgram goes from within the bounds to past one of them. */
export function stallsFired(placed: readonly Placing[]): Placing[] {
  const fired: Placing[] = [];
  let stalled = false;
  for (const placing of placed) {
    const over = placing.behindMs > STALL_BEHIND_MS || (placing.backlogBytes ?? 0) > STALL_BACKLOG_BYTES;
    if (over && !stalled) fired.push(placing);
    stalled = over;
  }
  return fired;
}
