/**
 * Real call 1486ee4b (1 January 2027), its own lines: "how long until the truck gets here?" asked on five lines and
 * never answered (the read-back, the slow-down and the goodbye said nothing to it); "$95" heard from the local voice
 * as "a dollar 95"; "I-75" written "975. 97." by an unsure Deepgram and saved over the place already there; "195",
 * the price said back, held as part of a phone number.
 * SIMULATION ONLY.
 */

import { describe, expect, it } from 'vitest';

import { ETA_ANSWER, ETA_ANSWER_AGAIN, owedAnswers } from '../../../../conversation/ready-answers';
import { stopsOnDigits } from '../../../cascade/phone-words';
import { voiced, voicedMoney } from '../../../cascade/say-back';
import { cascadeTranscript } from './cascade-invariants';
import { runCascadeCall, understood, type CascadeSimulatedCall } from './cascade-simulated-call';
import { save, say, sayInParts, type CallerStep } from './simulated-call';

async function run(steps: CallerStep[]): Promise<CascadeSimulatedCall> {
  const call = await runCascadeCall({ name: '1486ee4b', steps: [...steps, { kind: 'silent', ms: 1_500 }, { kind: 'hangup' }] }, { seed: 1, judge: 'rules' });
  if (process.env.CASCADE_LOGS) console.log(cascadeTranscript(call));
  return call;
}
const lines = (call: CascadeSimulatedCall) => call.receptionist.filter((line) => line.kind !== 'filler').map((line) => line.text);

const PLACE = 'I 75 going north, just passed Exit 12';
const START: CallerStep[] = [
  say("Hi. Yeah. My car just died on me. I'm on the side of the highway kind of near an exit, and I need a tow.", {
    calls: [...save({ serviceType: 'tow', vehicleType: 'car', vehicleCondition: 'car just died on me', location: 'side of the highway kind of near an exit' }), ...understood('detail')],
  }),
  say("Yeah. I'm on the shoulder. Hazards are on. Nobody's hurt.", { calls: understood('yes') }),
  say("It's I 75 going north I just passed Exit 12, I think.", { calls: [...save({ location: PLACE }), ...understood('detail')] }),
  say("It's a Honda Civic. 2016 silver.", { calls: [...save({ vehicleMake: 'Honda', vehicleModel: 'Civic', vehicleYear: '2016' }), ...understood('detail')] }),
  say("I coasted onto the shoulder. So I think it steers. It just won't start now.", { calls: [...save({ vehicleMovable: true, vehicleCondition: "won't start" }), ...understood('detail')] }),
  say("It's Jordan. Jordan Miller.", { calls: [...save({ customerName: 'Jordan Miller' }), ...understood('detail')] }),
  say("I'm not sure where to take it.", { calls: understood('dont_know') }),
];
/** A line Deepgram was unsure of, and the place the read takes from it. */
const unsure = (text: string, location: string): CallerStep => sayInParts([{ text, liveConfidence: 0.57, calls: [...save({ location }), ...understood('detail')] }]);
const NUMBER = say("Oh, you need the number. It's 404 555-0137. And how long until the truck gets here?", {
  calls: [...save({ customerPhone: '404-555-0137' }), ...understood('detail', 'question')],
});

describe('the words alone', () => {
  it('a question about the truck, among other things, is owed its answer', () => {
    for (const line of [
      "Oh, you need the number. It's 404 555-0137. And how long until the truck gets here?",
      'What is this? Sorry. What? You cut out there. I asked how long until the truck gets to me.',
      '975. 97. Northbound. Just past Exit 12. Everything else is right. So how long till they get here?',
      'Not quite. I 7575 Not 975. The numbers right, though. Can you please just tell me how long the truck will take?',
      'Yes. How long?',
    ])
      expect(owedAnswers(line), line).toEqual(['eta']);
    for (const line of ["I don't know how long I've been here.", 'It died when I was on the highway.', 'What time do you close?', 'Yes, that is right.']) expect(owedAnswers(line), line).toEqual([]);
    expect(owedAnswers('Okay. And how much is this gonna cost me roughly?')).toEqual(['price']);
  });

  it('money goes to the voice in words', () => {
    expect(voicedMoney('Local tows start at $95 for the first 5 miles, then $4 a mile.')).toBe('Local tows start at 95 dollars for the first 5 miles, then 4 dollars a mile.');
    expect(voicedMoney("Yes, it's $95.")).toBe("Yes, it's 95 dollars.");
    expect(voicedMoney('That is $1 a mile, $12.50 an hour, $0.50 a minute and $1,250 in all.')).toBe('That is 1 dollar a mile, 12 dollars and 50 cents an hour, 50 cents a minute and 1,250 dollars in all.');
    expect(voiced("It's $65. We'll call you back on 8 4 5, 5 5 5, 0 1 2 4.")).toBe("It's 65 dollars. We'll call you back on 8 4 5. 5 5 5. 0 1 2 4.");
    expect(voicedMoney('No money in this line, exit 12.')).toBe('No money in this line, exit 12.');
  });

  it('a price said back is not the start of a phone number', () => {
    expect(stopsOnDigits("Okay. 195. Got it. That's steep, but fine. And, yeah, you can call me on this number. So how long till someone gets it?")).toBe(false);
    expect(stopsOnDigits('Okay, $95, got it.')).toBe(false);
    expect(stopsOnDigits('It was 95 dollars.')).toBe(false);
    expect(stopsOnDigits('Is it 555?')).toBe(false);
    for (const part of ["It's 404", 'Sure. 404 555.', "It's 0328. Um.", 'My number is 214 55 01']) expect(stopsOnDigits(part), part).toBe(true);
  });
});

