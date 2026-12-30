/**
 * The priority engine: what the receptionist must do next.
 *
 * The realtime model says this; it does not choose it. Each ask comes with a
 * line to say it with (`ASK_PHRASINGS`), so it sounds like a person rather
 * than a form. The order is the existing requirement order from
 * `REQUIREMENTS` (the business's intake order), with four additions only
 * code can judge reliably: safety advice comes first, a detail the model was
 * unsure it heard is checked straight away, a location too vague to
 * dispatch to is narrowed down before anything else is asked, and a vehicle
 * is asked about once more for what was not said of it: its make and model
 * straight away when only its kind was given (`makeAndModelDue`), and its
 * year last of all, before the callback number (`yearDue`).
 *
 * `doNotAsk` names every topic that must wait: everything already known and
 * everything lower in the order. It is what stops "I-95" being followed by
 * "is this the best number to reach you?".
 */

import {
  ConversationState,
  REQUIREMENTS,
  SLOT_DEFS,
  type Requirement,
  type RequirementId,
  type SlotKey,
  type SlotValues,
} from '@towai/shared';

import { CORRECTION_FLOOR, SERVICE_LABEL } from '../integrations/judgment/typesafe-questions';
import { groupedNumber, spokenDigits } from '../integrations/realtime/spoken-lines';
import { assessLocation, whichOne, type LocationAssessment } from './location';
import { HIGH_SPEED_ROAD_HAZARD, ROADSIDE_HAZARD, onARoad } from './risk';
import { buildSummary, pointless } from './state-machine';
import type { ConversationContext, SummaryLine } from './types';

export type NextAction =
  | 'HANDLE_SAFETY'
  | 'CLARIFY_FIELD'
  | 'ASK_SERVICE_TYPE'
  | 'ASK_LOCATION'
  | 'ASK_LOCATION_DETAIL'
  | 'ASK_VEHICLE'
  | 'ASK_VEHICLE_DETAIL'
  | 'ASK_VEHICLE_YEAR'
  | 'ASK_SPARE'
  | 'ASK_FUEL'
  | 'ASK_DESTINATION'
  | 'ASK_VEHICLE_CONDITION'
  | 'ASK_VEHICLE_MOVABLE'
  | 'ASK_CUSTOMER_NAME'
  | 'CONFIRM_CALLBACK_NUMBER'
  | 'ASK_CALLBACK_NUMBER'
  | 'CONFIRM_DETAILS'
  | 'AWAIT_CONFIRMATION'
  | 'CLOSE';

/** What a question is about. Used to spot a reply asking the wrong thing. */
export type Topic =
  | 'safety'
  | 'service'
  | 'location'
  | 'vehicle'
  | 'condition'
  | 'movable'
  | 'name'
  | 'callback_number'
  | 'details'
  | 'destination'
  /** What the kind of help turns on: a spare for a flat, the fuel for an empty tank. */
  | 'job';

/**
 * The question that follows once the current one is answered, known before
 * the answer is saved. With it the model saves the answer and asks this in
 * one reply. Without it, a reply to save and a second reply to speak made
 * the caller wait about two seconds on every detail (real call 5176f4be).
 */
export interface FollowUp {
  action: NextAction;
  topic: Topic;
  /** The line to ask it with, from `ASK_PHRASINGS`. */
  sample: string;
}

export interface NextActionPlan {
  action: NextAction;
  topic: Topic | null;
  /**
   * What to ask next if the caller answers this ask. Only where the answer
   * cannot change what comes next: never for the service or the location,
   * whose follow-up waits on a judgment of what was said, nor for the
   * vehicle while its make and model or its year may still be asked, which
   * depends on what they say.
   */
  ifAnswered?: FollowUp;
  /** What to ask, in plain words, then the line to say it with: `Say it like: "…"`. */
  ask: string;
  /** Topics that must not be asked about now. */
  doNotAsk: Topic[];
  /** For CLARIFY_FIELD: the fields to check. */
  clarify?: SlotKey[];
  /** For CONFIRM_DETAILS / AWAIT_CONFIRMATION: what to read back. */
  summary?: SummaryLine[];
  location: LocationAssessment;
  /**
   * Why this action, for the call's event trail: the deciding reason first,
   * then what stood around it. Never sent to the model.
   */
  because: string[];
  /** Topics already settled: known, or given up on. A question about one is not "to wait", it is done. */
  settled: Topic[];
}

export interface NextActionOptions {
  emergencyNumber?: string;
  knownAreas?: readonly string[];
  /** The caller's current turn. Without it, a cut read-back is finished whenever it is next asked about. */
  callerTurn?: number;
}

/** Detail requests before a vague location is accepted as the best available. Fewer where what is asked for is optional (`locationDetailLimit`). */
export const MAX_LOCATION_DETAIL_ATTEMPTS = 2;

/**
 * Caller turns on which the same thing may be asked before the receptionist
 * moves on without it: twice. The second time it is put in other words, with
 * an easier way to answer in them ("just car, SUV or truck is fine"). What is
 * still missing after that is for the towing team to get when they call. At
 * three, with one more "before the read-back", callers were asked the same
 * thing four times and said so (real calls 7a0baa79, 116f03e7).
 */
export const MAX_ASKS = 2;
/** A value the model was not sure it heard is checked with the caller once. */
export const MAX_CLARIFICATIONS = 1;
/**
 * And a call has this many such checks at most, whatever they are about:
 * none. A detail in doubt (the model was not sure, or two transcripts read
 * the turn differently) is saved as it was heard, marked on the lead as not
 * clearly heard, and said to the caller once, in the read-back, where they
 * can put it right. Checked mid-call, each doubt cost the caller a "Sorry,
 * where was that?" for an address both transcribers had right but spelled
 * differently (real calls 7a0baa79, d16a64b4). The only thing asked again
 * mid-call is a value that fails a check of its own: a vehicle that names
 * no make or model (`vehicleByName` in intake.ts), a place nobody could
 * drive to (`ASK_LOCATION_DETAIL`).
 */
export const MAX_CLARIFICATIONS_PER_CALL: number = 0;
/**
 * Caller turns spent waiting for a yes to the read-back before the call is
 * finished with the details unconfirmed. Questions get answered on those
 * turns; what does not happen is a fifth "were those details right?".
 */
export const MAX_CONFIRMATION_WAITS = 4;

/**
 * The two things about the vehicle that are asked once and never again: the
 * make and model of a vehicle the caller gave only the kind of ("a pickup"),
 * and its year. Whatever the caller says to either, the call moves on: a
 * tow can be sent to "a pickup", and plenty of people do not know the year.
 *
 * The make and model are asked for straight after the vehicle. The year
 * waits until everything a lead needs is settled, the name included, and
 * comes just before the callback number: asked straight after the vehicle,
 * it put one more exchange before the name, and a call cut short there (a
 * hang-up, a time or turn limit) left no lead. In 1,000 simulated calls that
 * was 16 leads fewer.
 */
export const ASKED_ONCE: readonly NextAction[] = ['ASK_VEHICLE_DETAIL', 'ASK_VEHICLE_YEAR', 'ASK_SPARE', 'ASK_FUEL', 'ASK_DESTINATION'];

/** What an ask is counted under. A value to check is counted with the value, so a new value is a new check. */
export function askKeys(plan: Pick<NextActionPlan, 'action' | 'clarify'>, values: SlotValues): string[] {
  if (plan.action === 'CLARIFY_FIELD') return (plan.clarify ?? []).map((key) => `CLARIFY_FIELD:${key}=${String(values[key])}`);
  return [plan.action];
}

/** Caller turns before this one on which `key` was asked. Asking again within a turn is the same ask. */
function askedBefore(ctx: ConversationContext, key: string, turn: number | undefined): number {
  const asked = ctx.asked?.[key];
  if (!asked) return 0;
  return turn !== undefined && asked.turn === turn ? asked.count - 1 : asked.count;
}

// Not "say you did not get it": a caller who asked about the weather was told
// "I'm not sure where the vehicle is", and one who said "It's a plane" was told
// "Sorry, I didn't catch that". New words come from the sample for the attempt.
const ASK_AGAIN =
  "You've asked this before: answer anything else they said first, say briefly why if their answer wasn't usable, and never say you didn't hear them when you did. ";

/**
 * For a question with no line left to say it with: every sample has been
 * said to this caller once. The model words it itself, and is told not to
 * reuse what it said.
 */
const OWN_WORDS = " Put it in new, shorter words of your own: never the words you've already used for it on this call.";

/**
 * For a caller who has been asked what they need twice and has said
 * nothing about a vehicle. No sample line: one would be said word for word
 * on every turn from here on.
 */
const OPEN_DOOR_ASK =
  "They haven't said they need help, and you've asked twice. Don't ask what they need again, and ask nothing else. Reply to what they say, like a person. If you haven't said so yet, tell them you can take the details whenever they need a tow or roadside help.";

/** No detail of a job is saved: not where, not what vehicle, not what is wrong with it. */
function nothingAboutAJob(values: SlotValues): boolean {
  const { location, vehicleMake, vehicleModel, vehicleType, vehicleCondition, vehicleMovable, destination } = values;
  return [location, vehicleMake, vehicleModel, vehicleType, vehicleCondition, destination].every((value) => !value) && vehicleMovable === undefined;
}

