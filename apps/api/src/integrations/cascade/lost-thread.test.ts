/** Real calls 3008c30e and 3cff23b0 (17 December 2026), their own lines. SIMULATION ONLY: the understanding's readings are scripted. */

import { describe, expect, it } from 'vitest';

import { questionsIn } from '../../conversation/response-check';
import { runCascadeCall, type CascadeSimulatedCall } from '../telephony/twilio/testing/cascade-simulated-call';
import { save, say, type CallerStep } from '../telephony/twilio/testing/simulated-call';
import { withoutPlaceholders } from '../telephony/twilio/cascade-voice.gateway';
import { endsMidPhrase } from './fragments';
import { MAKE_AND_MODEL_LINE, SIMPLE, askedLine, detailBeside, questionNamed } from './slow-down';
import { UNDERSTAND_TOOL, couldAsk, parseUnderstanding, settleUnderstanding } from './understanding';
import { notForSaving } from './verdict';

const run = async (steps: CallerStep[]): Promise<CascadeSimulatedCall> => {
  const call = await runCascadeCall({ name: 'lost-thread', steps: [...steps, { kind: 'silent', ms: 1_500 }, { kind: 'hangup' }] }, { seed: 1 });
  if (process.env.SHOW) console.log(`${call.receptionist.map((line) => `${line.kind}: ${line.text}`).join('\n')}\n${JSON.stringify(call.finalContext.values)}\n`);
  return call;
};
const said = (call: CascadeSimulatedCall) => call.receptionist.filter((line) => line.kind !== 'filler').map((line) => line.text);
const reads = (args: Record<string, unknown>) => [{ tool: UNDERSTAND_TOOL, args }];
const read = (words: string, args: Record<string, unknown>, question = "What's the make and model?") => settleUnderstanding(parseUnderstanding(JSON.stringify(args))!, question, words);

const upToVehicle: CallerStep[] = [
  say('So yeah, my name is Michael.', { calls: save({ customerName: 'Michael' }) }),
  say('I need a tow.', { calls: save({ serviceType: 'tow' }) }),
  say('500 Main Street in Dallas.', { calls: save({ location: '500 Main Street in Dallas', locationPrecise: true }) }),
];

describe('the words', () => {
  it('a plain answer asks nothing and has lost nothing, whatever the request calls it', () => {
    for (const one of ["Yeah. It's Michael.", "Yeah. It's it's a Ford.", "I said it's all good. Good. Yeah.", "Yes. So I'm at the highway near Saint Petersburg."]) {
      expect(couldAsk(one), one).toBe(false);
      const settled = read(one, { answer: 'detail', also: 'question', thread: 'none' });
      expect(settled.also, one).toBe('none');
    }
    expect(read("It's a Ford.", { answer: 'detail', also: 'none', thread: 'question' }).thread).toBeUndefined();
    for (const one of ['How long will it take', 'Yeah. What did you ask me', 'Tell me the price.', 'Can you come now?', 'No. Do you remember that']) expect(couldAsk(one), one).toBe(true);
  });

  it('the thread is kept for a line that talks of the questions', () => {
    const line = "No. You said vehicle make and model, something like that, didn't you?";
    expect(read(line, { answer: 'no', also: 'question', thread: 'question', meant: 'vehicle' })).toMatchObject({ thread: 'question', meant: 'vehicle' });
    expect(questionNamed(line)).toBe('vehicle');
    expect(questionNamed('What was your question about the make and model? Do you remember?')).toBe('vehicle');
    expect(questionNamed('No. Do you remember that?')).toBeNull();
  });

  it('a question that was finished is no half line', () => {
    expect(endsMidPhrase('Yeah. So my name is. What did I say my name was?')).toBe(false);
    expect(endsMidPhrase('Yeah. So my name is.')).toBe(true);
    expect(endsMidPhrase("It's on the?")).toBe(true);
  });

  it('"I don\'t know" is no detail, and takes nothing from one saved', () => {
    expect(JSON.parse(withoutPlaceholders('{"location":"I don\'t know","locationPrecise":false,"unsureFields":["location"]}'))).toEqual({ unsureFields: [] });
    expect(JSON.parse(withoutPlaceholders('{"location":"near the Walmart","vehicleMake":"not sure"}'))).toEqual({ location: 'near the Walmart' });
  });

  it('a detail beside a question about the call is theirs', () => {
    expect(detailBeside("Yeah. It's it's a Ford. No. No. What did you ask me?")).toBe(true);
    expect(detailBeside('What did you ask me?')).toBe(false);
    expect(notForSaving({ kind: 'question', answered: null, confidence: 0.85, by: 'rules' }, "It's a Ford. What did you ask me?")).toBe(false);
  });

  it('what we say back of a question asks nothing', () => {
    for (const line of [MAKE_AND_MODEL_LINE, ...Object.values(SIMPLE).map((one) => askedLine(one.about))]) expect(questionsIn(line), line).toEqual([]);
  });
});

