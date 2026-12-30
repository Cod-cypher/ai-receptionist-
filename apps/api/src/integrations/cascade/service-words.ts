/**
 * The help the caller needs, in their own words (real call df64611e, item 4). "Something else." to "Is it a tow you
 * need, or something else?" was met with "What's your vehicle location?", and the help was never settled; "I need help
 * with the towing, obviously." came after the call had closed, and was lost.
 */

import { SERVICE_LABEL } from '../judgment/typesafe-questions';

/** "Something else.", "It's something else, yeah.", "Not a tow.", "Neither.": not the help offered, and not yet which. */
const SOMETHING_ELSE =
  /^(?:(?:um|uh|well|no|nah|it'?s|it is)[,\s]+)*(?:something else|(?:it'?s |it is )?not (?:a )?tow(?:ing)?|neither|other(?: stuff| things?)?|different)[\s.,!]*(?:(?:yeah|yes|yep|really)[\s.,!]*)?$/i;

export function saysSomethingElse(words: string): boolean {
  return SOMETHING_ELSE.test(words.trim());
}

/** Asked after "something else": what they need, in their own words. Two wordings, never the same twice running. */
export const SERVICE_WHAT_LINES = ['Okay. What do you need help with?', 'Sure. What kind of help do you need?'] as const;

const NAMED: ReadonlyArray<[RegExp, keyof typeof SERVICE_LABEL]> = [
  [/\btow(?:ed|ing)?\b/i, 'tow'],
  [/\bjump(?:[- ]?start)?\b|\bboost\b/i, 'jump_start'],
  [/\block(?:ed)?[- ]?out\b|\bunlock\b|\bkeys? (?:locked )?in(?:side)?\b/i, 'lockout'],
  [/\bflat (?:tire|tyre)\b|\b(?:tire|tyre) change\b/i, 'flat_tire'],
  [/\b(?:fuel|gas|petrol|diesel)\b/i, 'fuel_delivery'],
  [/\bwinch(?:[- ]?out)?\b|\bpull(?:ed)? out\b/i, 'winch_out'],
];

/** The help that can only follow from what is wrong: stuck in the mud is a winch-out, keys in the car a lockout, an empty tank fuel. Null for anything with a choice in it (a flat, a dead battery). */
export function helpThatFollows(problem: string | undefined): string | null {
  const said = (problem ?? '').replace(/[‘’]/g, "'");
  if (/\b(?:stuck|sunk|bogged(?: down)?|spinning|slid|went|ran|buried)\b[^.?!]*\b(?:mud|snow|sand|ditch|ice|grass|field)\b|\bin (?:a|the) ditch\b/i.test(said)) return SERVICE_LABEL.winch_out;
  if (/\block(?:ed)? (?:myself |ourselves )?out\b|\bkeys? (?:is |are )?(?:locked|stuck) in/i.test(said)) return SERVICE_LABEL.lockout;
  if (/\b(?:out of|ran out of) (?:gas|fuel|petrol|diesel)\b/i.test(said)) return SERVICE_LABEL.fuel_delivery;
  return null;
}

/** The kind of help the words name, as it is saved ("tow", "jump start"), when they name exactly one. Null otherwise. */
export function serviceNamed(words: string): string | null {
  if (/\b(?:no|not|don'?t|doesn'?t)\b[^.?!]{0,12}\b(?:tow|jump|lock|tire|fuel|gas|winch)/i.test(words)) return null;
  const kinds = [...new Set(NAMED.filter(([pattern]) => pattern.test(words)).map(([, kind]) => kind))];
  return kinds.length === 1 ? SERVICE_LABEL[kinds[0]!] : null;
}
