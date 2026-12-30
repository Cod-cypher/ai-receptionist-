/**
 * The lines the receptionist says word for word, and the one-off instructions
 * for the replies the backend scripts: the greeting, the read-back, the
 * goodbyes, the silence check, the fallback after a broken rule.
 *
 * They are fixed here rather than left to the model so that they never
 * promise a time or a price, never turn into another question, and read a
 * callback number the caller dictated digit by digit. `checkReply()` still
 * checks every one.
 *
 * The model copies them exactly, so they are written the way a receptionist
 * talks: contractions, "you", short sentences. None opens with a one-word
 * ack ("Okay,", "Alright,"): the read-back and the goodbye come after a tool
 * call, when the gateway has often just played a filler ("Okay.",
 * "Alright."), and the caller would hear it twice.
 */

import type { RequirementId } from '@towai/shared';

import type { IntakeSnapshot } from '../../conversation/intake';
import { placeOnly } from '../../conversation/location';
import type { SummaryLine } from '../../conversation/types';
import { SERVICE_LABEL } from '../judgment/typesafe-questions';

export function greetingInstructions(greeting: string): string {
  return `Start the call. Say exactly this and nothing else: "${greeting}"`;
}

/** Said word for word when the caller goes quiet: on a real call the model dressed this up and asked for a confirmation it had never read back. */
export const SILENCE_CHECK_LINE = 'Still there?';
/**
 * Said when the caller spoke and nobody could make out a word of it. One
 * line, always the same: nothing in it is taken from what they may have
 * said, because nothing is known of it.
 */
export const NOT_CAUGHT_LINE = "I didn't catch that. Could you say it again?";
/**
 * The lines said word for word from a recording where one is ready (the
 * recorded-lines cache), and by the model, told to say exactly this, where
 * none is. On a real call (ada4611e) the model, told to say "Still there?"
 * and nothing else, said "Sure. What's the make and model?".
 */
export const RECORDED_LINES: readonly string[] = [SILENCE_CHECK_LINE, NOT_CAUGHT_LINE];

/** What every goodbye leaves out. "They'll call you soon" passes the arrival-time rule, so "soon" is named. */
const NOTHING_MORE = 'Ask nothing, don\'t read the details again, and don\'t say when the team will call, not even "soon".';

export const TURN_LIMIT_GOODBYE_INSTRUCTIONS = `The call has run too long, so it's ending. In one or two short sentences, say the towing team has what they need and will give them a call, then say goodbye. ${NOTHING_MORE}`;

/** The caller was asked to confirm the read-back turn after turn and never clearly did. */
export const UNCONFIRMED_GOODBYE_INSTRUCTIONS = `The call is ending. In one or two short sentences, say you've passed the details to the towing team, who will call to confirm them, then say goodbye. ${NOTHING_MORE}`;

export const SILENCE_GOODBYE_INSTRUCTIONS = `The caller has gone quiet, so the call is ending. In one or two short sentences, say the towing team will give them a call, then say goodbye. ${NOTHING_MORE}`;

/** After a reply was stopped for breaking a rule. */
export function guardrailRecoveryInstructions(detail: string, heard = ''): string {
  const stopped = heard
    ? `The caller heard you begin "${heard}" before your reply was stopped, because it ${detail}.`
    : `Your last reply was stopped before the caller heard it, because it ${detail}.`;
  return `${stopped} Never do that. Carry on without it; if they asked about it, say the team will go over it with them when they call. Keep it short.`;
}

/**
 * After a reply was stopped for thinking aloud ("what's my next move?"). Not a
 * claim to retract, so no fixed line follows a second time: the model is told
 * again and carries on with the required action.
 */
export const SELF_TALK_RECOVERY_INSTRUCTIONS =
  "Your last reply was stopped because you were thinking aloud about your instructions, tools or next step, and the caller hears every word. Say only what you'd say to the caller, and do the REQUIRED ACTION from the latest CALL STATE. Don't apologise for it.";

/**
 * Pinned once the call is ending, in place of the last action note. On a real
 * call the goodbye was asked for while the pinned note still said "ask whether
 * the details were right", and "Were those details right?" was the last thing
 * the caller heard before the line closed.
 */
