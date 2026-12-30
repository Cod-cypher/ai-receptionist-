/**
 * Helpers of the cascade voice path that read words or lists and keep nothing, moved from the gateway as they were.
 */

import { digitCount } from './phone-words';
import { saysSomethingElse, serviceNamed } from './service-words';
import { saysUnsure, classifyCallerWords, readYesNo } from '../realtime/caller-words';

export function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

/** Settled words that say all a caller will say: a check of the line, a yes, a no, an acknowledgement. */
export function isShortCompleteLine(text: string): boolean {
  const kind = classifyCallerWords(text);
  if (kind === 'line_check' || kind === 'backchannel') return true;
  return readYesNo(text) !== null && text.trim().split(/\s+/).length <= 4;
}

/**
 * A save's arguments without the values that say nothing: null, empty, or a
 * placeholder ("unknown", "not provided"). Measured 3 December 2026, the text
 * models sent `customerName: null` and `location: "unknown"` on lines with no
 * detail in them; the clerk must never take one as what the caller said.
 */
export function withoutPlaceholders(argumentsJson: string): string {
  try {
    const args = JSON.parse(argumentsJson) as Record<string, unknown>;
    // "I don't know" is no place, name or vehicle either (real call 3008c30e: saved over "the highway near Saint
    // Petersburg", and read back as "A tow at I don't know.").
    const says = (value: unknown) => value !== null && !(typeof value === 'string' && (/^\s*(?:|unknown|not (?:provided|given|known|sure)(?: yet)?|n\/?a|none|tbd)\s*$/i.test(value) || saysUnsure(value)));
    const kept: Record<string, unknown> = Object.fromEntries(Object.entries(args).filter(([, value]) => says(value)));
    if (Array.isArray(kept.unsureFields)) kept.unsureFields = kept.unsureFields.filter((key) => !(String(key) in args) || String(key) in kept);
    if (!('location' in kept)) delete kept.locationPrecise;
    // "Something else" and "I don't know what I need" are answers about the help, not a kind of help: never saved as
    // one (rehearsals j and q, 9 December 2026: read back as "Something else for the 2018 Subaru Outback").
    if (typeof kept.serviceType === 'string' && !serviceNamed(kept.serviceType) && (saysSomethingElse(kept.serviceType) || /(?:don'?t|do not) know|not sure|no idea/i.test(kept.serviceType))) delete kept.serviceType;
    return JSON.stringify(kept);
  } catch {
    return argumentsJson;
  }
}

/**
 * The earlier reply a reply's audio must wait behind (item 17, fuzz seed 534: two voices): one begun before it, still
 * being made by the voice, said live (a recording goes out whole at once), and neither stopped nor settled, with some
 * of its audio in already. Twilio plays frames in the order they are sent, so two replies' frames sent in turn are two
 * voices at once.
 */
export function replyStillComing<R extends { id: string; busy: boolean; silenced?: boolean; itemKey?: string }>(
  replies: Iterable<R>,
  reply: R,
  itemOf: (id: string) => { bytesReceived: number; stopped: unknown; settled: boolean } | undefined,
): R | undefined {
  const order = (one: R) => Number(one.id.slice(1));
  for (const other of replies) {
    if (other === reply || order(other) >= order(reply) || !other.busy || other.silenced || other.itemKey) continue;
    const item = itemOf(other.id);
    if (item && item.bytesReceived > 0 && !item.stopped && !item.settled) return other;
  }
  return undefined;
}

/**
 * A model's events until it ends or `signal` is aborted, whichever is first: a request given up (the turn's deadline,
 * a newer turn) stops being waited on at once, even if the stream it came from is slow to notice (item 17).
 */
export async function* untilAborted<T>(source: AsyncIterable<T>, signal: AbortSignal): AsyncIterable<T> {
  if (signal.aborted) return;
  const iterator = source[Symbol.asyncIterator]();
  let onAbort: () => void = () => undefined;
  const aborted = new Promise<null>((resolve) => {
    onAbort = () => resolve(null);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    for (;;) {
      const next = await Promise.race([iterator.next(), aborted]);
      if (next === null || next.done) return;
      yield next.value;
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    // Let go of the source without waiting on it; whatever it throws now is of no use.
    void Promise.resolve(iterator.return?.()).catch(() => undefined);
  }
}

/** Words only, for comparing two sentences: case, punctuation and spacing ignored. */
export function sameWords(text: string): string {
  return text.toLowerCase().replace(/[‘’]/g, "'").replace(/[^a-z0-9' ]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/** The words the clerk saves with no model, and the call's yes or no to a question it asked. */
/** The question on the table is about the callback number. */
export function phoneAsked(action: string | null | undefined): boolean {
  return action === 'ASK_CALLBACK_NUMBER' || action === 'CONFIRM_CALLBACK_NUMBER';
}

export function yesOrNo(words: string): 'yes' | 'no' | null {
  const answer = readYesNo(words);
  if (answer !== 'yes' && answer !== 'no') return null;
  // Bare: a yes or a no and nothing more ("Yes.", "No, that's it."), not a yes with a correction after it.
  return words.trim().split(/\s+/).length <= 4 ? answer : null;
}

/** "No, it's 1450 Oak Lawn Avenue" at the number question puts a place right: its digits are no part of a phone number. */
export const addressDigits = (words: string) =>
  digitCount(words) < 7 && /\b(?:street|st|avenue|ave|road|rd|boulevard|blvd|drive|dr|lane|ln|highway|hwy|route|interstate|exit|mile)\b/i.test(words);

/** A sentence that only says yes, or thanks: "You got that right.", "That's correct.", "Thanks a lot." */
export const ONLY_AGREES =
  /^(?:yes|yeah|yep|yup|correct|exactly|right|perfect|great|good|all good|sounds good|that'?s (?:all )?(?:right|correct|it|all|good|perfect|alright|fine|okay|ok|great)|you got (?:that|it|all that|everything) right|you got it|all (?:of that is |that'?s )?(?:right|correct)|thanks?(?: you)?(?: (?:a lot|so much|very much))?|thank you(?: so much| very much)?)[\s,.!]*$/i;

/**
 * A yes to the read-back in more words than a bare one: every sentence of it agrees or thanks, and nothing in it puts
 * a detail right. Real call df64611e: "Yes. You got that right." went to the model, which asked a question of its own.
 */
export function agreesInFull(words: string): boolean {
  if (words.includes('?') || !/^\s*(?:yes|yeah|yep|yup|correct|exactly|that'?s (?:right|correct)|you got (?:that|it))\b/i.test(words)) return false;
  const sentences = words.split(/(?<=[.!])\s+/).map((one) => one.trim()).filter(Boolean);
  return sentences.length > 0 && sentences.every((one) => ONLY_AGREES.test(one) || ONLY_AGREES.test(one.replace(/^(?:yes|yeah|yep)[,\s]+/i, '')));
}
