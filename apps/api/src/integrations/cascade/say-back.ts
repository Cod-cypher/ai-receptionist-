/**
 * What the caller gave, said back as it is taken (real call 84f64230, 17 December 2026). Every detail was met with
 * "Okay." or "Got it." and the next question, so a wrong one (a place, half a phone number) could not be put right
 * until a read-back that had nothing in it. The clerk writes these from what is saved, never the model: what is said
 * back is what the towing team will get.
 */

import type { IntakeSnapshot } from '../../conversation/intake';
import { classifyLocation } from '../../conversation/location';
import type { Topic } from '../../conversation/next-action';
import { groupedNumber, placed, spokenDigits, spokenService, spokenVehicle } from '../realtime/spoken-lines';

const KEYS = ['customerName', 'serviceType', 'vehicle', 'vehicleCondition', 'vehicleMovable', 'location', 'destination', 'customerPhone'] as const;
export type SaidBackKey = (typeof KEYS)[number];
export type SaidBack = Partial<Record<SaidBackKey, string>>;

const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
const trimmed = (value: string) => value.replace(/[\s.!?,;:]+$/, '');
const lowerFirst = (value: string) => (/^(?:I\b|[A-Z]{2})/.test(value) ? value : value.charAt(0).toLowerCase() + value.slice(1));
export const article = (value: string) => (/^(?:8|11\b|18\b|suv\b|[aeio])/i.test(value) ? 'an' : 'a');

/** What is wrong, as it is said: "it's moving very slow", "it won't start", "flat tire". */
export function spokenTrouble(condition: string): string {
  const said = lowerFirst(condition);
  if (/^(?:not\s|[a-z]+ing\b)/.test(said)) return `it's ${said}`;
  return /^(?:was|is|has|had|makes|won't|doesn't|can't|isn't|keeps|broke|died|stopped|stalled|overheated|will not|does not)\b/.test(said) ? `it ${said}` : said;
}

