/**
 * Faults the rehearsal with a talking caller found (LONG RUN Part 6, item 24), each made into a test from the run's
 * own turns: the caller's words as Deepgram settled them, and what the models did with them. SIMULATION ONLY, except
 * the rules, which are tested as they are.
 */

import { describe, expect, it, vi } from 'vitest';

import { asVehicleYear } from '../../../../conversation/intake';
import { classifyLocation } from '../../../../conversation/location';
import { readVehicle, writtenModel } from '../../../../conversation/vehicle-names';
import { asksForCallback, asksToEnd, saidOnce } from '../../../cascade/caller-intent';
import { SentenceCutter } from '../../../cascade/sentences';
import { TOOL } from '../../../realtime/realtime-tools';
import { READ_BACK_QUESTION } from '../../../realtime/spoken-lines';
import { cascadeTranscript, checkCascadeCall, describeCascadeViolation } from './cascade-invariants';
import { runCascadeCall, type CascadeSimulatedCall, type CascadeSimulationOptions } from './cascade-simulated-call';
import { confirm, save, say, sayInParts, type Scenario } from './simulated-call';

const LOGS = Boolean(process.env.CASCADE_LOGS);

/**
 * A simulated call runs in virtual time, but costs real processor time: about a second alone, and more than
 * vitest's 5 s when the whole suite runs beside it. A test stopped at 5 s goes on running, and puts the real clock
 * back under the test after it ("Timers are not mocked"), so one slow test failed two. The limit is on the machine,
 * not on the receptionist: nothing a test checks is changed.
 */
vi.setConfig({ testTimeout: 30_000 });

async function run(scenario: Scenario, options: Partial<CascadeSimulationOptions> = {}): Promise<CascadeSimulatedCall> {
  const call = await runCascadeCall(scenario, { seed: 1, logs: LOGS, judge: 'rules', ...options });
  if (LOGS) console.log(`${scenario.name}\n${cascadeTranscript(call)}`);
  expect(checkCascadeCall(call, scenario).map(describeCascadeViolation)).toEqual([]);
  return call;
}

const heard = (call: CascadeSimulatedCall) => call.receptionist.filter((line) => line.kind !== 'filler').map((line) => line.heard);
const journalled = (call: CascadeSimulatedCall, name: string) => call.journal!.entries.filter((entry) => entry.source === 'cascade' && entry.name === name).map((entry) => entry.data as Record<string, unknown>);

const F2_FIRST_LINE = "My rental Kia Sorento has a flat tire and the spare is flat too. It's at 300 Reunion Boulevard in Dallas in the hotel car park. And I need a tow.";

describe('rehearsal f2: a call is ended only when the caller asks for it', () => {
  it('reads ending and callback requests from the words, never from a line of details', () => {
    expect(asksToEnd(F2_FIRST_LINE)).toBe(false);
    expect(asksForCallback(F2_FIRST_LINE)).toBe(false);
    for (const line of ['Okay, bye.', 'Never mind, forget it.', "I've got to go.", "I don't need the tow anymore.", "That's all I needed.", 'Cancel it.']) expect(asksToEnd(line), line).toBe(true);
    for (const line of ['Can I speak to a real person?', 'Just have someone call me back.', 'Put me through to a manager.']) expect(asksForCallback(line), line).toBe(true);
    for (const line of ["It's on Main Street.", 'Yes.', "I'm at the hotel.", 'Who will call me?']) {
      expect(asksToEnd(line), line).toBe(false);
      expect(asksForCallback(line), line).toBe(false);
    }
  });

  it('sets aside the model\'s end_call on the first sentence, and the call goes on to a lead', async () => {
    const scenario: Scenario = {
      name: 'rehearsal-f2',
      steps: [
        say(F2_FIRST_LINE, { calls: [...save({ serviceType: 'tow', location: '300 Reunion Boulevard in Dallas in the hotel car park', vehicleMake: 'Kia', vehicleModel: 'Sorento', vehicleCondition: 'flat tire' }), { tool: TOOL.END, args: { reason: 'job details collected' } }] }),
        say('Oliver Hart.', { calls: save({ customerName: 'Oliver Hart' }) }),
        say('Yes.', { calls: save({ callerIdConfirmed: true }) }),
        say('Yes.', { calls: confirm }),
      ],
    };
    const call = await run(scenario);
    expect(journalled(call, 'tool set aside').map((one) => one.name)).toContain(TOOL.END);
    expect(heard(call).some((line) => /Goodbye\.$/.test(line) && /call you back shortly/.test(line))).toBe(false);
    expect(call.lead).not.toBeNull();
  });
});