describe('on the call', () => {
  it('a reminder in words on no list keeps the question it names, until it is answered', async () => {
    const call = await run([
      ...upToVehicle,
      say('What did you mean by model?', { calls: reads({ answer: 'none', also: 'question', thread: 'lost', meant: 'vehicle' }) }),
      say("No. You said vehicle make and model, something like that, didn't you?", { calls: reads({ answer: 'no', also: 'question', thread: 'question', meant: 'vehicle' }) }),
      say('No. Do you remember that? Saying that. Do you remember?', { calls: reads({ answer: 'none', also: 'question', thread: 'question', meant: 'vehicle' }) }),
      say('It is a Ford F-150.', { calls: [...reads({ answer: 'detail', also: 'none', thread: 'none' }), ...save({ vehicleMake: 'Ford', vehicleModel: 'F-150' })] }),
    ]);
    const lines = said(call);
    const text = lines.join('\n');
    expect(text).toContain(MAKE_AND_MODEL_LINE);
    expect(text).toContain('Yes, I asked what type of vehicle you have.');
    const before = lines.slice(0, lines.findIndex((line) => line.includes('F-150'))).join('\n');
    expect(before).not.toMatch(/wrong with|still move|happened/i);
    expect(call.finalContext.values).toMatchObject({ vehicleMake: 'Ford', vehicleModel: 'F-150' });
  });

  it('the question named is the one answered, though another came after it', async () => {
    const call = await run([
      ...upToVehicle,
      say("I don't know.", { calls: reads({ answer: 'dont_know', also: 'none', thread: 'none' }) }),
      say('No. No. No. Why do you keep asking new questions? What was your question about the make and model?', { calls: reads({ answer: 'none', also: 'complaint', thread: 'question', meant: 'vehicle' }) }),
    ]);
    expect(said(call).at(-1)).toMatch(/I was asking what type of vehicle you have\.|car, a truck, or an SUV/);
    expect(said(call).at(-1)).not.toMatch(/wrong with/);
  });

  it('a detail with a question after it is saved, and they are told both', async () => {
    const call = await run([
      ...upToVehicle,
      say("Yeah. It's it's a Ford. No. No. What did you ask me?", { calls: [...reads({ answer: 'detail', also: 'question', thread: 'question' }), ...save({ vehicleMake: 'Ford' })] }),
    ]);
    expect(call.finalContext.values.vehicleMake).toBe('Ford');
    expect(said(call).join('\n')).toContain('I asked what type of vehicle you have, and you said a Ford.');
  });

  it('"I don\'t know" to where exactly keeps the place they gave', async () => {
    const call = await run([
      say('I need a tow.', { calls: save({ serviceType: 'tow' }) }),
      say("I'm at the highway near Saint Petersburg.", { calls: save({ location: 'the highway near Saint Petersburg', locationPrecise: false }) }),
      say("Yeah. So I don't know. There's enough.", { calls: [...reads({ answer: 'dont_know', also: 'none', thread: 'none' }), ...save({ location: "I don't know", locationPrecise: false, unsureFields: ['location'] })] }),
    ]);
    expect(String(call.finalContext.values.location)).toContain('near Saint Petersburg');
    expect(said(call).join(' ')).not.toContain("I don't know");
  });

  it('a name is said back once', async () => {
    const call = await run([say('I need a tow.', { calls: save({ serviceType: 'tow' }) }), say("Yeah. It's Michael.", { calls: [...reads({ answer: 'none', also: 'question', thread: 'none' }), ...save({ customerName: 'Michael' })] })]);
    expect(said(call).join('\n').match(/Michael/g)).toHaveLength(1);
  });

  it('"What?" to the read-back says the details again', async () => {
    const call = await run([
      ...upToVehicle,
      say('A Honda Civic.', { calls: save({ vehicleMake: 'Honda', vehicleModel: 'Civic' }) }),
      say("It won't start and it can't move.", { calls: save({ vehicleCondition: "won't start", vehicleMovable: false }) }),
      say('2018.', { calls: save({ vehicleYear: 2018 }) }),
      say('Yes.'),
      say('What?'),
    ]);
    const last = said(call).at(-1)!;
    expect(last).toContain("Here's what I have:");
    expect(last).toContain('Honda Civic');
    expect(last).toContain("can't move");
  });

  it('"What did I say my name was?" is answered, not told to go ahead', async () => {
    const call = await run([say('Yeah. So my name is.', {}), say('What did I say my name was?', { calls: reads({ answer: 'none', also: 'question', thread: 'none' }) })]);
    expect(said(call).filter((line) => /go ahead/i.test(line)).length).toBeLessThanOrEqual(1);
    expect(said(call).at(-1)).toContain("I didn't catch your name. What is it?");
  });
});
