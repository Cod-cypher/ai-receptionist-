/**
 * The faults left open in the report of 4 December 2026 (round of 5 December): asks used up by complaints and questions
 * back (persona p), a garbled number over the confirmed caller ID (persona o), two sentences the text checks let
 * through, and doubtful hearing saved as fact. SIMULATION ONLY, except the rules, which are tested as they are.
 */

import { describe, expect, it } from 'vitest';

import { MAX_ASKS } from '../../../../conversation/next-action';
import { endOfCallerId, wholeNumber } from '../../../cascade/phone-words';
import { talkedOfSomethingElse } from '../../../cascade/understanding';
import { cascadeTranscript, checkCascadeCall, describeCascadeViolation } from './cascade-invariants';
import { runCascadeCall, understood, type CascadeSimulatedCall, type CascadeSimulationOptions } from './cascade-simulated-call';
import { confirm, save, say, type Scenario } from './simulated-call';

const LOGS = Boolean(process.env.CASCADE_LOGS);

async function run(scenario: Scenario, options: Partial<CascadeSimulationOptions> = {}): Promise<CascadeSimulatedCall> {
  const call = await runCascadeCall(scenario, { seed: 1, logs: LOGS, judge: 'rules', ...options });
  if (LOGS) console.log(`${scenario.name}\n${cascadeTranscript(call)}`);
  expect(checkCascadeCall(call, scenario).map(describeCascadeViolation)).toEqual([]);
  return call;
}

const heard = (call: CascadeSimulatedCall) => call.receptionist.filter((line) => line.kind !== 'filler').map((line) => line.heard);
const asksWhere = (line: string) => /where (?:are you|is the (?:car|vehicle))|street name|location|address|business you can see/i.test(line);

describe('a line that only complains or asks back is no answer, and the question after it no ask (A1)', () => {
  it('knows such a line by the understanding, or by its words when there is none', () => {
    expect(talkedOfSomethingElse({ answer: 'none', also: 'complaint', by: 'model' }, 'Goddamn, straight to the business.')).toBe(true);
    expect(talkedOfSomethingElse({ answer: 'detail', also: 'complaint', by: 'model' }, 'Ugh, fine, 173rd Street.')).toBe(false);
    expect(talkedOfSomethingElse({ answer: 'none', also: 'none', by: 'model' }, 'Ah')).toBe(false);
    expect(talkedOfSomethingElse(undefined, 'Why are you asking me so directly where I am?')).toBe(true);
    expect(talkedOfSomethingElse(undefined, 'Yes, why?')).toBe(false);
  });

  it('persona p: two complaints to the location question, then the place: the place is saved and the lead made', async () => {
    const call = await run({
      name: 'p-complains',
      steps: [
        say('My Toyota Corolla broke down and I need a tow.', { calls: save({ serviceType: 'tow', vehicleMake: 'Toyota', vehicleModel: 'Corolla' }) }),
        say('Goddamn, straight to the business.', { calls: understood('none', 'complaint') }),
        say('Why are you asking me so directly where I am?', { calls: understood('none', 'question') }),
        say("Don't need to be so rushy rushy. 173rd Street and Michael Avenue.", { calls: save({ location: '173rd Street and Michael Avenue' }) }),
        say("It's not moving.", { calls: save({ vehicleMovable: false, vehicleCondition: 'not moving' }) }),
        say('Trevor Johnson.', { calls: save({ customerName: 'Trevor Johnson' }) }),
        say("I don't know.", { calls: [] }),
        say('Yes.', { calls: save({ callerIdConfirmed: true }) }),
        say('Yes.', { calls: confirm }),
      ],
    });
    const where = heard(call).filter(asksWhere);
    // Asked three times, two of them after a line that answered nothing: never more than MAX_ASKS times in earnest.
    expect(where.length).toBeGreaterThanOrEqual(3);
    expect(call.finalContext.values.location).toMatch(/173rd/);
    expect(call.finalContext.talkedOver?.ASK_LOCATION).toBe(2);
    expect(call.finalContext.asked?.ASK_LOCATION?.count).toBeLessThanOrEqual(MAX_ASKS);
    expect(call.lead).not.toBeNull();
  });

  it('a caller who only ever complains is still asked no more than twice in earnest, and the call goes on', async () => {
    const call = await run({
      name: 'p-never-says',
      steps: [
        say('My Toyota Corolla broke down and I need a tow.', { calls: save({ serviceType: 'tow', vehicleMake: 'Toyota', vehicleModel: 'Corolla' }) }),
        say('Goddamn, straight to the business.', { calls: understood('none', 'complaint') }),
        say('Why are you asking me so directly where I am?', { calls: understood('none', 'question') }),
        say('This is ridiculous.', { calls: understood('none', 'complaint') }),
        say('Ugh, whatever.', { calls: understood('none', 'complaint') }),
        say("It's not moving.", { calls: save({ vehicleMovable: false }) }),
        say('Trevor Johnson.', { calls: save({ customerName: 'Trevor Johnson' }) }),
        say('Yes.', { calls: save({ callerIdConfirmed: true }) }),
      ],
    });
    // Two uncounted puts at most, two counted asks: four at the very most, and then the next topic.
    expect(heard(call).filter(asksWhere).length).toBeLessThanOrEqual(MAX_ASKS + 2);
    expect(call.finalContext.values.customerName).toBe('Trevor Johnson');
  });
});