describe('on the call', () => {
  it('the truck question, said with the number, is answered before the read-back', async () => {
    const call = await run([...START, NUMBER]);
    const said = lines(call);
    const readBack = said.find((line) => /Did I get all that right\?/.test(line));
    expect(readBack).toBeDefined();
    expect(said.join('\n')).toContain(ETA_ANSWER);
    expect(said.join('\n').indexOf(ETA_ANSWER)).toBeLessThan(said.join('\n').indexOf('Did I get all that right?'));
    expect(call.finalContext.values.customerPhone).toBe('+14045550137');
  });

  it('asked again, it is answered again, in other words, and never left at the goodbye', async () => {
    const again = () => say('Can you please just tell me how long the truck will take?', { calls: understood('none', 'question') });
    const call = await run([...START, NUMBER, again(), again(), again(), again()]);
    const all = lines(call).join('\n');
    expect(all.split(ETA_ANSWER).length - 1).toBe(1);
    expect(all).toContain(ETA_ANSWER_AGAIN);
    // Every line of theirs that asked was told: no reply to one of them without the answer in it.
    const asked = call.receptionist.filter((line) => line.kind !== 'filler' && line.turn >= START.length + 1);
    const byTurn = new Map<number, string>();
    for (const line of asked) byTurn.set(line.turn, `${byTurn.get(line.turn) ?? ''} ${line.text}`);
    for (const [turn, text] of byTurn) expect(text, `turn ${turn}`).toMatch(/arrival time|ETA/);
  });

  it('an unsure hearing of another place does not replace the place heard clearly', async () => {
    const call = await run([
      ...START,
      NUMBER,
      unsure('975. 97. Northbound. Just past Exit 12. Everything else is right.', '975. 97. Northbound. Just past Exit 12.'),
      say('Yes.', { calls: understood('yes') }),
    ]);
    expect(String(call.finalContext.values.location)).toMatch(/^I 75 going north/);
    expect(String(call.finalContext.values.location)).not.toMatch(/97\./);
    expect(call.finalContext.fieldSources?.location).not.toBe('unsure');
    expect(lines(call).join('\n')).not.toMatch(/975/);
  });

  it('said a second time in other words, the new place is saved, as not clearly heard', async () => {
    const call = await run([
      ...START,
      NUMBER,
      unsure('975. 97. Northbound. Just past Exit 12.', '975. 97. Northbound. Just past Exit 12.'),
      unsure("No. It's Route 97 northbound, past Exit 12.", 'Route 97 northbound, past Exit 12'),
    ]);
    expect(call.finalContext.values.location).toBe('Route 97 northbound, past Exit 12');
    expect(call.finalContext.fieldSources?.location).toBe('unsure');
  });

  it('a clear correction of the place is still saved at once', async () => {
    const call = await run([...START, NUMBER, say("No, it's I 35 going south, past Exit 40.", { calls: [...save({ location: 'I 35 going south, past Exit 40' }), ...understood('detail')] })]);
    expect(call.finalContext.values.location).toBe('I 35 going south, past Exit 40');
  });

  it('the price said back while the number is asked for is answered, not held for more digits', async () => {
    const call = await run([
      ...START,
      say("Okay. 195. Got it. That's steep, but fine. And, yeah, you can call me on this number. So how long till someone gets it?", {
        calls: [...save({ callerIdConfirmed: true }), ...understood('yes', 'question')],
      }),
    ]);
    const said = lines(call);
    expect(said).not.toContain('Go ahead.');
    expect((call.journal?.entries ?? []).filter((entry) => entry.name === 'fragment' && (entry.data as { why?: string }).why === 'part of a number')).toHaveLength(0);
  });
});