// The read-back is said word for word from the line the note gives after the
// ask. Given a list to phrase, the model read the number as "+18174098408".
const READ_BACK_ASK = "Everything's saved. Read the details back word for word, with the exact line given below, then wait for their answer.";

// No "soon" or "shortly": the towing team calls when it calls.
const CLOSE_ASK =
  'The call\'s over. Thank them, say the towing team will call them, and say goodbye; don\'t say when. Say it like: "Thanks for calling. The towing team will give you a call. Take care."';

/**
 * How each ask is said. The instruction tells the model what to ask; the
 * sample is the line it says. Asked in plain words ("Ask what vehicle it is
 * (make and model, or at least the type)"), it said "Could you tell me what
 * kind of vehicle it is?" on the call of 12 October, and "What kind of help do
 * you need right now?". Given a sample, it says the sample word for word, so
 * every sample is a line a caller should hear: short, with contractions, no
 * "Could you tell me", no "please provide", and none opening with a one-word
 * ack, which the model or a filler has often just said.
 *
 * The index is how often the caller has heard the question before: 0 the
 * first ask, 1 the second and last (`MAX_ASKS`). The second is in other
 * words and offers an easier way to answer: a rough answer, one of a few
 * choices, or "not sure". A question the caller has heard more often than
 * there are samples (put again, uncounted, after they asked something of
 * their own) has no sample: the model words it afresh (`OWN_WORDS`), so a
 * caller never hears one question twice in the same words. `askPhrasing`
 * itself clamps the attempt to the last sample; `wordingFor` does not.
 *
 * Placeholders, filled by `askPhrasing`: {offer} the help offered ("a jump
 * start, or a tow"), {road} ("I-95"), {number} the emergency number ("911"),
 * {value} the value being checked, as it is said ("a Honda Civic"),
 * {vehicle} the vehicle as the caller would call it ("truck", "Civic").
 *
 * The `Topic` of each key. `questionsIn` (response-check) must find that
 * topic in every sample and no other, or a correct reply is called off-plan:
 * - service: ASK_SERVICE_TYPE, ASK_SERVICE_TYPE:problem, ASK_SERVICE_TYPE:offer, CLARIFY_FIELD:service
 * - location: ASK_LOCATION, ASK_LOCATION_DETAIL, ASK_LOCATION_DETAIL:highway, ASK_LOCATION_DETAIL:street, CLARIFY_FIELD:location
 * - vehicle: ASK_VEHICLE, ASK_VEHICLE:kind, ASK_VEHICLE_DETAIL, ASK_VEHICLE_DETAIL:again, ASK_VEHICLE_YEAR, ASK_VEHICLE_YEAR:it, CLARIFY_FIELD:vehicle
 * - condition: ASK_VEHICLE_CONDITION (to a caller "what's wrong with it?" and
 *   "what's going on?" are one question, so `checkReplyAgainstAction` lets
 *   either stand for the other; `questionsIn` still tells them apart)
 * - movable: ASK_VEHICLE_MOVABLE, ASK_VEHICLE_MOVABLE:tow, CLARIFY_FIELD:movable:yes, CLARIFY_FIELD:movable:no
 * - name: ASK_CUSTOMER_NAME, CLARIFY_FIELD:name
 * - callback_number: CONFIRM_CALLBACK_NUMBER, ASK_CALLBACK_NUMBER, CLARIFY_FIELD:callback_number
 * - details: AWAIT_CONFIRMATION
 * - safety: HANDLE_SAFETY, HANDLE_SAFETY:road (the question; the sentence after it is the advice)
 * - none of its own: CLARIFY_FIELD, for any other field; only {value} says what it is about
 */
export const ASK_PHRASINGS: Record<string, readonly string[]> = {
  ASK_SERVICE_TYPE: ["What's going on with the car?", "Is it a tow you need, or something else? Not sure is fine too."],
  // They have said what is wrong ("it won't start"). Asked "what's going on
  // with the car?", they would hear a receptionist who was not listening.
  'ASK_SERVICE_TYPE:problem': ['So what do you need, a tow or something else?', "Should I put you down for a tow? If you're not sure, the team can sort that out."],
  // The judge's likeliest kinds of help, offered by name.
  'ASK_SERVICE_TYPE:offer': ['Do you need {offer}?', 'Should I put you down for {offer}, or leave that for the team to work out?'],
  // Not "or which town?": on a real call (b870cc31) that got "St. John's", a town.
  ASK_LOCATION: ['Where are you right now?', "What's a street name or a business you can see? Anything nearby helps."],
  // A numbered road or a highway: "I-95", "the highway".
  'ASK_LOCATION_DETAIL:highway': [
    'Where on {road}, an exit number, mile marker, or something you can see?',
    "Is there an exit sign or a landmark you can see from there? If not, that's okay.",
  ],
  // A business or a kind of place there are many of, with no street or town: which one, then the town, never a sign near it.
  'ASK_LOCATION_DETAIL:which': ['Which {place} is that, what street is it on?', 'What town is that in?'],
  // A street with no number on it: "Main Street".
  // Asked once (`locationDetailLimit`): with the street saved, the rest is a help and not a need.
  'ASK_LOCATION_DETAIL:street': ['Where on {road}, a house number or a cross street?'],
  // No road at all: "downtown", "on the shoulder", a word nobody knows.
  // Never near the words of ASK_LOCATION's second wording: real call 84f64230 heard "a street name or a business you can
  // see" twice running, and had just named the street.
  ASK_LOCATION_DETAIL: ['Where exactly, can you read me a sign or a building number near the car?', "Any landmark near you, a gas station or a store? If not, that's okay."],
  // The make and model are asked for by name. On a real call (42eea36e) the
  // question was "What are you driving?", the caller said "a Civic", and
  // neither the make nor the year was ever asked for.
  ASK_VEHICLE: ["What's the make and model?", 'What kind of vehicle is it? Just car, SUV or truck is fine.'],
  // They gave only the kind of vehicle. Asked once (`ASKED_ONCE`), so one
  // sample each: in passing, before the vehicle was ever asked about ("my
  // truck broke down"), or as their answer to the question above, which
  // they have then just heard.
  // They said they do not know the make and model (`vehicleNotKnown`): the kind is enough.
  'ASK_VEHICLE:kind': ['What kind of vehicle is it: a car, an SUV, a truck?'],
  ASK_VEHICLE_DETAIL: ["What's the make and model of the {vehicle}?"],
  // The make is known, the model is not (real call 1cb61224: "It's a Ford.", and the model was never asked for).
  'ASK_VEHICLE_DETAIL:model': ['Which {make} is it?'],
  'ASK_VEHICLE_DETAIL:again': ['Do you know the make and model?'],
  // The year, asked once, after the name: the vehicle was named turns ago,
  // so it is named again ("What year is the Civic?"). Only where the vehicle
  // was the last thing asked about is "it" plain.
  ASK_VEHICLE_YEAR: ['What year is the {vehicle}?'],
  'ASK_VEHICLE_YEAR:it': ['And what year is it?'],
  // On two real calls (ba50602f and fe228d39, 13 November) the caller said
  // "You also didn't ask me what was wrong with the car". The second sample
  // names the usual answers, for a caller who did not know what was meant.
  ASK_VEHICLE_CONDITION: ["What's wrong with it?", "What happened to it: a flat, won't start, an accident? A rough idea is fine."],
  // The service is a tow: what the driver needs to know is whether it rolls.
  'ASK_VEHICLE_MOVABLE:tow': ['Does it roll and steer, or is it stuck where it is?', "Can it roll at all, do you think? If you're not sure, that's okay."],
  ASK_VEHICLE_MOVABLE: ['Does it still start and drive, or is it dead?', "Can you still drive it? Not sure is fine."],
  ASK_CUSTOMER_NAME: ['And who am I speaking with?', 'Can I get your name for the team? Just a first name is fine.'],
  // The one thing the help turns on (`jobDue`), each asked once.
  ASK_SPARE: ['Do you have a good spare with you?'],
  ASK_FUEL: ['Does it take regular or diesel?'],
  ASK_DESTINATION: ["Where would you like it towed? If you're not sure, that's fine."],
  'CONFIRM_CALLBACK_NUMBER:digits': ["I've got your number as {digits}. Is that the best one to reach you on?"],
  CONFIRM_CALLBACK_NUMBER: ['Is this the best number to reach you on?', 'Should the team call you back on this number, or a different one?'],
  ASK_CALLBACK_NUMBER: ["What's the best number to call you back on?", "What's the best number for the team to call? You can say it slowly."],
  // After the read-back, whose own question is said word for word. Never that
  // question again: the caller heard it, and the eval fails a repeat.
  AWAIT_CONFIRMATION: ['Is all that right?', 'Does that sound right?', 'So, is everything right?', 'Are those details right?'],
  // A hazard found on a later turn gets the advice again, in other words.
  'HANDLE_SAFETY:road': [
    "First, are you safely off the road, away from traffic? If anyone's hurt, call {number} right now.",
    "Are you somewhere safe, away from the traffic? If anyone's been hurt, call {number} straight away.",
  ],
  // No danger described, only a road: a few words, and no emergency number.
  'HANDLE_SAFETY:waiting': ['Are you somewhere safe to wait?', 'Is everyone okay there?'],
  'HANDLE_SAFETY:roadside': ['Are you somewhere safe there, away from traffic?', 'Is everyone safe there?'],
  HANDLE_SAFETY: [
    "First, is everyone okay and off the road? If anyone's hurt or in danger, call {number} right now.",
    'Is everyone somewhere safe? If anyone needs help, call {number} straight away.',
  ],
  // A value is checked once, so one sample each; a new value is a new check
  // and a new sentence.
  'CLARIFY_FIELD:service': ['What do you need, {value}?'],
  'CLARIFY_FIELD:location': ['Where was that, {value}?'],
  'CLARIFY_FIELD:vehicle': ['What are you driving, {value}?'],
  'CLARIFY_FIELD:movable:yes': ['So it can still drive?'],
  'CLARIFY_FIELD:movable:no': ["So it won't move at all?"],
  'CLARIFY_FIELD:name': ['What was your name, {value}?'],
  // Read back, ten digits are easy to mishear twice; said again, they are saved as said.
  'CLARIFY_FIELD:callback_number': ['Can you say the best number again, slowly?'],
  CLARIFY_FIELD: ['Did you say {value}?'],
};