export const ENDING_NOTE = `REQUIRED ACTION: CLOSE\nThe call is ending; nothing more is needed from the caller. Say only the goodbye. ${NOTHING_MORE}`;

/**
 * What the towing team will still ask the caller, in words spoken to them.
 * Each one follows "they'll give you a call to ask", so each reads as what is
 * asked: "to get the vehicle" would sound like a promise to come for it.
 */
const STILL_TO_ASK: Record<Exclude<RequirementId, 'customerPhone'>, string> = {
  serviceType: 'what help you need',
  location: 'where the vehicle is',
  vehicle: "what you're driving",
  vehicleCondition: "what's wrong with it",
  vehicleMovable: 'whether it can move',
  customerName: 'your name',
};

function inWords(items: string[]): string {
  return items.length > 1 ? `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}` : (items[0] ?? '');
}

/**
 * Said word for word when the caller has said yes to the read-back. A goodbye
 * the model phrases from instructions can come out as another question.
 * Anything still missing is what the towing team will call about.
 */
export function confirmedGoodbyeLine(state: IntakeSnapshot | undefined): string {
  const name = state?.collected.customerName;
  const toAsk = (state?.missing ?? []).filter((id): id is keyof typeof STILL_TO_ASK => id !== 'customerPhone').map((id) => STILL_TO_ASK[id]);
  const about = toAsk.length > 0 ? ` to ask ${inWords(toAsk)}` : '';
  return `You're all set${name ? `, ${name}` : ''}. I've passed everything to the towing team and they'll give you a call${about}. Take care.`;
}

/** Said word for word when the model breaks a rule a second time. */
export const SAFE_FALLBACK_LINE = "I can't confirm that from here, but the team will go over it with you when they call.";

export function exactLineInstructions(line: string): string {
  return `Say exactly this and nothing else: "${line}"`;
}

/** A phone number as it should be read aloud: digit by digit, in groups. */
export function spokenDigits(e164: string): string {
  const digits = e164.replace(/\D/g, '');
  const spaced = (s: string) => s.split('').join(' ');
  if (e164.startsWith('+1') && digits.length === 11) {
    const n = digits.slice(1);
    return `${spaced(n.slice(0, 3))}, ${spaced(n.slice(3, 6))}, ${spaced(n.slice(6))}`;
  }
  // Groups given with the number (`groupedNumber`, the cascade path) are kept as they are.
  const given = e164.trim().replace(/^\+/, '').split(/\s+/).filter(Boolean);
  const groups = given.length > 1 ? given : (digits.match(/.{1,3}/g) ?? [digits]);
  // A number kept as the caller said it, with no country code (the cascade path, any country): no "plus" before it.
  return `${e164.startsWith('+') ? 'plus ' : ''}${groups.map(spaced).join(', ')}`;
}

/**
 * Another country's number as it is read back on the cascade path: its country code on its own, then the rest in
 * threes, a four first when they do not divide ("+44 7700 900 123"). Rehearsal f, round 3: "+44 7700 900 123" was read
 * "plus 4 4 7, 7 0 0, 9 0 0, 1 2 3". A North American number, or one with no country code, is left as it is.
 */
export function groupedNumber(e164: string): string {
  const digits = e164.replace(/\D/g, '');
  if (!e164.startsWith('+') || e164.startsWith('+1')) return e164;
  const country = countryCode(digits);
  const rest = digits.slice(country.length);
  const lead = rest.length % 3 === 1 && rest.length > 4 ? 4 : rest.length % 3 === 2 && rest.length > 5 ? 2 : 3;
  const groups = [rest.slice(0, lead), ...(rest.slice(lead).match(/.{1,3}/g) ?? [])].filter(Boolean);
  return `+${[country, ...groups].join(' ')}`;
}

/** Country calling codes of two digits (the codes are prefix-free: 1 and 7 are one digit, the rest not listed are three). */
const TWO_DIGIT_COUNTRY = new Set([20, 27, 30, 31, 32, 33, 34, 36, 39, 40, 41, 43, 44, 45, 46, 47, 48, 49, 51, 52, 53, 54, 55, 56, 57, 58, 60, 61, 62, 63, 64, 65, 66, 81, 82, 84, 86, 90, 91, 92, 93, 94, 95, 98]);

