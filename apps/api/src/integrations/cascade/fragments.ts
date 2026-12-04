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
  return DANGLING.has(last);
}

/** How long a fragment is held for the caller to go on, from the end of their turn; and the window in which a caller who speaks again after any turn makes it one. */
export const FRAGMENT_WAIT_MS = 1_500;

/** Said when the caller stopped mid-phrase and did not go on. Never "sorry": nothing went wrong. */
export const GO_ON_LINE = 'Go ahead.';
