import { describe, expect, it } from 'vitest';

import { ownCleared, ownSent, textOf, withoutOwnWords, type HeardWord, type OwnVoice } from './own-voice';

/** Words said one after another from `fromMs`, each `eachMs` long with `gapMs` between. */
function said(text: string, fromMs: number, eachMs = 250, gapMs = 50): HeardWord[] {
  return text.split(' ').map((word, index) => ({ word, startMs: fromMs + index * (eachMs + gapMs), endMs: fromMs + index * (eachMs + gapMs) + eachMs }));
}

/** A whole line sent at once at `atMs`, `ms` long. */
function played(log: OwnVoice, key: string, text: string, atMs: number, ms: number): OwnVoice {
  return ownSent(log, { key, text, fromByte: 0, toByte: ms * 8, atMs });
}

describe('the log of what played', () => {
  it('keeps a line sent in pieces as one stretch, played in real time from the first', () => {
    let log = ownSent([], { key: 'r1', text: 'Where are you?', fromByte: 0, toByte: 1600, atMs: 10_000 });
    log = ownSent(log, { key: 'r1', text: 'Where are you?', fromByte: 1600, toByte: 4800, atMs: 10_020 });
    expect(log).toEqual([{ key: 'r1', text: 'Where are you?', fromMs: 10_000, toMs: 10_600, offsetMs: 0, audioMs: 600 }]);
  });

  it('puts a line sent while another is still playing behind it', () => {
    let log = played([], 'ack', 'Okay.', 5_000, 400);
    log = played(log, 'r2', 'Where are you?', 5_100, 800);
    expect(log[1]).toMatchObject({ key: 'r2', fromMs: 5_400, toMs: 6_200 });
  });

  it('ends at the clear what had not played, and drops what had not begun', () => {
    let log = played([], 'r1', 'Is it a tow you need, or something else?', 1_000, 3_000);
    log = played(log, 'r2', 'Where are you?', 1_500, 800);
    log = ownCleared(log, 2_000);
    expect(log).toEqual([{ key: 'r1', text: 'Is it a tow you need, or something else?', fromMs: 1_000, toMs: 2_000, offsetMs: 0, audioMs: 3_000, cut: true }]);
  });

  it('starts a new stretch when a paused line is taken up again', () => {
    let log = played([], 'r1', 'Is it a tow you need, or something else?', 1_000, 3_000);
    log = ownCleared(log, 2_000);
    log = ownSent(log, { key: 'r1', text: 'Is it a tow you need, or something else?', fromByte: 6_400, toByte: 24_000, receivedBytes: 24_000, atMs: 2_600 });
    expect(log[1]).toMatchObject({ key: 'r1', fromMs: 2_600, toMs: 4_800, offsetMs: 800 });
  });

  it('starts a new stretch when the voice fell behind the line', () => {
    let log = ownSent([], { key: 'r1', text: 'One. Two.', fromByte: 0, toByte: 1_600, atMs: 1_000 });
    log = ownSent(log, { key: 'r1', text: 'One. Two.', fromByte: 1_600, toByte: 3_200, atMs: 1_900 });
    expect(log.map((one) => [one.fromMs, one.toMs])).toEqual([
      [1_000, 1_200],
      [1_900, 2_100],
    ]);
  });
});

