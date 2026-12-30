/** Real call 84f64230 (17 December 2026), its own lines: details said back, the number kept, questions about the call answered. SIMULATION ONLY. */

import { describe, expect, it } from 'vitest';

import { ASK_PHRASINGS } from '../../conversation/next-action';
import { runCascadeCall, understood, type CascadeSimulatedCall } from '../telephony/twilio/testing/cascade-simulated-call';
import { save, say, type CallerStep } from '../telephony/twilio/testing/simulated-call';
import { endsMidPhrase } from './fragments';
import { dialable, lastTry, numberIn } from './phone-words';
import { asksForDetails, asksForOwn, asksWhatWeNeed, landmarkIn, rejectsSayBack, withLandmark } from './say-back';

const run = (steps: CallerStep[]): Promise<CascadeSimulatedCall> =>
  runCascadeCall({ name: 'say-back', steps: [...steps, { kind: 'silent', ms: 1_500 }, { kind: 'hangup' }] }, { seed: 1 });
const lines = (call: CascadeSimulatedCall) => call.receptionist.filter((line) => line.kind !== 'filler').map((line) => line.text);
const transcript = (call: CascadeSimulatedCall) => lines(call).join('\n');

describe('the words', () => {
  it('a whole number is found after a garbled try at it, and another country’s with no plus', () => {
    expect(numberIn('89311. 11 3. The call number is 92 328 456, 8910.')).toBe('+923284568910');
    expect(numberIn('No, 555, sorry, it’s 214 555 0199.')).toBe('2145550199');
    expect(numberIn("It's 03289313.")).toBeNull();
    expect(lastTry("It's 03289313.")).toBe('03289313');
    expect(dialable('8931111392')).toBeNull();
  });

  it('questions about the call are told apart from others', () => {
    for (const one of ['So what I need to provide you?', 'What detail do you need?', 'What else do you need from me?', 'What do I need to tell you?']) expect(asksWhatWeNeed(one), one).toBe(true);
    for (const one of ['What do you need my name for?', 'What do I need to bring?', 'What did I tell you?']) expect(asksWhatWeNeed(one), one).toBe(false);
    for (const one of ['But but can you repeat all the information that you have?', 'What do you have so far?', 'What did I tell you?']) expect(asksForDetails(one), one).toBe(true);
    for (const one of ['Can you repeat that?', 'What services do you have?', 'What do you have?']) expect(asksForDetails(one), one).toBe(false);
    expect(asksForOwn("And what's my name?")).toBe('customerName');
    expect(asksForOwn("What's your name?")).toBeNull();
  });

  it('a landmark, a refusal and a half line', () => {
    expect(landmarkIn('Yeah. I can see a gas station here.')).toBe('a gas station');
    expect(landmarkIn("I can't see anything.")).toBeNull();
    expect(withLandmark('Iqbal Town', "Tim Horton's")).toBe("near Tim Horton's, Iqbal Town");
    expect(rejectsSayBack("No, that's wrong.")).toBe('plain');
    expect(rejectsSayBack('No.')).toBe('bare no');
    expect(rejectsSayBack('No, I need a tow.')).toBeNull();
    expect(endsMidPhrase("It's got")).toBe(true);
  });

  it('the place is never asked for twice in near the same words', () => {
    const words = (line: string) => new Set(line.toLowerCase().match(/[a-z]{4,}/g));
    const asks = [...ASK_PHRASINGS.ASK_LOCATION!, ...ASK_PHRASINGS.ASK_LOCATION_DETAIL!];
    asks.slice(1).forEach((line, i) => {
      const before = words(asks[i]!);
      expect([...words(line)].filter((word) => before.has(word)).length, line).toBeLessThan(2);
    });
  });
});

describe('on the call', () => {
  it('each detail is said back before the next question', async () => {
    const call = await run([
      say('Hi. This is Ali.', { calls: save({ customerName: 'Ali' }) }),
      say("I need a tow, it won't start.", { calls: save({ serviceType: 'tow', vehicleCondition: "won't start" }) }),
      say('The street name is Iqbal Town', { calls: save({ location: 'Iqbal Town', locationPrecise: false }) }),
      say("What I can see closest is Tim Horton's.", { calls: save({ location: "Tim Horton's", locationPrecise: false }) }),
    ]);
    const said = transcript(call);
    expect(said).toMatch(/Thank you, Ali\. .*\?/);
    expect(said).toMatch(/so it won't start, and you need a tow\. .*\?/i);
    expect(said).toMatch(/so you're at Iqbal Town\. .*\?/i);
    expect(said).toMatch(/so you're near Tim Horton's, Iqbal Town\./i);
    expect(call.finalContext.values.location).toBe("near Tim Horton's, Iqbal Town");
    // Each once.
    expect(said.match(/Thank you, Ali/g)).toHaveLength(1);
  });

  it('a wrong one is put right there and then', async () => {
    const call = await run([
      say('My name is Sally.', { calls: save({ customerName: 'Sally' }) }),
      say("No, that's wrong."),
      say('My name is Ali.', { calls: save({ customerName: 'Ali' }) }),
    ]);
    expect(transcript(call)).toContain("Let me fix that. What's your name?");
    expect(transcript(call)).toContain('Thank you, Ali.');
    expect(call.finalContext.values.customerName).toBe('Ali');
  });

  const upToNumber: CallerStep[] = [
    say("I need a tow, it won't start.", { calls: save({ serviceType: 'tow', vehicleCondition: "won't start" }) }),
    say('500 Main Street in Dallas.', { calls: save({ location: '500 Main Street in Dallas', locationPrecise: true }) }),
    say('A Honda Civic.', { calls: save({ vehicleMake: 'Honda', vehicleModel: 'Civic' }) }),
    say("No, it can't move.", { calls: save({ vehicleMovable: false }) }),
    say('Ali.', { calls: save({ customerName: 'Ali' }) }),
    say('2015.'),
    say('No.'),
  ];

  it('half a number is said back, and a whole one after a garbled try is saved', async () => {
    const call = await run([...upToNumber, say("It's 03289313."), say('89311. 11 3. The call number is 92 328 456, 8910.')]);
    expect(transcript(call)).toContain("So far I have 0 3 2, 8 9 3, 1 3. What's the rest?");
    expect(call.finalContext.values.customerPhone).toBe('+923284568910');
  });

  it('the rest of a number is put together with the first part, and checked before it is saved', async () => {
    const call = await run([...upToNumber, say("It's 2145 550."), say('199.'), say('Yes.')]);
    expect(transcript(call)).toMatch(/That's 2 1 4, 5 5 5?.*Is that right\?/);
    expect(call.finalContext.values.customerPhone).toMatch(/2145550199$/);
  });

  it('what we need, what a question meant, and what we have are answered from the record', async () => {
    const call = await run([
      say('Hi. This is Ali.', { calls: save({ customerName: 'Ali' }) }),
      say('What detail do you need?', { calls: understood('none', 'question') }),
      say("I need a tow, it won't start.", { calls: save({ serviceType: 'tow', vehicleCondition: "won't start" }) }),
      say('For what?', { calls: understood('none', 'question') }),
      say('Can you repeat all the information that you have?', { calls: understood('none', 'question') }),
      say("And what's my name?", { calls: understood('none', 'question') }),
    ]);
    const said = transcript(call);
    expect(said).toMatch(/details to start with: .* and /);
    expect(said).toMatch(/I was asking where the car is\.\sWhat street or city/);
    expect(said).toContain("Here's what I have: your name is Ali, you need a tow, you said it won't start, and it can't move.");
    expect(said).toContain('You said your name is Ali.');
  });
});
