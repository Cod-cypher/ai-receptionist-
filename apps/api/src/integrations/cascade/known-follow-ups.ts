/**
 * Brief D: the answers whose follow-up the clerk can be sure of from the words alone, so it is said with no
 * model, as a known line. Each is narrow on purpose: an answer that holds anything more than what was asked
 * (a question, a complaint, a detail that belongs to the next question) still goes to the model.
 *
 *   service    "I need a tow. My car won't start."         → the location question
 *   location   one the location rules call complete        → saved by the clerk, the next question
 *   number     a yes to "Is this the best number?"          → the read-back (said by the clerk already)
 */

import { NO_RULE, classifyLocation } from '../../conversation/location';
import { classifyCallerWords, completeAnswer, readYesNo } from '../realtime/caller-words';

/** A greeting or a filler a caller opens with, not part of the answer. */
const OPENING = /^(?:(?:hi|hello|hey|yeah|yes|yep|um+|uh+|so|well|okay|ok)(?:\s+there)?[,.!]?\s+)+/i;
/** Words that put the vehicle somewhere: the answer holds a location, which the next question would ask for. */
const SAYS_WHERE = /\b(?:at|on|near|by|outside|across from|in front of|off|exit|mile|highway|freeway|interstate|street|st|avenue|ave|road|rd|boulevard|blvd|lane|drive|parking)\b|\d/i;
/** How a caller leads into where they are: "I'm at", "We're on", "It's at". */
const WHERE_LEAD = /^(?:(?:i'?m|i am|we'?re|we are|it'?s|it is|the car(?:'s| is)|my car(?:'s| is)|i'?m stuck|we'?re stuck|i'?m broken down)\s+)?(?:at|on|near|by|in front of|outside)\s+/i;
/** Words that keep a yes from being a plain one: another number, a doubt. */
const NOT_PLAIN_YES = /\d|\b(?:but|different|another|other|instead|not|no|wait|actually|cell|work)\b/i;

function opened(words: string): string {
  return words.trim().replace(OPENING, '').trim();
}

/** A plain answer to "What do you need?": the service (and maybe what is wrong), nothing of where, no question. */
export function serviceAnswer(words: string): boolean {
  const line = opened(words);
  if (!line || words.includes('?') || line.split(/\s+/).length > 20) return false;
  const kind = classifyCallerWords(line);
  if (kind !== 'detail') return false;
  return completeAnswer('ASK_SERVICE_TYPE', line) && !SAYS_WHERE.test(line);
}

/**
 * A plain answer to "Where are you?" that the location rules call complete by a rule (a street address, a
 * numbered exit, a named landmark…), not by default: the location to save, without its lead-in ("I'm at").
 * Null for anything else.
 */
export function locationAnswer(words: string): string | null {
  const line = opened(words);
  if (!line || words.includes('?') || line.split(/\s+/).length > 16) return null;
  // One sentence: a second ("…Street. It's a Honda.") holds something the model must read.
  if (/[.!]\s+\S/.test(line.replace(/\b(?:Mr|Mrs|Ms|Dr|St|Ave|Rd|Blvd)\.\s/g, ''))) return null;
  // "5532 Big River Drive, and I need it towed": more than a place, for the read to take apart (fuzz seed 587).
  if (/,?\s+and\s+(?:i|i'm|it|it's|my|we|the car)\b/i.test(line)) return null;
  if (classifyCallerWords(line) !== 'detail') return null;
  const location = line.replace(WHERE_LEAD, '').replace(/[.!]+$/, '').trim();
  if (!location) return null;
  const judged = classifyLocation(location);
  return judged.status === 'complete' && judged.reason !== NO_RULE ? location : null;
}

/** A yes to the callback number, said in more words than a bare yes: "Yeah, that's the best number." */
export function numberYes(words: string): boolean {
  const line = words.trim();
  if (!line || line.includes('?') || line.split(/\s+/).length > 8) return false;
  if (readYesNo(line) !== 'yes') return false;
  return !NOT_PLAIN_YES.test(line.replace(/^\W*(?:yes|yeah|yep|yup)\W*/i, ''));
}
