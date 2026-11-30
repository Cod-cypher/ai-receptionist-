import { describe, expect, it } from 'vitest';

import { falseEnd, summarise, wentOn, wordsAfter, type CallTurns, type TurnEnds } from './call-turns';

function turn(ends: Partial<TurnEnds['ends']>, voiced: Array<[number, number]>, extra: Partial<TurnEnds> = {}): TurnEnds {
  return {
    call: 'test',
    turn: 1,
    transcript: 'It is a Honda Civic.',
    action: 'ASK_VEHICLE',
    startMs: 1_000,
    placed: true,
    endedBefore: [],
    openAiEndMs: 3_000,
    lastVoicedMs: voiced.at(-1)![1],
    ends: { a: 3_000, b: null, c: null, d: null, ...ends },
    voiced,
    asked: [],
    liveWords: [
      { fromMs: 1_000, toMs: 1_300, text: 'It' },
      { fromMs: 1_300, toMs: 1_500, text: 'is' },
      { fromMs: 1_800, toMs: 2_000, text: 'Civic.' },
    ],
    ...extra,
  };
}

describe('when a way would have ended a turn', () => {
  it('counts an end false when the caller voiced more of the turn after it', () => {
    const paused = turn({ c: 1_600 }, [
      [1_000, 1_500],
      [1_800, 2_000],
    ]);
    expect(falseEnd(paused, 'c')).toBe(true);
    expect(wentOn(paused, 'c')).toEqual({ afterMs: 200, voicedAfterMs: 200 });
    expect(wordsAfter(paused, 'c')).toBe('words after: "Civic."');
    // OpenAI's own end is never false: the turn is what it made it.
    expect(falseEnd(paused, 'a')).toBe(false);
  });

  it('does not count an end after the last voice, or one within a frame of it', () => {
    const done = turn({ b: 2_500, c: 2_015 }, [[1_000, 2_000]]);
    expect(falseEnd(done, 'b')).toBe(false);
    expect(falseEnd(done, 'c')).toBe(false);
  });

  it('times true ends from the last voice, falls back to OpenAI where a way left the turn, and leaves false ends untimed', () => {
    const calls: CallTurns[] = [
      {
        call: 'test',
        turns: [turn({ c: 2_500 }, [[1_000, 2_000]]), turn({}, [[1_000, 2_000]]), turn({ c: 1_600 }, [[1_000, 1_500], [1_800, 2_000]])],
        whilePlaying: { frames: 0, both: 0, gaugeOnly: 0, sileroOnly: 0, neither: 0 },
        sileroMs: [],
        smartTurnMs: [],
        audioMatches: true,
      },
    ];
    expect(summarise(calls, 'c')).toEqual({ turns: 3, ownEnds: 2, falseEnds: 1, endedMs: [500, 1_000], ownEndedMs: [500] });
    expect(summarise(calls, 'a')).toEqual({ turns: 3, ownEnds: 0, falseEnds: 0, endedMs: [1_000, 1_000, 1_000], ownEndedMs: [] });
  });
});
