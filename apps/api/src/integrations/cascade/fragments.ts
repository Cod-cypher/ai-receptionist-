/**
 * Half answers (real call df64611e, item 2). A caller's line that stops in the middle of a phrase is not an answer:
 * "It's moving, but it" was saved as "can move", condition "moving, but it", and "It's it's" was saved as a make, each
 * a moment before the caller finished the line. Such a turn is a fragment: nothing is saved from it, and it is read
 * together with what the caller says next, as one answer.
 *
 * `classifyCallerWords` cannot say this: it calls any line with a detail in it a detail ("My name is", "I'm at the").
 */

/** Words no answer ends on: an article, a possessive, a conjunction, a preposition before a place, a subject with no verb. */
const DANGLING = new Set([
  'the', 'a', 'an', 'and', 'but', 'or', 'so', 'because', 'cause', 'if', 'then',
  'my', 'your', 'his', 'her', 'our', 'their',
  'at', 'of', 'to', 'from', 'with', 'into', 'onto',
  "i'm", 'im', "it's", "its", "we're", "they're", "he's", "she's", "there's", "that's",
  'um', 'uh', 'er', 'like',
]);
/** "it", "is", "was" end a line after these and leave it open: "but it", "and it's", "the car is". */
const OPENS_A_CLAUSE = new Set(['and', 'but', 'or', 'so', 'because', 'cause', 'if', 'when', 'then', 'that', 'which', 'car', 'vehicle', 'truck', 'name', 'number', 'address', 'problem']);
/** A line that is only these and nothing else is no answer either: "It's it's", "Um, the". */
const FILLER_ONLY = /^(?:(?:it's|its|it is|i'm|im|um|uh|er|the|a|an|and|so|well|like|my)[\s,.-]*)+$/i;

function tokensOf(text: string): string[] {
  return (
    text
      .toLowerCase()
      .replace(/[‘’ʼ]/g, "'")
      .match(/[a-z0-9']+/g) ?? []
  );
}

/**
 * The line stops mid-phrase, whatever mark the transcriber put after it (Deepgram's Finalize puts a stop after a half
 * line as readily as after a whole one).
 */
export function endsMidPhrase(text: string): boolean {
  const words = tokensOf(text);
  if (words.length === 0) return false;
  if (FILLER_ONLY.test(text.trim())) return true;
  const last = words.at(-1)!;
  const before = words.at(-2) ?? '';
  // "That's it.", "Yes, it is.": a pronoun or "yes" before them closes the line.
  if (last === 'it' || last === 'is' || last === 'was') return OPENS_A_CLAUSE.has(before);
  // "Nothing to it", "what it's like": a few that close a line.
  if (last === 'like' && /^(?:looks|look|feel|feels|sound|sounds|is|it's|what)$/.test(before)) return false;
  if (last === 'so' && /^(?:think|guess|hope|believe|said)$/.test(before)) return false;
  if (last === 'that' && /^(?:like|is|about)$/.test(before)) return false;
  if (tooHeardAsTo(text)) return false;
  return DANGLING.has(last);
}

/** Verbs that take a thing or a person somewhere: "Tow it to", "Take me to" are half a line, not "too". */
const TAKES_TO = /^(?:take|takes|taking|took|tow|towed|towing|bring|brought|send|sent|get|got|move|moved|drive|drove|push|pushed|haul|drag|carry|ship|talk|said|say|it|go|went|come|came)$/;

/**
 * "I need that too." written "I need that to" (real call abfbb3e4): heard as a half line, and "Go ahead." said over
 * the caller. "to" after "that", "this" or "me" at the end of a line is "too", unless a verb before them takes it
 * somewhere ("Tow that to", "Take me to").
 */
export function tooHeardAsTo(text: string): boolean {
  const words = tokensOf(text);
  if (words.at(-1) !== 'to') return false;
  const before = words.at(-2) ?? '';
  if (!/^(?:that|this|me)$/.test(before)) return false;
  return !TAKES_TO.test(words.at(-3) ?? '');
}

/** The line with a final "to" that is "too" written as such (`tooHeardAsTo`); the line as it was otherwise. */
export function withToo(text: string): string {
  return tooHeardAsTo(text) ? text.replace(/\bto(\W*)$/i, 'too$1') : text;
}

/**
 * A street number Deepgram's formatting split in two (hearing scoreboard, 5 December 2026): "twenty-seventh" written
 * "20 7th", "fifty seventh" as "50 seventh", "one seventy-third" as "1 73rd". Joined: "27th", "57th", "173rd". Only a
 * round ten before a single ordinal digit, or one digit before a two-digit ordinal: "20 7th" is never twenty and
 * seventh.
 */
export function joinSplitOrdinals(text: string): string {
  const UNIT: Record<string, string> = { first: '1st', second: '2nd', third: '3rd', fourth: '4th', fifth: '5th', sixth: '6th', seventh: '7th', eighth: '8th', ninth: '9th' };
  return text
    .replace(/\b([2-9]0) (?:([1-9])(st|nd|rd|th)|(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth))\b/gi, (_all, tens: string, digit?: string, suffix?: string, word?: string) => {
      const unit = digit ? `${digit}${suffix}` : UNIT[word!.toLowerCase()]!;
      return `${Number(tens) + Number(unit[0])}${unit.slice(1)}`;
    })
    .replace(/\b([1-9]) ([1-9]\d)(st|nd|rd|th)\b/g, '$1$2$3');
}

/** How long a fragment is held for the caller to go on, from the end of their turn; and the window in which a caller who speaks again after any turn makes it one. */
export const FRAGMENT_WAIT_MS = 1_500;

/** Said when the caller stopped mid-phrase and did not go on. Never "sorry": nothing went wrong. */
export const GO_ON_LINE = 'Go ahead.';
