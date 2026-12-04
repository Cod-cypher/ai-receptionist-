/**
 * A callback number in the caller's words (real call df64611e, item 3): "032893111114.", "0328 13931112", "zero three
 * two eight, one three nine...". The clerk reads it itself, so a number is never lost to the model's reply going out
 * before its save is refused, and so a number that did not come through is asked for again in other words.
 */

const DIGIT_WORDS: Readonly<Record<string, string>> = {
  zero: '0', oh: '0', o: '0', nought: '0',
  one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9',
};
const REPEAT: Readonly<Record<string, number>> = { double: 2, triple: 3 };

/** Fewest and most digits a phone number has, anywhere: a local number without its area code, and E.164's limit. */
export const PHONE_MIN_DIGITS = 7;
export const PHONE_MAX_DIGITS = 15;

/** Digits said in words count only in a run of at least this many: "another one" and "the two of us" are not a number. */
const WORD_RUN_MIN = 3;

/** The digits the caller said, in order, from figures and from words ("double five" is "55"); with "+" if they said it. */
export function digitsSaid(words: string): string {
  const tokens = words.toLowerCase().replace(/[‘’]/g, "'").match(/\+|[a-z']+|\d+/g) ?? [];
  let out = '';
  let run = '';
  let repeat = 1;
  let afterFigures = false;
  const endRun = () => {
    if (run.length >= WORD_RUN_MIN) out += run;
    run = '';
  };
  for (const token of tokens) {
    if (token === '+' || token === 'plus') {
      if (out === '' && run === '') out = '+';
      continue;
    }
    if (/^\d+$/.test(token)) {
      // Figures and words in one number ("0328, one three nine three"): the words beside figures are part of it.
      out += run + (repeat > 1 ? token[0]!.repeat(repeat - 1) + token : token);
      run = '';
      repeat = 1;
      afterFigures = true;
      continue;
    }
    if (REPEAT[token]) {
      repeat = REPEAT[token]!;
      continue;
    }
    const digit = DIGIT_WORDS[token];
    // "o" and "oh" are a zero only among other digits: "Oh, it's 555..." is not.
    if (digit !== undefined && !((token === 'o' || token === 'oh') && out.replace('+', '') === '' && run === '')) {
      run += digit.repeat(repeat);
      repeat = 1;
      continue;
    }
    // Another word: a run of digit words ends here, kept if long enough or said straight after figures.
    repeat = 1;
    if (afterFigures && run) out += run;
    else endRun();
    run = '';
    afterFigures = false;
  }
  if (afterFigures && run) out += run;
  else endRun();
  return out;
}

/** How many digits the caller said. */
export function digitCount(words: string): number {
  return digitsSaid(words).replace('+', '').length;
}

/**
 * The line's only number is a year ("It's a 2019.", "2016"): one figure from 1950 to 2049 and no other digits. Not
 * the start of a phone number, even while the number is being asked for (fuzz seed 45: a vehicle year said after the
 * number question was held as part of a number and lost).
 */
export function saysAYear(words: string): boolean {
  const figures = words.match(/\d+/g) ?? [];
  return figures.length === 1 && /^(19[5-9]\d|20[0-4]\d)$/.test(figures[0]!) && digitsSaid(words) === figures[0];
}

/** A whole phone number in the caller's words, 7 to 15 digits, or null. */
export function phoneSaid(words: string): string | null {
  const said = digitsSaid(words);
  const count = said.replace('+', '').length;
  return count >= PHONE_MIN_DIGITS && count <= PHONE_MAX_DIGITS ? said : null;
}

/**
 * Said when a number did not come through: never the question again word for word, and never "sorry" (the call's
 * one apology is kept for a complaint).
 */
export const PHONE_AGAIN_LINES = [
  "That number didn't come through. Could you say it again, slowly?",
  "I didn't get all of that number. Could you say it once more, slowly?",
] as const;
