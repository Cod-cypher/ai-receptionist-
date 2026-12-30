/**
 * Is a location precise enough for a tow driver to find the vehicle?
 *
 * Decided in code rather than by the model, because gpt-realtime-mini was seen
 * to accept "I-95" and move on. The rules are ordered: anything that pins a
 * spot down (a numbered exit, an address, an intersection, a landmark) wins
 * over anything vague that appears alongside it, so "I-95 near exit 42" is
 * complete while "I-95 near the exit" is not.
 *
 * Unrecognised text counts as complete. A named place the rules do not know
 * ("Liberty Market") is usually a real landmark, and nagging a stranded caller
 * about a place they have already named is worse than an occasional follow-up
 * call from the driver.
 *
 * With TypeSafe Jev configured, `assessLocation` lets its judgment overrule
 * these rules; they remain the fallback and the eval's oracle.
 */

import { LOCATION_CONFIDENCE_FLOOR } from '../integrations/judgment/typesafe-questions';
import type { ConversationContext } from './types';

export type LocationStatus = 'missing' | 'partial' | 'complete';

export interface LocationAssessment {
  status: LocationStatus;
  /** Which rule decided, for logs and tests. */
  reason: string;
  /** The road or street mentioned, to ask "where on I-95?". */
  road: string | null;
  /** A business with many branches, or a kind of place, with no street or town to tell it by: "Walmart". Asked which one. */
  which?: string;
}

export interface LocationOptions {
  /** Areas the business serves. A bare area name is too vague to dispatch to. */
  knownAreas?: readonly string[];
  /**
   * The cascade path's stricter reading (real call df64611e, item 5): an intersection is two roads in one sentence,
   * a landmark word with no name to it ("the nearby town I see is hospital") is no landmark, and the judge lifts a
   * location the rules call partial to complete only when it is sure (`STRICT_UPGRADE_FLOOR`).
   */
  strict?: boolean;
}

/** On the cascade path, how sure the judge must be to call complete a location the rules call partial. */
export const STRICT_UPGRADE_FLOOR = 0.8;

const SUFFIX =
  'street|st|avenue|ave|road|rd|boulevard|blvd|drive|dr|lane|ln|way|court|ct|place|pl|parkway|pkwy|highway|hwy|expressway|freeway|circle|cir|terrace|trail|trl|pike|square|sq';

/** Numbered roads: I-95, Interstate 85, US-75, Highway 10, Route 66, M25. */
const NUMBERED_ROAD =
  /\b(?:interstate|i|us|u\.s\.|sr|state route|route|rte|hwy|highway|freeway|motorway|expressway|turnpike|fm|county road|cr)[- ]?\d{1,4}[a-z]?\b|\b[man]\d{1,4}\b/i;
