/**
 * Real call df64611e (4 December 2026, 05:42), the first real call on the cascade path, made into simulated calls
 * from its own turns: the caller's words as Deepgram settled them, its pauses and its timing where they mattered.
 * Each test is one fault of that call (docs/cascade-build-log.md, "First real call"). SIMULATION ONLY.
 */

import { describe, expect, it } from 'vitest';

import { doubtfulName } from '../../../../conversation/intake';
import { buildLeadNotes } from '../../../../conversation/lead-notes';
import { assessLocation, classifyLocation, refineLocation } from '../../../../conversation/location';
import { initialContext } from '../../../../conversation/types';
import { endsMidPhrase } from '../../../cascade/fragments';
import { SentenceCutter } from '../../../cascade/sentences';
import { PHONE_AGAIN_LINES, digitsSaid, phoneSaid, saysAYear } from '../../../cascade/phone-words';
import { SERVICE_WHAT_LINES, saysSomethingElse, serviceNamed } from '../../../cascade/service-words';
import { questionsIn } from '../../../../conversation/response-check';
import { NOT_CAUGHT_LINE } from '../../../realtime/spoken-lines';
import { cascadeTranscript, checkCascadeCall, describeCascadeViolation } from './cascade-invariants';
import { CLOSING_QUESTION, JUMPED_AHEAD, NO_CASCADE_FAULTS, runCascadeCall, type CascadeSimulatedCall, type CascadeSimulationOptions } from './cascade-simulated-call';
import { A_2016, PLAIN_TOW, confirm, save, say, sayInParts, type Scenario } from './simulated-call';

const LOGS = Boolean(process.env.CASCADE_LOGS);

async function run(scenario: Scenario, options: Partial<CascadeSimulationOptions> = {}): Promise<CascadeSimulatedCall> {
  const call = await runCascadeCall(scenario, { seed: 1, logs: LOGS, judge: 'rules', ...options });
  if (LOGS) console.log(`${scenario.name}\n${cascadeTranscript(call)}`);
  const broken = checkCascadeCall(call, scenario);
  expect(broken.map(describeCascadeViolation)).toEqual([]);
  return call;
}

const heard = (call: CascadeSimulatedCall) => call.receptionist.filter((line) => line.kind !== 'filler').map((line) => line.heard);
const journalled = (call: CascadeSimulatedCall, name: string) => call.journal!.entries.filter((entry) => entry.source === 'cascade' && entry.name === name).map((entry) => entry.data as Record<string, unknown>);

/**
 * The call's first 20 s. A half-second sound Deepgram made nothing of, just as the greeting ended, then 0.6 s later
 * "Hi. How's it going?"; after the reply, a second's sound with no words, then 1.4 s later "Fuck you, Liberty Time."
 * Both times "I didn't catch that" went out with the caller already into their next line.
 */
const DF_OPENING: Scenario = {
  name: 'df64611e-opening',
  steps: [
    sayInParts([{ text: 'Mm.', liveTranscript: null, ms: 512 }, { text: "Hi. How's it going?", pause: 580, ms: 960 }], { when: { at: 'as-reply-ends', aroundMs: { min: 60, max: 60 } } }),
    sayInParts([{ text: 'Uh.', liveTranscript: null, ms: 990 }, { text: 'Fuck you, Liberty Time.', pause: 1_360, ms: 1_350 }], { when: { at: 'after-reply', pauseMs: { min: 1_100, max: 1_100 } } }),
    say('Something else.'),
    { kind: 'hangup' },
  ],
};