/**
 * The short form a question is put in when the caller has heard it once and then asked, complained or said something
 * else instead of answering (cascade path, 9 December 2026: real call 6ab9104e heard "What's the make and model?"
 * word for word after every question of its own). Each is told apart by `questionsIn` as its topic's question.
 */
export const SHORT_ASKS: Readonly<Record<string, string>> = {
  ASK_SERVICE_TYPE: 'So, a tow, or something else?',
  ASK_LOCATION: 'And where are you?',
  ASK_LOCATION_DETAIL: 'And where exactly?',
  ASK_VEHICLE: 'And the vehicle?',
  ASK_VEHICLE_DETAIL: 'And the make and model?',
  ASK_VEHICLE_YEAR: 'And what year is it?',
  ASK_SPARE: 'And do you have a spare?',
  ASK_FUEL: 'And is it regular or diesel?',
  ASK_DESTINATION: 'And where should it go?',
  ASK_VEHICLE_CONDITION: "And what's wrong with it?",
  ASK_VEHICLE_MOVABLE: 'And can it move?',
  ASK_CUSTOMER_NAME: 'And your name?',
  CONFIRM_CALLBACK_NUMBER: 'And is this number okay?',
  ASK_CALLBACK_NUMBER: 'And the best number?',
};

/** Times a caller hears one question on the cascade path, however they were put: then it is left for the towing team. */
export const MAX_HEARD = 3;

/** The sample for `key` at `attempt` (clamped to the last one), with its placeholders filled. Empty for an unknown key. */
export function askPhrasing(key: string, attempt: number, fill: Readonly<Record<string, string>> = {}): string {
  const samples = ASK_PHRASINGS[key];
  if (!samples || samples.length === 0) return '';
  const sample = samples[Math.min(Math.max(0, attempt), samples.length - 1)]!;
  return sample.replace(/\{(\w+)\}/g, (placeholder, name: string) => fill[name] ?? placeholder);
}

/**
 * The line for a question the caller has heard `heard` times before: its
 * sample for that attempt, or none once every sample has been said to them.
 */
function wordingFor(key: string, heard: number, fill: Readonly<Record<string, string>> = {}): string {
  const samples = ASK_PHRASINGS[key];
  return samples && heard < samples.length ? askPhrasing(key, heard, fill) : '';
}

/** One hearing of what they need that is not an ask: the greeting's own question, on the cascade path. */
function greetingFree(ctx: ConversationContext, id: RequirementId): number {
  return ctx.cascade && ctx.greetingHeard && id === 'serviceType' ? 1 : 0;
}

/** The same for a question asked once: not counted where their next line did something else than answer it (`reopened`). */
function onceBefore(ctx: ConversationContext, action: NextAction, turn: number | undefined): number {
  return Math.max(0, askedBefore(ctx, action, turn) - (ctx.reopened?.[action] ?? 0));
}

/** How often the caller has heard `action` put before this turn: the asks counted, and the times it was put again uncounted (`ConversationContext.talkedOver`). */
function heardBefore(ctx: ConversationContext, action: string, turn: number | undefined): number {
  return askedBefore(ctx, action, turn) + (ctx.talkedOver?.[action] ?? 0);
}

/** An instruction in plain words, then the line to say. The line comes last: the model does the last thing it reads. */
function sayIt(instruction: string, key: string, attempt: number, fill: Readonly<Record<string, string>> = {}): string {
  return sayLine(instruction, askPhrasing(key, attempt, fill));
}

/** The same, for a line already picked: where the line is also kept on its own, for a follow-up to carry (`FollowUp.sample`). */
function sayLine(instruction: string, sample: string): string {
  return sample ? `${instruction} Say it like: "${sample}"` : instruction;
}

/** Each kind of help as it follows "do you need". */
const SPOKEN_HELP: Record<keyof typeof SERVICE_LABEL, string> = {
  tow: 'a tow',
  jump_start: 'a jump start',
  lockout: 'help getting into the car',
  flat_tire: 'help with a flat tire',
  fuel_delivery: 'a fuel delivery',
  winch_out: 'a winch-out',
};

/** "a tow" for "tow"; anything that is not a kind of help by name is said as it was saved. */
function spokenService(service: string): string {
  const bare = service.trim().replace(/^(?:a|an)\s+/i, '').toLowerCase();
  const kind = (Object.keys(SERVICE_LABEL) as Array<keyof typeof SERVICE_LABEL>).find((k) => SERVICE_LABEL[k] === bare);
  return kind ? SPOKEN_HELP[kind] : service.trim();
}

/** "a Honda Civic", "an SUV", "an F-150": the article as it is said, not as it is spelled. */
function withArticle(noun: string): string {
  const bare = noun.trim().replace(/^(?:a|an|the)\s+/i, '');
  const spelledOut = /^[A-Z](?:[A-Z]|[-\d])/.test(bare);
  const vowelSound = spelledOut ? /^[AEFHILMNORSX]/.test(bare) : /^[aeiou]/i.test(bare);
  return `${vowelSound ? 'an' : 'a'} ${bare}`;
}

/** The road in "where on {road}" is a street, rather than a highway or numbered road. */
const STREET_NAME = /\b(?:street|st|avenue|ave|road|rd|boulevard|blvd|drive|dr|lane|ln|way|court|ct|place|pl|circle|cir|terrace|trail|trl|square|sq)\.?$/i;

const ORDER: Topic[] = ['safety', 'service', 'location', 'vehicle', 'condition', 'movable', 'name', 'callback_number', 'details'];

/**
 * Topics a caller hears as one question. Asked "what's going on with the
 * car?" for the help they need, they say what is wrong with it, and asked
 * what is wrong, they often say they need a tow. Neither waits for the other,
 * and a reply asking one while the other is required is not stopped
 * (`checkReplyAgainstAction`). One already known still may not be asked.
 */
export const ASKED_AS_ONE: Partial<Record<Topic, Topic>> = { service: 'condition', condition: 'service' };

export const TOPIC_OF_REQUIREMENT: Record<RequirementId, Topic> = {
  serviceType: 'service',
  location: 'location',
  vehicle: 'vehicle',
  vehicleCondition: 'condition',
  vehicleMovable: 'movable',
  customerName: 'name',
  customerPhone: 'callback_number',
};

const ASK_ACTION: Record<Exclude<RequirementId, 'customerPhone'>, NextAction> = {
  serviceType: 'ASK_SERVICE_TYPE',
  location: 'ASK_LOCATION',
  vehicle: 'ASK_VEHICLE',
  vehicleCondition: 'ASK_VEHICLE_CONDITION',
  vehicleMovable: 'ASK_VEHICLE_MOVABLE',
  customerName: 'ASK_CUSTOMER_NAME',
};

export function topicOfSlot(key: SlotKey): Topic | null {
  switch (key) {
    case 'serviceType':
      return 'service';
    case 'location':
      return 'location';
    case 'destination':
      return 'destination';
    case 'vehicleMake':
    case 'vehicleModel':
    case 'vehicleType':
      return 'vehicle';
    case 'vehicleCondition':
      return 'condition';
    case 'vehicleMovable':
      return 'movable';
    case 'customerName':
      return 'name';
    case 'customerPhone':
      return 'callback_number';
    default:
      return null;
  }
}

const show = (value: unknown) => (typeof value === 'boolean' ? (value ? 'yes' : 'no') : String(value));

/** True once the caller has been asked to confirm the read-back on `MAX_CONFIRMATION_WAITS` turns without a yes. */
export function confirmationOverdue(ctx: ConversationContext, turn: number | undefined): boolean {
  const current = ctx.pendingConfirmation?.kind === 'details' && ctx.pendingConfirmation.fieldVersion === (ctx.fieldVersion ?? 0);
  return current && askedBefore(ctx, 'AWAIT_CONFIRMATION', turn) >= MAX_CONFIRMATION_WAITS;
}

/**
 * How often more of a location is asked for. Once, where a street is saved:
 * a driver can find a street, and the house number or cross street is a help
 * and not a need. On real calls (7a0baa79, d16a64b4) the cross street was
 * asked for twice, after "No. That's it." and after "I don't know.". Twice
 * for a highway, where the exit is what the driver needs, and for a place
 * with no road in it at all.
 */
export function locationDetailLimit(location: LocationAssessment): number {
  return location.road && STREET_NAME.test(location.road) ? 1 : MAX_LOCATION_DETAIL_ATTEMPTS;
}

