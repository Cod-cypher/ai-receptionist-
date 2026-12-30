/**
 * Real call 1cb61224 (17 December 2026), Claude as the caller, its own lines: a corrected number never said back, "What
 * should I change?" after they had said what, closed without a yes; the cross street and the model never asked for.
 * SIMULATION ONLY.
 */

import { describe, expect, it } from 'vitest';

import { numberFix } from '../../../cascade/phone-words';
import { asksForOwn, theirVehicle, voicedDigits } from '../../../cascade/say-back';
import { cascadeTranscript } from './cascade-invariants';
import { runCascadeCall, understood, type CascadeSimulatedCall } from './cascade-simulated-call';
import { save, say, type CallerStep } from './simulated-call';

async function run(steps: CallerStep[]): Promise<CascadeSimulatedCall> {
  const call = await runCascadeCall({ name: '1cb61224', steps: [...steps, { kind: 'silent', ms: 1_500 }, { kind: 'hangup' }] }, { seed: 1, judge: 'rules' });
  if (process.env.CASCADE_LOGS) console.log(cascadeTranscript(call));
  return call;
}
const lines = (call: CascadeSimulatedCall) => call.receptionist.filter((line) => line.kind !== 'filler').map((line) => line.text);
const NEW = /8 4 5, 5 5 5, 0 1 2 4\. Is that right\?/;

const START: CallerStep[] = [
  say("Hi. Yes. I'm stuck in the mud. I need a winch out for my truck.", { calls: [...save({ serviceType: 'winch out', vehicleType: 'truck', vehicleCondition: 'stuck in the mud' }), ...understood('detail')] }),
  say("I'm out on Miller Road.", { calls: [...save({ location: 'Miller Road' }), ...understood('detail')] }),
  say("Hang on. Actually, sorry. It's Mill Creek Road, not Miller. I'm looking at the sign now.", { calls: [...save({ location: 'Mill Creek Road' }), ...understood('detail')] }),
  say('The cross street is Oak Avenue.', { calls: [...save({ location: 'Mill Creek Road and Oak Avenue' }), ...understood('detail')] }),
  say("It's a Ford.", { calls: [...save({ vehicleMake: 'Ford' }), ...understood('detail')] }),
  say("It's an F-150.", { calls: [...save({ vehicleModel: 'F-150' }), ...understood('detail')] }),
  say("Yeah. It's Mike.", { calls: [...save({ customerName: 'Mike' }), ...understood('detail')] }),
  say("It's a 2019.", { calls: [...save({ vehicleYear: '2019' }), ...understood('detail')] }),
  say("No, actually. This is my buddy's phone. Better to use mine.", { calls: [...save({ callerIdConfirmed: false }), ...understood('no')] }),
  say("It's (845) 555-0142.", { calls: [...save({ customerPhone: '845-555-0142' }), ...understood('detail')] }),
];
const CORRECTION = say('Almost. Sorry. I gave you the wrong number. It ends in 0124. No. 0142.', {
  calls: [...save({ customerPhone: '845-555-0142', callerIdConfirmed: false }), ...understood('detail')],
});

describe('a number put right', () => {
  const had = '+18455550142';
  it.each([
    ['Almost. Sorry. I gave you the wrong number. It ends in 0124. No. 0142.', had, '8455550124'],
    ['The number ends in 0124, not 0142.', had, '8455550124'],
    ['No, the last four are 0124.', had, '8455550124'],
    ["I'd rather get it right now. It's (845) 555-0124. Have you got that?", had, '8455550124'],
    ['The area code is 846.', had, '8465550142'],
    ['The number should end in 24.', had, '8455550124'],
  ])('%s', (words, saved, number) => expect(numberFix(words, saved)).toEqual({ kind: 'number', number }));

  it('the number saved, said again, misheard or not', () => {
    const now = '+18455550124';
    expect(numberFix("No. You're missing a digit. It's 845, then 500 55, then 0124.", now)).toEqual({ kind: 'same', whole: false });
    expect(numberFix('The phone number, it should be 845 555-0124.', now)).toEqual({ kind: 'same', whole: true });
    expect(numberFix('The number ends in 0124, not 0142.', now)).toEqual({ kind: 'same', whole: false });
  });

  it('no number, or another kind of number', () => {
    expect(numberFix('No, the phone number is wrong.', had)).toEqual({ kind: 'wrong' });
    expect(numberFix('My number is 214 55 01', had)).toEqual({ kind: 'again' });
    for (const other of ['Yes.', "It's a 2019.", 'The house number is 3142.', "No, it's exit 42.", 'Yeah, that number is right.']) expect(numberFix(other, had), other).toBeNull();
  });

  it('asked for, and said with pauses', () => {
    for (const asks of ['Well, can you read the number back to me?', "Can you read the number back to me? I want to make sure you've got the new one.", 'What number do you have?']) expect(asksForOwn(asks), asks).toBe('customerPhone');
    expect(asksForOwn('Can you say the number of trucks you have?')).toBeNull();
    expect(voicedDigits("We'll call you back on 8 4 5, 5 5 5, 0 1 2 4. Is that right?")).toBe("We'll call you back on 8 4 5. 5 5 5. 0 1 2 4. Is that right?");
    expect(theirVehicle("What's going on with the car?", 'truck')).toBe("What's going on with the truck?");
    expect(theirVehicle("What's going on with the car?", 'sedan')).toBe("What's going on with the car?");
  });
});

