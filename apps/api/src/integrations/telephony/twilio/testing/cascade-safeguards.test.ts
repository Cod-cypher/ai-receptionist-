/**
 * Safeguards the realtime path had and the cascade lacked, ported (LONG RUN items 10 and 11; the audit table is in
 * docs/cascade-build-log.md). One call each, simulated: SIMULATION ONLY, the providers are stand-ins.
 */

import { describe, expect, it, vi } from 'vitest';

import { GREETING_AGAIN_LINE } from '../../../cascade/cascade-prompt';
import { PHONE_AGAIN_LINES } from '../../../cascade/phone-words';
import { cascadeTranscript, checkCascadeCall, describeCascadeViolation } from './cascade-invariants';
import { runCascadeCall, type CascadeSimulatedCall, type CascadeSimulationOptions } from './cascade-simulated-call';
import { A_2016, confirm, save, say, sayInParts, type Scenario } from './simulated-call';

const LOGS = Boolean(process.env.CASCADE_LOGS);

/**
 * A simulated call runs in virtual time, but costs real processor time: about a second alone, and more than
 * vitest's 5 s when the whole suite runs beside it. A test stopped at 5 s goes on running, and puts the real clock
 * back under the test after it ("Timers are not mocked"), so one slow test failed two. The limit is on the machine,
 * not on the receptionist: nothing a test checks is changed.
 */
vi.setConfig({ testTimeout: 30_000 });

async function run(scenario: Scenario, options: Partial<CascadeSimulationOptions> = {}, invariants = true): Promise<CascadeSimulatedCall> {
  const call = await runCascadeCall(scenario, { seed: 1, logs: LOGS, ...options });
  if (LOGS) console.log(`${scenario.name}\n${cascadeTranscript(call)}`);
  if (invariants) expect(checkCascadeCall(call, scenario).map(describeCascadeViolation)).toEqual([]);
  return call;
}

const heard = (call: CascadeSimulatedCall) => call.receptionist.filter((line) => line.kind !== 'filler').map((line) => line.heard);
const ops = (call: CascadeSimulatedCall, kind: string) => call.ops.filter((op) => op.op.kind === kind);
const journalled = (call: CascadeSimulatedCall, name: string) => call.journal!.entries.filter((entry) => entry.dir === 'out' && entry.source === 'cascade' && entry.name === name);

const TOW_OPENING = say("Hi, I need a tow. My car won't start.", { calls: save({ serviceType: 'tow', vehicleCondition: "won't start" }) });