describe('rehearsals d1, e1, h1: "Yes, eight one seven…" is a yes to the number they are calling from', () => {
  it('confirms the caller ID said out, and asks nothing more about the number', async () => {
    const scenario: Scenario = {
      name: 'rehearsal-d1-number',
      steps: [
        say("I need a tow, my car won't start.", { calls: save({ serviceType: 'tow', vehicleCondition: "won't start" }) }),
        say("I'm at 1450 Oak Lawn Avenue in Dallas.", { calls: save({ location: '1450 Oak Lawn Avenue in Dallas' }) }),
        say("It's a 2020 Nissan Altima.", { calls: save({ vehicleMake: 'Nissan', vehicleModel: 'Altima', vehicleYear: '2020' }) }),
        say('Priya Nair.', { calls: save({ customerName: 'Priya Nair' }) }),
        say('Yes. (817) 409-8408.', { liveTranscript: 'Yes. (817) 409-8408.' }),
        say('Yes.', { calls: confirm }),
      ],
    };
    const call = await run(scenario);
    expect(journalled(call, 'number is the caller ID').length).toBe(1);
    expect(heard(call).filter((line) => /this number, or a different one|best number/.test(line)).length).toBe(1);
    expect(call.lead).not.toBeNull();
  });
});

describe('rehearsal e1: the read-back is not said for ever', () => {
  it('after three read-backs said no to, the call ends with the details to be confirmed on the call back', async () => {
    const no = (text: string) => say(text, { calls: save({ location: '1450 Oak Lawn Avenue in Dallas, in front of the dry cleaner' }) });
    const scenario: Scenario = {
      name: 'rehearsal-e1',
      steps: [
        say("I need a tow, my car won't start.", { calls: save({ serviceType: 'tow', vehicleCondition: "won't start" }) }),
        say("It's at 1450 Oak Lawn Avenue in Dallas, in front of the dry cleaner.", { calls: save({ location: '1450 Oak Lawn Avenue in Dallas, in front of the dry cleaner' }) }),
        say("It's a 2020 Nissan Altima.", { calls: save({ vehicleMake: 'Nissan', vehicleModel: 'Altima', vehicleYear: '2020' }) }),
        say('Priya Nair.', { calls: save({ customerName: 'Priya Nair' }) }),
        say('Yes.', { calls: save({ callerIdConfirmed: true }) }),
        no("No, it's 1450 Oak Lawn Avenue in Dallas, in front of the dry cleaner."),
        no("No, it's 1450 Oak Lawn Avenue in Dallas, in front of the dry cleaner."),
        no("No, it's 1450 Oak Lawn Avenue in Dallas, in front of the dry cleaner."),
        no("No, it's 1450 Oak Lawn Avenue in Dallas, in front of the dry cleaner."),
        no("No, it's 1450 Oak Lawn Avenue in Dallas, in front of the dry cleaner."),
      ],
    };
    const call = await run(scenario);
    const readBacks = heard(call).filter((line) => /Did I get all that right\?$/.test(line) && line !== 'Did I get all that right?');
    expect(readBacks.length).toBeLessThanOrEqual(3);
    expect(journalled(call, 'read-back given up').length).toBe(1);
    expect(heard(call).at(-1)).toMatch(/call you to confirm them\. Goodbye\.$/);
  });
});

describe('rehearsal g1: "near some gas station" names no place', () => {
  it('is partial on the cascade path, and as before on the older paths', () => {
    expect(classifyLocation('on the highway near some gas station', { strict: true }).status).toBe('partial');
    expect(classifyLocation("I'm on the highway, near a truck stop.", { strict: true }).status).toBe('partial');
    // "The" one by a named road still names it.
    expect(classifyLocation('on I-30 near the gas station', { strict: true }).status).toBe('complete');
    // Which Shell? (real call bcdd5768: a Walmart with no street and no town.)
    expect(classifyLocation('by the Shell gas station', { strict: true }).status).toBe('partial');
    expect(classifyLocation('by the Shell gas station on Elm Street', { strict: true }).status).toBe('complete');
    expect(classifyLocation('Interstate 30 eastbound at exit 44, by the Exxon station in Arlington', { strict: true }).status).toBe('complete');
    expect(classifyLocation('on the highway near some gas station').status).toBe('complete');
  });
});