const GENERIC_ROAD = /\b(?:highway|interstate|freeway|motorway|expressway|turnpike|beltway|toll ?road|main road)\b/i;
const NUMBERED_REFERENCE =
  /\b(?:exit|junction|jct|mile ?marker|mm|marker|milepost|mile|km|kilometer|kilometre)\s*(?:number|no\.?|#)?\s*\d+[a-z]?\b|\b\d+[a-z]?\s*(?:mile ?marker|milepost)\b/i;
const ADDRESS = new RegExp(`\\b\\d{1,6}[a-z]?\\s+(?:[a-z0-9.'-]+\\s+){0,4}(?:${SUFFIX})\\b`, 'i');
const STREET = new RegExp(`\\b(?:[a-z0-9.'-]+\\s+){1,3}(?:${SUFFIX})\\b`, 'i');
const COORDINATES = /-?\d{1,3}\.\d{3,}\s*,\s*-?\d{1,3}\.\d{3,}/;
const INTERSECTION_WORDS = /\b(?:corner of|intersection of|junction of|crossing of)\b/i;
const LANDMARK =
  /\b(?:gas station|petrol station|service station|truck stop|rest (?:area|stop)|travel (?:center|centre|plaza)|walmart|target|costco|home depot|lowe'?s|mcdonald'?s|starbucks|shell|exxon|chevron|texaco|love'?s|pilot|flying j|buc-?ee'?s|qt|quiktrip|7-eleven|mall|market|plaza|shopping cent(?:er|re)|hotel|motel|church|mosque|temple|school|university|college|hospital|clinic|stadium|airport|station|park|bridge|tunnel|toll (?:booth|plaza)|parking (?:lot|garage)|garage|restaurant|diner|store|shop|bank|office|warehouse|depot|terminal|dealership)\b/i;
const LANDMARK_PREPOSITION =
  /\b(?:near|next to|in front of|outside(?: of)?|behind|opposite|across (?:the street )?from|beside|close to|just (?:past|before|after)|by)\s+(?:the\s+|a\s+|an\s+)?([a-z0-9'&.-]+)/i;
/** Words that make a landmark phrase meaningless: "near the exit". */
const VAGUE_TARGET =
  /^(?:exit|exits|highway|interstate|freeway|road|street|city|town|shoulder|ramp|area|place|middle|side|intersection|light|lights|traffic|here|there|downtown)$/i;
const VAGUE =
  /\b(?:somewhere|downtown|in town|the city|middle of nowhere|out here|around here|not sure|no idea|don'?t know|side of the road|shoulder|off ?ramp|on ?ramp|on the road)\b/i;
const HEDGE = /\b(?:somewhere|not sure|no idea|don'?t know|i think|roughly)\b/i;
/**
 * Up to four words with no digit in them: a name, and nothing a driver can
 * find. After the words a caller puts before a place ("I am in the", "it's
 * on", "at"): "I am in the ninety first" was a real caller's whole answer
 * (be577e89), cut off by the turn detector before the street.
 */
const PLACE_NAME_ONLY =
  /^(?:(?:i am|i'm|im|we are|we're|it is|it's|my car is|the car is)\s+)?(?:(?:in|at|on|around)\s+)?(?:the\s+)?[a-z.'’-]+(?:\s+[a-z.'’-]+){0,3}[.,!]?$/i;

/** A vehicle as the subject of what is said: "my car", "the truck". */
const VEHICLE_SUBJECT =
  /^(?:(?:so|well|yeah|yes|okay|ok|um|uh|and)[,.\s]+)*(?:my|our|the|his|her|their) (?:car|vehicle|truck|van|suv|pickup|jeep|ride)\b(?!['’]?s?\s+(?:stop|wash|dealership|rental|lot|park|shop))/i;
/** Anything that says where: a figure, or a word that puts something somewhere. */
const PLACE_CUE = /\d|\b(?:in|on|at|near|by|off|outside|behind|beside|next to|across|close to|past|before|after|between|opposite)\b/i;
/**
 * The words a caller puts before a place, with the place still to come: "I'm
 * in", "we're at", "my car is stuck on", "it's on". Not "near", "by" and the
 * like, which are part of the place ("near the Walmart").
 */
const LEAD_IN =
  /^(?:(?:so|well|yeah|yes|okay|ok|um|uh|and)[,.\s]+)*(?:(?:i am|i'm|im|we are|we're|they are|they're|it is|it's|its|he is|he's|she is|she's|(?:my|our|the|his|her|their) (?:car|vehicle|truck|van|suv|pickup|jeep|ride)(?: is|'s))(?:\s+|$))(?:(?:stuck|parked|stopped|stranded|broken down|broke down|sitting|located|currently|right|just|still|now|over|out|down)(?:\s+|$))*/i;
/** "in", "on" or "at" before a place, and nothing else of the kind: "in front of" is the place. */
const BARE_PREPOSITION = /^(?:in|on|at)\s+(?!front\b)(?=\S)/i;

/**
 * The place in a location as the model sent it, without the caller's words
 * around it, or null when it names no place at all.
 *
 * On a real call (151e1a32) "my car is stuck" was saved as the location: it
 * says what is wrong, not where, and the two tries at a better location were
 * spent on it. Then "I'm in the highway" was saved as it was said, and read
 * back "at I'm in the highway". Now the first is no location, and the second
 * is "the highway", which is vague and asked about.
 */
export function placeOnly(location: string): string | null {
  const line = location.trim().replace(/[\s.!?,;:]+$/, '');
  if (!line) return null;
  const after = line.replace(VEHICLE_SUBJECT, '');
  if (after !== line && !PLACE_CUE.test(after) && !LANDMARK.test(after) && !STREET.test(after) && !GENERIC_ROAD.test(after) && !NUMBERED_ROAD.test(after)) return null;
  const led = line.replace(LEAD_IN, '');
  // Only after a lead-in: "on I-95" said alone is how the place is said, and is said back so.
  const place = (led === line ? line : led.replace(BARE_PREPOSITION, '')).trim();
  // "a Saint John Petersburg" ("I'm at Saint John..." misheard, real call ef773841): no "a" before a place's own name.
  const named = place.replace(/^an?\s+(?=\p{Lu}\p{Ll}+(?:\s+\p{Lu}|$))/u, '');
  // "I'm stuck.": a lead-in and no place after it.
  return /[\p{L}\p{N}]/u.test(named) ? named : null;
}

/** A road with nothing on it to find a spot by: "the highway", "freeway". Never precise, whatever the judge makes of it. */
const BARE_ROAD = /^(?:the\s+)?(?:highway|interstate|freeway|motorway|expressway|turnpike|beltway|toll ?road|main road|road|street|shoulder|side of the road)[.!]?$/i;

/**
 * Businesses with a branch in every town, and kinds of place there are many of. A name that does not say where (real
 * call bcdd5768: "a Walmart parking lot, by the garden center entrance, Row 12" went to the team with no street and no
 * town, after three questions about signs and landmarks).
 */
const MANY_OF_THEM =
  /\b(?:walmart|target|costco|sam'?s club|home depot|lowe'?s|ikea|best buy|kroger|publix|safeway|aldi|whole foods|trader joe'?s|cvs|walgreens|rite aid|dollar (?:general|tree)|family dollar|mcdonald'?s|burger king|wendy'?s|taco bell|kfc|subway|chick-?fil-?a|starbucks|dunkin'?(?: donuts)?|tim horton'?s?|waffle house|ihop|denny'?s|cracker barrel|shell|exxon|mobil|chevron|texaco|bp|sunoco|valero|speedway|circle k|wawa|sheetz|love'?s|pilot|flying j|buc-?ee'?s|qt|quiktrip|7-eleven|petro-canada|esso|canadian tire|autozone|o'?reilly'?s?|holiday inn|best western|motel 6|super 8|marriott|hilton|hampton inn|parking (?:lot|garage)|car park|gas station|petrol station|service station|truck stop|rest (?:area|stop)|hotel|motel|mall|shopping cent(?:er|re)|supermarket|grocery store)\b/i;
/** Capitalised words that are part of a place, not the name of a town. */
const NOT_A_TOWN =
  /^(?:the|a|an|my|our|row|aisle|level|section|lot|space|bay|garden|cent(?:er|re)|super(?:cent(?:er|re))?|parking|entrance|exit|door|north|south|east|west|front|back|main|side|loading|neighborhood|market|pharmacy|auto|tire|in|at|on|by|near|next|behind|outside|inside|across|i'?m|it'?s|we'?re|local|big|there'?s)$/i;

/** A town named with the place: "the Walmart in Garland", "Walmart, Garland", "the Garland Walmart", or an area we serve. */
function townIn(text: string, areas: readonly string[]): boolean {
  const lower = ` ${text.toLowerCase().replace(/[^a-z0-9]+/g, ' ')} `;
  if (areas.some((area) => area.trim() !== '' && lower.includes(` ${area.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()} `))) return true;
  const town = (word: string | undefined) => Boolean(word) && !NOT_A_TOWN.test(word!) && !MANY_OF_THEM.test(word!);
  for (const found of text.matchAll(/(?:\b(?:in|of|near|outside)|,)\s+([A-Z][\p{L}'’.-]+)(?![\p{L}'’]*\s+(?:parking|entrance|store))/gu)) if (town(found[1])) return true;
  const chain = MANY_OF_THEM.exec(text);
  return Boolean(chain && town(/(?:^|\s)([A-Z][\p{L}'’-]+)\s+$/u.exec(text.slice(0, chain.index))?.[1]));
}

/** The branch or kind of place in a location that has nothing to tell which one it is; null when it has, or is no such place. */
export function whichOne(text: string, areas: readonly string[] = []): string | null {
  const place = MANY_OF_THEM.exec(text)?.[0];
  if (!place) return null;
  if (COORDINATES.test(text) || NUMBERED_REFERENCE.test(text) || ADDRESS.test(text) || NUMBERED_ROAD.test(text) || streetIn(text) !== null || townIn(text, areas)) return null;
  // A kind of place with a name of its own ("the Lincoln Inn hotel"): as before.
  if (!/^[A-Z]/.test(place) && /^(?:hotel|motel|mall|parking|shopping|supermarket|grocery)/i.test(place) && strictLandmark(text.replace(/\b(?:in|at|on|by|near) /gi, ''))) return null;
  return place;
}

/** A street by name: not "just across the road", which names none. */
function streetIn(text: string): string | null {
  const found = text.match(STREET)?.[0]?.trim() ?? null;
  return found && !/\b(?:the|a|this|that|same|other|my|our|food|by the|across) \S+$/i.test(found) ? found : null;
}

/** What `classifyLocation` says when no rule knows the text. */
export const NO_RULE = 'treated as a specific place';

function roadIn(text: string): string | null {
  return (
    text.match(NUMBERED_ROAD)?.[0] ??
    (GENERIC_ROAD.test(text) ? `the ${text.match(GENERIC_ROAD)![0].toLowerCase()}` : null) ??
    streetIn(text)
  );
}

function isKnownArea(text: string, areas: readonly string[]): boolean {
  const bare = text
    .toLowerCase()
    .replace(/\b(?:in|near|around|outside(?: of)?|by|close to|the|somewhere)\b/g, ' ')
    .replace(/[^a-z0-9 ]/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
  return areas.some((area) => area.toLowerCase().trim() === bare);
}

interface Rule {
  name: string;
  status: Exclude<LocationStatus, 'missing'>;
  test: (text: string, options: LocationOptions) => boolean;
}

/** Ordered: the first matching rule decides. Add rules here to extend. */
export const LOCATION_RULES: Rule[] = [
  { name: 'coordinates', status: 'complete', test: (t) => COORDINATES.test(t) },
  { name: 'numbered exit or marker', status: 'complete', test: (t) => NUMBERED_REFERENCE.test(t) },
  { name: 'street address', status: 'complete', test: (t) => ADDRESS.test(t) },
  {
    name: 'intersection',
    status: 'complete',
    test: (t, o) => {
      if (INTERSECTION_WORDS.test(t)) return true;
      if (o.strict) return t.split(/(?<=[.!?;,])\s+/).some((sentence) => strictIntersection(sentence));
      const parts = t.split(/\s+(?:and|&|at)\s+/i).filter((p) => p.trim().length > 0);
      return parts.length >= 2 && parts.some((p) => STREET.test(p) || NUMBERED_ROAD.test(p)) && parts.every((p) => !VAGUE.test(p));
    },
  },
  { name: 'one of many', status: 'partial', test: (t, o) => Boolean(o.strict) && whichOne(t, o.knownAreas ?? []) !== null },
  { name: 'named landmark', status: 'complete', test: (t, o) => (o.strict ? strictLandmark(t) : LANDMARK.test(t)) },
  {
    name: 'near a specific place',
    status: 'complete',
    test: (t, o) => {
      if (HEDGE.test(t)) return false;
      const target = t.match(LANDMARK_PREPOSITION)?.[1];
      if (!target || VAGUE_TARGET.test(target) || NUMBERED_ROAD.test(target)) return false;
      // On the cascade path, "near some gas station" is near none in particular (rehearsal g1). The older paths keep their reading.
      if (o.strict && /^(?:some|any|one|somewhere|something|whatever)$/i.test(target)) return false;
      if (o.strict && ANY_ONE_OF_A_KIND.test(t)) return false;
      return !isKnownArea(target, o.knownAreas ?? []);
    },
  },
  { name: 'road without a point on it', status: 'partial', test: (t) => NUMBERED_ROAD.test(t) || GENERIC_ROAD.test(t) },
  { name: 'street without a number or cross street', status: 'partial', test: (t) => STREET.test(t) },
  { name: 'vague area', status: 'partial', test: (t, o) => VAGUE.test(t) || isKnownArea(t, o.knownAreas ?? []) },
  // A name and nothing else: no number, no street, no landmark the rules know.
  // "Dakolani", one word, was a misheard neighbourhood on a real call, saved
  // and never questioned. "Saint John's", two words, was a town on another
  // (b870cc31): taken as a specific place, it went to the towing team as the
  // location. A driver cannot find either. A business the rules do not know
  // ("Bob's Auto Body") is asked about once too, which costs one question;
  // the judge, when it is sure, can still take it as precise.
  { name: 'a name with no street, number or landmark', status: 'partial', test: (t) => PLACE_NAME_ONLY.test(t.trim()) },
];

export function classifyLocation(
  location: string | null | undefined,
  options: LocationOptions = {},
): LocationAssessment {
  const text = (location ?? '').trim();
  if (!text) return { status: 'missing', reason: 'no location', road: null };

  for (const rule of LOCATION_RULES) {
    if (!rule.test(text, options)) continue;
    const which = rule.name === 'one of many' ? whichOne(text, options.knownAreas ?? []) : null;
    return { status: rule.status, reason: rule.name, road: roadIn(text), ...(which ? { which } : {}) };
  }
  return { status: 'complete', reason: NO_RULE, road: roadIn(text) };
}

/**
 * A road and a point on it, by the rules: an exit, a marker, a crossing or a named landmark. Enough to drive to, so the
 * model's "not precise" does not stand over it: real call 326e39ac was asked "And where exactly?" after "Route 9 heading
 * north, just past the Shell station, last exit Maple Avenue".
 */
export function pointOnRoad(location: string): boolean {
  const read = classifyLocation(location, { strict: true });
  // One of many, with the town that tells which: enough too.
  if (read.status === 'complete' && MANY_OF_THEM.test(location)) return true;
  return read.status === 'complete' && read.road !== null && ['numbered exit or marker', 'intersection', 'named landmark'].includes(read.reason);
}

const HEADING = /\b(north|south|east|west)(?:bound)?\b/i;
const FILLING = new Set('a an the on at in of to my is was i think just right from by near past after before last seen saw exit number'.split(' '));
const DISTANCE = /^(?:\d+|one|two|three|four|five|half|quarter|couple|few|about|maybe|mile|miles|yards|feet|kilometers?|km)$/;
const roadKey = (text: string) => {
  const road = text.match(NUMBERED_ROAD)?.[0];
  return road ? (/\d+[a-z]?$/i.exec(road)?.[0].toLowerCase() ?? null) : null;
};
const markers = (text: string, kind: RegExp) => [...text.matchAll(kind)].map((found) => found[1]!.toLowerCase()).join();
const telling = (clause: string) => (clause.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? []).filter((word) => !FILLING.has(word)).map((word) => word.replace(/^(north|south|east|west)bound$/, '$1'));

/**
 * A second description of the same place, put together with the first: what only the first had is kept, what the second
 * says better takes its place. Null when they are not the same place, or disagree (another road, direction, exit or
 * marker): the later one stands alone. Real call 326e39ac lost "heading north" to "Route 9, a quarter mile past a Shell station".
 * `more`: the caller was asked for more of the place, so a description with no road in it is about the one they gave.
 */
export function placeTogether(previous: string, next: string, more = false): string | null {
  const [was, now] = [roadKey(previous), roadKey(next)];
  if (!was || (now ? now !== was : !more || ADDRESS.test(next) || STREET.test(next))) return null;
  const [from, to] = [HEADING.exec(previous)?.[1], HEADING.exec(next)?.[1]];
  if (from && to && from.toLowerCase() !== to.toLowerCase()) return null;
  for (const kind of [/\bexit\s*(?:number|#)?\s*(\d+[a-z]?)\b/gi, /\b(?:mile ?marker|marker|milepost)\s*(\d+)\b/gi]) {
    const [a, b] = [markers(previous, kind), markers(next, kind)];
    if (a && b && a !== b) return null;
  }
  const clauses = (text: string) => text.split(/[,;]\s*|[.!?]\s+/).map((one) => one.trim().replace(/[.!?]+$/, '')).filter(Boolean);
  const kept = clauses(previous);
  for (const clause of clauses(next)) {
    const words = telling(clause);
    if (words.length === 0 || kept.some((one) => words.every((word) => telling(one).includes(word)))) continue;
    // The same landmark with a distance given for it now: the earlier clause gives way to it.
    const measured = words.some((word) => DISTANCE.test(word));
    const over = kept.findIndex((one) => {
      const had = telling(one).filter((word) => !(measured && DISTANCE.test(word)));
      return had.length > 0 && had.every((word) => words.includes(word));
    });
    if (over >= 0) kept[over] = clause;
    else kept.push(clause);
  }
  return kept.join(', ');
}

/** Two roads joined in one sentence: "Main Street and 5th Avenue", "I-95 at Route 1". Not "Street, Texas. And the nearby town". */
function strictIntersection(sentence: string): boolean {
  const parts = sentence.split(/\s+(?:and|&|at)\s+/i).map((p) => p.trim()).filter(Boolean);
  if (parts.length < 2) return false;
  const road = (p: string) => STREET.test(p) || NUMBERED_ROAD.test(p);
  return parts.filter(road).length >= 2 && parts.every((p) => !VAGUE.test(p));
}

/** Words a landmark is known by on their own, without a name: a brand, or a kind there is only one of nearby. */
const NAMED_ON_ITS_OWN =
  /\b(?:walmart|target|costco|home depot|lowe'?s|mcdonald'?s|starbucks|shell|exxon|chevron|texaco|love'?s|pilot|flying j|buc-?ee'?s|qt|quiktrip|7-eleven|gas station|petrol station|service station|truck stop|rest (?:area|stop)|travel (?:center|centre|plaza)|toll (?:booth|plaza))\b/i;

/** A kind of place said as any one of them: "a truck stop", "some gas station". */
const ANY_ONE_OF_A_KIND =
  /\b(?:some|a|an|any|one)\s+(?:gas station|petrol station|service station|truck stop|rest (?:area|stop)|travel (?:center|centre|plaza)|toll (?:booth|plaza))\b/i;

/** The kinds of place in `NAMED_ON_ITS_OWN`, as against its brands. */
const GENERIC_KIND = /^(?:gas station|petrol station|service station|truck stop|rest (?:area|stop)|travel (?:center|centre|plaza)|toll (?:booth|plaza))$/i;

/**
 * A landmark a driver could find: a brand or a named place ("St. Mary's Hospital", "the Lincoln bridge"), not a kind
 * of place on its own ("is hospital", "a store").
 */
function strictLandmark(text: string): boolean {
  // A kind of place said as any one of them ("near some gas station", "by a rest stop") names none: rehearsal g1 saved
  // "on the highway near some gas station" as complete and never asked where. A brand still names one ("a Walmart").
  const own = NAMED_ON_ITS_OWN.exec(text);
  if (own && !(GENERIC_KIND.test(own[0]) && /\b(?:some|a|an|any|one)\s+$/i.test(text.slice(0, own.index)))) return true;
  const match = LANDMARK.exec(text);
  if (!match) return false;
  // A name before the kind of place: a capitalised word that does not open the sentence ("near Lincoln Park").
  const before = text.slice(0, match.index).trimEnd();
  const word = /([A-Za-z0-9'&.-]+)$/.exec(before)?.[1] ?? '';
  const opensSentence = /(?:^|[.!?]\s*)[A-Za-z0-9'&.-]+$/.test(before);
  return /^[A-Z0-9]/.test(word) && !opensSentence && !/^(?:The|A|An|I|It|My)$/.test(word);
}

/**
 * The call's saved location: Jev's judgment when it was made about exactly
 * this text and the model was sure enough, otherwise the rules above. Jev
 * can overrule the rules both ways: "Dakolani" is judged too vague, and a
 * landmark the rules do not know is judged precise.
 *
 * Where no rule knows the text, the rules' "complete" is a default, not a
 * finding, and Jev's reading of the same text is taken however sure it is.
 * On a real call (be577e89) "I am in the ninety first" was judged not
 * precise at 0.31, went to the default, and the caller was never asked for
 * the street.
 */
export function assessLocation(ctx: ConversationContext, options: LocationOptions = {}): LocationAssessment {
  const text = (ctx.values.location ?? '').trim();
  const judged = ctx.judgments?.location;
  const strict = options.strict ?? Boolean(ctx.cascade);
  const ruled = classifyLocation(ctx.values.location, { ...options, strict });
  // "The highway" is never somewhere a driver can find (151e1a32: judged otherwise, the detail was never asked).
  // Nor is "Walmart", however many signs are near it.
  if (ruled.which) return ruled;
  if (BARE_ROAD.test(text)) return { ...ruled, status: 'partial', reason: 'a road and nothing on it' };
  if (text && judged && judged.text === ctx.values.location) {
    // On the cascade path a location the rules call partial is lifted to complete only by a sure judge (real call
    // df64611e: "Pakistan one two three Street Number 4" was judged complete at 0.61 and never asked about again).
    const lifting = strict && ruled.status === 'partial' && ruled.reason !== NO_RULE && judged.status === 'complete';
    if (judged.confidence >= (lifting ? STRICT_UPGRADE_FLOOR : LOCATION_CONFIDENCE_FLOOR)) {
      return { status: judged.status, reason: `judged ${judged.status} (confidence ${judged.confidence.toFixed(2)})`, road: roadIn(text) };
    }
    if (ruled.reason === NO_RULE) {
      return { status: judged.status, reason: `judged ${judged.status} (confidence ${judged.confidence.toFixed(2)}), where no rule knows the text`, road: roadIn(text) };
    }
  }
  return ruled;
}

/** Lower case, letters and figures only. */
const placeKey = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
/** A house number and the word after it: "300 reunion". */
const HOUSE = /\b(\d{1,6}) ([a-z]+)/;

/**
 * Two place descriptions of the same spot: one holds the other, or both give the same house number on the same
 * street ("300 Reunion Boulevard" and "300 Reunion Boulevard in Dallas, in the hotel car park").
 */
export function samePlace(a: string, b: string): boolean {
  const one = placeKey(a);
  const two = placeKey(b);
  if (!one || !two) return false;
  if (one.includes(two) || two.includes(one)) return true;
  const houseOne = HOUSE.exec(one);
  const houseTwo = HOUSE.exec(two);
  return Boolean(houseOne && houseTwo && houseOne[0] === houseTwo[0]);
}

/** What a correction takes back, at its end: ", not 1450", "instead of Elm". */
const TAKEN_BACK = /,?\s*(?:not|instead of|rather than)\s+[^,.;!?]*[.!?]?$/i;
/** A place given only as beside something: "next to the Shell gas station", "it's by the school". */
const ONLY_BESIDE = /^(?:(?:it'?s|i'?m|we'?re|it is|i am)\s+)?(?:right\s+|just\s+)?(?:near|next to|by|behind|beside|opposite|across (?:the street )?from|in front of|outside(?: of)?|close to|just (?:past|before|after))\b/i;

/**
 * A later detail that only makes sense on the road already given ("exit 42"
 * after "I-95") is combined with it, so the lead says "I-95, exit 42".
 */
export function refineLocation(previous: string | undefined, nextSaid: string, options: { noRepeats?: boolean } = {}): string {
  // The cascade path: a correction keeps what it puts right, not what it takes back. Rehearsal e1: "Oh wait, it's 1540
  // Oak Lawn, not 1450." was saved as "1540 Oak Lawn, not 1450" and read back so.
  const taken = options.noRepeats ? nextSaid.replace(TAKEN_BACK, '').trim() : nextSaid;
  const next = taken || nextSaid;
  if (!previous) return next;
  // Asked which one, they give the street or the town: it is added to the place, not put in its stead.
  if (options.noRepeats && taken === nextSaid && whichOne(previous) && !MANY_OF_THEM.test(next)) {
    return next.toLowerCase().includes(previous.toLowerCase()) ? next : `${previous}, ${next.replace(/[\s.!?,;:]+$/, '')}`;
  }
  // The cascade path: a landmark said on its own after a place a driver can find is more about that place, not a new
  // one. Rehearsal c2: "I'm at 2250 Elm Street in Fort Worth ... next to the Shell gas station." was two turns, and the
  // second replaced the address with "Next to the Shell gas station".
  if (options.noRepeats && ONLY_BESIDE.test(next) && !ADDRESS.test(next) && classifyLocation(previous, { strict: true }).status === 'complete') {
    return next.toLowerCase().includes(previous.toLowerCase()) ? next : `${previous}, ${next.charAt(0).toLowerCase()}${next.slice(1).replace(/[\s.!?,;:]+$/, '')}`;
  }
  const before = classifyLocation(previous);
  if (before.status !== 'partial' || !before.road) return next;
  if (roadIn(next) || next.toLowerCase().includes(previous.toLowerCase())) return next;
  if (!options.noRepeats) return `${previous}, ${next}`;
  // The cascade path: never the same piece twice. A line said in two parts is read again whole, and its first part is
  // in the saved location already (real call df64611e: "Street, Texas, Street, Texas. And the nearby town…").
  const said = new Set(locationWords(previous));
  const pieces = next.split(/(?<=[.,;!?])\s+|\s+(?=and\b)/i).filter((piece) => {
    const words = locationWords(piece).filter((word) => word !== 'and');
    return words.length > 0 && !words.every((word) => said.has(word));
  });
  if (pieces.length === 0) return previous;
  return `${previous}, ${pieces.join(' ').replace(/^and\s+/i, '').replace(/[\s.!?,;:]+$/, '')}`;
}

/** A location's words, lower case, without marks. */
function locationWords(text: string): string[] {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(' ').filter(Boolean);
}
