/**
 * Brief F: a sentence of the model's that says the caller's saved details back to them as a summary is never
 * said. Only the clerk's read-back does that, word for word, and only once all is in: a summary of the model's
 * own ("I've got the tow and Saint Michael Avenue, and that the car won't move", replayed call d16a64b4) is a
 * read-back the clerk does not know was given, may be wrong, and costs the caller time.
 *
 * A sentence restates when it names three or more kinds of saved detail, or two with words that sum up ("so
 * you…", "I've got…", "to confirm…"). One detail named alone ("Thanks, Michael.", "A Civic, got it.") is not a
 * summary.
 */

import type { IntakeSnapshot } from '../../conversation/intake';

/** Words that make two details a summary. */
const SUMS_UP = /\b(?:so (?:you|that|it's|that's)|you said|you've said|i(?:'ve| have) got|i have (?:you|it)|got you (?:down|at)|to confirm|just to confirm|let me (?:confirm|check|read)|that's (?:a|the) .* (?:at|on|for)|you(?:'re| are) (?:at|on) .* (?:with|and))\b/i;

/** Words of a saved value too common to show it was named. */
const COMMON = new Set(['the', 'a', 'an', 'and', 'of', 'at', 'on', 'in', 'near', 'by', 'to', 'my', 'is', 'it', 'its', "it's", 'car', 'street', 'st', 'road', 'rd', 'avenue', 'ave', 'drive', 'dr', 'north', 'south', 'east', 'west', 'i', "i'm", 'im', 'am']);

function words(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[^a-z0-9' ]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

/** Whether `sentence` names `value`: its telling words (a number, a name) are in it. */
function names(sentence: Set<string>, value: string | number | null | undefined, needed = 1): boolean {
  if (value === null || value === undefined) return false;
  const telling = words(String(value)).filter((word) => !COMMON.has(word) && word.length > 1);
  if (telling.length === 0) return false;
  const found = telling.filter((word) => sentence.has(word)).length;
  return found >= Math.min(needed, telling.length);
}

/** The kinds of saved detail a sentence restates, when it reads as a summary of them; null when it does not. */
export function restatesDetails(sentence: string, state: Pick<IntakeSnapshot, 'collected' | 'vehicleYear'> | null | undefined): string | null {
  if (!state) return null;
  const said = new Set(words(sentence));
  const c = state.collected;
  const kinds: string[] = [];
  if (names(said, c.location, 2)) kinds.push('location');
  if (names(said, c.vehicleMake) || names(said, c.vehicleModel) || names(said, state.vehicleYear)) kinds.push('vehicle');
  if (names(said, c.customerName)) kinds.push('name');
  if (c.customerPhone) {
    const digits = c.customerPhone.replace(/\D/g, '');
    const spoken = sentence.replace(/\D/g, '');
    if (digits.length >= 7 && spoken.length >= 7 && digits.includes(spoken.slice(-7))) kinds.push('number');
  }
  if (names(said, c.vehicleCondition, 2) || (c.vehicleMovable === false && /\b(?:can't|cannot|won't|doesn't|does not|isn't|not able to)\b.*\b(?:move|drive|run|start)\b/i.test(sentence))) kinds.push('problem');
  if (c.serviceType && names(said, c.serviceType)) kinds.push('service');
  // The service alone with one other ("a tow for the Corolla") is how a question is asked, not a summary.
  const counted = kinds.filter((kind) => kind !== 'service').length + (kinds.includes('service') && kinds.length >= 3 ? 1 : 0);
  if (counted >= 3 || (counted >= 2 && SUMS_UP.test(sentence))) return kinds.join(', ');
  return null;
}
