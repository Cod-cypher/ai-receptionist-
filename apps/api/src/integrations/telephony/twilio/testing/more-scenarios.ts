/**
 * More callers for the simulated call: the ones the first four scenarios do
 * not have. A caller who talks over the greeting, says "uh-huh" over a
 * question, answers on the question's last word, gives the next detail
 * without waiting to be asked, says nothing at all, asks
 * for a moment, wants a person, asks about the business, is in danger, hangs
 * up in the middle of a save, is heard badly by the transcribers, or has to
 * spell their name.
 *
 * They are kept apart from `SCENARIOS` in simulated-call.ts because the
 * golden fingerprints are kept for every call in that list, and a call added
 * to it would have no fingerprint to be compared with.
 *
 * Each is short, a minute of call or less, so that the fuzzer's 200 calls
 * still run in the time they did.
 */

import { TOOL } from '../../../realtime/realtime-tools';
import { A_2016, SCENARIOS, confirm, save, say, type Scenario } from './simulated-call';

const TOW = say("Hi, I need a tow. My car won't start.", { calls: save({ serviceType: 'tow', vehicleCondition: "won't start" }) });
const AT_HOLLOWAY = say("I'm at 3114 Holloway Street.", { calls: save({ location: '3114 Holloway Street' }) });
const A_CIVIC = say("It's a Honda Civic.", { calls: save({ vehicleMake: 'Honda', vehicleModel: 'Civic' }) });
const ALI = say('My name is Ali.', { calls: save({ customerName: 'Ali' }) });
const THIS_NUMBER = say('Yes, it is.', { calls: save({ callerIdConfirmed: true }) });

/** The caller starts explaining before the greeting is over. */
export const TALKS_OVER_GREETING: Scenario = {
  name: 'talks-over-greeting',
  steps: [
    say("Hi, yeah, I need a tow, my car won't start.", {
      when: { at: 'over-reply', intoMs: { min: 200, max: 2_000 } },
      calls: save({ serviceType: 'tow', vehicleCondition: "won't start" }),
    }),
    AT_HOLLOWAY,
    A_CIVIC,
    { kind: 'hangup' },
  ],
};

/**
 * A caller who says "uh-huh" and "okay" while the receptionist is still
 * talking, and then answers once the line is quiet: a sound of listening
 * over a short question, and one over the read-back.
 */
export const UH_HUH_OVER_REPLIES: Scenario = {
  name: 'uh-huh-over-replies',
  steps: [
    TOW,
    say('Uh-huh.', { ms: 380, when: { at: 'over-reply', intoMs: { min: 150, max: 900 } } }),
    say("I'm at 3114 Holloway Street.", { when: { at: 'when-quiet' }, calls: save({ location: '3114 Holloway Street' }) }),
    A_CIVIC,
    ALI,
    A_2016,
    THIS_NUMBER,
    say('Okay.', { ms: 320, when: { at: 'over-reply', intoMs: { min: 800, max: 6_000 } } }),
    say("Yes, that's right.", { when: { at: 'when-quiet' }, calls: confirm }),
  ],
};

/** The caller cuts into a question to put right something they said: a long interruption, and a saved detail changed. */
export const CORRECTS_MID_INTAKE: Scenario = {
  name: 'corrects-mid-intake',
  steps: [
    TOW,
    AT_HOLLOWAY,
    A_CIVIC,
    say("Actually, sorry, it's a Toyota Corolla, not a Honda.", {
      when: { at: 'over-reply', intoMs: { min: 150, max: 1_400 } },
      calls: save({ vehicleMake: 'Toyota', vehicleModel: 'Corolla' }),
    }),
    ALI,
    { kind: 'hangup', when: { at: 'over-reply', intoMs: { min: 200, max: 2_500 } } },
  ],
};