/** The country calling code a number's digits open with. */
function countryCode(digits: string): string {
  if (/^[17]/.test(digits)) return digits.slice(0, 1);
  return TWO_DIGIT_COUNTRY.has(Number(digits.slice(0, 2))) ? digits.slice(0, 2) : digits.slice(0, 3);
}

/** The question that ends every read-back. The backend, the live check and the eval wait for the answer to it. */
export const READ_BACK_QUESTION = 'Did I get all that right?';

/**
 * The read-back, word for word. It is the caller's one chance to catch a
 * mishearing before the lead reaches the towing team, so it is not left to
 * the model to phrase. Two short sentences and the question the backend
 * waits for an answer to: the help and the vehicle and where it is, then the
 * number to call back on. "A tow for the 2016 Honda Civic at 3114 Holloway
 * Street. We'll call you back on this number. Did I get all that right?"
 *
 * Only what a dispatcher needs confirmed is said (`readBack` in
 * next-action.ts picks it): not the caller's name, not whether it moves, not
 * what is wrong with it. Those are saved and on the lead. Read out, they made
 * a read-back of 15 seconds on real call 5176f4be, where the caller hung up
 * 12 seconds in, and of 10 seconds on 42eea36e, where they hung up after 6:
 * both leads went out unconfirmed. This one is some five or six seconds at
 * the pace of those calls (24 to 26 words where there were 46). A number the
 * caller dictated is still read digit by digit; the one they are ringing
 * from, once they have said it is the best one, is "this number".
 */
export function renderReadBack(lines: SummaryLine[]): string {
  const parts = readBackParts(lines);
  if (parts.length === 0) return READ_BACK_QUESTION;
  return `${sayParts(parts)} ${READ_BACK_QUESTION}`;
}

/** Case, punctuation and spacing ignored, so that what was heard can be found in what was said. */
const plain = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/**
 * What is left of a read-back the caller spoke over, given the part they
 * heard. A detail they heard only the start of is said again whole. The
 * read-back is never started again from the top: on a real call that is how
 * the caller came to hear their own name and address three times. It follows
 * the model's answer to what the caller said, hence "As I was saying".
 */
export function renderReadBackRest(lines: SummaryLine[], heard: string): string {
  const heardPlain = ` ${plain(heard)} `;
  const parts = readBackParts(lines);
  // Details are read in order, so everything after the first one not heard in full is unheard too.
  const firstUnheard = parts.findIndex((part) => !heardPlain.includes(` ${plain(part.text)} `));
  if (firstUnheard === -1) return READ_BACK_QUESTION;
  if (firstUnheard === 0) return renderReadBack(lines);
  // Where it is, picked up on its own: "it's at 3114 Holloway Street".
  const rest = parts.slice(firstUnheard).map((part) => (part.kind === 'where' ? `it's ${part.text}` : lowerFirst(part.text)));
  return `As I was saying, ${rest.join(', and ')}. ${READ_BACK_QUESTION}`;
}

/**
 * One piece of the read-back, as it is matched against what the caller heard.
 * `what`: the help and the vehicle ("a tow for the 2016 Honda Civic").
 * `where`: where it is, and where it is going ("at 3114 Holloway Street").
 * `callback`: the number ("we'll call you back on this number").
 */
interface ReadBackPart {
  text: string;
  kind: 'what' | 'where' | 'callback';
  /** How a `where` follows the `what` before it: a space, or a comma when it is only where the vehicle is going. */
  after?: ' ' | ', ';
}

const upperFirst = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
const lowerFirst = (text: string) => `${text.charAt(0).toLowerCase()}${text.slice(1)}`;

/**
 * The parts, as they are said: what and where in one sentence, the number in
 * a second. Both renderings are made from the same parts, so the parts
 * matched against what the caller heard are exactly the words they heard.
 */
function sayParts(parts: ReadBackPart[]): string {
  const sentences: string[] = [];
  for (const part of parts) {
    if (part.kind === 'where' && sentences.length > 0) sentences[sentences.length - 1] += `${part.after ?? ' '}${part.text}`;
    else sentences.push(upperFirst(part.text));
  }
  return sentences.map((sentence) => `${sentence}.`).join(' ');
}

