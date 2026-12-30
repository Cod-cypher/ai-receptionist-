/**
 * What was probably misheard (B5, 5 December 2026). A save of a name, a location or a vehicle rests on the words
 * Deepgram wrote; when it was unsure of them, or what they say cannot be that detail, the save is not made: the
 * question is put once more in other words, and a second doubtful answer is saved marked as not clearly heard, so the
 * read-back checks it and the lead says so.
 *
 * Real calls saved "There am I" as a location, "Schaut zu" and "driver" as names, "Sudan" for "sedan" (scoreboard,
 * 4 December 2026). Deepgram's own confidence does not catch most of these ("Sudan." came at 0.97): what the text
 * says is weighed as well.
 */

import { doubtfulName } from '../../conversation/intake';
import type { ConversationContext } from '../../conversation/types';
import { knownMake, knownModel } from '../../conversation/vehicle-names';

/** Below this, a word is one Deepgram was unsure of: the lowest 5% of the words on the real calls were under 0.64. */
export const LOW_CONFIDENCE = 0.6;

export type HeardField = 'customerName' | 'location' | 'vehicle';

/** A detail whose words were probably misheard: which, the slots it fills, and why. */
export interface Doubt {
  field: HeardField;
  keys: string[];
  why: string;
}

/** Words saved as a name on real calls that are no one's name ("driver", call 6cbdb924), and their like. */
const COMMON_WORD_AS_NAME = /^(?:the )?(?:driver|car|truck|tow|guy|man|lady|sir|ma'?am|buddy|dude|help|nothing|nobody|someone|me|customer|owner|caller|hello|hi)$/i;

/** Words of a place: a road, a turning, a landmark, a kind of place. */
const PLACE_WORD =
  /\b(?:st|street|ave|avenue|rd|road|blvd|boulevard|dr|drive|ln|lane|way|ct|court|pl|place|pkwy|parkway|hwy|highway|freeway|expressway|interstate|i-?\d+|route|exit|mile|marker|lot|parking|station|mall|store|plaza|center|centre|bridge|north|south|east|west|northbound|southbound|eastbound|westbound|corner|intersection|downtown|airport|school|church|hospital|park|home|house|driveway|garage|work|office|hotel|motel|apartment|walmart|costco|target|mcdonald'?s|shell|exxon)\b/i;
/** Capitalised words that are no place's name. */
const NOT_A_PLACE = /^(?:i|i'm|there|the|it|its|it's|my|we|yes|yeah|no|okay|ok|um|uh|here|this|that|so|well|am|is|just|right|on|at|in|near|by)$/i;

/**
 * Text that cannot be where a vehicle is: no number, no word of a road or a place, and no name of one ("There am I",
 * real call 0cf1736c). A city or a landmark's name is one: "Dallas", "Liberty Market".
 */
export function implausibleLocation(text: string): boolean {
  const line = text.trim();
  if (!line) return true;
  if (/\d/.test(line) || PLACE_WORD.test(line)) return false;
  const names = (line.match(/\b\p{Lu}[\p{L}'-]+/gu) ?? []).filter((word) => !NOT_A_PLACE.test(word));
  return names.length === 0;
}

/** A make and model neither of which is known, as the read saved them ("Itzaqrola"). */
export function implausibleVehicle(make: unknown, model: unknown): boolean {
  const m = typeof make === 'string' ? make.trim() : '';
  const n = typeof model === 'string' ? model.trim() : '';
  if (!m && !n) return false;
  return !knownMake(m || undefined) && !knownModel(n || undefined) && !knownModel(m || undefined) && !knownModel(`${m} ${n}`.trim() || undefined);
}

const tokens = (text: string) => text.toLowerCase().replace(/[‘’]/g, "'").match(/[\p{L}\p{N}']+/gu) ?? [];

/** The words of `value` Deepgram was unsure of, as said in the turn, with how sure it was. */
export function unsureWords(value: string, words: ReadonlyArray<{ word: string; confidence?: number }>): Array<{ word: string; confidence: number }> {
  const wanted = new Set(tokens(value).filter((token) => token.length >= 2));
  const out: Array<{ word: string; confidence: number }> = [];
  for (const one of words) {
    if (one.confidence === undefined || one.confidence >= LOW_CONFIDENCE) continue;
    if (tokens(one.word).some((token) => wanted.has(token))) out.push({ word: one.word, confidence: Math.round(one.confidence * 100) / 100 });
  }
  return out;
}

/**
 * The details of a save that were probably misheard: a name that cannot be one or whose words Deepgram was unsure of, a
 * location that cannot be a place, a vehicle no make or model of which is known. Each with the slots to hold back.
 */
export function doubtsAbout(slots: Record<string, unknown>, words: ReadonlyArray<{ word: string; confidence?: number }>, values: Record<string, unknown> = {}): Doubt[] {
  const doubts: Doubt[] = [];
  const unsure = (value: string) => {
    const found = unsureWords(value, words);
    return found.length > 0 ? `Deepgram was unsure of ${found.map((one) => `"${one.word}" (${one.confidence})`).join(', ')}` : null;
  };
  if (typeof slots.customerName === 'string' && slots.customerName.trim()) {
    const name = slots.customerName.trim();
    const why = COMMON_WORD_AS_NAME.test(name) || doubtfulName(name, { values } as unknown as ConversationContext, slots as Parameters<typeof doubtfulName>[2]) ? `"${name}" is not a name` : unsure(name);
    if (why) doubts.push({ field: 'customerName', keys: ['customerName'], why });
  }
  if (typeof slots.location === 'string' && slots.location.trim()) {
    const place = slots.location.trim();
    const why = implausibleLocation(place) ? `"${place}" is not a place` : unsure(place);
    if (why) doubts.push({ field: 'location', keys: ['location'], why });
  }
  if (slots.vehicleMake !== undefined || slots.vehicleModel !== undefined) {
    const keys = ['vehicleMake', 'vehicleModel'].filter((key) => slots[key] !== undefined);
    const said = keys.map((key) => String(slots[key] ?? '')).join(' ').trim();
    const why = implausibleVehicle(slots.vehicleMake, slots.vehicleModel) ? `"${said}" is no make or model known` : unsure(said);
    if (why) doubts.push({ field: 'vehicle', keys, why });
  }
  return doubts;
}

/** Openings of an answer that are no part of the detail: "It's a", "My name is", "I'm driving a". */
const LEAD_IN = /^(?:(?:yeah|yes|okay|ok|um+|uh+|so|well|and|oh)\b[\s,.]*)*(?:(?:it'?s|it is|that'?s|this is|i'?m(?: at| on| in| driving)?|i am(?: at| on| in)?|my name(?:'s| is)|the name(?:'s| is))\s+)?(?:(?:a|an|the)\s+)?/i;

/** The detail in a short answer the read saved nothing from, as heard; null when it is no few plain words to say back. */
export function oddAnswer(words: string): string | null {
  if (/\.\.\.|…|\?/.test(words)) return null;
  const bare = words.trim().replace(/[‘’]/g, "'").replace(/[.!,]+$/, '').replace(LEAD_IN, '').trim();
  return bare && bare.split(/\s+/).length <= 3 && /^[\p{L}\p{N}' -]+$/u.test(bare) ? bare : null;
}

/** What a yes to the check of an odd answer saves. */
export function slotsOfOdd(field: HeardField, heard: string): Record<string, unknown> {
  return field === 'vehicle' ? { vehicleModel: heard } : { [field]: heard };
}

/** An odd answer said back to be checked (17 December 2026: Claude Haiku skips "Clever" as a name and "a city" for a Civic). */
export function didYouSay(field: HeardField, heard: string): string {
  if (field === 'customerName') return `Did you say your name is ${heard}?`;
  return field === 'vehicle' ? `For the car, did you say ${heard}?` : `For the location, did you say ${heard}?`;
}

/** The question put once more, in other words, for a detail probably misheard. */
export const MISHEARD_LINES: Readonly<Record<HeardField, string>> = {
  customerName: 'I want to get your name right. Could you say it once more?',
  location: 'I want to get the location right. What street are you on, or what place is nearby?',
  vehicle: "I want to get the car right. What's the make and model?",
};