/**
 * A location the caller could not narrow down further counts as settled.
 *
 * `turn`: the caller's current turn. A request for more is counted as the
 * turn's plan is issued, before the reply that puts it: so the second one,
 * counted on this turn, has not been put yet, and the location is not settled
 * by it until the caller has had a turn to answer. On real calls (c2f3acef,
 * 0cf1736c) "Where on Michael Avenue, a house number or a cross street?" was
 * asked once; the answer came back garbled, the plan was made again within
 * the turn, read "asked 2/2", and moved on: "Got it. What's the make and
 * model?".
 */
export function locationSettled(ctx: ConversationContext, location: LocationAssessment, turn?: number): boolean {
  if (location.status === 'complete') return true;
  if (location.status !== 'partial' || (ctx.locationDetailAttempts ?? 0) < locationDetailLimit(location)) return false;
  return turn === undefined || ctx.locationDetailLastTurn === undefined || ctx.locationDetailLastTurn < turn;
}

/**
 * The caller has said what is wrong but not what they want done, and the
 * judge could not tell either. "What kind of help do you need?" has then
 * already failed once; the two likeliest kinds of help are offered instead.
 */
function offerOfHelp(ctx: ConversationContext): Ask | null {
  const judged = ctx.judgments?.service;
  if (!judged || judged.alternatives.length === 0) return null;
  const [first, second] = judged.alternatives;
  const offer = second ? `a ${SERVICE_LABEL[first!]} or a ${SERVICE_LABEL[second]}` : `a ${SERVICE_LABEL[first!]}`;
  return {
    instruction: `They've described the problem ("${judged.text}") but not said what help they want. Don't ask what they need again: ask whether they need ${offer}.`,
    key: 'ASK_SERVICE_TYPE:offer',
    fill: { offer: second ? `${SPOKEN_HELP[first!]}, or ${SPOKEN_HELP[second]}` : SPOKEN_HELP[first!] },
  };
}

/** Words a kind of vehicle is made of, as callers say them: "semi truck", "old pickup", "box truck". */
const KIND_WORD =
  /^(?:car|truck|pick-?up|van|minivan|suv|sedan|coupe|hatchback|wagon|convertible|crossover|motorcycle|motorbike|bike|scooter|bus|trailer|camper|motorhome|rv|atv|utv|semi|tractor|box|flatbed|dump|tow|cargo|vehicle|18-wheeler|wheeler|small|big|little|old|new|heavy|work|company|rental)$/i;

/**
 * A kind of vehicle as it is said in a question: "semi truck", "pickup",
 * "SUV". Anything saved as the kind that is not made of such words (a make
 * the model put there, a colour) is not said back as one: it is "vehicle".
 */
function spokenKind(type: string | undefined): string {
  const words = type?.trim().split(/\s+/).filter(Boolean) ?? [];
  if (words.length === 0 || !words.every((word) => KIND_WORD.test(word))) return 'vehicle';
  return words.map((word) => (/^(?:suv|rv|atv|utv)$/i.test(word) ? word.toUpperCase() : word.toLowerCase())).join(' ');
}

/** A question about the vehicle that is asked once (`ASKED_ONCE`). */
interface AskedOnce {
  action: 'ASK_VEHICLE_DETAIL' | 'ASK_VEHICLE_YEAR' | 'ASK_SPARE' | 'ASK_FUEL' | 'ASK_DESTINATION';
  instruction: string;
  line: string;
  why: string;
}

/**
 * The make and model of a vehicle saved only as a kind ("a pickup"): asked
 * for once, straight after the vehicle. Due until the caller has spoken
 * after it was put, and never again: "I don't know", an answer about
 * something else, or no answer at all, and the call moves on. Null when it
 * is not due.
 */
function makeAndModelDue(ctx: ConversationContext, turn: number | undefined): AskedOnce | null {
  const { vehicleMake, vehicleModel, vehicleType } = ctx.values;
  const onlyMake = Boolean(ctx.cascade && vehicleMake && !vehicleModel);
  if ((vehicleMake && vehicleModel) || (onceBefore(ctx, 'ASK_VEHICLE_DETAIL', turn) > 0 && !onlyMake)) return null;
  // They have said they do not know what it is: the kind they then gave is all there is to have.
  if ((ctx.vehicleNotKnown ?? 0) > 0) return null;
  // The cascade path (real call df64611e, item 8): a kind and a year ("2027 sedan") is enough to move on, and the
  // make and model are never asked for more than twice in a call, however the asks were put.
  if (ctx.cascade && ctx.vehicleYear && vehicleType) return null;
  if (onlyMake) {
    if (askedBefore(ctx, 'ASK_VEHICLE', turn) + onceBefore(ctx, 'ASK_VEHICLE_DETAIL', turn) >= 2) return null;
    return {
      action: 'ASK_VEHICLE_DETAIL',
      instruction: `They've said it's a ${vehicleMake} but not the model. Ask which one, once; if they don't know, that's fine.`,
      line: askPhrasing('ASK_VEHICLE_DETAIL:model', 0, { make: vehicleMake! }),
      why: `the make is saved ("${vehicleMake}") without the model: asked for once`,
    };
  }
  if (ctx.cascade && (ctx.asked?.ASK_VEHICLE?.count ?? 0) + (ctx.asked?.ASK_VEHICLE_DETAIL?.count ?? 0) - (ctx.reopened?.ASK_VEHICLE_DETAIL ?? 0) >= 2) return null;
  // Asked "what's the make and model?" already, and answered with the kind: other words for it.
  const heardItAsked = ctx.asked?.ASK_VEHICLE !== undefined;
  return {
    action: 'ASK_VEHICLE_DETAIL',
    instruction: `They've said what kind of vehicle it is ("${vehicleType}") but not its make and model. Ask for those once; if they don't know, that's fine.`,
    line: askPhrasing(heardItAsked ? 'ASK_VEHICLE_DETAIL:again' : 'ASK_VEHICLE_DETAIL', 0, { vehicle: spokenKind(vehicleType) }),
    why: `only the kind of vehicle is saved ("${vehicleType}"): the make and model are asked for once`,
  };
}

/**
 * The year of a vehicle whose make and model are saved, when the caller has
 * not said it: asked once, by the same rule as the make and model. Not of a
 * vehicle with no name to it. Looked at only once every detail before the
 * callback number is settled (`decide`). Null when it is not due.
 */
function yearDue(ctx: ConversationContext, turn: number | undefined): AskedOnce | null {
  const { vehicleMake, vehicleModel } = ctx.values;
  if (!(vehicleMake && vehicleModel) || ctx.vehicleYear || onceBefore(ctx, 'ASK_VEHICLE_YEAR', turn) > 0) return null;
  // The vehicle is what the caller has just been asked about: its own
  // question on this turn, or its make and model on the turn before.
  const vehicle = ctx.asked?.ASK_VEHICLE;
  const detail = ctx.asked?.ASK_VEHICLE_DETAIL;
  const justTalkedAbout = turn !== undefined && ((vehicle !== undefined && vehicle.turn === turn) || (detail !== undefined && turn - detail.turn <= 1));
  return {
    action: 'ASK_VEHICLE_YEAR',
    instruction: "Ask what year the vehicle is, once. If they say it, save it in vehicleYear; if they don't know, that's fine.",
    line: askPhrasing(justTalkedAbout ? 'ASK_VEHICLE_YEAR:it' : 'ASK_VEHICLE_YEAR', 0, { vehicle: vehicleModel }),
    why: 'everything before the number is settled, and the make and model are saved without the year: asked once',
  };
}

const FLAT = /\bflat\b|\bt[iy]re\b/i;

/** A flat with no word yet of a spare: it decides between a wheel change and a tow, so it comes straight after the help. */
function spareDue(ctx: ConversationContext, turn: number | undefined): AskedOnce | null {
  const service = ctx.values.serviceType ?? '';
  if (!ctx.allQuestions || ctx.spare !== undefined || !FLAT.test(service) || /\btow/i.test(service) || onceBefore(ctx, 'ASK_SPARE', turn) > 0) return null;
  return { action: 'ASK_SPARE', instruction: 'Ask, once, if they have a good spare: without one it has to be towed.', line: askPhrasing('ASK_SPARE', 0), why: 'a flat tire: whether there is a spare decides between a wheel change and a tow' };
}

/** What the driver must know for the help they need, asked once when the rest is settled: where a tow goes, which fuel to bring. */
function jobDue(ctx: ConversationContext, turn: number | undefined): AskedOnce | null {
  if (!ctx.allQuestions) return null;
  const service = ctx.values.serviceType ?? '';
  if (/\btow/i.test(service) && !ctx.values.destination && onceBefore(ctx, 'ASK_DESTINATION', turn) === 0) {
    return { action: 'ASK_DESTINATION', instruction: "Ask where they want it towed, once; if they don't know, that's fine.", line: askPhrasing('ASK_DESTINATION', 0), why: 'a tow with no place to take it: asked once' };
  }
  if (/\bfuel\b|\bgas\b/i.test(service) && !ctx.fuelKind && onceBefore(ctx, 'ASK_FUEL', turn) === 0) {
    return { action: 'ASK_FUEL', instruction: 'Ask, once, which fuel it takes.', line: askPhrasing('ASK_FUEL', 0), why: 'fuel to be brought: which kind, asked once' };
  }
  return null;
}

/** Which samples a question is said like, and what fills them. */
interface Phrasing {
  key: string;
  fill?: Record<string, string>;
}