function readBackParts(lines: SummaryLine[]): ReadBackPart[] {
  const value = (label: string) => lines.find((line) => line.label === label)?.value;
  const parts: ReadBackPart[] = [];

  const service = value('Service');
  const vehicle = value('Vehicle');
  const year = value('Vehicle year');
  const location = value('Location');
  const destination = value('Destination');
  const going = destination ? `, going to ${destination}` : '';

  // What it is, said with the help it needs: "a tow for the 2016 Hyundai Sonata".
  const help = service ? spokenService(service) : undefined;
  const car = vehicle ? `the ${year ? `${year} ` : ''}${spokenVehicle(vehicle)}` : undefined;
  const what = help && car ? `${help} for ${car}` : (help ?? car);
  if (what) {
    parts.push({ text: what, kind: 'what' });
    if (location) parts.push({ text: `${placed(location)}${going}`, kind: 'where', after: ' ' });
    else if (destination) parts.push({ text: `going to ${destination}`, kind: 'where', after: ', ' });
  } else if (location) {
    parts.push({ text: `the vehicle is ${placed(location)}${going}`, kind: 'what' });
  } else if (destination) {
    parts.push({ text: `the vehicle is going to ${destination}`, kind: 'what' });
  }

  // A number the caller dictated, or one they have not confirmed, is read
  // digit by digit: the read-back is their chance to catch a wrong digit.
  // The number they are ringing from, once they have said it is the best one,
  // is not: on call 5176f4be its ten digits were read one turn after "Is this
  // the best number to reach you on?" "Yeah.".
  const callback = value('Callback number');
  if (callback) parts.push({ text: `we'll call you back on ${spokenDigits(callback)}`, kind: 'callback' });
  else if (value('Callback caller ID')) parts.push({ text: "we'll call you back on this number", kind: 'callback' });

  return parts;
}

/* -------------------------------------------------------------------------- */
/*  Saved values, as they are said                                            */
/* -------------------------------------------------------------------------- */

type ServiceKind = keyof typeof SERVICE_LABEL;

/** Each kind of help as it opens the read-back ("A tow for the Honda Civic ..."). Typed against `SERVICE_LABEL`, so a new kind of help needs its words here. */
const SERVICE_SPOKEN: Record<ServiceKind, string> = {
  tow: 'a tow',
  jump_start: 'a jump start',
  flat_tire: 'help with a flat tire',
  lockout: 'a lockout',
  fuel_delivery: 'fuel',
  winch_out: 'a winch-out',
};

/**
 * Other words the same help is saved as: the caller's own, kept as said
 * ("towing"), and the older pipelines' ("vehicle towing"). On a real call the
 * read-back said "you need a vehicle towing".
 */
const SERVICE_SAID_AS: Record<string, ServiceKind> = {
  ...Object.fromEntries((Object.entries(SERVICE_LABEL) as Array<[ServiceKind, string]>).map(([kind, label]) => [plain(label), kind])),
  towing: 'tow',
  'vehicle towing': 'tow',
  'car towing': 'tow',
  'tow truck': 'tow',
  jump: 'jump_start',
  jumpstart: 'jump_start',
  boost: 'jump_start',
  'battery jump': 'jump_start',
  'flat tyre': 'flat_tire',
  flat: 'flat_tire',
  'tire change': 'flat_tire',
  'tyre change': 'flat_tire',
  'lock out': 'lockout',
  'locked out': 'lockout',
  unlock: 'lockout',
  fuel: 'fuel_delivery',
  gas: 'fuel_delivery',
  'gas delivery': 'fuel_delivery',
  'out of gas': 'fuel_delivery',
  'out of fuel': 'fuel_delivery',
  winch: 'winch_out',
  winching: 'winch_out',
  winchout: 'winch_out',
};

/**
 * "a tow" for "vehicle towing". Anything else is said as it was saved
 * ("roadside assistance for the Honda Civic"): a guess at a closer word
 * could drop a detail ("two flat tires" is not "a flat tire").
 */
export function spokenService(service: string): string {
  const key = plain(service)
    .replace(/^(?:a|an|some) /, '')
    .replace(/ services?$/, '');
  const kind = SERVICE_SAID_AS[key];
  return kind ? SERVICE_SPOKEN[kind] : service;
}

/**
 * Words that describe a kind of vehicle rather than name one. A saved value
 * made only of these is a type ("Small Car", from a real call) and is said in
 * lower case; anything else holds a make or model and keeps its case.
 */