describe('rehearsals f1, c1: the caller went on before the turn was answered', () => {
  it('says no line for the half, and the whole is answered once', async () => {
    // Rehearsal f1: "I need a tow for my rental Kia Sorento at 300 Reunion Boulevard in Dallas." then, 0.3 s after the
    // turn ended, "In the hotel car park." The half got "Where are you right now?", the whole "What's wrong with it?".
    const scenario: Scenario = {
      name: 'rehearsal-f1',
      steps: [
        sayInParts([
          { text: 'I need a tow for my rental Kia Sorento at 300 Reunion Boulevard in Dallas.', calls: save({ serviceType: 'tow', location: '300 Reunion Boulevard in Dallas', vehicleMake: 'Kia', vehicleModel: 'Sorento' }) },
          { text: 'In the hotel car park.', pause: 900, calls: save({ serviceType: 'tow', location: '300 Reunion Boulevard in Dallas, in the hotel car park', vehicleMake: 'Kia', vehicleModel: 'Sorento' }) },
        ]),
        { kind: 'hangup' },
      ],
    };
    for (const seed of [1, 2, 3]) {
      const call = await run(scenario, { seed });
      expect(heard(call).filter((line) => /Where are you/.test(line)), `seed ${seed}`).toEqual([]);
    }
  });
});

describe('rehearsal k: a model said as it sounds', () => {
  it('"c x five" is the CX-5 on the cascade path; the older paths read as before', () => {
    expect(writtenModel('c x five')).toBe('cx 5');
    expect(readVehicle('Mazda', 'c x five', { spoken: true })).toMatchObject({ make: 'Mazda', model: 'CX-5' });
    expect(readVehicle('Ford', 'f one fifty', { spoken: true })).toMatchObject({ make: 'Ford', model: 'F-150' });
    expect(readVehicle('Audi', 'a four', { spoken: true })).toMatchObject({ make: 'Audi', model: 'A4' });
    expect(readVehicle('Honda', 'Civic', { spoken: true })).toMatchObject({ make: 'Honda', model: 'Civic' });
    expect(readVehicle('Mazda', 'c x five')).not.toHaveProperty('model');
  });
});

describe('rehearsal d1: the answer to a question is a whole sentence', () => {
  it('is cut at a sentence end, never at a comma, when it is the only sentence said', () => {
    const cutter = new SentenceCutter();
    const text = 'The tow cost will depend on the truck and the distance, and the team will give you a price. More.';
    expect(cutter.push(text, false)[0]).toBe('The tow cost will depend on the truck and the distance, and the team will give you a price.');
  });
});

describe('rehearsal g2: a year heard as two figures with no year said', () => {
  it('"20 team" is no year; "\'16" still is', () => {
    expect(asVehicleYear('20')).toBe('2020');
    const scenario: Scenario = {
      name: 'rehearsal-g2',
      steps: [
        say('I need a tow.', { calls: save({ serviceType: 'tow' }) }),
        say("It's a 20 team Jeep Cherokee.", { calls: save({ vehicleMake: 'Jeep', vehicleModel: 'Cherokee', vehicleYear: '20' }) }),
        { kind: 'hangup' },
      ],
    };
    return run(scenario).then((call) => {
      expect(call.finalContext.vehicleYear).toBeUndefined();
      expect(call.finalContext.values.vehicleMake).toBe('Jeep');
    });
  });
});

describe('rehearsals b1, k1, k2: the wait for the caller starts when the line ends', () => {
  it('never says "Still there?" a moment after a long line, to a caller who answers 3 s after it', async () => {
    // Rehearsal b1: the timer was set in the gap before the safety line, ran on under its six seconds, and "Still
    // there?" came 0.7 s after it ended.
    const scenario: Scenario = {
      name: 'rehearsal-b1',
      steps: [
        say('I need a tow, my name is Mike Brennan, my Honda Civic broke down on I-95 northbound at exit 12.', {
          calls: save({ serviceType: 'tow', customerName: 'Mike Brennan', vehicleMake: 'Honda', vehicleModel: 'Civic', location: 'I-95 northbound at exit 12' }),
        }),
        say('Yes.', { when: { at: 'after-reply', pauseMs: { min: 3_000, max: 3_000 } } }),
        { kind: 'hangup' },
      ],
    };
    for (const seed of [1, 2, 3]) {
      const call = await run(scenario, { seed });
      expect(heard(call), `seed ${seed}`).not.toContain('Still there?');
    }
  });
});