describe("the receptionist's own words in the caller's", () => {
  it('real browser call 05cc3f4e: "Go ahead. Where?", said 1.5 s after the recording "Go ahead." had played, is the caller\'s', () => {
    // From the journal, in the caller's audio clock: the recording went out whole at 40240 (673.5 ms of it), and the
    // transcriber placed the turn's words as below.
    const heard: HeardWord[] = [
      { word: 'You', startMs: 37_140, endMs: 37_460 },
      { word: 'sound', startMs: 37_460, endMs: 37_780 },
      { word: 'old,', startMs: 37_780, endMs: 38_260 },
      { word: 'then.', startMs: 38_260, endMs: 38_420 },
      { word: 'Go', startMs: 42_410, endMs: 42_650 },
      { word: 'ahead.', startMs: 42_650, endMs: 42_970 },
      { word: 'Where?', startMs: 42_970, endMs: 43_130 },
    ];
    const log = ownSent([], { key: 'filler-5', text: 'Go ahead.', fromByte: 0, toByte: 5_388, atMs: 40_240 });
    expect(log[0]).toMatchObject({ fromMs: 40_240, toMs: 40_913.5 });
    const { kept, removed } = withoutOwnWords(heard, log);
    expect(textOf(kept)).toBe('You sound old, then. Go ahead. Where?');
    expect(removed).toEqual([]);
  });

  it('a short recording played while the caller talks, heard in the middle of their line, is taken out', () => {
    // "You sound old, then." … the recording "Go ahead." plays … "Where?"
    const heard = [...said('You sound old, then.', 20_000), ...said('Go ahead.', 21_500), ...said('Where?', 22_400)];
    const log = played([], 'filler-3', 'Go ahead.', 21_350, 620);
    const { kept, removed } = withoutOwnWords(heard, log);
    expect(textOf(kept)).toBe('You sound old, then. Where?');
    expect(removed).toEqual([{ words: 'Go ahead.', line: 'Go ahead.' }]);
  });

  it('takes out the echo that comes back a little after the line (the way there and back)', () => {
    const heard = said('Go ahead.', 21_300);
    const log = played([], 'f', 'Go ahead.', 21_000, 620);
    expect(withoutOwnWords(heard, log).kept).toEqual([]);
  });

  it('keeps the same words said when nothing was playing', () => {
    const heard = said('Go ahead. Where?', 30_000);
    const log = played([], 'f', 'Go ahead.', 21_000, 620);
    expect(textOf(withoutOwnWords(heard, log).kept)).toBe('Go ahead. Where?');
  });

  it('keeps a caller\'s own "okay" said over a longer line that has the word in it', () => {
    const heard = said('Okay.', 10_500);
    const log = played([], 'r1', 'Okay. Where is the car right now?', 10_000, 2_000);
    expect(textOf(withoutOwnWords(heard, log).kept)).toBe('Okay.');
  });

  it('removes a one-word line whole ("Mm-hm."), and only when all of it is there', () => {
    const log = played([], 'f', 'Mm-hm.', 10_000, 400);
    expect(textOf(withoutOwnWords([...said("It's on", 9_200), ...said('Mm-hm.', 10_100), ...said('Holloway Street.', 10_900)], log).kept)).toBe("It's on Holloway Street.");
    const half = played([], 'f', 'Go ahead.', 10_000, 600);
    expect(textOf(withoutOwnWords(said('Go on.', 10_100), half).kept)).toBe('Go on.');
  });

  it('removes a run of two or more words of a longer line, and leaves the caller\'s around it', () => {
    const log = played([], 'r4', 'Is it able to move at all, or does it need to be towed?', 40_000, 3_400);
    const heard = [...said('No,', 40_300), ...said('able to move', 40_700), ...said("it's stuck.", 43_200)];
    const { kept, removed } = withoutOwnWords(heard, log);
    expect(textOf(kept)).toBe("No, it's stuck.");
    expect(removed[0]!.words).toBe('able to move');
  });

  it('leaves one matching word of a longer line alone', () => {
    const log = played([], 'r4', 'Is it able to move at all, or does it need to be towed?', 40_000, 3_400);
    expect(textOf(withoutOwnWords(said('Towed, please.', 41_000), log).kept)).toBe('Towed, please.');
  });

  it('leaves words that match the line but were said where the line was not: the caller saying the address back', () => {
    // A six-second read-back; "Holloway Street" is near its end, the caller says it over the line's beginning.
    const line = 'A tow for the 2016 Honda Civic that will not start, at 3114 Holloway Street. Did I get all that right?';
    const log = played([], 'r9', line, 50_000, 6_000);
    expect(textOf(withoutOwnWords(said('Holloway Street, yes.', 50_300), log).kept)).toBe('Holloway Street, yes.');
    // Heard where the line had them, they are the line's.
    expect(textOf(withoutOwnWords(said('Holloway Street.', 53_900), log).kept)).toBe('');
  });

  it('removes nothing after the line was cut off', () => {
    let log = played([], 'r4', 'Is it able to move at all, or does it need to be towed?', 40_000, 3_400);
    log = ownCleared(log, 40_600);
    expect(textOf(withoutOwnWords(said('need to be towed', 42_500), log).kept)).toBe('need to be towed');
  });

  it('removes nothing when nothing has played', () => {
    const heard = said('Go ahead.', 1_000);
    expect(withoutOwnWords(heard, [])).toEqual({ kept: heard, removed: [] });
  });
});
