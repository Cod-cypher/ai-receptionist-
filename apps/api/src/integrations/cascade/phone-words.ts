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

/** Words that say nothing more: a line may trail off in them after its digits. */
const TRAILING_WORDS = /^(?:um+|uh+|and|so|then|okay|ok|yeah|it'?s|is)$/i;

/**
 * The line's digits are where it stops: the caller is part way through a number. Not digits said earlier in a line
 * that then went on to something else, and not a sum of money. Real call 1486ee4b: "Okay. 195. Got it. That's steep,
 * but fine. And, yeah, you can call me on this number. So how long till someone gets it?" was held as part of a
 * number while the number was being asked for, and met with "Go ahead." in place of an answer.
 */
export function stopsOnDigits(words: string): boolean {
  const sentences = words
    .split(/(?<=[.?!])\s+/)
    .map((one) => one.trim())
    .filter(Boolean);
  while (sentences.length > 1 && sentences.at(-1)!.replace(/[.?!,]+$/, '').split(/\s+/).every((word) => TRAILING_WORDS.test(word))) sentences.pop();
  const last = sentences.at(-1) ?? '';
  if (last.endsWith('?')) return false;
  const bare = last.replace(/\$\s?\d[\d,]*(?:\.\d+)?|\b\d[\d,]*(?:\.\d+)?\s*(?:dollars?|bucks|cents)\b/gi, ' ');
  return digitCount(bare) > 0;
}

/** A whole phone number in the caller's words, 7 to 15 digits, or null. */
export function phoneSaid(words: string): string | null {
  const said = digitsSaid(words);
  const count = said.replace('+', '').length;
  return count >= PHONE_MIN_DIGITS && count <= PHONE_MAX_DIGITS ? said : null;
}

/** Country codes of two digits, for a number given with its code and no "plus": "92 328 456 8910". */
const COUNTRY = /^(?:2[07]|3[0-469]|4[013-9]|5[1-8]|6[0-6]|8[1246]|9[0-58])/;

/** The digits as a number the team could dial, or null: whole as they are, or another country's with its code and no "plus". */
export function dialable(digits: string): string | null {
  if (wholeNumber(digits)) return digits;
  return /^\d{12,13}$/.test(digits) && COUNTRY.test(digits) ? `+${digits}` : null;
}

/** The line's digits, cut where the caller began the number again ("The number is", "no", "sorry"). */
function tries(words: string): string[] {
  return words
    .split(/\b(?:number(?:'s)?|it'?s|is|no|nope|sorry|again|wait|i mean|actually|from the start)\b/i)
    .map(digitsSaid)
    .filter((one) => one.length > 0);
}

/**
 * The whole number in a line that has another try at it in it too. Real call 84f64230: "89311. 11 3. The call number
 * is 92 328 456, 8910." was read as nineteen digits and refused, and the number was lost. The line's digits together
 * when they are one number; else the last try that is.
 */
export function numberIn(words: string): string | null {
  const all = digitsSaid(words);
  const parts = tries(words).reverse();
  // A number whole as it stands first: "No, 555, sorry, it's 214 555 0199" together only looks like one with a country code.
  return [all, ...parts].find(wholeNumber) ?? [...parts, all].map(dialable).find((one) => one !== null) ?? null;
}

/** The digits of the caller's last try at the number in the line. */
export function lastTry(words: string): string {
  return tries(words).at(-1) ?? digitsSaid(words);
}

/** What a line said at the read-back makes of the number saved (real call 1cb61224). */
export type NumberFix =
  /** Another number, whole, or the saved one with the part they put right. */
  | { kind: 'number'; number: string }
  /** The number saved, said again. */
  | { kind: 'same'; whole: boolean }
  /** Digits that make no number: asked for again. */
  | { kind: 'again' }
  /** The number is wrong, and not what is right. */
  | { kind: 'wrong' };

const ABOUT_NUMBER = /\b(?:number|phone|digits?|ends? (?:in|with)|ending|last (?:two|three|four|\d)|area code)\b/i;
const ANOTHER_NUMBER = /\b(?:house|building|street|exit|unit|apartment|route|highway|mile|plate)\b/i;
const WRONG = /\b(?:wrong|incorrect|not right|isn'?t right|not correct|missing|mistake|change)\b/i;
const DENIES = /^(?:not|instead of|rather than)$/i;

/**
 * The number put right at the read-back. Real call 1cb61224: "It ends in 0124, not 0142." was heard "It ends in 0124. No.
 * 0142.", and the number already saved was saved again. A correction is never to the value it corrects: of two endings,
 * the one that is not saved is meant. "845, then 500 55, then 0124" (555 misheard) is the number saved, said again.
 */
export function numberFix(words: string, saved: string): NumberFix | null {
  const digits = saved.replace(/\D/g, '').slice(-10);
  const had = NANP.test(digits) ? digits : '';
  const line = words.replace(/[‘’]/g, "'").replace(/\blast (?:two|three|four|[2-4])\b/gi, 'ending');
  const pieces = line.split(/\b(not|instead of|rather than|no|nope|sorry|wait|actually|i mean)\b/i);
  const runs = pieces
    .map((piece, i) => ({ digits: i % 2 ? '' : digitsSaid(piece), denied: i > 0 && DENIES.test(pieces[i - 1]!), words: piece }))
    .filter((run) => run.digits !== '');
  const last10 = (number: string) => number.replace(/\D/g, '').slice(-10);
  const pick = (found: string[]): NumberFix | null => {
    const other = found.filter((number) => last10(number) !== digits);
    if (other.length > 0) return { kind: 'number', number: other.at(-1)! };
    return found.length > 0 ? { kind: 'same', whole: true } : null;
  };
  const whole = pick(runs.filter((run) => !run.denied && wholeNumber(run.digits)).map((run) => run.digits));
  if (whole) return whole;
  if (had && runs.some((run) => run.digits.length >= 8 && run.digits.length <= 13 && run.digits.startsWith(had.slice(0, 3)) && run.digits.endsWith(had.slice(-4)))) return { kind: 'same', whole: false };
  const about = ABOUT_NUMBER.test(words) && !(ANOTHER_NUMBER.test(words) && !/\bphone\b/i.test(words));
  if (!about) return null;
  if (had) {
    const parts = runs.filter((run) => !run.denied).flatMap((run) => {
      const part = run.digits;
      if (/area code/i.test(run.words) && part.length === 3) return [part + had.slice(3)];
      return part.length === 4 || /\b\d{3}[- .]*\d{4}\b/.test(run.words) || (part.length >= 2 && part.length < 7 && part.length !== 4 && /\bend/i.test(line)) ? [had.slice(0, -part.length) + part] : [];
    });
    const part = pick(parts.filter(wholeNumber));
    if (part) return part.kind === 'same' ? { kind: 'same', whole: false } : part;
  }
  if (runs.some((run) => run.digits.length >= 3)) return { kind: 'again' };
  return WRONG.test(words) ? { kind: 'wrong' } : null;
}

/** A North American number's ten digits: an area code and an exchange, neither starting with 0 or 1. */
const NANP = /^[2-9]\d{2}[2-9]\d{6}$/;

/**
 * A whole phone number, one the towing team could dial: ten North American digits (or eleven with the 1), a number
 * said with its country ("plus", "00", "011") of 8 to 15 digits, or a national number abroad with its 0 (10 to 12
 * digits, real call df64611e: "032893111114"). Anything shorter is part of a number, or a garbled one: rehearsal o2
 * heard "(817) 409-8408" as "8 Weaven Scene 4098408", and 84098408 was saved over the confirmed caller ID.
 */
export function wholeNumber(raw: string): boolean {
  const trimmed = raw.trim();
  const digits = trimmed.replace(/\D/g, '');
  if (trimmed.startsWith('+')) {
    if (digits.startsWith('1')) return digits.length === 11 && NANP.test(digits.slice(1));
    return digits.length >= 8 && digits.length <= 15;
  }
  if (digits.startsWith('011')) return digits.length >= 11 && digits.length <= 18;
  if (digits.startsWith('00')) return digits.length >= 10 && digits.length <= 17;
  if (digits.startsWith('0')) return digits.length >= 10 && digits.length <= 12;
  if (digits.length === 11 && digits.startsWith('1')) return NANP.test(digits.slice(1));
  return digits.length === 10 && NANP.test(digits);
}

/**
 * Part of the number they are calling from, the rest lost or garbled: at least seven digits, whose last seven are the
 * caller ID's own ("8 Weaven Scene 4098408" for "(817) 409-8408": the "one seven" became words). That is the caller ID,
 * not a new number.
 */
export function endOfCallerId(digits: string, callerId: string): boolean {
  const said = digits.replace(/\D/g, '');
  const own = callerId.replace(/\D/g, '');
  return said.length >= 7 && own.length >= 7 && said.slice(-7) === own.slice(-7);
}

/**
 * Said when part of a number came through, not all of it: never the question again word for word, never "sorry" (the
 * call's one apology is kept for a complaint), and never that nothing was heard when most of it was (rehearsal d,
 * 5 December 2026: "That number didn't come through." to nine figures).
 */
export const PHONE_AGAIN_LINES = [
  'I only got part of that number. Could you say the whole number again, slowly?',
  "I didn't get all of that number. Could you say it once more, slowly?",
] as const;