describe('on the call', () => {
  it('the new road gets its cross street, and the make its model, once each', async () => {
    const call = await run(START);
    const said = lines(call);
    expect(said.filter((line) => /Where on Mill Creek Road, a house number or a cross street\?/.test(line))).toHaveLength(1);
    expect(said.filter((line) => /Which Ford is it\?/.test(line))).toHaveLength(1);
    expect(said.join('\n')).not.toMatch(/\bthe car\b/);
  });

  it('a model they do not know is asked for once', async () => {
    const call = await run([...START.slice(0, 5), say("I don't know.", { calls: understood('dont_know') }), say("It's Mike.", { calls: [...save({ customerName: 'Mike' }), ...understood('detail')] })]);
    expect(lines(call).filter((line) => /Which Ford|make and model/.test(line)).length).toBeLessThanOrEqual(2);
    expect(call.finalContext.values.customerName).toBe('Mike');
  });

  it('the corrected number is said back alone, and a yes closes the call', async () => {
    const call = await run([...START, CORRECTION, say('Yes.', { calls: understood('yes') })]);
    const said = lines(call);
    expect(said.find((line) => NEW.test(line))).toMatch(/I've changed it to/);
    expect(call.finalContext.values.customerPhone).toBe('+18455550124');
    expect(call.finalContext.detailsConfirmed).toBe(true);
    expect(said.at(-1)).toMatch(/^You're all set, Mike/);
  });

  it('asked to read it back, and told it is wrong, it says the number every time', async () => {
    const call = await run([
      ...START,
      CORRECTION,
      say('Well, can you read the number back to me?', { calls: understood('none', 'question') }),
      say("No. You're missing a digit. It's 845, then 500 55, then 0124.", { calls: [...save({ customerPhone: '845 500 55 0124' }), ...understood('no')] }),
      say('The phone number, it should be 845 555-0124.', { calls: [...save({ customerPhone: '845-555-0124' }), ...understood('detail')] }),
    ]);
    const said = lines(call);
    expect(said.filter((line) => NEW.test(line)).length).toBeGreaterThanOrEqual(3);
    expect(said.join('\n')).not.toMatch(/What should I change/);
    expect(call.finalContext.values.customerPhone).toBe('+18455550124');
    expect(call.finalContext.detailsConfirmed).toBe(true);
  });

  it('a yes after the same number is said back closes the call, with no second read-back', async () => {
    const call = await run([
      ...START.slice(0, -1),
      say("It's (845) 555-0124.", { calls: [...save({ customerPhone: '845-555-0124' }), ...understood('detail')] }),
      say("No. You're missing a digit. It's 845, then 500 55, then 0124.", { calls: [...save({ customerPhone: '845 500 55 0124' }), ...understood('no')] }),
      say('Yes.', { calls: understood('yes') }),
    ]);
    expect(lines(call).filter((line) => /We'll call you back on/.test(line))).toHaveLength(1);
    expect(lines(call).at(-1)).toMatch(/^You're all set, Mike/);
  });

  it('never "You\'re all set" without a yes', async () => {
    const no = () => say('The phone number is wrong.', { calls: understood('no') });
    const call = await run([...START, no(), no(), no(), no()]);
    expect(lines(call).join('\n')).not.toMatch(/You're all set/);
    expect(call.finalContext.detailsConfirmed).not.toBe(true);
  });
});