describe('a number is kept only when it is whole (A2)', () => {
  it('knows a whole number from part of one', () => {
    for (const n of ['8174098408', '18174098408', '+18174098408', '+447700900123', '032893111114', '011447700900123']) expect(wholeNumber(n), n).toBe(true);
    for (const n of ['84098408', '4098408', '+184098408', '1234567890', '0328']) expect(wholeNumber(n), n).toBe(false);
    expect(endOfCallerId('84098408', '+18174098408')).toBe(true);
    expect(endOfCallerId('4098409', '+18174098408')).toBe(false);
    expect(endOfCallerId('098408', '+18174098408')).toBe(false);
  });

  const BEFORE_NUMBER: Scenario['steps'] = [
    say('I need a tow, my Honda Civic is not starting.', { calls: save({ serviceType: 'tow', vehicleMake: 'Honda', vehicleModel: 'Civic', vehicleCondition: 'not starting' }) }),
    say("I'm at 5532 Big River Drive.", { calls: save({ location: '5532 Big River Drive' }) }),
    say("It doesn't move.", { calls: save({ vehicleMovable: false }) }),
    say('Jacob.', { calls: save({ customerName: 'Jacob' }) }),
    say("I don't know.", { calls: [] }),
  ];

  it('persona o: the caller ID said back with part of it lost is a yes to it, never saved as a new number', async () => {
    const call = await run({
      name: 'o-garbled-number',
      steps: [
        ...BEFORE_NUMBER,
        // The read saves the garbled digits too, as the model did on rehearsal o2.
        say('The number I’m calling from is 8 Weaven Scene 4098408. That number is fine.', { calls: save({ customerPhone: '84098408' }) }),
        say('Yes.', { calls: confirm }),
      ],
    });
    expect(String(call.finalContext.values.customerPhone)).toBe('+18174098408');
    expect(call.finalContext.phoneConfirmed).toBe(true);
    expect(call.lead).not.toBeNull();
  });

  it('a confirmed caller ID stands against part of another number, which is asked for again', async () => {
    const call = await run({
      name: 'partial-other-number',
      steps: [
        ...BEFORE_NUMBER,
        say('Yes.', { calls: save({ callerIdConfirmed: true }) }),
        say('Actually call me on 5 5 5 1 2 3 4.', { calls: save({ customerPhone: '5551234' }) }),
        say('Yes.', { calls: confirm }),
      ],
    });
    expect(String(call.finalContext.values.customerPhone)).toBe('+18174098408');
  });
});