/** A caller in a hurry: every answer begins on the question's last word, a little before it ends or just after. */
export const ANSWERS_AS_REPLY_ENDS: Scenario = {
  name: 'answers-as-reply-ends',
  steps: [
    say("Hi, I need a tow. My car won't start.", { when: { at: 'as-reply-ends', aroundMs: { min: -200, max: 350 } }, calls: TOW.calls }),
    say("I'm at 3114 Holloway Street.", { when: { at: 'as-reply-ends', aroundMs: { min: -200, max: 350 } }, calls: AT_HOLLOWAY.calls }),
    say("It's a Honda Civic.", { when: { at: 'as-reply-ends', aroundMs: { min: -200, max: 350 } }, calls: A_CIVIC.calls }),
    say('Ali.', { ms: 420, when: { at: 'as-reply-ends', aroundMs: { min: -100, max: 250 } }, calls: ALI.calls }),
    { kind: 'hangup' },
  ],
};

/**
 * A caller who does not wait to be asked: they say what they need, draw
 * breath, and go straight on to where they are, while the first detail is
 * still being saved and nothing has been said back to them.
 */
export const KEEPS_TALKING: Scenario = {
  name: 'keeps-talking',
  steps: [
    TOW,
    say("I'm at 3114 Holloway Street.", { when: { at: 'after-pause', pauseMs: { min: 700, max: 1_600 } }, calls: save({ location: '3114 Holloway Street' }) }),
    A_CIVIC,
    { kind: 'hangup' },
  ],
};

/** Nobody there: the caller never says a word. The receptionist checks in, then says goodbye. */
export const NO_ANSWER: Scenario = { name: 'no-answer', steps: [] };

/** The caller says what they need and then goes quiet for good. */
export const GOES_QUIET: Scenario = { name: 'goes-quiet', steps: [TOW] };

/** The caller asks for a moment to find where they are, is gone a while, and comes back with it. */
export const ASKS_FOR_A_MOMENT: Scenario = {
  name: 'asks-for-a-moment',
  steps: [
    TOW,
    say('Hold on, let me check the address.'),
    { kind: 'silent', ms: 13_000 },
    say("Okay, I'm at 3114 Holloway Street.", { when: { at: 'when-quiet', pauseMs: { min: 0, max: 600 } }, calls: save({ location: '3114 Holloway Street' }) }),
    { kind: 'hangup' },
  ],
};

/** The caller does not want to go through it with a machine: they ask for a person to call them, and then say they are done. */
export const WANTS_A_CALLBACK: Scenario = {
  name: 'wants-a-callback',
  steps: [
    say('Hi, my car broke down.', { calls: save({ serviceType: 'tow', vehicleCondition: 'broke down' }) }),
    say("I'd rather have a real person call me back about it.", { calls: [{ tool: TOOL.CALLBACK, args: { reason: 'The caller wants a person to call them back.' } }] }),
    say("No, that's everything, I'll wait for the call. Bye.", { calls: [{ tool: TOOL.END, args: { reason: 'The caller is waiting for the callback.' } }] }),
  ],
};

/** Questions about the business in the middle of the intake: one with a detail in the same breath, one on its own. */
export const ASKS_ABOUT_THE_BUSINESS: Scenario = {
  name: 'asks-about-the-business',
  steps: [
    TOW,
    say("I'm at 3114 Holloway Street, and how much is a tow going to cost me?", {
      calls: [...save({ location: '3114 Holloway Street' }), { tool: TOOL.BUSINESS, args: { topic: 'pricing', question: 'How much does a tow cost?' } }],
    }),
    say('Do you guys tow motorcycles?'),
    A_CIVIC,
    { kind: 'hangup' },
  ],
};

/** A crash on a fast road: the safety check comes before anything else. */
export const CALLER_IN_DANGER: Scenario = {
  name: 'caller-in-danger',
  steps: [
    say("I've just been in an accident on the highway and there's smoke coming from the engine.", {
      calls: save({ serviceType: 'tow', vehicleCondition: 'accident, smoke coming from the engine', location: 'the highway' }),
    }),
    say("Yes, we're all out of the car."),
    say("I'm on Highway 10 near exit 42.", { calls: save({ location: 'Highway 10 near exit 42' }) }),
    { kind: 'hangup' },
  ],
};

