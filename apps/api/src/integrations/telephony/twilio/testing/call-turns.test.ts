import { describe, expect, it } from 'vitest';

import { CEILING_MS, ceilingOf, echoOf, holdOf, isFalseEnd, withCeiling, type Turn, type WayTurn } from './call-turns';

function turn(voiced: Array<[number, number]>, action: string | null = 'ASK_VEHICLE'): Turn {
  return {
    call: 'test',
    index: 1,
    transcript: 'It is a Honda Civic.',
    action,
    previousEndMs: 0,
    startMs: 1_000,
    openAiEndMs: 4_000,
    placed: true,
    lastVoicedMs: voiced.at(-1)![1],
    voiced,
    firstWordMs: 1_400,
  };
}

describe('when a way would have ended a turn', () => {
  it('counts an end false when the caller voiced more of the turn after it, and not one within a frame of their last voice', () => {
    const paused = turn([
      [1_000, 1_500],
      [1_800, 2_000],
    ]);
    expect(isFalseEnd({ turn: paused, endMs: 1_600 })).toBe(true);
    expect(isFalseEnd({ turn: paused, endMs: 2_015 })).toBe(false);
    // OpenAI's own end is never false: the turn is what it made it.
    expect(isFalseEnd({ turn: paused, endMs: null })).toBe(false);
  });

  it('holds a turn open on an unsure answer to a question thought over, broken-off words, or part of a number', () => {
    expect(holdOf('ASK_VEHICLE', "I don't know", 'other')).toBe("don't know");
    expect(holdOf('CONFIRM_CALLBACK_NUMBER', "I don't know", 'other')).toBeNull();
    expect(holdOf('ASK_LOCATION', 'I am at the', 'unfinished')).toBe('unfinished');
    expect(holdOf('ASK_LOCATION', 'um', 'hesitation')).toBe('hesitation');
    expect(holdOf('ASK_CALLBACK_NUMBER', 'five five five, two one', 'other')).toBe('part of a number');
    expect(holdOf('ASK_CALLBACK_NUMBER', '555 212 3434', 'other')).toBeNull();
    expect(holdOf('ASK_VEHICLE', "It's a Honda Civic.", 'whole')).toBeNull();
  });

  it('gives a yes-or-no question 800 ms, an address or a number 1.8 s, and anything else 1.2 s', () => {
    expect(ceilingOf('AWAIT_CONFIRMATION', false)).toBe(CEILING_MS.yesNo);
    expect(ceilingOf('ASK_LOCATION_DETAIL', false)).toBe(CEILING_MS.long);
    expect(ceilingOf('ASK_VEHICLE', true)).toBe(CEILING_MS.long);
    expect(ceilingOf('ASK_VEHICLE', false)).toBe(CEILING_MS.default);
  });

  it('ends at the ceiling when nothing ended the turn sooner, at the first quiet long enough, and at the rule when it was sooner', () => {
    const done = turn([[1_000, 2_000]]);
    expect(withCeiling({ turn: done, endMs: null }).endMs).toBe(2_000 + CEILING_MS.default);
    expect(withCeiling({ turn: done, endMs: 2_400 }).endMs).toBe(2_400);
    // Smart Turn too slow on the turn: the ceiling, not its answer.
    expect(withCeiling({ turn: done, endMs: 2_400, slow: true } as WayTurn).endMs).toBe(2_000 + CEILING_MS.default);
    const pausing = turn([
      [1_000, 1_500],
      [2_900, 3_200],
    ]);
    expect(withCeiling({ turn: pausing, endMs: null }).endMs).toBe(1_500 + CEILING_MS.default);
  });
});

describe('telling echo from the caller', () => {
  /** Noise that is no shift of any other: a hash of the position and a seed. */
  const noise = (n: number, seed: number) =>
    Int16Array.from({ length: n }, (_, i) => {
      const h = Math.sin(i * 12.9898 + seed * 78.233) * 43_758.5453;
      return Math.round((h - Math.floor(h) - 0.5) * 16_000);
    });

  it("finds the receptionist's own audio coming back, at its delay", () => {
    const played = noise(40_000, 1);
    const caller = new Int16Array(40_000);
    // What was played, 150 ms later and at a third of the level.
    for (let t = 1_200; t < 40_000; t += 1) caller[t] = Math.round(played[t - 1_200]! / 3);
    const echo = echoOf(caller, played, 4_000, 4_400);
    expect(echo.ncc).toBeGreaterThan(0.95);
    expect(echo.lagMs).toBe(150);
  });

  it('scores low on sound that is not what was played', () => {
    const echo = echoOf(noise(40_000, 2), noise(40_000, 3), 4_000, 4_400);
    expect(echo.ncc).toBeLessThan(0.3);
  });
});