describe('rehearsal h2: words that end on a comma are waited on', () => {
  it('"It\'s it\'s 207 7th Street," then, some 1.8 s after the turn ended, the rest: one answer, the house number kept', async () => {
    const scenario: Scenario = {
      name: 'rehearsal-h2',
      steps: [
        say("My car's dead and I need a tow.", { calls: save({ serviceType: 'tow', vehicleCondition: 'dead' }) }),
        sayInParts([
          { text: "It's it's 207 7th Street,", calls: save({ location: '207 7th Street' }) },
          { text: 'on Michael Avenue in Saint Johns.', pause: 3_300, calls: save({ location: '207 7th Street on Michael Avenue in Saint Johns' }) },
        ]),
        { kind: 'hangup' },
      ],
    };
    for (const seed of [1, 2, 3]) {
      const call = await run(scenario, { seed });
      expect(journalled(call, 'fragment').map((one) => one.why), `seed ${seed}`).toContain('stopped on a comma, then went on');
      expect(String(call.finalContext.values.location)).toMatch(/207 7th Street,? on Michael Avenue/);
      expect(heard(call).filter((line) => /Where on 7th Street/.test(line))).toEqual([]);
    }
  });
});

describe('rehearsal f1: the kind of vehicle is a kind', () => {
  it('"rental Kia Sorento" sent as the kind saves no kind, and the read-back names the vehicle once', async () => {
    const scenario: Scenario = {
      name: 'rehearsal-f1-kind',
      steps: [
        say('I need a tow for my rental Kia Sorento at 300 Reunion Boulevard in Dallas.', {
          calls: save({ serviceType: 'tow', location: '300 Reunion Boulevard in Dallas', vehicleMake: 'Kia', vehicleModel: 'Sorento', vehicleType: 'rental Kia Sorento' }),
        }),
        { kind: 'hangup' },
      ],
    };
    const call = await run(scenario);
    expect(call.finalContext.values.vehicleType).toBeUndefined();
    expect(call.finalContext.values.vehicleModel).toBe('Sorento');
  });
});

describe('rehearsal j2: a late read never makes the clerk ask again what was just answered', () => {
  it('waits longer for a late read, so the next question is about something not yet said', async () => {
    const scenario: Scenario = {
      name: 'rehearsal-j2',
      steps: [
        say('I need a tow. My 2015 Ford Focus broke down at 2250 Elm Street in Fort Worth.', { calls: save({ serviceType: 'tow', location: '2250 Elm Street in Fort Worth', vehicleYear: '2015', vehicleMake: 'Ford', vehicleModel: 'Focus' }) }),
        say("It's dead.", { calls: save({ vehicleMovable: false }) }),
        say('Dana Price.', { calls: save({ customerName: 'Dana Price' }) }),
        say('Yes.', { calls: save({ callerIdConfirmed: true }) }),
        say('Yes.', { calls: confirm }),
      ],
    };
    // The reads take 3 s or more, past the clerk's first 2.5 s wait, as rehearsal j2's did.
    const call = await run(scenario, { cascadeTimings: { textFirstMs: { min: 3_100, max: 3_400 } } });
    const movable = heard(call).filter((line) => /\b(?:drive|driv(?:e|ing)|move|start)\b/i.test(line) && /\?/.test(line));
    expect(movable.length, movable.join(' | ')).toBeLessThanOrEqual(1);
    // Without the longer wait the clerk planned from the rules alone and asked "Where are you right now?" after the address.
    expect(heard(call).filter((line) => /where are you/i.test(line))).toEqual([]);
    expect(call.finalContext.values.vehicleMovable).toBe(false);
  });
});

describe('rehearsal f2, round 2: a line that ends on a comma and goes no further is a whole line', () => {
  it('"Oliver Hart," with nothing after it is a name, not met with "Go ahead."', async () => {
    const scenario: Scenario = {
      name: 'rehearsal-f2-comma',
      steps: [
        say('I need a tow for my Kia Sorento at 300 Reunion Boulevard in Dallas.', { calls: save({ serviceType: 'tow', location: '300 Reunion Boulevard in Dallas', vehicleMake: 'Kia', vehicleModel: 'Sorento' }) }),
        say("It won't move.", { calls: save({ vehicleMovable: false }) }),
        say('Oliver Hart,', { calls: save({ customerName: 'Oliver Hart' }) }),
        { kind: 'hangup' },
      ],
    };
    const call = await run(scenario);
    expect(heard(call).filter((line) => /^Go ahead/.test(line))).toEqual([]);
    expect(call.finalContext.values.customerName).toBe('Oliver Hart');
  });
});