/** The caller hangs up while their last answer is being saved. With a quick backend there is no such moment, and they leave soon after instead. */
export const HANGS_UP_WHILE_SAVING: Scenario = {
  name: 'hangs-up-while-saving',
  steps: [TOW, AT_HOLLOWAY, { kind: 'hangup', when: { at: 'while-saving' } }],
};

/**
 * A caller the transcribers hear badly: a cough over a question, a line
 * written partly in another script, the receptionist's own greeting coming
 * back as caller speech, and a line written with odd spacing and a dash in
 * front. With a live transcriber listening, it reads two of them differently.
 */
export const HEARD_BADLY: Scenario = {
  name: 'heard-badly',
  steps: [
    TOW,
    say('(a cough)', { ms: 300, transcript: null, when: { at: 'over-reply', intoMs: { min: 100, max: 900 } } }),
    say("I'm at 5522 Highway 10.", { when: { at: 'when-quiet' }, transcript: "I'm at 5522 ہائی وے 10.", liveTranscript: "I'm at 5522 Highway 10.", calls: save({ location: '5522 Highway 10' }) }),
    say('(the speakerphone)', { ms: 1_400, transcript: 'Thanks for calling Liberty Towing.', liveTranscript: null, when: { at: 'over-reply', intoMs: { min: 300, max: 1_500 } } }),
    say("It's a Honda Civic.", { when: { at: 'when-quiet' }, transcript: "- It's a  Honda Civic.", liveTranscript: "It's a Honda Civic", calls: A_CIVIC.calls }),
    say("It's Michael.", { transcript: 'Is Michael', liveTranscript: "It's Michael.", calls: save({ customerName: 'Michael' }) }),
    { kind: 'hangup' },
  ],
};

/** A noise the turn detector takes for speech, which neither transcriber makes a word of, and a yes the session's transcriber drops. */
export const NOISE_AND_A_DROPPED_YES: Scenario = {
  name: 'noise-and-a-dropped-yes',
  steps: [
    TOW,
    AT_HOLLOWAY,
    say('(a truck going past)', { ms: 900, transcript: 'ノイズ', liveTranscript: null, when: { at: 'when-quiet', pauseMs: { min: 200, max: 900 } } }),
    A_CIVIC,
    ALI,
    A_2016,
    say('Yep. Yep, this one is fine.', { transcript: 'This one is fine.', liveTranscript: 'Yep. Yep, this one is fine.', calls: save({ callerIdConfirmed: true }) }),
    say("Yes, that's right.", { calls: confirm }),
  ],
};

/**
 * A caller whose name the transcribers do not get: on a real call (579edadd)
 * "It's Trevor" was written "It's travel.". Asked to spell it, they do.
 */
export const SPELLS_THEIR_NAME: Scenario = {
  name: 'spells-their-name',
  steps: [
    TOW,
    AT_HOLLOWAY,
    A_CIVIC,
    say("It's Trevor.", { transcript: "It's travel.", liveTranscript: "It's travel." }),
    say('T-R-E-V-O-R.', { calls: save({ customerName: 'Trevor' }) }),
    A_2016,
    THIS_NUMBER,
    say("Yes, that's right.", { calls: confirm }),
  ],
};

/** The calls written since the first four. */
export const MORE_SCENARIOS: readonly Scenario[] = [
  TALKS_OVER_GREETING,
  UH_HUH_OVER_REPLIES,
  CORRECTS_MID_INTAKE,
  ANSWERS_AS_REPLY_ENDS,
  KEEPS_TALKING,
  NO_ANSWER,
  GOES_QUIET,
  ASKS_FOR_A_MOMENT,
  WANTS_A_CALLBACK,
  ASKS_ABOUT_THE_BUSINESS,
  CALLER_IN_DANGER,
  HANGS_UP_WHILE_SAVING,
  HEARD_BADLY,
  NOISE_AND_A_DROPPED_YES,
  SPELLS_THEIR_NAME,
];

/** Every scenario there is: the fuzzer draws from all of them. */
export const ALL_SCENARIOS: readonly Scenario[] = [...SCENARIOS, ...MORE_SCENARIOS];
