/**
 * The check of where each provider's audio positions lie in the gateway's own
 * timeline (`call-positions.ts`), on calls whose answer is known: a simulated
 * call, where both providers count from the gateway's first frame to them,
 * and the same call with one provider's count made wrong.
 */

import { describe, expect, it } from 'vitest';

import type { JournalEntry } from '../../../realtime/journal/call-journal';
import { checkPositions, describePositions, positionVerdict } from './call-positions';
import { AS_ON_A_REAL_CALL, NORMAL_TOWING_REQUEST } from './realistic-scenarios';
import { STEADY_TRANSCRIBER, runSimulatedCall } from './simulated-call';

const TIMEOUT = 120_000;
const fields = (value: unknown): Record<string, unknown> => (value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {});

/** The journal with every position of one provider's results changed by `change`. */
function withPositions(entries: readonly JournalEntry[], source: 'stt' | 'model', change: (meta: Record<string, unknown>, entry: JournalEntry) => Record<string, unknown> | null): JournalEntry[] {
  return entries.map((entry) => {
    const meta = fields(entry.data).meta;
    if (entry.dir !== 'in' || entry.source !== source || meta === undefined) return entry;
    const changed = change(fields(meta), entry);
    const { meta: _meta, ...rest } = fields(entry.data);
    return { ...entry, data: changed ? { ...rest, meta: changed } : rest };
  });
}
const shifted = (meta: Record<string, unknown>, by: number): Record<string, unknown> => ({
  ...meta,
  ...(typeof meta.startMs === 'number' ? { startMs: meta.startMs + by, endMs: Number(meta.endMs) + by } : {}),
  ...(typeof meta.audioStartMs === 'number' ? { audioStartMs: meta.audioStartMs + by } : {}),
  ...(typeof meta.audioEndMs === 'number' ? { audioEndMs: meta.audioEndMs + by } : {}),
  ...(Array.isArray(meta.words) ? { words: meta.words.map((word) => ({ ...fields(word), startMs: Number(fields(word).startMs) + by, endMs: Number(fields(word).endMs) + by })) } : {}),
});