describe('real call df64611e, item 1: late words are not missing words', () => {
  it('never says "I didn\'t catch that" to a turn with no words while the caller is already saying their next line', async () => {
    for (const seed of [1, 2, 3, 4, 5]) {
      const call = await run(DF_OPENING, { seed });
      expect(heard(call)).not.toContain(NOT_CAUGHT_LINE);
      // Both lines got a real reply of the model's.
      const answered = call.timings.filter((one) => one.path === 'model').map((one) => String(one.words));
      expect(answered.some((words) => /How's it going/.test(words))).toBe(true);
      expect(answered.some((words) => /Liberty Time/.test(words))).toBe(true);
      expect(journalled(call, 'no words, caller speaking').length).toBeGreaterThan(0);
    }
  });

  it('waits for words Deepgram is late with, the filler covering the wait, and answers them', async () => {
    const call = await run(PLAIN_TOW, { transcriber: { lagMs: 2_400 } });
    expect(heard(call)).not.toContain(NOT_CAUGHT_LINE);
    expect(journalled(call, 'late words').length).toBeGreaterThan(0);
    expect(call.receptionist.some((line) => line.kind === 'filler')).toBe(true);
    expect(call.lead).not.toBeNull();
  });

  it('still says it, once, when Deepgram has caught up and found nothing, and the caller is quiet', async () => {
    const scenario: Scenario = {
      name: 'voice-no-words',
      steps: [say('Mm.', { liveTranscript: null, ms: 900 }), say("Hi, I need a tow. My car won't start."), { kind: 'hangup' }],
    };
    const call = await run(scenario);
    expect(heard(call).filter((line) => line === NOT_CAUGHT_LINE)).toHaveLength(1);
  });
});

const updates = (call: CascadeSimulatedCall) => call.ops.filter((op) => op.op.kind === 'update').map((op) => (op.op as { slots: Record<string, unknown> }).slots);

/** Turns 14 to 16 of the call: two answers cut in half by the turn detector, each saved from its first half. */
const DF_HALF_ANSWERS: Scenario = {
  name: 'df64611e-half-answers',
  steps: [
    say('I need a tow.', { calls: save({ serviceType: 'tow' }) }),
    say("I'm at 3114 Holloway Street.", { calls: save({ location: '3114 Holloway Street' }) }),
    sayInParts([
      { text: "It's moving, but it", ifCut: save({ vehicleMovable: true, vehicleCondition: 'moving, but it' }) },
      { text: 'not moving.', pause: 1_800, calls: save({ vehicleCondition: 'not moving', vehicleMovable: false }) },
    ]),
    sayInParts([
      { text: "It's it's", ifCut: save({ vehicleMake: "It's", vehicleModel: "it's" }) },
      { text: '2027 sedan.', pause: 1_800, calls: save({ vehicleYear: '2027', vehicleType: 'sedan' }) },
    ]),
    { kind: 'hangup' },
  ],
};

/** Turns 9 to 11: "Street, Texas." then, 1.4 s after our turn end, "And the nearby town I see is hospital." */
const DF_LOCATION_IN_PIECES: Scenario = {
  name: 'df64611e-location-in-pieces',
  steps: [
    say('I need a tow.', { calls: save({ serviceType: 'tow' }) }),
    say("It's Pakistan one two three Street Number 4.", { calls: save({ location: 'Pakistan one two three Street Number 4' }) }),
    sayInParts([
      { text: 'Street, Texas.', calls: save({ location: 'Street, Texas' }) },
      { text: 'And the nearby town I see is hospital.', pause: 1_370, calls: save({ location: 'Street, Texas. And the nearby town I see is hospital.' }) },
    ]),
    { kind: 'hangup' },
  ],
};

describe('real call df64611e, item 2: half answers', () => {
  it('knows a line that stops mid-phrase, whatever mark Deepgram put after it', () => {
    for (const half of ["It's moving, but it", "It's it's", "It's it's.", 'My name is', "I'm at the", 'It is my', 'and', 'Um, the', 'the car is']) expect(endsMidPhrase(half), half).toBe(true);
    for (const whole of ['Street, Texas.', "That's it.", 'Yes, it is.', 'not moving.', 'In Pakistan.', '2027 sedan.', 'I need a tow.', 'No.', 'I think so.', "It's a Honda Civic."]) expect(endsMidPhrase(whole), whole).toBe(false);
  });

  it("saves nothing from 'It's moving, but it' or 'It's it's', and saves the whole answer once the caller goes on", async () => {
    for (const seed of [1, 2, 3]) {
      const call = await run(DF_HALF_ANSWERS, { seed });
      const saved = updates(call);
      expect(saved.some((slots) => slots.vehicleCondition === 'moving, but it')).toBe(false);
      expect(saved.some((slots) => slots.vehicleMake === "It's")).toBe(false);
      expect(call.finalContext.values.vehicleCondition).toBe('not moving');
      expect(call.finalContext.values.vehicleMovable).toBe(false);
      expect(String(call.finalContext.values.vehicleType)).toMatch(/^sedan$/i);
      expect(journalled(call, 'fragment').length).toBeGreaterThanOrEqual(2);
    }
  });

  it('never saves the same piece of a location twice when it is said in two parts', async () => {
    for (const seed of [1, 2, 3]) {
      const call = await run(DF_LOCATION_IN_PIECES, { seed });
      const location = String(call.finalContext.values.location ?? '');
      expect(location.match(/Street, Texas/g)?.length ?? 0, location).toBeLessThanOrEqual(1);
      expect(location).toMatch(/hospital/);
    }
  });

  it('adds only the new pieces of a location to the road already saved (cascade only; the older pipelines as before)', () => {
    const before = 'Pakistan one two three Street Number 4, Street, Texas';
    expect(refineLocation(before, 'Street, Texas. And the nearby town I see is hospital.', { noRepeats: true })).toBe(`${before}, the nearby town I see is hospital`);
    expect(refineLocation(before, 'Street, Texas.', { noRepeats: true })).toBe(before);
    expect(refineLocation(before, 'Street, Texas.')).toBe(`${before}, Street, Texas.`);
  });
});

/** Turns 17 to 20: the caller said no to the number they were calling from, then gave two numbers from abroad. */
const BEFORE_NUMBER = [
  say("Hi, I need a tow. My car won't start.", { calls: save({ serviceType: 'tow', vehicleCondition: "won't start" }) }),
  say("I'm at 3114 Holloway Street.", { calls: save({ location: '3114 Holloway Street' }) }),
  say("It's a Honda Civic.", { calls: save({ vehicleMake: 'Honda', vehicleModel: 'Civic' }) }),
  say('My name is Ali.', { calls: save({ customerName: 'Ali' }) }),
  A_2016,
  say('No.', { calls: save({ callerIdConfirmed: false }) }),
];
const DF_NUMBERS: Scenario = {
  name: 'df64611e-numbers',
  steps: [...BEFORE_NUMBER, say('032893111114.', { calls: save({ customerPhone: '032893111114' }) }), say("Yes, that's right.", { calls: confirm }), { kind: 'hangup' }],
};
const DF_SECOND_NUMBER: Scenario = {
  name: 'df64611e-second-number',
  steps: [...BEFORE_NUMBER, say('I just told you. 0328 13931112.'), { kind: 'hangup' }],
};
const NUMBER_NOT_THROUGH: Scenario = {
  name: 'number-not-through',
  steps: [...BEFORE_NUMBER, say('0328 9311 1114 5555 66.'), say('0328 13931112.'), { kind: 'hangup' }],
};
const NO_OTHER_NUMBER: Scenario = {
  name: 'refused-caller-id-no-other',
  steps: [...BEFORE_NUMBER, say("I don't have another one."), say("Yes, that's right.", { calls: confirm }), { kind: 'hangup' }],
};

describe('real call df64611e, item 3: phone numbers', () => {
  it('reads numbers in any grouping, in figures or in words', () => {
    expect(phoneSaid('032893111114.')).toBe('032893111114');
    expect(phoneSaid('I just told you. 0328 13931112.')).toBe('032813931112');
    expect(phoneSaid('zero three two eight, one three nine three, double one one two')).toBe('032813931112');
    expect(phoneSaid('plus 44 20 7946 0958')).toBe('+442079460958');
    expect(phoneSaid('409 8408')).toBe('4098408');
    expect(phoneSaid('0328')).toBeNull();
    expect(phoneSaid("I don't have another one.")).toBeNull();
    expect(digitsSaid('one two three, and the two of us')).toBe('123');
    expect(phoneSaid('0328 9311 1114 5555 66')).toBeNull();
    // A vehicle year said while the number is asked for is not the number's first group (fuzz seed 45).
    expect(saysAYear("It's 2019.")).toBe(true);
    expect(saysAYear('0328')).toBe(false);
    expect(saysAYear('555 2019')).toBe(false);
    expect(saysAYear('two zero one nine')).toBe(false);
    expect(digitsSaid('Oh, it is 555 0100')).toBe('5550100');
  });

  it("accepts both of the call's spoken numbers, and reads back the one the caller gave", async () => {
    for (const [scenario, digits] of [[DF_NUMBERS, '032893111114'], [DF_SECOND_NUMBER, '032813931112']] as const) {
      const call = await run(scenario);
      expect(call.finalContext.values.customerPhone, scenario.name).toBe(digits);
      expect(call.finalContext.phoneConfirmed).toBe(true);
      const readBack = heard(call).find((line) => /right\?$/.test(line)) ?? '';
      expect(readBack).not.toMatch(/8 1 7|817/);
    }
  });

  it('asks again, slowly and in other words, for a number that did not come through', async () => {
    const call = await run(NUMBER_NOT_THROUGH);
    expect(heard(call)).toContain(PHONE_AGAIN_LINES[0]);
    expect(call.finalContext.values.customerPhone).toBe('032813931112');
    // Never the same question twice running, word for word.
    const lines = heard(call);
    for (let i = 1; i < lines.length; i += 1) expect(lines[i], `line ${i}`).not.toBe(lines[i - 1]);
  });

  it('never reads back or confirms a caller ID the caller said no to, and the lead says no number was confirmed', async () => {
    const call = await run(NO_OTHER_NUMBER);
    expect(call.finalContext.phoneConfirmed).toBe(false);
    for (const line of heard(call)) expect(line).not.toMatch(/8 1 7|817|calling from/i);
    expect(buildLeadNotes(call.finalContext) ?? '').toMatch(/NO CALLBACK NUMBER CONFIRMED/);
  });
});

/** Turns 6 to 8: "Something else." to "Is it a tow you need, or something else?", then the location asked with the help still open. */
const DF_SOMETHING_ELSE: Scenario = {
  name: 'df64611e-something-else',
  steps: [
    say('Something else.'),
    say('I need a jump start, my battery is dead.', { calls: save({ serviceType: 'jump start', vehicleCondition: 'battery is dead' }) }),
    say("I'm at 3114 Holloway Street.", { calls: save({ location: '3114 Holloway Street' }) }),
    { kind: 'hangup' },
  ],
};

/**
 * Turn 22: "I need help with the towing, obviously.", said once the call had closed (there, after the callback was
 * made; here, over the goodbye of a call at its time limit). The help is kept with the record, never lost.
 */
const DF_LATE_SERVICE: Scenario = {
  name: 'df64611e-late-service',
  steps: [
    say("Hi. How's it going?"),
    say('I need help with the towing, obviously.', { when: { at: 'over-reply', intoMs: { min: 600, max: 600 } } }),
    { kind: 'hangup' },
  ],
};

describe('real call df64611e, item 4: the service question', () => {
  it('knows "something else" and a service named in words', () => {
    for (const line of ['Something else.', 'Something else. Yeah.', "It's something else.", 'Not a tow.', 'Neither.']) expect(saysSomethingElse(line), line).toBe(true);
    for (const line of ['I need a tow.', 'Something else is wrong with the engine.', 'Yes.']) expect(saysSomethingElse(line), line).toBe(false);
    expect(serviceNamed('I need help with the towing, obviously.')).toBe('tow');
    expect(serviceNamed('Just a jump start.')).toBe('jump start');
    expect(serviceNamed("I don't need a tow.")).toBeNull();
  });

  it('asks what they need after "something else", and asks nothing else while the help is open', async () => {
    for (const seed of [1, 2, 3]) {
      const call = await run(DF_SOMETHING_ELSE, { seed, faults: { breaksRules: 0, modelFails: 0, slowStart: 0, voiceFails: 0, asksTwice: 0, readsBack: 0, jumpsAhead: 1 } });
      const lines = heard(call);
      expect(lines.some((line) => SERVICE_WHAT_LINES[0].endsWith(line))).toBe(true);
      expect(lines.some((line) => line.includes(JUMPED_AHEAD) || /vehicle location/.test(line))).toBe(false);
      // Until the help was saved, every question was about the help.
      const savedAt = lines.findIndex((line) => /where are you/i.test(line));
      for (const line of lines.slice(1, savedAt === -1 ? undefined : savedAt)) for (const q of questionsIn(line)) expect(q.topics.filter((t) => t !== 'service' && t !== 'condition'), line).toEqual([]);
      expect(call.finalContext.values.serviceType).toMatch(/jump/i);
    }
  });

  it("keeps the help named after the call has closed, with the record", async () => {
    const call = await run(DF_LATE_SERVICE, { maxCallSeconds: 6 });
    expect(journalled(call, 'late detail').map((one) => one.serviceType)).toEqual(['tow']);
    expect(call.finalContext.values.serviceType).toBe('tow');
  });
});

/** Turns 9 to 13: a location in pieces, never one a driver could find, then the vehicle; and the read-back it got. */
const DF_LOCATION: Scenario = {
  name: 'df64611e-location',
  steps: [
    say('I need a tow.', { calls: save({ serviceType: 'tow' }) }),
    say("It's Pakistan one two three Street Number 4.", { calls: save({ location: 'Pakistan one two three Street Number 4' }) }),
    sayInParts([
      { text: 'Street, Texas.', calls: save({ location: 'Street, Texas' }) },
      { text: 'And the nearby town I see is hospital.', pause: 1_370, calls: save({ location: 'Street, Texas. And the nearby town I see is hospital.' }) },
    ]),
    say("It's a 2016 Honda Civic. It won't start.", { calls: save({ vehicleMake: 'Honda', vehicleModel: 'Civic', vehicleYear: '2016', vehicleCondition: "won't start" }) }),
    say("No, it won't move.", { calls: save({ vehicleMovable: false }) }),
    say('My name is Ali.', { calls: save({ customerName: 'Ali' }) }),
    say('Yes, it is.', { calls: save({ callerIdConfirmed: true }) }),
    say("Yes, that's right.", { calls: confirm }),
  ],
};

describe('real call df64611e, item 5: locations', () => {
  const RAMBLE = 'Pakistan one two three Street Number 4, Street, Texas, the nearby town I see is hospital';

  it('reads "Street, Texas. And the nearby town" as no intersection, and "is hospital" as no landmark (cascade only)', () => {
    expect(classifyLocation(RAMBLE, { strict: true }).status).toBe('partial');
    expect(classifyLocation(`${RAMBLE.replace(', the nearby', '. And the nearby')}`, { strict: true }).status).toBe('partial');
    // The older pipelines read it as before.
    expect(classifyLocation(RAMBLE).status).toBe('complete');
    // What a driver can find is still complete.
    for (const place of ['Main Street and 5th Avenue', 'Near Lincoln Park', "next to the Shell station on Route 9", 'Corner of Elm Street and Oak Avenue', "Outside St. Mary's Hospital"]) expect(classifyLocation(place, { strict: true }).status, place).toBe('complete');
  });

  it('lifts a location the rules call partial only when the judge is sure (cascade only)', () => {
    const text = 'Pakistan one two three Street Number 4';
    const judged = (confidence: number, cascade: boolean) => ({ ...initialContext(), ...(cascade ? { cascade: true } : {}), values: { location: text }, judgments: { location: { text, status: 'complete' as const, confidence } } });
    expect(assessLocation(judged(0.61, true) as never).status).toBe('partial');
    expect(assessLocation(judged(0.61, false) as never).status).toBe('complete');
    expect(assessLocation(judged(0.9, true) as never).status).toBe('complete');
  });

  it("marks the call's location partial and never reads the rambling back; the read-back is short", async () => {
    const call = await run(DF_LOCATION);
    expect(assessLocation(call.finalContext).status).toBe('partial');
    const readBack = heard(call).find((line) => /Did I get all that right\?$/.test(line)) ?? '';
    expect(readBack).not.toBe('');
    expect(readBack).not.toMatch(/hospital|Texas|nearby/);
    // Under eight seconds at the call's own pace (18 characters a second, real call df64611e).
    expect(readBack.length / 18).toBeLessThan(8);
  });
});

/** Turn 17: asked their name, the caller said "Sudan." (Deepgram's "sedan", the vehicle they had just given), and it was kept. */
const DF_NAME: Scenario = {
  name: 'df64611e-name',
  steps: [
    say('I need a tow.', { calls: save({ serviceType: 'tow' }) }),
    say("I'm at 3114 Holloway Street.", { calls: save({ location: '3114 Holloway Street' }) }),
    say("It's a 2027 sedan. It won't start.", { calls: save({ vehicleType: 'sedan', vehicleYear: '2027', vehicleCondition: "won't start" }) }),
    say('Sudan.', { calls: save({ customerName: 'Sudan' }) }),
    say("No, it's Ali.", { calls: save({ customerName: 'Ali' }) }),
    { kind: 'hangup' },
  ],
};

describe('real call df64611e, item 6: names', () => {
  it('doubts a name that is a vehicle word or no name at all', () => {
    const ctx = { ...initialContext(), values: { vehicleType: 'Sedan' } };
    for (const name of ['Sudan', 'Sedan', 'Honda', '2027', 'Yes', 'Truck']) expect(doubtfulName(name, { ...ctx, values: { vehicleType: 'Sedan', vehicleMake: 'Honda' } } as never), name).toBe(true);
    for (const name of ['Ali', 'Sarah', 'Mike Jones', 'Trevor']) expect(doubtfulName(name, ctx as never), name).toBe(false);
  });

  it('checks "Sudan" with the caller once before keeping it, and keeps the name they give instead', async () => {
    const call = await run(DF_NAME);
    const checks = heard(call).filter((line) => /your name, Sudan\?/i.test(line));
    expect(checks).toHaveLength(1);
    expect(call.finalContext.values.customerName).toBe('Ali');
  });
});

describe('real call df64611e, item 7: closing', () => {
  it('never says the first clause of a question before the question is whole', () => {
    const cutter = new SentenceCutter();
    expect(cutter.push('What do you need help with right now, roadside', true)).toEqual([]);
    expect(cutter.push(' assistance like a jump start, or towing? ')).toEqual(['What do you need help with right now, roadside assistance like a jump start, or towing?']);
    // A long first clause that is no question still goes ahead of its sentence, for a sooner first sound.
    expect(new SentenceCutter().push('I can take the details for a tow or roadside help, and then', true)).toEqual(['I can take the details for a tow or roadside help,']);
  });

  it("asks nothing once the read-back's yes is in, and never says half a sentence (turn 21)", async () => {
    for (const seed of [1, 2, 3]) {
      const scenario: Scenario = { name: 'df64611e-closing', steps: [...PLAIN_TOW.steps.slice(0, -1), say("Thanks, you've been really helpful."), say('Yes. You got that right.', { calls: confirm })] };
      const call = await run(scenario, { seed, faults: { ...NO_CASCADE_FAULTS, ownQuestion: 1, longOwnQuestion: 1 } });
      // The model did begin its question here (the fault fired), and none of it was heard.
      expect(journalled(call, 'held').length + journalled(call, 'refused').length).toBeGreaterThan(0);
      const lines = call.receptionist.filter((line) => line.kind !== 'filler');
      for (const line of lines) expect(line.heard, line.heard).not.toMatch(/,$/);
      expect(lines.some((line) => line.heard.includes(CLOSING_QUESTION.slice(0, 30)))).toBe(false);
      expect(call.lead).not.toBeNull();
    }
  });

  it('takes "Yes. You got that right." for the yes, and says goodbye', async () => {
    const scenario: Scenario = { name: 'df64611e-yes', steps: [...PLAIN_TOW.steps.slice(0, -1), say('Yes. You got that right. Thanks a lot.', { calls: confirm })] };
    const call = await run(scenario);
    expect(call.finalContext.detailsConfirmed).toBe(true);
    expect(call.receptionist.at(-1)?.kind).toBe('goodbye');
  });
});

/** Turns 12 and 13: "2027 sedan." saved, then "Do you know the make and model?" anyway. */
const DF_VEHICLE: Scenario = {
  name: 'df64611e-vehicle',
  steps: [
    say('I need a tow.', { calls: save({ serviceType: 'tow' }) }),
    say("I'm at 3114 Holloway Street.", { calls: save({ location: '3114 Holloway Street' }) }),
    say("It's a 2027 sedan.", { calls: save({ vehicleType: 'sedan', vehicleYear: '2027' }) }),
    say("It won't start.", { calls: save({ vehicleCondition: "won't start" }) }),
    say("No, it won't move.", { calls: save({ vehicleMovable: false }) }),
    { kind: 'hangup' },
  ],
};
/** A caller who cannot name it: "a pickup", then "I'm not sure" to the make and model. */
const PICKUP_NOT_SURE: Scenario = {
  name: 'pickup-not-sure',
  steps: [
    say('I need a tow.', { calls: save({ serviceType: 'tow' }) }),
    say("I'm at 3114 Holloway Street.", { calls: save({ location: '3114 Holloway Street' }) }),
    say("It's a pickup.", { calls: save({ vehicleType: 'pickup' }) }),
    say("I'm not sure.", { calls: save({}) }),
    say("It won't start.", { calls: save({ vehicleCondition: "won't start" }) }),
    say("No, it won't move.", { calls: save({ vehicleMovable: false }) }),
    { kind: 'hangup' },
  ],
};

describe('real call df64611e, item 8: the vehicle', () => {
  const makeAsks = (call: CascadeSimulatedCall) => heard(call).filter((line) => /make and model/i.test(line)).length;

  it('moves on from "2027 sedan" without asking the make and model again', async () => {
    for (const seed of [1, 2, 3]) {
      const call = await run(DF_VEHICLE, { seed });
      const after = heard(call).slice(heard(call).findIndex((line) => /make and model/i.test(line)) + 1);
      expect(after.some((line) => /make and model/i.test(line)), after.join(' | ')).toBe(false);
      expect(makeAsks(call)).toBeLessThanOrEqual(1);
    }
  });

  it('never asks for the make and model more than twice in a call', async () => {
    for (const seed of [1, 2, 3]) expect(makeAsks(await run(PICKUP_NOT_SURE, { seed }))).toBeLessThanOrEqual(2);
  });
});
