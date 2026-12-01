import { describe, expect, it } from 'vitest';

import type { JournalEntry } from '../../../realtime/journal/call-journal';
import { CEILINGS_A, CEILINGS_B, ceilingFor, isStrongVoice, openOf, stalls, sttLags, type Segment } from './call-gate';

function segment(over: Partial<Segment>): Segment {
  return { call: 'test', startMs: 1_000, lastSpeechMs: 1_400, askMs: 1_528, bufferFromMs: 0, lengthMs: 400, sileroMean: 0.8, peakDb: -25, firstWordMs: null, words: '', levelDb: -22, ...over };
}

describe('the gate for opening a turn', () => {
  const strong = { p: 0.7, l: 350, d: 10 };

  it('opens on a word placed in the segment, when it arrives', () => {
    expect(openOf(segment({ firstWordMs: 1_700 }), { words: true, strong: null })).toEqual({ atMs: 1_700, by: 'words' });
    expect(openOf(segment({}), { words: true, strong: null })).toBeNull();
  });

  it('does not take a word that arrives more than 2 s after the sound', () => {
    expect(openOf(segment({ firstWordMs: 3_500 }), { words: true, strong: null })).toBeNull();
  });

  it('opens on strong voice at the ask: long enough, sure enough, and near the caller’s own level', () => {
    expect(openOf(segment({}), { words: true, strong })).toEqual({ atMs: 1_528, by: 'strong voice' });
    expect(isStrongVoice(segment({ sileroMean: 0.65 }), strong)).toBe(false);
    expect(isStrongVoice(segment({ lengthMs: 300 }), strong)).toBe(false);
    expect(isStrongVoice(segment({ peakDb: -33 }), strong)).toBe(false);
  });

  it('uses -35 dBFS before the caller’s level is known', () => {
    expect(isStrongVoice(segment({ levelDb: null, peakDb: -34 }), strong)).toBe(true);
    expect(isStrongVoice(segment({ levelDb: null, peakDb: -36 }), strong)).toBe(false);
  });

  it('takes whichever opens first', () => {
    expect(openOf(segment({ firstWordMs: 1_300 }), { words: true, strong })).toEqual({ atMs: 1_300, by: 'words' });
  });
});

describe('the ceilings', () => {
  it('give yes/no questions the shortest and the location and number the longest', () => {
    expect(ceilingFor(CEILINGS_A, 'AWAIT_CONFIRMATION')).toBe(800);
    expect(ceilingFor(CEILINGS_A, 'ASK_VEHICLE')).toBe(1_000);
    expect(ceilingFor(CEILINGS_B, 'ASK_CALLBACK_NUMBER')).toBe(1_800);
  });
});

describe("the live transcriber's lag", () => {
  const entry = (name: string, source: string, data: unknown): JournalEntry => ({ seq: 0, t: 0, dir: 'in', source, name, data }) as JournalEntry;
  const media = (ms: number) => entry('media', 'twilio', { bytes: ms * 8 });

  it('is where the audio had got to when a result came, minus where its last word ends', () => {
    const lags = sttLags([
      media(1_000),
      entry('opened', 'stt', {}),
      media(2_000),
      entry('onInterimTranscript', 'stt', { text: 'my car', meta: { startMs: 0, endMs: 1_800, words: [{ word: 'my', startMs: 1_200, endMs: 1_400 }, { word: 'car', startMs: 1_400, endMs: 1_700 }] } }),
      media(500),
      entry('onSettledSegment', 'stt', { text: 'my car', meta: { startMs: 0, endMs: 1_900 } }),
    ]);
    expect(lags.map((lag) => [lag.kind, lag.lastWordMs, lag.lagMs])).toEqual([
      ['interim', 2_700, 300],
      ['final', 2_900, 600],
    ]);
  });

  it('finds a stall: from the last result on time until one is on time again, or the call ends', () => {
    const lag = (lastWordMs: number, lagMs: number) => ({ kind: 'final' as const, arrivedMs: lastWordMs + lagMs, lastWordMs, lagMs, text: '' });
    expect(stalls([lag(10_000, 300), lag(12_000, 20_000), lag(15_000, 25_000)], 60_000)).toEqual([{ fromMs: 10_000, toMs: 60_000, worstMs: 25_000 }]);
    expect(stalls([lag(10_000, 300), lag(12_000, 8_000), lag(30_000, 400)], 60_000)).toEqual([{ fromMs: 10_000, toMs: 30_000, worstMs: 8_000 }]);
  });
});