/** What is wrong in a few words, for the plain cases: a caller's whole sentence is never read back to them. */
const TROUBLES: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(?:won'?t|will not|doesn'?t|does not|didn'?t|can'?t|not) (?:re)?start|\bno start\b/i, "it won't start"],
  [/\bflat(?: tires?)?\b|\btires? (?:is|are|went|blew)|\bblow ?out\b/i, 'a flat tire'],
  [/\b(?:dead|flat|drained) battery\b|\bbattery(?:'s| is)? (?:dead|died|flat)\b/i, 'a dead battery'],
  [/\boverheat/i, "it's overheating"],
  [/\bout of (?:gas|fuel|petrol)\b/i, "it's out of gas"],
  [/\blocked (?:out|in)\b|\bkeys? (?:is |are )?(?:locked |stuck )?in(?:side)?\b/i, 'the keys are locked in'],
  [/\b(?:died|dead|cut out|shut off|stalled|quit)\b/i, 'it died on you'],
  [/\bstuck\b/i, "it's stuck"],
  [/\b(?:broke|broken) ?down\b/i, 'it broke down'],
];

/**
 * What is wrong, short enough to say back; null when there is no short way to say it. Real call 326e39ac heard its own
 * sentences read out: "Okay, a tow, a car, my car just died on me."
 */
export function shortTrouble(condition: string): string | null {
  const said = trimmed(condition);
  if (said.split(/\s+/).length <= 5 && !/[.!?]|\b(?:i|me|my|we|our|you)\b/i.test(said)) return spokenTrouble(said);
  return TROUBLES.find(([pattern]) => pattern.test(said.replace(/[‘’]/g, "'")))?.[1] ?? null;
}

/** A vehicle of no kind in particular: nothing in it to put right. */
const ANY_VEHICLE = /^(?:(?:a|the|my)\s+)?(?:car|vehicle|auto|automobile)$/i;

/** What is saved now, each as one value: compared with what the caller has been told. */
export function savedNow(state: IntakeSnapshot): SaidBack {
  const c = state.collected as Record<string, unknown>;
  const named = [text(c.vehicleMake), text(c.vehicleModel)].filter(Boolean).join(' ') || text(c.vehicleType);
  const out: SaidBack = {};
  const put = (key: SaidBackKey, value: string) => {
    if (value) out[key] = value;
  };
  put('customerName', text(c.customerName));
  put('serviceType', text(c.serviceType));
  put('vehicle', named ? `${state.vehicleYear ? `${state.vehicleYear} ` : ''}${spokenVehicle(named)}` : '');
  put('vehicleCondition', trimmed(text(c.vehicleCondition)));
  put('vehicleMovable', typeof c.vehicleMovable === 'boolean' ? String(c.vehicleMovable) : '');
  put('location', trimmed(text(c.location)));
  put('destination', trimmed(text(c.destination)));
  put('customerPhone', text(c.customerPhone));
  return out;
}

/** The details the caller has not been told are saved, or that have changed since. */
export function notSaidBack(now: SaidBack, told: SaidBack): SaidBackKey[] {
  return KEYS.filter((key) => now[key] !== undefined && now[key] !== told[key]);
}

/** Longest place said back whole. Past it: its first clause, and the next ones that still fit, a landmark before others. */
const PLACE_WORDS = 16;
const FIRST_CLAUSE_WORDS = 12;

export function spokenPlace(location: string): string {
  const whole = placed(location);
  const count = (words: string) => words.split(/\s+/).length;
  if (count(whole) <= PLACE_WORDS) return whole;
  const [first, ...rest] = whole.split(/[,;.]\s/).map(trimmed).filter(Boolean);
  const said = [trimmed(first!.split(/\s+/).slice(0, FIRST_CLAUSE_WORDS).join(' '))];
  const landmark = (clause: string) => Number(classifyLocation(clause, { strict: true }).status === 'complete');
  for (const clause of [...rest].sort((a, b) => landmark(b) - landmark(a))) if (count([...said, clause].join(' ')) <= PLACE_WORDS) said.push(clause);
  return said.join(', ');
}

/**
 * The details, said back in a few words: "Thank you, Ali.", "Okay, so you're at Iqbal Town.". Null for nothing to say.
 * The gateway leaves "Okay, " off when an acknowledgement was just heard.
 */
export function sayBack(now: SaidBack, keys: readonly SaidBackKey[], corrected = false, told: SaidBack = {}): string | null {
  const has = (key: SaidBackKey) => keys.includes(key);
  const said: string[] = [];
  if (has('customerName')) said.push(`Thank you, ${now.customerName}.`);
  // One sentence, as a person says it: "so your truck is stuck, and you need a winch-out", never a list of what was taken down.
  const vehicle = has('vehicle') ? now.vehicle! : null;
  const anyVehicle = vehicle !== null && ANY_VEHICLE.test(vehicle);
  const bare = vehicle?.replace(/^(?:a|an|the|my|your)\s+/i, '');
  const kindOnly = bare !== undefined && !/[A-Z0-9]/.test(bare.replace(/\b(?:SUV|RV|ATV)\b/g, ''));
  const theirs = bare === undefined ? null : anyVehicle ? 'your car' : kindOnly ? `your ${bare}` : `the ${bare}`;
  const service = has('serviceType') ? spokenService(now.serviceType!) : null;
  const trouble = has('vehicleCondition') ? shortTrouble(now.vehicleCondition!) : null;
  const wrong = trouble ? troubleOf(trouble, theirs ?? 'it') : null;
  let opened = true;
  if (wrong) said.push(`Okay, so ${wrong}${service && !sameHelp(service, wrong) ? `, and you need ${service}` : ''}.`);
  // The help that followed from what they said before ("no spare"): why, in a word, not a bare "A tow."
  else if (service && !theirs && now.vehicleCondition && told.serviceType) said.push(`Okay, then you'll need ${service}.`);
  else if (service) said.push(`Okay, ${service}${theirs && !anyVehicle ? ` for ${theirs}` : ''}.`);
  else if (bare !== undefined && !anyVehicle) said.push(`Okay, ${article(bare)} ${bare}.`);
  // Whether it moves is said only alone: beside anything else it follows from it, and "so it can't move" to "I'm stuck" is a machine's remark.
  else if (has('vehicleMovable') && keys.length === 1) said.push(now.vehicleMovable === 'true' ? 'Okay, so it can still move.' : "Okay, so it can't move.");
  else opened = false;
  // More of a place already said back: only what is new, not the whole of it each time.
  const more = has('location') && told.location && !corrected && now.location!.startsWith(`${told.location}, `) ? now.location!.slice(told.location.length + 2) : null;
  if (more) said.push(opened ? `And ${more}.` : `Got it, ${more}.`);
  else if (has('location')) said.push(opened ? `And you're ${spokenPlace(now.location!)}.` : corrected ? `Got it, ${trimmed(spokenPlace(now.location!)).replace(/^(?:at|on) (?!the\b)/, '')}.` : `Okay, so you're ${spokenPlace(now.location!)}.`);
  // One opening word is enough: "Thank you, Sam. So the keys are locked in the car."
  if (said.length > 1 && /^Okay, /.test(said[1]!)) said[1] = said[1]!.replace(/^Okay, (.)/, (_, first: string) => first.toUpperCase());
  if (has('destination')) said.push(`${said.length === 0 ? 'Okay, so' : 'And'} it's going to ${now.destination}.`);
  if (has('customerPhone')) said.push(`That's ${spokenDigits(groupedNumber(now.customerPhone!))}.`);
  return said.length > 0 ? said.join(' ') : null;
}

/** What is wrong, said of the vehicle: "your truck won't start", "it has a flat tire". */
function troubleOf(trouble: string, subject: string): string {
  if (/^it's /.test(trouble)) return subject === 'it' ? trouble : `${subject} is ${trouble.slice(5)}`;
  if (/^it /.test(trouble)) return `${subject} ${trouble.slice(3)}`;
  if (/^stuck\b/.test(trouble)) return `${subject}${subject === 'it' ? "'s" : ' is'} ${trouble}`;
  if (/^(?:a )?(?:flat|dead|blown|broken|bad)\b.*\b(?:tires?|battery|engine|transmission|axle|belt)$/.test(trouble)) return `${subject} has ${trouble.startsWith('a ') || /s$/.test(trouble) ? '' : 'a '}${trouble}`;
  if (/^the keys are locked in$/.test(trouble)) return `the keys are locked in ${subject === 'it' ? 'the car' : subject}`;
  return `${subject === 'it' ? "it's" : `${subject} has`} ${trouble}`;
}

/** The help is in what is wrong already: "help with a flat tire" after "it has a flat tire". */
const sameHelp = (service: string, wrong: string) => [/\bflat\b/, /\bfuel|gas\b/, /\block/].some((word) => word.test(service) && word.test(wrong));

/** Everything saved, for a caller who asks what we have. */
export function allWeHave(state: IntakeSnapshot, callerId: string): string {
  const now = savedNow(state);
  const said: string[] = [];
  if (now.customerName) said.push(`your name is ${now.customerName}`);
  if (now.serviceType) said.push(`you need ${spokenService(now.serviceType)}`);
  if (now.vehicle) said.push(`the vehicle is ${article(now.vehicle)} ${now.vehicle}`);
  const trouble = now.vehicleCondition ? shortTrouble(now.vehicleCondition) : null;
  if (trouble) said.push(`you said ${trouble}`);
  if (now.vehicleMovable) said.push(now.vehicleMovable === 'true' ? 'it can move' : "it can't move");
  if (now.location) said.push(`you're ${spokenPlace(now.location)}`);
  if (now.destination) said.push(`it's going to ${now.destination}`);
  if (now.customerPhone && now.customerPhone !== callerId) said.push(`your number is ${spokenDigits(groupedNumber(now.customerPhone))}`);
  if (said.length === 0) return "I don't have any details yet.";
  return `Here's what I have: ${said.length > 1 ? `${said.slice(0, -1).join(', ')}, and ${said.at(-1)}` : said[0]}.`;
}

const NEED_WORDS: Partial<Record<Topic, string>> = {
  service: 'what kind of help you need',
  location: 'where you are',
  vehicle: 'the make and model',
  condition: "what's wrong with the car",
  movable: 'whether it can move',
  name: 'your name',
  callback_number: 'a number to reach you on',
};

/** What is still needed, for a caller who asks: the first three, as a person would say it. */
export function stillNeeded(state: IntakeSnapshot): string | null {
  const wanted = (state.needed ?? []).map((one) => NEED_WORDS[one.topic]).filter((one): one is string => Boolean(one));
  if (wanted.length === 0) return null;
  const first = wanted.slice(0, 3);
  const list = first.length > 1 ? `${first.slice(0, -1).join(', ')} and ${first.at(-1)}` : first[0]!;
  return wanted.length > 3 ? `A few details to start with: ${list}.` : `Just ${list}.`;
}

const plain = (words: string) => words.replace(/[‘’]/g, "'").trim();

/** "What detail do you need?", "So what I need to provide you?": not "What do you need my name for?". */
export function asksWhatWeNeed(words: string): boolean {
  const line = plain(words);
  return (
    /\bwhat (?:else |other |kind of |more )?(?:details?|information|info)?\s*(?:do|are) you (?:still |also |guys )?(?:need|want|missing|looking for)(?: from me| to know)?\W*$/i.test(line) ||
    /\bwhat (?:else |other |details? |information |info )?(?:do |should |must )?i (?:still |also )?(?:(?:need|have) to |should |must )?(?:provide|give|tell)(?: to)?(?: you| the team)?\W*$/i.test(line)
  );
}

/** "Can you repeat all the information that you have?", "What do you have so far?" */
export function asksForDetails(words: string): boolean {
  const line = plain(words);
  return (
    /\b(?:repeat|read|say|tell me|go over|run through)\b[\w\s']{0,24}\b(?:information|info|details|everything|what you(?:'ve)? (?:have|got|wrote))\b(?![\w\s']*\b(?:company|business|service|price))/i.test(line) ||
    /\bwhat (?:information |info |details |all )?(?:do|have) you (?:have|got|written)(?: down)?(?: so far| on me| for me)\W*$/i.test(line) ||
    /\bwhat (?:did|have) i (?:just |already )?(?:told?|tell|give|given|said|say)(?: you)?(?: so far| already)?\W*$/i.test(line)
  );
}

/** The one detail of their own they ask for: "And what's my name?", "Do you have my number?" */
export function asksForOwn(words: string): 'customerName' | 'location' | 'customerPhone' | null {
  const found = /\b(?:what(?:'s| is| was) my|what (?:did|have) i (?:just |already )?(?:say|said|tell you|told you|give you|given you)(?: was)? my|(?:do|did|can) you (?:still |even )?(?:have|remember|know|catch|get) my) (?:own )?(name|number|phone|address|location)\b/i.exec(plain(words))?.[1]?.toLowerCase();
  // "Can you read the number back to me?" (real call 1cb61224: on no list, so the model answered without the number).
  const readBack = /\b(?:read|say|repeat|confirm|check)\b (?:me )?(?:back )?(?:my|the|that) (?:new |phone |callback )*(number|name|address|location)\b(?=(?: back| again| to me| for me| you (?:have|got|wrote)| please|,? please)*\s*(?:[.?!]|$))/i.exec(plain(words))?.[1]?.toLowerCase();
  const which = /\b(?:what|which) (?:phone |callback )?(number|name|address) (?:do|did) you (?:have|get|save|write)\b/i.exec(plain(words))?.[1]?.toLowerCase();
  const asked = found ?? readBack ?? which;
  if (!asked) return null;
  return asked === 'name' ? 'customerName' : asked === 'number' || asked === 'phone' ? 'customerPhone' : 'location';
}

/** The detail they asked for, or that it is not there yet (then the line asks for it itself). */
export function ownDetail(state: IntakeSnapshot, key: 'customerName' | 'location' | 'customerPhone', callerId: string): { line: string; has: boolean } {
  const value = savedNow(state)[key];
  if (key === 'customerName') return value ? { line: `You said your name is ${value}.`, has: true } : { line: "I didn't catch your name. What is it?", has: false };
  if (key === 'location') return value ? { line: `I have you ${spokenPlace(value)}.`, has: true } : { line: "I don't have that yet. Where are you right now?", has: false };
  if (value && value !== callerId) return { line: `I have ${spokenDigits(groupedNumber(value))}.`, has: true };
  return { line: value ? `I have the one you're calling from, ${spokenDigits(groupedNumber(value))}.` : "I only have the number you're calling from.", has: true };
}

/** What was just said back is wrong, and what is right is not given: "No, that's wrong.", or a bare "No.". */
export function rejectsSayBack(words: string): 'plain' | 'bare no' | null {
  const line = plain(words);
  if (/^(?:(?:no+|nope|nah|wait|sorry)[\s,.]+)*(?:that's|that is|it's|this is|you got (?:it|that|my \w+)) (?:wrong|incorrect|not (?:right|correct|it|my \w+|what i said))\W*$/i.test(line)) return 'plain';
  return /^(?:(?:no|nope|nah)[\s,.!]*)+$/i.test(line) ? 'bare no' : null;
}

const ASK_AGAIN: Readonly<Record<SaidBackKey, string>> = {
  customerName: "Let me fix that. What's your name?",
  serviceType: 'Let me fix that. What help do you need?',
  vehicle: "Let me fix that. What's the make and model?",
  vehicleCondition: "Let me fix that. What's wrong with the car?",
  vehicleMovable: 'Let me fix that. Can the car still move?',
  location: 'Let me fix that. Where are you right now?',
  destination: 'Let me fix that. Where should the car go?',
  customerPhone: "Let me fix that. What's the whole number, from the start?",
};
export function askAgainFor(keys: readonly SaidBackKey[]): string {
  return keys.length === 1 ? ASK_AGAIN[keys[0]!] : 'Let me fix that. Which part is wrong?';
}

/** A landmark in an answer to "where exactly?" that the read of the line did not save: "Yeah. I can see a gas station here." */
export function landmarkIn(words: string): string | null {
  const line = plain(words);
  if (line.includes('?') || /\b(?:don't|can't|cannot|not|no|nothing)\b/i.test(line)) return null;
  const found = /\b(?:i (?:can )?see|there's|there is|closest (?:to me |thing )?is|near|next to|close to|in front of)\s+((?:(?:a|an|the)\s+)?[\p{L}\p{N}][\p{L}\p{N}' &-]{2,40})/iu.exec(line)?.[1];
  const place = found?.replace(/\s+(?:here|there|right here|over there|from here|nearby|around)\b.*$/i, '').trim();
  return place && !/^(?:it|that|this|you|him|her|them|me|a lot|something|anything|traffic)$/i.test(place) ? place : null;
}

/** A place too vague to drive to and with no road in it ("Iqbal Town"): what comes next is more of it. */
export function vaguePlace(location: string): boolean {
  const read = classifyLocation(location);
  return read.status !== 'complete' && !read.road;
}

/** A place found by a landmark: the landmark, then the place it is in ("near Tim Horton's, Iqbal Town"). */
export function withLandmark(previous: string, landmark: string): string {
  const mark = trimmed(landmark);
  const had = trimmed(previous);
  if (had.toLowerCase().includes(mark.toLowerCase())) return previous;
  if (mark.toLowerCase().includes(had.toLowerCase())) return mark;
  return `${/^(?:near|at|by|next to|in|on|behind|across|outside|opposite|in front of|close to)\b/i.test(mark) ? lowerFirst(mark) : `near ${mark}`}, ${had}`;
}

/** Part of a phone number, said back so they can go on from it or put it right. */
export function partOfNumber(digits: string): string {
  return `So far I have ${spokenDigits(digits)}. What's the rest?`;
}

/** A number put together from two lines, checked before it is saved. */
export function checkNumber(number: string): string {
  return `That's ${spokenDigits(groupedNumber(number))}. Is that right?`;
}

/** The number as it is saved, put to them alone. */
export function numberNow(number: string, changed: boolean): string {
  return `${changed ? "Okay, I've changed it to" : 'I have'} ${spokenDigits(groupedNumber(number))}. Is that right?`;
}

/**
 * Money as the voice is sent it: "$95" is "95 dollars", "$4 a mile" is "4 dollars a mile", "$12.50" is "12 dollars
 * and 50 cents". The words written down stay as they were. Real call 1486ee4b: the local voice was sent "$95", and
 * the caller heard "a dollar 95", then "195".
 */
export function voicedMoney(text: string): string {
  return text.replace(/\$\s?(\d[\d,]*)(?:\.(\d{2}))?(?!\d)/g, (_all, whole: string, cents: string | undefined) => {
    const dollars = `${whole} ${whole === '1' ? 'dollar' : 'dollars'}`;
    if (!cents || cents === '00') return dollars;
    return whole === '0' ? `${Number(cents)} cents` : `${dollars} and ${Number(cents)} cents`;
  });
}

/** A line as the voice is sent it: money in words, and a pause between the groups of a number. */
export function voiced(text: string): string {
  return voicedDigits(voicedMoney(text));
}

/** Digits as the voice is sent them: a full stop between the groups, for a longer pause. The words written down stay as they were. */
export function voicedDigits(text: string): string {
  return text.replace(/(\d(?: \d)+), (?=\d \d)/g, '$1. ');
}

/** "The car" of a caller who said it is a truck, in their word (real call 1cb61224: "It's a truck. Not a car."). */
export function theirVehicle(text: string, type: string | undefined): string {
  const kind = /\b(truck|van|minivan|suv|motorcycle|motorhome|rv|bus|trailer)\s*$/i.exec(type ?? '')?.[1]?.toLowerCase();
  return kind ? text.replace(/\b(the|The) car\b/g, `$1 ${/^(?:suv|rv)$/.test(kind) ? kind.toUpperCase() : kind}`) : text;
}

export const NUMBER_FROM_START_LINE = "Okay. What's the whole number, from the start?";