describe('safeguards ported from the realtime path (LONG RUN item 11)', () => {
  it('gives the safety advice again, in other words, when the caller talked over it', async () => {
    const scenario: Scenario = {
      name: 'safety-talked-over',
      steps: [
        say("I've just been in an accident on the highway and there's smoke coming from the engine.", {
          calls: save({ serviceType: 'tow', vehicleCondition: 'accident, smoke coming from the engine', location: 'the highway' }),
        }),
        say('Hang on, my kid is crying, what?', { when: { at: 'over-reply', intoMs: { min: 300, max: 500 } } }),
        say("Yes, we're all out of the car."),
        { kind: 'hangup' },
      ],
    };
    const call = await run(scenario, { judge: 'rules', callerWaitsOutCutOffs: true });
    expect(ops(call, 'ask_unheard').map((one) => (one.op as { action: string }).action)).toContain('HANDLE_SAFETY');
    const advice = heard(call).filter((line) => /call 911/i.test(line));
    expect(advice.length).toBeGreaterThanOrEqual(1);
    // Said again in full after the one they talked over.
    expect(call.receptionist.filter((line) => /911/.test(line.text)).length).toBeGreaterThanOrEqual(2);
  });

  it('waits a moment more on an address that is not whole, and reads the rest with it as one answer (real call 40098d72)', async () => {
    const scenario: Scenario = {
      name: 'address-thought-over',
      steps: [
        TOW_OPENING,
        sayInParts(['I am in 70', { text: 'Second Street on Broadway Avenue.', pause: 1_050, calls: save({ location: '70 Second Street on Broadway Avenue' }) }]),
        { kind: 'hangup' },
      ],
    };
    const call = await run(scenario);
    const spoken = call.receptionist.map((line) => line.text);
    // Nothing was said between the two parts: the answer was waited for, then read whole.
    // The place itself is said back once it is whole: that is no question.
    expect(spoken.filter((line) => /(?:where|street|business)[^.]*\?/i.test(line)).length).toBeLessThanOrEqual(1);
    expect(String(call.finalContext.values.location ?? '')).toMatch(/Second Street/);
  });

  it('says sorry at most once a call', async () => {
    const scenario: Scenario = {
      name: 'already-told-you-twice',
      steps: [TOW_OPENING, say('I already told you that.'), say('You asked me that before, come on.'), { kind: 'hangup' }],
    };
    const call = await run(scenario);
    const sorries = heard(call).filter((line) => /\bsorry\b/i.test(line));
    expect(sorries.length).toBeLessThanOrEqual(1);
  });

  it('asks for a number that did not come through again at most twice in other words, then puts the question plainly', async () => {
    const scenario: Scenario = {
      name: 'number-never-through',
      steps: [
        TOW_OPENING,
        say("I'm at 3114 Holloway Street.", { calls: save({ location: '3114 Holloway Street' }) }),
        say("It's a Honda Civic.", { calls: save({ vehicleMake: 'Honda', vehicleModel: 'Civic' }) }),
        say('My name is Ali.', { calls: save({ customerName: 'Ali' }) }),
        A_2016,
        say('No, call me on another one.', { calls: save({ callerIdConfirmed: false }) }),
        say('5 5 5 1.'),
        say('5 5 5 1 2.'),
        say('5 5 5 1 2 3.'),
        { kind: 'hangup' },
      ],
    };
    const call = await run(scenario, {}, false);
    const again = heard(call).filter((line) => (PHONE_AGAIN_LINES as readonly string[]).includes(line));
    expect(again.length).toBeLessThanOrEqual(2);
  });

  it('answers "Hello?" said over a reply with the reply they then heard, not a second line', async () => {
    const scenario: Scenario = {
      name: 'hello-over-reply',
      steps: [TOW_OPENING, say('Hello?', { when: { at: 'over-reply', intoMs: { min: 200, max: 400 } } }), { kind: 'hangup' }],
    };
    const call = await run(scenario, { seed: 2 });
    expect(journalled(call, 'overlap').some((entry) => (entry.data as { words: string; answered: boolean }).words === 'Hello?' && !(entry.data as { answered: boolean }).answered)).toBe(true);
  });

  it('meets a few senseless words over the greeting with the end of the greeting, and reads nothing from them', async () => {
    const scenario: Scenario = {
      name: 'sound-over-greeting',
      steps: [say('Hmm the.', { when: { at: 'over-reply', intoMs: { min: 600, max: 900 } } }), TOW_OPENING, { kind: 'hangup' }],
    };
    const call = await run(scenario, {}, false);
    // The greeting they cut is said again from the sentence it was cut in (9 December 2026, item 9), to its question.
    expect(heard(call).some((line) => line.endsWith(GREETING_AGAIN_LINE))).toBe(true);
  });

  it('lets a quiet caller go when the intake cannot count the quiet', async () => {
    const scenario: Scenario = { name: 'silent-intake-down', steps: [TOW_OPENING, { kind: 'silent', ms: 40_000 }, { kind: 'hangup' }] };
    const call = await run(scenario, { maxCallSeconds: 120 }, false);
    expect(call.endedBy).not.toBe('limit');
  });

  it('confirms a yes after the read-back, as before: nothing above changed a plain call', async () => {
    const scenario: Scenario = {
      name: 'plain-with-safeguards',
      steps: [
        TOW_OPENING,
        say("I'm at 3114 Holloway Street.", { calls: save({ location: '3114 Holloway Street' }) }),
        say("It's a Honda Civic.", { calls: save({ vehicleMake: 'Honda', vehicleModel: 'Civic' }) }),
        say('My name is Ali.', { calls: save({ customerName: 'Ali' }) }),
        A_2016,
        say('Yes, it is.', { calls: save({ callerIdConfirmed: true }) }),
        say("Yes, that's right.", { calls: confirm }),
      ],
    };
    const call = await run(scenario);
    expect(call.lead).not.toBeNull();
    expect(journalled(call, 'blip')).toEqual([]);
    expect(journalled(call, 'echo')).toEqual([]);
  });
});