/** What to ask, in plain words, and how it is said. */
interface Ask extends Phrasing {
  instruction: string;
}

/**
 * The question for a requirement, in the light of what is saved. "Can it
 * still move, or does it need to be towed?" to a caller who opened with "I
 * need a tow" sounds like not listening; what the dispatcher needs to know
 * then is whether it rolls.
 */
function askFor(id: Exclude<RequirementId, 'customerPhone'>, ctx: ConversationContext): Ask {
  switch (id) {
    case 'serviceType': {
      const offer = offerOfHelp(ctx);
      if (offer) return offer;
      const problem = ctx.values.vehicleCondition;
      return problem
        ? { instruction: `They've said what's wrong ("${problem}") but not what help they want: ask that.`, key: 'ASK_SERVICE_TYPE:problem' }
        : { instruction: "Ask what's happened, or what help they need.", key: 'ASK_SERVICE_TYPE' };
    }
    case 'location':
      return { instruction: 'Ask where they are.', key: 'ASK_LOCATION' };
    case 'vehicle':
      // "I don't know" to the make and model: not asked for again, in any words.
      return (ctx.vehicleNotKnown ?? 0) > 0
        ? { instruction: "They don't know the make and model: don't ask for those again. Ask only what kind of vehicle it is.", key: 'ASK_VEHICLE:kind' }
        : { instruction: 'Ask the make and model, or at least the kind.', key: 'ASK_VEHICLE' };
    case 'vehicleCondition':
      return { instruction: "Ask what's wrong with the vehicle: what happened to it, in their words.", key: 'ASK_VEHICLE_CONDITION' };
    case 'vehicleMovable':
      return /\btow/i.test(ctx.values.serviceType ?? '')
        ? { instruction: 'Ask whether it can roll and steer onto the truck, or is stuck where it is.', key: 'ASK_VEHICLE_MOVABLE:tow' }
        : { instruction: 'Ask whether it can still move, or needs a tow.', key: 'ASK_VEHICLE_MOVABLE' };
    case 'customerName':
      return { instruction: 'Ask their name.', key: 'ASK_CUSTOMER_NAME' };
  }
}

/** The check of a value not clearly heard, said with the value: "What are you driving, a Honda Civic?" */
function clarifyPhrasing(unsure: readonly SlotKey[], values: SlotValues): Phrasing {
  const first = unsure[0]!;
  switch (topicOfSlot(first)) {
    case 'service':
      return { key: 'CLARIFY_FIELD:service', fill: { value: spokenService(values.serviceType ?? '') } };
    case 'location':
      return { key: 'CLARIFY_FIELD:location', fill: { value: values.location ?? '' } };
    case 'vehicle': {
      const named = unsure.includes('vehicleMake') || unsure.includes('vehicleModel');
      const vehicle = named ? [values.vehicleMake, values.vehicleModel].filter(Boolean).join(' ') : (values.vehicleType ?? '');
      return { key: 'CLARIFY_FIELD:vehicle', fill: { value: withArticle(vehicle) } };
    }
    case 'movable':
      if (unsure.includes('vehicleMovable') && typeof values.vehicleMovable === 'boolean') {
        return { key: `CLARIFY_FIELD:movable:${values.vehicleMovable ? 'yes' : 'no'}` };
      }
      break;
    case 'name':
      return { key: 'CLARIFY_FIELD:name', fill: { value: values.customerName ?? '' } };
    case 'callback_number':
      return { key: 'CLARIFY_FIELD:callback_number' };
  }
  return { key: 'CLARIFY_FIELD', fill: { value: show(values[first]) } };
}

/** What is saved, in short, for the reasons on a plan. */
function savedFacts(ctx: ConversationContext): string {
  return (Object.entries(ctx.values) as Array<[SlotKey, unknown]>)
    .filter(([key, value]) => value !== undefined && value !== null && value !== '' && key !== 'location')
    .map(([key, value]) => `${key}=${show(value)}${ctx.fieldSources?.[key] && ctx.fieldSources[key] !== 'stated' ? ` (${ctx.fieldSources[key]})` : ''}`)
    .concat(ctx.vehicleYear ? [`vehicleYear=${ctx.vehicleYear}`] : [])
    .join(', ');
}

/** The saved details that are read back, by their label in `buildSummary`. */
const READ_ALOUD: readonly string[] = ['Service', 'Location', 'Destination', 'Vehicle'];

/**
 * What is read back to the caller: only what a dispatcher needs confirmed
 * before a truck goes out. The help, the vehicle (with its year when known),
 * where it is, where it is going if they said, and the number to call. On a
 * real call (42eea36e) every saved detail was read, the name and "it can't
 * move; the problem is crashed" among them: ten seconds, and the caller hung
 * up six seconds in, so the lead went out unconfirmed. Everything else is
 * still saved and still on the lead (`buildSummary`, `buildLeadNotes`); it is
 * only not said aloud.
 */
export function readBack(ctx: ConversationContext): SummaryLine[] {
  const lines = buildSummary(ctx.values).filter((line) => READ_ALOUD.includes(line.label));
  if (ctx.cascade) shortPlace(ctx, lines);
  const vehicle = lines.findIndex((line) => line.label === 'Vehicle');
  // On the cascade path a named vehicle is read by its name alone: "the 2012 Chevrolet Silverado", not "...Silverado
  // truck" (rehearsal d1, a 9.7 s read-back). The kind stays on the lead.
  if (ctx.cascade && vehicle !== -1 && ctx.values.vehicleMake && ctx.values.vehicleModel) {
    lines[vehicle] = { ...lines[vehicle]!, value: `${ctx.values.vehicleMake} ${ctx.values.vehicleModel}` };
  }
  if (ctx.vehicleYear && vehicle !== -1) lines.splice(vehicle, 0, { label: 'Vehicle year', value: ctx.vehicleYear });
  // A caller ID the caller said no to is never read back (real call df64611e): the lead says no number was confirmed.
  const refused = ctx.callerIdRefused && !ctx.phoneConfirmed;
  if (ctx.values.customerPhone && !refused) {
    // The number they are ringing from, which they have said yes to: its own
    // label, so the read-back can say "this number" rather than ten digits
    // the caller never said. A number they dictated is read
    // back digit by digit, as that is the one that can have been misheard.
    const callerId = ctx.phoneConfirmed && ctx.fieldSources?.customerPhone === 'caller_id';
    // On the cascade path the number they are ringing from, once they have said yes to it, is not said again: they
    // have just confirmed it, and "We'll call you back on this number" took the read-back past eight seconds
    // (rehearsal d, round 3: 8.4 s). The lead has it.
    if (ctx.cascade && callerId) return lines;
    lines.push({ label: callerId ? 'Callback caller ID' : 'Callback number', value: ctx.cascade ? groupedNumber(ctx.values.customerPhone) : ctx.values.customerPhone });
  }
  return lines;
}

/**
 * Most words of a location read back on the cascade path: the read-back is kept under eight seconds. Ten made a
 * 9.0 s read-back in the rehearsal ("at the parking lot of the Walmart at 4100 Lake June. We'll call you back...").
 */
const READ_BACK_PLACE_WORDS = 8;

