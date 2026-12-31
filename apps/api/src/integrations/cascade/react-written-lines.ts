/**
 * WRITTEN LINES, NOT FROM CALLS. Sixteen lines of a stressed towing caller, made up on 31 December 2026 for the
 * reaction comparison (`compare-reactions.cli.ts`), because the lines kept from real calls (`from-calls/`) are mostly
 * test calls with little feeling in them. No caller said these. Each has the question it would answer, and the
 * question the clerk would put next, so the whole spoken line can be read.
 */

export interface WrittenLine {
  id: string;
  /** What the receptionist had just said. */
  after: string;
  /** The clerk's plan when the line is said. */
  action: string;
  /** The caller's line. */
  said: string;
  /** The clerk's next question: what the caller hears after the reaction. */
  next: string;
}

const GREETING = 'Thanks for calling Liberty Towing. How can I help?';
const WHERE = 'Where are you right now?';
const WHAT = "What's going on with the car?";
const VEHICLE = "What's the make and model of the car?";

export const WRITTEN_LINES: readonly WrittenLine[] = [
  { id: 'w01 kids in the car', after: GREETING, action: 'ASK_SERVICE_TYPE', said: "Hi, um, I'm stuck on the highway with my two kids in the back and the car just died on me.", next: WHERE },
  { id: 'w02 the shoulder at night', after: WHERE, action: 'ASK_LOCATION', said: "It's pitch dark out here and the trucks keep flying past us on the shoulder.", next: 'Which road are you on?' },
  { id: 'w03 third breakdown', after: WHAT, action: 'ASK_SERVICE_TYPE', said: 'This is the third time this month this piece of junk has broken down.', next: 'Should I put you down for a tow?' },
  { id: 'w04 late for a shift', after: WHERE, action: 'ASK_LOCATION', said: "I'm supposed to be at work in twenty minutes and my boss is going to kill me.", next: 'Whereabouts are you?' },
  { id: 'w05 elderly parent', after: WHERE, action: 'ASK_LOCATION', said: "I've got my mother with me, she's eighty-two, and it's freezing out here.", next: 'Which road are you on?' },
  { id: 'w06 angry about a previous tow', after: GREETING, action: 'ASK_SERVICE_TYPE', said: 'Last time I called a tow company they left me waiting three hours and then charged me double.', next: WHAT },
  { id: 'w07 joking', after: WHAT, action: 'ASK_SERVICE_TYPE', said: "Ha, well, the car's decided it likes this parking lot better than my driveway.", next: 'Should I put you down for a tow?' },
  { id: 'w08 on the way to a recital', after: GREETING, action: 'ASK_SERVICE_TYPE', said: "We were on our way to my daughter's recital and the tire just blew out.", next: WHERE },
  { id: 'w09 shaken', after: WHAT, action: 'ASK_SERVICE_TYPE', said: "Honestly I'm kind of shaking, I've never broken down before.", next: 'Is it a tow you need, or something else?' },
  { id: 'w10 the husband\'s truck', after: WHAT, action: 'ASK_SERVICE_TYPE', said: "It's my husband's truck and he's going to be so mad, I backed it into a ditch.", next: WHERE },
  { id: 'w11 after a long shift', after: GREETING, action: 'ASK_SERVICE_TYPE', said: "I just got off a twelve hour shift and now this, I can't catch a break.", next: WHAT },
  { id: 'w12 a van full of orders', after: WHAT, action: 'ASK_SERVICE_TYPE', said: "I'm a delivery driver and I've got a van full of orders that are all going to be late now.", next: WHERE },
  { id: 'w13 the dog', after: WHERE, action: 'ASK_LOCATION', said: "The dog's in the car with me and he's getting really anxious.", next: 'Whereabouts are you?' },
  { id: 'w14 stranded for hours', after: GREETING, action: 'ASK_SERVICE_TYPE', said: "I've been sat here for two hours already and nobody has stopped to help.", next: WHAT },
  // Two plain answers, long enough to be asked about: the right reaction is `none`.
  { id: 'w15 a plain address', after: WHERE, action: 'ASK_LOCATION', said: "I'm at the corner of Fifth and Main, right by the gas station.", next: VEHICLE },
  { id: 'w16 a plain vehicle', after: VEHICLE, action: 'ASK_VEHICLE', said: "It's a silver Toyota Corolla, I think it's a twenty sixteen.", next: 'And who am I speaking with?' },
];
