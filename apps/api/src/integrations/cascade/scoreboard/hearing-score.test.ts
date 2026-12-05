import { describe, expect, it } from 'vitest';

import { keyHeard, loadTruth, normalisedWords, tallyHearing } from './hearing-score';

describe('the hearing scoreboard (B7)', () => {
  it('compares words with numbers said either way and a name with its possessive', () => {
    expect(normalisedWords('I am at fifty seventh.')).toContain('57');
    expect(normalisedWords('Seventy-seventh')).toContain('77');
    expect(normalisedWords("It's twenty twenty seven Sudan.")).toContain('2027');
    expect(normalisedWords('one hundred seventy third street')).toContain('173');
    expect(keyHeard('173rd', normalisedWords('I am at 173rd Street.'))).toBe(true);
    expect(keyHeard('Michael', normalisedWords('St Michaels Avenue'))).toBe(true);
    expect(keyHeard('sedan', normalisedWords("It's 2027 Sudan."))).toBe(false);
  });

  it('scores the important words found, and the turns with all of them', () => {
    const truth = [{ call: 'a', turn: 1, keys: ['Toyota', 'Corolla'], basis: '', certain: true }];
    expect(tallyHearing(truth, new Map([['a:1', "It's a Toyota Corolla."]]))).toEqual({ turns: 1, keys: 2, right: 2, turnsRight: 1 });
    expect(tallyHearing(truth, new Map([['a:1', 'Itzaqrola']]))).toEqual({ turns: 1, keys: 2, right: 0, turnsRight: 0 });
  });

  it('has a basis for every turn it holds as known', () => {
    for (const one of loadTruth()) expect(one.basis.length, `${one.call} ${one.turn}`).toBeGreaterThan(0);
  });
});

describe('street numbers split by the transcriber (hearing scoreboard, 5 December 2026)', () => {
  it('joins "20 7th", "50 seventh" and "1 73rd", and leaves numbers that are two', async () => {
    const { joinSplitOrdinals } = await import('../fragments');
    expect(joinSplitOrdinals("I'm in Saint John's 20 7th Street on Michael Avenue.")).toBe("I'm in Saint John's 27th Street on Michael Avenue.");
    // An ordinal in words after a number may be a house on that street (real call 40098d72: "I am in 70 ... Second Street"): kept.
    expect(joinSplitOrdinals('I am at 50 seventh.')).toBe('I am at 50 seventh.');
    expect(joinSplitOrdinals('I am in 70 Second Street on Broadway Avenue.')).toBe('I am in 70 Second Street on Broadway Avenue.');
    expect(joinSplitOrdinals("I'm at 1 73rd Street.")).toBe("I'm at 173rd Street.");
    expect(joinSplitOrdinals('It is 25 7th Street')).toBe('It is 25 7th Street');
    expect(joinSplitOrdinals('a 2019 Camry')).toBe('a 2019 Camry');
  });
});