/** A street address: a house number, up to four words of name, and the kind of street ("4100 Lake June Road"). */
const STREET_ADDRESS =
  /\b\d{1,6}\s+(?:[A-Za-z0-9.'-]+\s+){0,4}?(?:street|st|road|rd|avenue|ave|boulevard|blvd|drive|dr|lane|ln|way|court|ct|place|pl|parkway|pkwy|circle|cir|trail|terrace|highway|hwy)\b\.?/i;
/** A highway and where on it, read as the two: "I-95 at exit 12", "Highway 287 at mile marker 40". */
const HIGHWAY_SPOT =
  /\b(I-?\s?\d+|interstate\s+\d+|state\s+highway\s+\d+|highway\s+\d+|hwy\s+\d+|route\s+\d+|US\s+\d+)\b[^,.;]{0,45}?\b((?:exit|mile\s*marker)\s*\d+)/i;
/** Words a cut place must not end on: "the Walmart at". */
const DANGLING = /\s+(?:at|on|in|of|the|a|an|near|by|and|to|from|off|with)$/i;

/**
 * The location as the cascade path reads it back (real call df64611e, item 5): never the caller's rambling. One the
 * rules and the judge do not call complete is read as its road, or not at all. A complete one that is long is read
 * as its street address or its highway spot where it has one (what a driver goes by), else cut to its first
 * clauses and never left ending on "at" or "the". The whole of it stays on the lead.
 */
function shortPlace(ctx: ConversationContext, lines: SummaryLine[]): void {
  const at = lines.findIndex((line) => line.label === 'Location');
  if (at === -1) return;
  const assessed = assessLocation(ctx);
  if (assessed.status !== 'complete') {
    if (assessed.road) lines[at] = { ...lines[at]!, value: assessed.road };
    // A vague place is still what they said, and theirs to put right: real call 84f64230 was asked "Did I get all that
    // right?" with nothing read to them. Left out only when it is long.
    else if (String(lines[at]!.value).split(/\s+/).length > READ_BACK_PLACE_WORDS) lines.splice(at, 1);
    return;
  }
  const value = String(lines[at]!.value);
  if (value.split(/\s+/).length <= READ_BACK_PLACE_WORDS) return;
  const highway = HIGHWAY_SPOT.exec(value);
  const spot = (STREET_ADDRESS.exec(value)?.[0] ?? (highway ? `${highway[1]} at ${highway[2]!.toLowerCase()}` : undefined))?.replace(/[.,]$/, '');
  if (spot && spot.split(/\s+/).length <= READ_BACK_PLACE_WORDS) {
    lines[at] = { ...lines[at]!, value: spot };
    return;
  }
  const clauses = value.split(/(?<=[,.;])\s+/);
  let kept = clauses[0]!.replace(/[,.;]$/, '');
  // What tells which one it is comes before where in it: "Walmart parking lot, Garland" before "by the garden center".
  const tells = (clause: string) => Number(whichOne(kept) !== null && whichOne(`${kept}, ${clause}`) === null);
  for (const clause of clauses.slice(1).sort((a, b) => tells(b) - tells(a))) {
    const next = `${kept}, ${clause.replace(/[,.;]$/, '')}`;
    if (next.split(/\s+/).length > READ_BACK_PLACE_WORDS) break;
    kept = next;
  }
  let cut = kept.split(/\s+/).slice(0, READ_BACK_PLACE_WORDS).join(' ');
  while (DANGLING.test(cut)) cut = cut.replace(DANGLING, '');
  lines[at] = { ...lines[at]!, value: cut };
}

/**
 * A stand-in answer for each ask whose follow-up is named before the answer
 * is saved: enough to satisfy the requirement (`REQUIREMENTS`), so the plan
 * that would follow can be worked out. Only that plan's action, topic and
 * line are kept; nothing made from these values leaves `followUp`. Not the
 * service or the location: what follows those waits on a judgment of what
 * was said. The vehicle's stand-in is a make and model: that is the answer
 * the question asks for, and what follows it is known. A caller who gives
 * only a kind ("a pickup") is asked for the make and model next instead, so
 * the note names this follow-up for an answer with a make and model in it
 * and for no other (`buildActionNote`), and the gateway's speak-first path
 * takes only such an answer for one (`answersQuestion`).
 */
const STAND_IN_ANSWER: Partial<Record<NextAction, SlotValues>> = {
  ASK_VEHICLE: { vehicleMake: 'make', vehicleModel: 'model' },
  ASK_VEHICLE_CONDITION: { vehicleCondition: 'answered' },
  ASK_VEHICLE_MOVABLE: { vehicleMovable: true },
  ASK_CUSTOMER_NAME: { customerName: 'caller' },
};

/**
 * What may be asked in the same reply as a save. The read-back, the safety
 * advice and a location question are not: each is either said word for word
 * from a line only the note after the save carries, or depends on what was
 * just saved. Nor is the vehicle's make and model (`ASK_VEHICLE_DETAIL`): it
 * follows only an answer that was a kind of vehicle. The year may follow the
 * name, which is where it is asked, but never the vehicle question: named
 * there, it would be asked of a caller who had just said it ("a 2016
 * Civic"). Asked after the name before the save, it reaches the caller about
 * a second sooner than from the reply to the save's results (real calls
 * 42eea36e and b870cc31: 2.6 s after their last sound, against 1.6 s for a
 * reply with nothing to save). Nor is "is this the best number?": on a
 * real call (09ba2f2a) the model, given that line to ask after the name,
 * sent the name with the number marked confirmed, as if the caller had
 * already said yes. The backend refused it; the question is asked after the
 * save, as it was before. So nothing is named to follow the year either:
 * what follows it is the number.
 */
const FOLLOW_UP_ACTIONS: ReadonlySet<NextAction> = new Set<NextAction>([
  'ASK_VEHICLE',
  'ASK_VEHICLE_CONDITION',
  'ASK_VEHICLE_MOVABLE',
  'ASK_CUSTOMER_NAME',
  'ASK_CALLBACK_NUMBER',
  'ASK_VEHICLE_YEAR',
]);

/** A plan, and the line its ask ends with where that line may be carried as a follow-up. */
interface Decision {
  plan: NextActionPlan;
  sample?: string;
}

/**
 * The plan that would follow `plan` once the caller answers it, worked out
 * from the context as it will stand then: the answer saved, and the ask
 * counted on this turn (as `issue` in intake.ts counts it when the plan is
 * delivered). Without that count a detail given up on would be passed over
 * here and then asked one last time after the save, and the model would
 * have asked something else in between.
 */
function followUp(ctx: ConversationContext, plan: NextActionPlan, options: NextActionOptions): FollowUp | undefined {
  const answer = STAND_IN_ANSWER[plan.action];
  if (!answer) return undefined;
  const turn = options.callerTurn;
  // A question asked once was put on the turn before this one, and this
  // question has not been put at all: what the caller is saying now answers
  // that one. "If it answers your question, save it and ask ..." would have
  // the model save the make and model and ask the question after this one.
  const answeringAnother =
    turn !== undefined && askedBefore(ctx, plan.action, turn) === 0 && ASKED_ONCE.some((once) => ctx.asked?.[once]?.turn === turn - 1);
  if (answeringAnother) return undefined;
  const earlier = ctx.asked?.[plan.action];
  const asked =
    turn === undefined || earlier?.turn === turn ? ctx.asked : { ...(ctx.asked ?? {}), [plan.action]: { count: (earlier?.count ?? 0) + 1, turn } };
  const next = decide({ ...ctx, values: { ...ctx.values, ...answer }, ...(asked ? { asked } : {}) }, options);
  if (!FOLLOW_UP_ACTIONS.has(next.plan.action) || !next.plan.topic || !next.sample) return undefined;
  // What is wrong often says whether it moves, and is then saved as that too
  // (`movableFromCondition` in intake.ts, after a real call where "it won't
  // start" was followed by "can it still move?"). Named beforehand, that
  // question would be asked in the same breath as the answer to it.
  if (plan.action === 'ASK_VEHICLE_CONDITION' && next.plan.action === 'ASK_VEHICLE_MOVABLE') return undefined;
  // The answer to the vehicle question may carry the year ("a 2016 Civic").
  if (next.plan.action === 'ASK_VEHICLE_YEAR' && (plan.action === 'ASK_VEHICLE' || plan.action === 'ASK_VEHICLE_DETAIL')) return undefined;
  return { action: next.plan.action, topic: next.plan.topic, sample: next.sample };
}

export function determineNextAction(ctx: ConversationContext, options: NextActionOptions = {}): NextActionPlan {
  const { plan } = decide(ctx, options);
  const ifAnswered = followUp(ctx, plan, options);
  return ifAnswered ? { ...plan, ifAnswered } : plan;
}

/** The plan for `ctx` on its own, without what would follow it: `followUp` asks this of a context that does not exist yet. */
function decide(ctx: ConversationContext, options: NextActionOptions): Decision {
  const location = assessLocation(ctx, { knownAreas: options.knownAreas });

  const known = new Set<Topic>();
  for (const requirement of REQUIREMENTS) {
    if (requirement.id === 'customerPhone') continue;
    if (!requirement.isSatisfied(ctx.values)) continue;
    if (requirement.id === 'location' && !locationSettled(ctx, location, options.callerTurn)) continue;
    known.add(TOPIC_OF_REQUIREMENT[requirement.id]);
  }
  if (ctx.phoneConfirmed) known.add('callback_number');

  // What stood when the decision was made; the deciding reason goes in front.
  const facts: string[] = [];
  const saved = savedFacts(ctx);
  if (saved) facts.push(`saved: ${saved}`);
  if (ctx.values.location && location.status !== 'missing') {
    facts.push(
      `location "${ctx.values.location}": ${location.status}, ${location.reason}, detail asked ${ctx.locationDetailAttempts ?? 0}/${locationDetailLimit(location)}`,
    );
  }

  const plan = (
    action: NextAction,
    topic: Topic | null,
    ask: string,
    why: string,
    extra: Partial<NextActionPlan> = {},
    /** The line the ask ends with, for the asks a follow-up may be. */
    sample?: string,
  ): Decision => {
    // "Ask what's happened" with "do not ask what is wrong with the vehicle"
    // underneath it would contradict itself: what is wrong waits only once known.
    const later = topic ? ORDER.slice(ORDER.indexOf(topic) + 1).filter((t) => t !== 'details' && t !== ASKED_AS_ONE[topic]) : [];
    // At the read-back everything needed is known, so none of it is asked
    // again: once the backend takes a yes to the number itself, a reply
    // already asking "is this the best number?" is stopped.
    const doNotAsk =
      topic === 'details'
        ? [...new Set<Topic>([...known, 'destination'])]
        : [...new Set<Topic>([...later, ...known, 'destination'])].filter((t) => t !== topic);
    return { plan: { action, topic, ask, doNotAsk, location, because: [why, ...facts], settled: [...known], ...extra }, ...(sample ? { sample } : {}) };
  };

  const askOnce = (once: AskedOnce): Decision =>
    plan(
      once.action,
      once.action === 'ASK_DESTINATION' ? 'destination' : once.action === 'ASK_SPARE' || once.action === 'ASK_FUEL' ? 'job' : 'vehicle',
      sayLine(once.instruction, once.line),
      once.why,
      { settled: [...known].filter((t) => t !== 'vehicle') },
      once.line,
    );

  if (ctx.state === ConversationState.ENDED) {
    return {
      plan: {
        action: 'CLOSE',
        topic: null,
        ask: CLOSE_ASK,
        doNotAsk: [...ORDER, 'destination'],
        location,
        because: ['the call has ended', ...facts],
        settled: [...ORDER],
      },
    };
  }

  const turn = options.callerTurn;
  if (ctx.safety && ctx.safety.issuedAtTurn !== null && ctx.safety.issuedAtTurn !== turn) {
    facts.push(`safety advice for ${ctx.safety.hazard} given on turn ${ctx.safety.issuedAtTurn}`);
  }

  // Due for the whole caller turn on which it was issued, like every other
  // ask. It is issued when a plan is delivered, and the plan delivered before
  // the caller's words are saved is followed by another from the save: on
  // that second plan the intake moved on to the vehicle, and the advice was
  // never given, while the lead said it had been.
  const safetyDue = ctx.safety && (ctx.safety.issuedAtTurn === null || (turn !== undefined && ctx.safety.issuedAtTurn === turn));
  if (ctx.safety && safetyDue) {
    const number = options.emergencyNumber ?? 'emergency services';
    const attempt = askedBefore(ctx, 'HANDLE_SAFETY', turn);
    // A shoulder stop on a highway is the common case, and gets a short line;
    // a crash, an injury, fire or a live lane gets the full one.
    const ask =
      ctx.safety.hazard === ROADSIDE_HAZARD
        ? sayIt("They're stopped by a road. Ask once, in a few words, if they're somewhere safe.", onARoad(ctx.values.location) || !ctx.allQuestions ? 'HANDLE_SAFETY:roadside' : 'HANDLE_SAFETY:waiting', attempt)
        : ctx.safety.hazard === HIGH_SPEED_ROAD_HAZARD
        ? sayIt(
            `They're stopped on a high-speed road. Before anything else, briefly check they're off the road and away from traffic, and say to call ${number} right now if anyone's hurt.`,
            'HANDLE_SAFETY:road',
            attempt,
            { number },
          )
        : sayIt(
            `They may be in danger (${ctx.safety.hazard}). Before anything else, check everyone is safe and off the road, and tell them to call ${number} right now if anyone's hurt or in danger.`,
            'HANDLE_SAFETY',
            attempt,
            { number },
          );
    const due = ctx.safety.issuedAtTurn === null ? 'safety advice not given yet' : `safety advice due this turn (${turn})`;
    return plan('HANDLE_SAFETY', 'safety', ask, `${ctx.safety.hazard}: ${due}`);
  }
  // Checked with the caller once. After that the value stands, marked on the
  // lead as not clearly heard, unless the caller gives another.
  const unsure = (Object.entries(ctx.fieldSources ?? {}) as Array<[SlotKey, string]>)
    .filter(([key, source]) => source === 'unsure' && ctx.values[key] !== undefined)
    .map(([key]) => key)
    .filter((key) => askedBefore(ctx, `CLARIFY_FIELD:${key}=${String(ctx.values[key])}`, turn) < MAX_CLARIFICATIONS);
  // The check put on this very turn is the one being decided again here, and does not count against itself.
  const checksSoFar = (ctx.clarifications?.count ?? 0) - (turn !== undefined && ctx.clarifications?.turn === turn ? 1 : 0);
  // The cascade path checks one thing with the caller: a doubted name (`doubtfulName` in intake.ts; real call
  // df64611e kept "Sudan"). Everything else is put right in the read-back, as on every path.
  const nameCheck = Boolean(ctx.cascade && ctx.nameChecked && unsure.includes('customerName'));
  if (nameCheck && checksSoFar < 1) unsure.splice(0, unsure.length, 'customerName');
  if (unsure.length > 0 && checksSoFar < (nameCheck ? 1 : MAX_CLARIFICATIONS_PER_CALL)) {
    const check = clarifyPhrasing(unsure, ctx.values);
    return plan(
      'CLARIFY_FIELD',
      topicOfSlot(unsure[0]!),
      sayIt(
        `You weren't sure you heard ${unsure.map((k) => `${SLOT_DEFS[k].label} "${show(ctx.values[k])}"`).join(', ')} right. Check it with them once: on a yes, save it again without unsureFields; if they say something else, save that.`,
        check.key,
        0,
        check.fill,
      ),
      `not sure it heard ${unsure.map((k) => `${k} "${show(ctx.values[k])}"`).join(', ')} right; not checked with the caller yet`,
      { clarify: unsure },
    );
  }

  // Cascade path: questions heard twice with no answer, or set aside after a complaint, wait here; the next field is
  // asked, and each of these is picked up once more before the read-back (items 12 and 13, 9 December 2026).
  const deferred: Array<Exclude<RequirementId, 'customerPhone'>> = [];
  const lastChance = (id: Exclude<RequirementId, 'customerPhone'>): Decision | null => {
    const action = ASK_ACTION[id];
    const heard = heardBefore(ctx, action, turn);
    if (heard >= MAX_HEARD + greetingFree(ctx, id)) {
      known.add(TOPIC_OF_REQUIREMENT[id]);
      facts.push(`${id} heard ${heard} times without an answer: left for the towing team`);
      return null;
    }
    const question = askFor(id, ctx);
    const line = wordingFor(question.key, heard, question.fill);
    return plan(action, TOPIC_OF_REQUIREMENT[id], `${ASK_AGAIN}${sayLine(question.instruction, line)}${line ? '' : OWN_WORDS}`, `${id} still missing: picked up once more before the read-back`, {}, line || undefined);
  };

  for (const requirement of [...REQUIREMENTS].filter((r) => r.required).sort((a, b) => a.order - b.order)) {
    if (requirement.id === 'customerPhone') continue;
    if (!requirement.isSatisfied(ctx.values)) {
      if (pointless(ctx, requirement.id)) {
        known.add(TOPIC_OF_REQUIREMENT[requirement.id]);
        facts.push(`${requirement.id}: not asked, "${ctx.values.serviceType}" does not depend on it`);
        continue;
      }
      const times = askedBefore(ctx, ASK_ACTION[requirement.id], turn);
      // "I don't know", "not sure": an answer. Not asked again, and on the lead as "caller unsure".
      if (ctx.callerUnsure?.includes(requirement.id)) {
        known.add(TOPIC_OF_REQUIREMENT[requirement.id]);
        facts.push(`${requirement.id}: the caller said they are not sure: not asked again, left for the towing team`);
        continue;
      }
      // Asked on two turns and still not had: move on. The towing team gets it when they call.
      // "I don't know" twice to what they are driving: they have answered, and it is not asked a third time.
      const notKnown = requirement.id === 'vehicle' && (ctx.vehicleNotKnown ?? 0) >= 2;
      if (notKnown) {
        known.add(TOPIC_OF_REQUIREMENT[requirement.id]);
        facts.push('vehicle: the caller said twice that they do not know: left for the towing team');
        continue;
      }
      // The greeting's own question is not an ask of what they need.
      const free = greetingFree(ctx, requirement.id);
      if (times >= MAX_ASKS + free) {
        // Nothing about a job has been said at all: the caller has not shown
        // they need help. Moving on would ask someone who is only talking
        // where they are (real call 8b6ae0a9: "I want to talk about life",
        // then "Where are you right now?"). The door is left open instead.
        // Not on the cascade path: there the two asks are used and the next
        // topic is asked (real call abfbb3e4: the service asked six times, and
        // nothing else, of a caller who had said yes to a tow three times).
        if (requirement.id === 'serviceType' && nothingAboutAJob(ctx.values) && !ctx.cascade) {
          return plan('ASK_SERVICE_TYPE', 'service', OPEN_DOOR_ASK, `no job described after ${times} asks: not asked again, and nothing else is asked until one is`);
        }
        known.add(TOPIC_OF_REQUIREMENT[requirement.id]);
        facts.push(`${requirement.id} asked ${MAX_ASKS} times without an answer: left for the towing team`);
        continue;
      }
      const question = askFor(requirement.id, ctx);
      const offered = question.key === 'ASK_SERVICE_TYPE:offer';
      const heard = heardBefore(ctx, ASK_ACTION[requirement.id], turn);
      if (ctx.cascade && (heard - free >= 2 || (heard - free >= 1 && ctx.setAside?.includes(requirement.id)))) {
        deferred.push(requirement.id);
        continue;
      }
      // What kind of vehicle it is, asked of a caller who does not know the make and model, is another
      // question than the one they have heard: its own first wording, though the vehicle was asked about before.
      const line = wordingFor(question.key, question.key === 'ASK_VEHICLE:kind' ? Math.max(0, heard - 1) : heard, question.fill);
      const ask = `${heard > 0 ? ASK_AGAIN : ''}${sayLine(question.instruction, line)}${line ? '' : OWN_WORDS}`;
      const why = `${requirement.id} missing${times > 0 ? `, asked ${times}/${MAX_ASKS} already` : ''}${offered ? '; what help they want is unclear, so the likeliest are offered' : ''}`;
      return plan(ASK_ACTION[requirement.id], TOPIC_OF_REQUIREMENT[requirement.id], ask, why, {}, line || undefined);
    }
    // Asked about the vehicle, so the vehicle is not "settled" for this one
    // question, though the requirement is met.
    const spare = requirement.id === 'serviceType' ? spareDue(ctx, turn) : null;
    if (spare) return askOnce(spare);
    const makeAndModel = requirement.id === 'vehicle' ? makeAndModelDue(ctx, turn) : null;
    if (makeAndModel) return askOnce(makeAndModel);
    if (requirement.id === 'location' && !locationSettled(ctx, location, options.callerTurn)) {
      const road = location.road;
      const where = road ? ` on ${road}` : '';
      const key = location.which ? 'ASK_LOCATION_DETAIL:which' : !road ? 'ASK_LOCATION_DETAIL' : STREET_NAME.test(road) ? 'ASK_LOCATION_DETAIL:street' : 'ASK_LOCATION_DETAIL:highway';
      return plan(
        'ASK_LOCATION_DETAIL',
        'location',
        ((line: string) => `${sayLine(`"${ctx.values.location}" is too vague for a driver to find. Ask where exactly${where}.`, line)}${line ? '' : OWN_WORDS}`)(
          wordingFor(key, heardBefore(ctx, 'ASK_LOCATION_DETAIL', turn), location.which ? { place: location.which } : road ? { road } : {}),
        ),
        `location "${ctx.values.location}" not precise enough to drive to (${location.reason}); detail asked ${ctx.locationDetailAttempts ?? 0}/${locationDetailLimit(location)}`,
      );
    }
  }

  // Everything a lead needs is saved or given up on, the name included: the
  // year, if the caller has not said it, is the last thing before the number.
  const job = jobDue(ctx, turn);
  if (job) return askOnce(job);
  const year = yearDue(ctx, turn);
  if (year) return askOnce(year);

  const numberAction = ctx.phoneNeedsCollection || !ctx.values.customerPhone ? 'ASK_CALLBACK_NUMBER' : 'CONFIRM_CALLBACK_NUMBER';
  // Asked twice with no answer: the number they called from stands, unconfirmed, and the lead says so.
  // Or, having said no to the number they called from, they have no other (cascade path only: `callerIdRefused`).
  const noOtherNumber = Boolean(ctx.callerIdRefused && ctx.callerUnsure?.includes('customerPhone'));
  const numberGivenUp = askedBefore(ctx, numberAction, turn) >= MAX_ASKS || noOtherNumber;
  if (noOtherNumber && !ctx.phoneConfirmed) facts.push('callback number: the caller said no to the caller ID and has no other: not asked again');
  if (numberGivenUp) {
    known.add('callback_number');
    if (!ctx.phoneConfirmed) facts.push(`callback number asked ${MAX_ASKS} times without a clear answer: the caller ID stands, unconfirmed`);
  }
  if (!ctx.phoneConfirmed && !numberGivenUp) {
    const source = ctx.phoneNeedsCollection ? 'the caller said not this number' : !ctx.values.customerPhone ? 'no number saved' : 'only the caller ID number, not confirmed';
    const timesAsked = askedBefore(ctx, numberAction, turn);
    const numberWhy = `everything before the number is settled; ${source}${timesAsked > 0 ? `, asked ${timesAsked}/${MAX_ASKS} already` : ''}`;
    if (numberAction === 'ASK_CALLBACK_NUMBER') {
      const ask =
        timesAsked > 0
          ? 'You asked for the best number to reach them. If they gave one: call update_call_information with it in customerPhone. Only if they did not: ask again.'
          : 'Ask for the best number to call them back on.';
      const line = wordingFor('ASK_CALLBACK_NUMBER', heardBefore(ctx, 'ASK_CALLBACK_NUMBER', turn));
      return plan('ASK_CALLBACK_NUMBER', 'callback_number', `${sayLine(ask, line)}${line ? '' : OWN_WORDS}`, numberWhy, {}, line || undefined);
    }
    // The number is not read out: a person says "the number you're calling
    // from", and the caller knows their own number. Asked again, the model is
    // told what the answer means: on a real call it heard "Yes." three times,
    // saved nothing, and asked again each time. The line to ask again with
    // comes after "only if they did not answer", so it is only for that.
    const ask =
      timesAsked > 0
        ? "You asked whether the number they're calling from is the best one. If they said yes: call update_call_information with callerIdConfirmed true and nothing else. If they said no, or gave another number: call update_call_information with callerIdConfirmed false, and the number in customerPhone if they gave one. Do not read the number out. Only if they did not answer: ask again."
        : "Ask whether the number they're calling from is the best one to reach them. Do not read the number out.";
    // Read out the first time (cascade path): a number nobody said aloud is one nobody could put right (real call bcdd5768).
    const heardNumber = heardBefore(ctx, 'CONFIRM_CALLBACK_NUMBER', turn);
    const line =
      ctx.allQuestions && heardNumber === 0
        ? askPhrasing('CONFIRM_CALLBACK_NUMBER:digits', 0, { digits: spokenDigits(groupedNumber(ctx.values.customerPhone!)) })
        : wordingFor('CONFIRM_CALLBACK_NUMBER', heardNumber);
    return plan('CONFIRM_CALLBACK_NUMBER', 'callback_number', `${sayLine(ask, line)}${line ? '' : OWN_WORDS}`, numberWhy, {}, line || undefined);
  }

  for (const id of deferred) {
    const again = lastChance(id);
    if (again) return again;
  }

  const summary = readBack(ctx);
  const confirmationCurrent =
    ctx.pendingConfirmation?.kind === 'details' && ctx.pendingConfirmation.fieldVersion === (ctx.fieldVersion ?? 0);
  if (confirmationCurrent) {
    const pending = ctx.pendingConfirmation!;
    const thenConfirm = 'Only on a clear yes, call complete_request with callerConfirmed true; if they correct something, save it first.';

    // The caller spoke over the read-back. What they said is answered first;
    // then they hear the details once, since they have not heard them all.
    const cut =
      pending.cutAfter !== undefined &&
      (pending.resumeTurn === undefined || options.callerTurn === undefined || pending.resumeTurn === options.callerTurn);
    if (cut) {
      const heard = pending.cutAfter ? `they heard only: "${pending.cutAfter}"` : 'they heard none of it';
      return plan(
        'AWAIT_CONFIRMATION',
        'details',
        `They spoke over the read-back; ${heard}. Answer what they said first, in one short sentence, then finish the read-back from where they stopped hearing it; don't start it again from the beginning. ${thenConfirm}`,
        `the caller spoke over the read-back; ${heard}, so it is finished this turn`,
        { summary },
      );
    }

    // Put on this very turn: the caller has not heard it yet. Told "they have
    // heard the details, do not read them again", the model would never read them.
    if (pending.cutAfter === undefined && options.callerTurn !== undefined && options.callerTurn === pending.callerTurn) {
      return plan(
        'CONFIRM_DETAILS',
        'details',
        READ_BACK_ASK,
        'the read-back was put on this turn and the caller has not answered it yet',
        { summary },
      );
    }

    // No summary: on a real call the details were in front of the model on
    // every turn of the wait, and it read them out three times while the
    // caller asked what it would cost. The line to ask with is not the
    // read-back's own question: the caller has heard that once, and the eval
    // fails a sentence said twice.
    const waited = askedBefore(ctx, 'AWAIT_CONFIRMATION', turn);
    const why = `details read back on turn ${pending.callerTurn}; waiting for a clear yes, asked ${waited}/${MAX_CONFIRMATION_WAITS} times`;
    // While the caller is putting a detail right, a question about that
    // detail is the right one to ask, so nothing is off limits. On a real
    // call (09ba2f2a) the caller said "No", then "address"; the reply asking
    // what was wrong with the address was stopped as a question about a
    // settled detail, "So, is everything right?" was said in its place, and
    // the call ended with the details unconfirmed.
    const anyQuestion = { doNotAsk: [] };
    const fixIt = 'If they say something is wrong, ask which detail and what it should be, then save it: the details are read back again after that.';
    const judged = ctx.judgments?.confirmation;
    if (judged && judged.corrects >= CORRECTION_FLOOR && judged.callerTurn > pending.callerTurn) {
      // No line to say it with: one would be said word for word on every turn of the correction.
      return plan(
        'AWAIT_CONFIRMATION',
        'details',
        `They've heard the details and said something isn't right ("${judged.text}"). Don't ask whether the details are right again. ${fixIt} ${thenConfirm}`,
        `${why}; the caller's last words ("${judged.text}") were judged a correction`,
        anyQuestion,
      );
    }
    return plan(
      'AWAIT_CONFIRMATION',
      'details',
      sayIt(
        "They've heard the details. Do NOT read them out again unless they ask to hear them (get them with get_call_state). If they asked or said something else, answer that first, in one short sentence. " +
          `${fixIt} ${thenConfirm} If they haven't answered yet, ask once whether the details are right.`,
        'AWAIT_CONFIRMATION',
        waited,
      ),
      why,
      anyQuestion,
    );
  }

  return plan(
    'CONFIRM_DETAILS',
    'details',
    READ_BACK_ASK,
    ctx.pendingConfirmation?.kind === 'details'
      ? 'the details changed since they were read back, so they are read back again'
      : 'everything required is saved and the callback number is settled',
    { summary },
  );
}

/**
 * The questions whose answers callers stop and think over, or give in
 * pieces: what happened, where they are, the vehicle, their name, a number.
 * Not a yes or no, nor the year, which are said at once.
 */
export const THOUGHT_OVER: ReadonlySet<string> = new Set([
  'ASK_SERVICE_TYPE',
  'ASK_LOCATION',
  'ASK_LOCATION_DETAIL',
  'ASK_VEHICLE',
  'ASK_VEHICLE_DETAIL',
  'ASK_VEHICLE_CONDITION',
  'ASK_CUSTOMER_NAME',
  'ASK_CALLBACK_NUMBER',
]);