describe('rehearsal j2, round 3: one thing said over is read as said once', () => {
  it('keeps a line of one sentence repeated as that sentence, and any other line as it is', () => {
    expect(saidOnce('Something else. Something else.')).toBe('Something else.');
    expect(saidOnce('No, no.')).toBe('No.');
    expect(saidOnce('Yes? Yes?')).toBe('Yes?');
    for (const line of ["It's it's 207 7th Street.", 'No. Not a tow.', 'Something else.', 'Oak Lawn, Oak Lawn Avenue.']) expect(saidOnce(line)).toBe(line);
  });

  it('"Something else. Something else." gets the follow-up asking what they need, not the service question again', async () => {
    const scenario: Scenario = {
      name: 'rehearsal-j2-twice',
      steps: [
        say('Something else. Something else.'),
        say('My battery is dead and I need a jump start.', { calls: save({ serviceType: 'jump start' }) }),
        { kind: 'hangup' },
      ],
    };
    const call = await run(scenario);
    expect(journalled(call, 'said once').map((one) => one.as)).toEqual(['Something else.']);
    expect(heard(call).filter((line) => /tow you need, or something else/i.test(line))).toEqual([]);
    expect(heard(call).some((line) => /What do you need help with|What kind of help do you need/.test(line))).toBe(true);
    expect(call.finalContext.values.serviceType).toBe('jump start');
  });
});

describe('rehearsal f1, last run: a destination that is where the vehicle already is', () => {
  for (const order of ['destination first', 'together'] as const) {
    it(`is not kept, and the read-back does not say the place twice (${order})`, async () => {
      const first = order === 'destination first'
        ? save({ serviceType: 'tow', destination: '300 Reunion Boulevard in Dallas, in the hotel car park', vehicleMake: 'Kia', vehicleModel: 'Sorento', vehicleCondition: 'flat tire' })
        : save({ serviceType: 'tow', location: '300 Reunion Boulevard in Dallas, in the hotel car park', destination: '300 Reunion Boulevard', vehicleMake: 'Kia', vehicleModel: 'Sorento', vehicleCondition: 'flat tire' });
      const scenario: Scenario = {
        name: `rehearsal-f1-destination-${order}`,
        steps: [
          say('My rental Kia Sorento has a flat tire, and the spare is flat too. I need a tow to 300 Reunion Boulevard in Dallas, in the hotel car park.', { calls: first }),
          ...(order === 'destination first' ? [say("I'm in the hotel car park, 300 Reunion Boulevard.", { calls: save({ location: 'the hotel car park, 300 Reunion Boulevard' }) })] : []),
          say('Oliver Hart.', { calls: save({ customerName: 'Oliver Hart' }) }),
          say("It won't move.", { calls: save({ vehicleMovable: false }) }),
          say('Yes.', { calls: save({ callerIdConfirmed: true }) }),
          say('Yes.', { calls: confirm }),
        ],
      };
      const call = await run(scenario);
      expect(call.finalContext.values.destination).toBeUndefined();
      // Said back once as it was given; never in the read-back.
      expect(heard(call).filter((line) => /going to/i.test(line) && line.includes(READ_BACK_QUESTION))).toEqual([]);
      expect(heard(call).filter((line) => /going to/i.test(line)).length).toBeLessThanOrEqual(1);
      expect(String(call.finalContext.values.location)).toMatch(/300 Reunion Boulevard/);
    });
  }
});

describe('rehearsal f2, last run: a destination the model guessed at, with no place given yet', () => {
  it('"I need a tow to 300 Reunion Boulevard..." is where the vehicle is, and the call makes a lead', async () => {
    const scenario: Scenario = {
      name: 'rehearsal-f2-guessed-destination',
      steps: [
        say('My rental Kia Sorento has a flat tire and the spare is flat too. I need a tow to 300 Reunion Boulevard in Dallas in the hotel car park.', {
          calls: save({ serviceType: 'tow', destination: '300 Reunion Boulevard in Dallas in the hotel car park', vehicleMake: 'Kia', vehicleModel: 'Sorento', vehicleCondition: 'flat tire', inferredFields: ['serviceType', 'destination'] }),
        }),
        say('Oliver Hart.', { calls: save({ customerName: 'Oliver Hart' }) }),
        say("It won't move.", { calls: save({ vehicleMovable: false }) }),
        say('Yes.', { calls: save({ callerIdConfirmed: true }) }),
        say('Yes.', { calls: confirm }),
      ],
    };
    const call = await run(scenario);
    expect(String(call.finalContext.values.location)).toMatch(/300 Reunion Boulevard/);
    expect(call.finalContext.values.destination).toBeUndefined();
    expect(heard(call).filter((line) => /where are you|street name or a business/i.test(line))).toEqual([]);
    expect(call.lead).not.toBeNull();
  });
});
