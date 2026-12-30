import { describe, expect, it } from 'vitest';

import { layersReport, slowLayer, stageLine, turnLayers, waits, worstLayer, type LoggedEntry } from './stages';

describe('which layer a slow turn is put down to', () => {
  // Real call 3008c30e, turn 20: the sentence was ready at 2.3 s and the voice took 1.9 s more.
  const voice = { turnEnd: 312, sttFinal: 630, wordsIn: 631, clerkDone: 1603, modelAsked: 1604, modelFirstText: 2214, firstSentenceApproved: 2285, voiceAsked: 2286, voiceFirstAudio: 4214, firstFrameSent: 4214 };

  it('names the one furthest over its usual, not simply the longest', () => {
    expect(slowLayer(voice)).toEqual({ layer: 'voice', ms: 1928 });
    expect(slowLayer({ turnEnd: 1504, wordsIn: 1829, clerkDone: 1872, voiceAsked: 1945, voiceFirstAudio: 2617, firstFrameSent: 2617 })?.layer).toBe('turn end');
  });

  it('counts every ms once, for one layer', () => {
    expect(Object.values(waits(voice)).reduce((a, b) => a + b, 0)).toBe(voice.firstFrameSent);
    // The model was asked ahead, before the words were settled: its time before that is not counted twice.
    expect(Object.values(waits({ ...voice, modelAsked: 313, modelFirstText: 900 })).reduce((a, b) => a + b, 0)).toBe(voice.firstFrameSent);
  });

  it('puts the wait for the small model down to reading, not to our own code (3008c30e turn 14)', () => {
    const spent = waits({ turnEnd: 256, wordsIn: 626, clerkDone: 729, verdictIn: 1747, firstSentenceApproved: 1789, voiceFirstAudio: 1794, firstFrameSent: 1794 });
    expect(spent.reading).toBe(1121);
    expect(spent['our code']).toBe(42);
  });

  it('says nothing of a turn that was quick, or that had no reply', () => {
    expect(slowLayer({ ...voice, voiceFirstAudio: 2400, firstFrameSent: 2400 })).toBeNull();
    expect(slowLayer({ turnEnd: 300, wordsIn: 600 })).toBeNull();
    expect(worstLayer({ turnEnd: 300 })).toBeNull();
    expect(stageLine({ turnEnd: 300 })).toBe('nothing said | turn end 300');
  });
});

describe('a call read back from its journal', () => {
  const at = 1_000_000;
  const entry = (t: number, source: string, name: string, data: unknown): LoggedEntry => ({ t: at + t, source, name, data });
  const entries = [
    entry(300, 'cascade', 'turn', { turn: 1 }),
    entry(610, 'stt', 'onSettledSegment', { text: 'I need a tow.' }),
    entry(1400, 'voice', 'speak', { id: 'r1' }),
    entry(3500, 'cascade', 'timing', { turn: 1, words: 'I need a tow.', fromLastSoundMs: { turnEnd: 300, wordsIn: 612, clerkDone: 1399, firstSentenceApproved: 1399, voiceFirstAudio: 3400, firstFrameSent: 3400 } }),
    entry(6000, 'cascade', 'turn', { turn: 2 }),
    entry(6100, 'cascade', 'only a blip', { turn: 2 }),
    entry(8000, 'cascade', 'turn', { turn: 3 }),
    entry(8500, 'text', 'extract failed', { turn: 3, error: '402 no credit' }),
  ];

  it('fills in what an older journal did not time, and lists every turn', () => {
    const turns = turnLayers(entries);
    expect(turns.map((one) => one.turn)).toEqual([1, 2, 3]);
    expect(turns[0]!.stages).toMatchObject({ sttFinal: 610, voiceAsked: 1400 });
    expect(turns[0]!.lastSoundAt).toBe(at);
    expect(turns[1]!.unanswered).toMatch(/noise/);
    expect(turns[2]).toMatchObject({ unanswered: 'the call ended first', failures: [{ layer: 'reading', what: 'saving failed: 402 no credit' }] });
  });

  it('opens with the answer: who was slow, and what broke', () => {
    const report = layersReport(turnLayers(entries));
    expect(report).toMatch(/3 caller turns, 1 answered/);
    expect(report).toMatch(/voice \(text to speech\): 1 \(turn 1\)/);
    expect(report).toMatch(/turn 3, reading the line \(small models\): saving failed/);
  });
});
