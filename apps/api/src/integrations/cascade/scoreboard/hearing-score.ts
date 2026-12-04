/**
 * The hearing scoreboard (B7, 5 December 2026): of the real caller turns where what was said is known
 * (`hearing-truth.json`, each with the basis for it), how often the important words (a name, a street, a vehicle, the
 * help asked for) come out right in a transcript. Words are compared after normalising: case, punctuation, numbers said
 * in words ("fifty seventh" is "57th", "twenty twenty seven" is "2027"), and a name's possessive ("Michaels").
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface TruthTurn {
  call: string;
  turn: number;
  /** The important words that were said, each to be found in the transcript. */
  keys: string[];
  /** Why what was said is known. */
  basis: string;
  certain: boolean;
}

export function loadTruth(): TruthTurn[] {
  return JSON.parse(readFileSync(join(__dirname, 'hearing-truth.json'), 'utf8')) as TruthTurn[];
}

const UNITS: Record<string, number> = { zero: 0, oh: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19 };
const TENS: Record<string, number> = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
const ORDINAL_UNITS: Record<string, number> = { first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10, eleventh: 11, twelfth: 12, thirteenth: 13, fourteenth: 14, fifteenth: 15, sixteenth: 16, seventeenth: 17, eighteenth: 18, nineteenth: 19 };
const ORDINAL_TENS: Record<string, number> = { twentieth: 20, thirtieth: 30, fortieth: 40, fiftieth: 50, sixtieth: 60, seventieth: 70, eightieth: 80, ninetieth: 90 };

/** A number said in words, as figures: "fifty seventh" -> "57", "one hundred seventy third" -> "173", "twenty twenty seven" -> "2027". */
function numbersAsFigures(words: string[]): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < words.length) {
    // A year said in pairs: "twenty twenty seven", "nineteen ninety nine".
    const pair = (at: number): [number, number] | null => {
      const w = words[at];
      if (w === undefined) return null;
      if (TENS[w] !== undefined) {
        const unit = words[at + 1] !== undefined ? UNITS[words[at + 1]!] : undefined;
        return unit !== undefined && unit > 0 && unit < 10 ? [TENS[w]! + unit, 2] : [TENS[w]!, 1];
      }
      if (UNITS[w] !== undefined && UNITS[w]! >= 10) return [UNITS[w]!, 1];
      return null;
    };
    const first = pair(i);
    if (first && (first[0] === 19 || first[0] === 20)) {
      const second = pair(i + first[1]);
      if (second && second[0] >= 10) {
        out.push(String(first[0] * 100 + second[0]));
        i += first[1] + second[1];
        continue;
      }
    }
    // Otherwise a number up to the hundreds, cardinal or ordinal.
    let value = 0;
    let used = 0;
    let any = false;
    for (let j = i; j < words.length; j += 1) {
      const w = words[j]!;
      if (UNITS[w] !== undefined && !(w === 'oh')) value += UNITS[w]!;
      else if (TENS[w] !== undefined) value += TENS[w]!;
      else if (w === 'hundred' && any) value *= 100;
      else if (ORDINAL_UNITS[w] !== undefined) value += ORDINAL_UNITS[w]!;
      else if (ORDINAL_TENS[w] !== undefined) value += ORDINAL_TENS[w]!;
      else if (w === 'and' && any && words[j + 1] && (UNITS[words[j + 1]!] !== undefined || TENS[words[j + 1]!] !== undefined)) {
        used += 1;
        continue;
      } else break;
      any = true;
      used += 1;
      if (ORDINAL_UNITS[w] !== undefined || ORDINAL_TENS[w] !== undefined) break;
    }
    if (any && value > 0) {
      out.push(String(value));
      i += used;
    } else {
      out.push(words[i]!);
      i += 1;
    }
  }
  return out;
}

/** A transcript's words, normalised for comparing: lowercase, no punctuation, numbers as figures without "th", no possessive "s". */
export function normalisedWords(text: string): string[] {
  const raw = text
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/(\d)\s*-\s*(\d)/g, '$1$2')
    .replace(/-/g, ' ')
    .match(/[a-z0-9']+/g) ?? [];
  return numbersAsFigures(raw.map((word) => word.replace(/'s$/, '').replace(/'/g, ''))).map((word) => word.replace(/^(\d+)(?:st|nd|rd|th)$/, '$1'));
}

/** Whether a key word is in the transcript's words ("Michael" is in "St Michaels Avenue"). */
export function keyHeard(key: string, words: readonly string[]): boolean {
  const [k] = normalisedWords(key);
  if (!k) return false;
  return words.some((word) => word === k || word === `${k}s`);
}

export interface HearingTally {
  turns: number;
  keys: number;
  right: number;
  /** Turns with every key right. */
  turnsRight: number;
}

/** The tally of one transcriber over the truth turns it has a transcript for. */
export function tallyHearing(truth: readonly TruthTurn[], transcripts: ReadonlyMap<string, string>): HearingTally {
  const tally: HearingTally = { turns: 0, keys: 0, right: 0, turnsRight: 0 };
  for (const one of truth) {
    const text = transcripts.get(`${one.call}:${one.turn}`);
    if (text === undefined) continue;
    const words = normalisedWords(text);
    const right = one.keys.filter((key) => keyHeard(key, words)).length;
    tally.turns += 1;
    tally.keys += one.keys.length;
    tally.right += right;
    if (right === one.keys.length) tally.turnsRight += 1;
  }
  return tally;
}