describe('where each provider places the caller audio, against the gateway\'s own timeline', () => {
  const call = () => runSimulatedCall(NORMAL_TOWING_REQUEST, { seed: 3, ...AS_ON_A_REAL_CALL, liveWords: STEADY_TRANSCRIBER });

  it('finds both providers consistent with one origin on a call where they are, and reports every turn\'s end', { timeout: TIMEOUT }, async () => {
    const report = checkPositions((await call()).journal!.entries, 'simulated');
    expect(positionVerdict(report.deepgram)).toBe('consistent');
    expect(report.deepgram.onSound).toBeGreaterThanOrEqual(0.9);
    expect(['consistent', 'roughly']).toContain(positionVerdict(report.openai));
    for (const check of [report.openai, report.deepgram]) {
      expect(check.placed).toBeGreaterThan(0);
      expect(check.outOfRange).toBe(0);
      // Both streams begin with the call's first audio to them: within a few frames of the start of the timeline.
      expect(Math.abs(check.originMs!)).toBeLessThanOrEqual(400);
    }
    // Each turn: told its speech had stopped after the last sound, committed after that, and its reply asked for after that.
    expect(report.turns.length).toBeGreaterThanOrEqual(6);
    for (const turn of report.turns) {
      if (turn.lastSoundAt !== null && turn.speechStoppedAt !== null) expect(turn.speechStoppedAt).toBeGreaterThan(turn.lastSoundAt);
      expect(turn.committedAt!).toBeGreaterThanOrEqual(turn.speechStoppedAt!);
      if (turn.replyRequestedAt !== null) expect(turn.replyRequestedAt).toBeGreaterThanOrEqual(turn.committedAt!);
      if (turn.firstReplyAudioAt !== null) expect(turn.firstReplyAudioAt).toBeGreaterThan(turn.replyRequestedAt!);
      // The quiet the detector kept inside the turn is about its setting, and the word of it came after that audio had.
      if (turn.quietInsideTurnMs !== null) expect(turn.quietInsideTurnMs).toBeGreaterThan(200);
      if (turn.decisionToWordMs !== null) expect(turn.decisionToWordMs).toBeGreaterThanOrEqual(0);
    }
    const said = describePositions(report);
    expect(said).toContain('Call simulated');
    expect(said).toContain('never against the other');
    expect(said).toContain('Not known from any journal');
  });

  it('finds a provider whose count slipped part-way through the call not consistent, and leaves the other as it was', { timeout: TIMEOUT }, async () => {
    const entries = (await call()).journal!.entries;
    const half = entries[Math.floor(entries.length / 2)]!.seq;
    // From half-way, the live transcriber's count is three seconds short: audio it was given and never sent. (The simulated
    // caller's speech is one unbroken sound a line, so a slip shorter than a line still lands mostly on sound; a real voice
    // has gaps between its words, and shows a slip of 200 ms: see the report of a real call.)
    const slipped = withPositions(entries, 'stt', (meta, entry) => (entry.seq > half ? shifted(meta, -3_000) : meta));
    const before = checkPositions(entries, 'simulated');
    const report = checkPositions(slipped, 'simulated');
    // Either its words no longer sit on the sound at any one origin, or the origin that fits puts them past the audio received.
    expect(report.deepgram.onSound! < before.deepgram.onSound! - 0.1 || report.deepgram.outOfRange > 0).toBe(true);
    expect(positionVerdict(before.deepgram)).toBe('consistent');
    expect(positionVerdict(report.deepgram)).not.toBe('consistent');
    // OpenAI's positions were not touched, and are judged on their own.
    expect(report.openai).toEqual(before.openai);
  });

  it('counts positions that lie past the audio received, and results sent twice or after their stretch was settled', { timeout: TIMEOUT }, async () => {
    const entries = (await call()).journal!.entries;
    const ahead = checkPositions(withPositions(entries, 'stt', (meta) => shifted(meta, 60_000)), 'simulated');
    expect(ahead.deepgram.outOfRange).toBeGreaterThan(0);
    expect(positionVerdict(ahead.deepgram)).toBe('not');

    // The first settled result again, and a running text of its stretch after it.
    const settled = entries.find((entry) => entry.dir === 'in' && entry.source === 'stt' && entry.name === 'onSettledSegment')!;
    const again: JournalEntry = { ...settled, seq: settled.seq + 0.1 };
    const stale: JournalEntry = { ...settled, seq: settled.seq + 0.2, name: 'onInterimTranscript' };
    const doubled = [...entries, again, stale].sort((a, b) => a.seq - b.seq);
    const report = checkPositions(doubled, 'simulated');
    expect(report.deepgram.duplicated).toBe(1);
    expect(report.deepgram.stale).toBe(1);
  });

  it('says so when a journal has no positions, and checks nothing', { timeout: TIMEOUT }, async () => {
    const entries = (await call()).journal!.entries;
    const bare = withPositions(withPositions(entries, 'stt', () => null), 'model', () => null);
    const report = checkPositions(bare, 'simulated');
    expect(report.openai).toMatchObject({ placed: 0, originMs: null, onSound: null });
    expect(report.deepgram).toMatchObject({ placed: 0, originMs: null, onSound: null });
    expect(report.deepgram.unplaced).toBeGreaterThan(0);
    expect(positionVerdict(report.deepgram)).toBe('unchecked');
    // What is measured by the gateway's clock alone is still reported; the two inferred figures are not.
    expect(report.turns.every((turn) => turn.quietInsideTurnMs === null && turn.decisionToWordMs === null)).toBe(true);
    expect(report.turns.some((turn) => turn.speechStoppedAt !== null && turn.committedAt !== null)).toBe(true);
    expect(describePositions(report)).toContain('cannot be told apart in this journal');
  });

  it('marks a settled result with no words of its own that lies across the end of a turn as ambiguous', { timeout: TIMEOUT }, async () => {
    const entries = (await call()).journal!.entries;
    const stops = entries.filter((entry) => entry.dir === 'in' && entry.source === 'model' && entry.name === 'onSpeechStopped');
    const edge = Number(fields(fields(stops[1]!.data).meta).audioEndMs);
    const origin = checkPositions(entries, 'simulated').openai.originMs!;
    const settled = entries.find((entry) => entry.dir === 'in' && entry.source === 'stt' && entry.name === 'onSettledSegment')!;
    // One settled result, in the transcriber's count, from 600 ms before that turn's end to 600 ms after, and no word positions.
    const across: JournalEntry = { ...settled, seq: stops[1]!.seq + 0.5, t: stops[1]!.t + 2_000, data: { text: 'one stretch across two turns', meta: { startMs: edge + origin - 600, endMs: edge + origin + 600, isFinal: true } } };
    const report = checkPositions([...entries, across].sort((a, b) => a.seq - b.seq), 'simulated');
    expect(report.deepgram.ambiguous).toBeGreaterThanOrEqual(1);
  });
});
