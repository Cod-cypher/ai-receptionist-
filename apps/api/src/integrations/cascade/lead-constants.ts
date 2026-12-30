/**
 * The waits, limits and tables of the model-led mode (CASCADE_LEAD=model) of the cascade voice path,
 * moved from the gateway as they were.
 */

import type { Topic } from '../../conversation/next-action';

/** Model-led: no first sentence approved this long after the turn ended, and the one neutral line is played. */
export const LEAD_LATE_MS = 2_200;
/** Model-led: the most sentences of the lead model's that are said in one reply. */
export const LEAD_MAX_SENTENCES = 3;
/** Model-led: a question of the lead model's about a phone number, however it is worded. Not a house, unit or exit number. */
export const ASKS_A_NUMBER = /\b(?:phone|cell|mobile|reach you|call you back|call(?:ing)? you on|(?:best|good|right|callback|call-back|contact|this|that|same|what|which|a|your|the|different|another|other) number|number (?:to|for|we|should|can|is|you))\b/i;
export const NOT_A_PHONE_NUMBER = /\b(?:house|street|building|unit|apartment|suite|exit|route|highway|mile|plate|policy|model|room|lot|space|bay) number\b|\bnumber (?:on|of) the\b/i;
/** Whether a sentence of the lead model's asks about the callback number, which is the clerk's to ask (item 1). */
export function asksForNumber(sentence: string): boolean {
  return sentence.includes('?') && ASKS_A_NUMBER.test(sentence) && !NOT_A_PHONE_NUMBER.test(sentence);
}
/** Model-led: fair chances a caller has to give a required detail before the call may close without it. */
export const CLOSE_CHANCES = 2;
/** Model-led: times a missing detail is asked for at the close, however the caller answers: a call does not go round for ever. */
export const CLOSE_ASKS_MAX = 3;
/** Model-led: how long a save waits for the understanding of a line the word rules took for a question or a complaint. */
export const UNDERSTOOD_WAIT_MS = 1_500;
/** Model-led: how long the read of the whole call for a missing detail is given, once a call. */
export const REREAD_MS = 2_500;
/** Model-led: the question each topic is asked with, as the clerk names its asks. */
export const LEAD_ASK_OF_TOPIC: Partial<Record<Topic, string>> = { service: 'ASK_SERVICE_TYPE', condition: 'ASK_VEHICLE_CONDITION', location: 'ASK_LOCATION', vehicle: 'ASK_VEHICLE', movable: 'ASK_VEHICLE_MOVABLE', name: 'ASK_CUSTOMER_NAME' };
/** Model-led: each required detail, as the read of the whole call is asked for it. */
export const NOTE_TOPIC_OF_REQUIREMENT: Readonly<Record<string, string>> = {
  serviceType: 'what help they need',
  location: 'where the vehicle is',
  vehicle: 'the vehicle (make and model)',
  vehicleCondition: 'what is wrong with the vehicle',
  vehicleMovable: 'whether the vehicle can still drive',
  customerName: "the caller's name",
};
/** Model-led: the details of the record each required detail is saved in. */
export const SLOTS_OF_REQUIREMENT: Readonly<Record<string, readonly string[]>> = {
  serviceType: ['serviceType'],
  location: ['location'],
  vehicle: ['vehicleMake', 'vehicleModel', 'vehicleType'],
  vehicleCondition: ['vehicleCondition'],
  vehicleMovable: ['vehicleMovable'],
  customerName: ['customerName'],
};