const VEHICLE_TYPE_WORDS = new Set([
  ...['car', 'truck', 'pickup', 'pick-up', 'van', 'minivan', 'suv', 'sedan', 'saloon', 'coupe', 'hatchback', 'wagon', 'estate'],
  ...['convertible', 'crossover', 'motorcycle', 'motorbike', 'bike', 'scooter', 'moped', 'bus', 'trailer', 'camper', 'motorhome'],
  ...['rv', 'atv', 'utv', 'semi', 'tractor', 'box', 'flatbed', 'dump', 'tow', 'cargo', 'panel', 'delivery', 'utility', 'limo'],
  ...['vehicle', 'auto', 'automobile', '18-wheeler', 'wheeler', 'small', 'compact', 'mid-size', 'midsize', 'full-size', 'large'],
  ...['big', 'little', 'heavy', 'heavy-duty', 'light', 'medium', 'duty', 'sport', 'sports', 'family', 'electric', 'hybrid'],
  ...['two-door', 'four-door', 'old', 'new', 'white', 'black', 'silver', 'grey', 'gray', 'red', 'blue', 'green', 'dark'],
]);

/** Said letter by letter, so kept in capitals: "an SUV". */
const SPELLED_OUT = new Set(['suv', 'rv', 'atv', 'utv']);

function spokenType(type: string): string {
  return type
    .split(/\s+/)
    .map((word) => (SPELLED_OUT.has(word.toLowerCase()) ? word.toUpperCase() : word.toLowerCase()))
    .join(' ');
}

/** "Toyota Hilux (Pickup)" as "Toyota Hilux pickup", "Small Car" as "small car", "Hyundai Sonata" as it is. */
export function spokenVehicle(vehicle: string): string {
  const typed = /^(.*\S)\s*\(([^)]+)\)$/.exec(vehicle.trim());
  if (typed) return `${typed[1]} ${spokenType(typed[2]!)}`;
  const isType = vehicle.trim().split(/\s+/).every((word) => VEHICLE_TYPE_WORDS.has(word.toLowerCase()));
  return isType ? spokenType(vehicle.trim()) : vehicle;
}

/**
 * "at 3114 Holloway Street", but "on the highway, near mile marker 97": on a
 * real call the read-back said "the Toyota Corolla is at highway, shoulder
 * near mile marker 97". A location saved with its own first word ("on the
 * highway, 92 mile marker on the shoulder") is said as it is: on another real
 * call (a0b7d66e) the read-back said "the Ford 911 is at on the highway".
 */
export function placed(saved: string): string {
  // Never "at I'm in the highway" (151e1a32): the caller's words around the place are not said back.
  const location = placeOnly(saved) ?? saved;
  if (/^(?:on|at|in|near|by|outside|inside|behind|beside|next to|in front of|just off|off|past|between|across from|opposite)\b/i.test(location)) return location;
  // A numbered road is a name: "on Highway 75", not "on the Highway 75".
  if (/^(?:(?:highway|hwy|freeway|interstate|motorway|expressway|turnpike|route)\s+\d|(?:I|US|SR)[- ]\d)/i.test(location)) return `on ${location}`;
  if (/^the (?:highway|freeway|interstate|motorway|expressway|turnpike|shoulder|hard shoulder|side of the road)\b/i.test(location)) return `on ${location}`;
  // A street with no number on it and no other with it: "on Miller Road", but "at 3114 Holloway Street", "at Elm and 5th".
  if (/^(?!\d+\s)[^,&]*\s(?:street|st|avenue|ave|road|rd|boulevard|blvd|drive|dr|lane|ln|way|parkway)\.?$/i.test(location) && !/\b(?:and|at|by|near|on|off)\b|\b(?:street|avenue|road|boulevard|drive|lane)\s+\S/i.test(location)) return `on ${location}`;
  // "the Walmart parking lot", never "at Walmart parking lot".
  if (/^[A-Z][\w'’&.-]*(?: [A-Z][\w'’&.-]*)* (?:parking (?:lot|garage)|car park|gas station|entrance)\b/.test(location)) return `at the ${location}`;
  return /^(?:highway|freeway|interstate|motorway|expressway|turnpike|shoulder|hard shoulder)\b/i.test(location) ? `on the ${location}` : `at ${location}`;
}
