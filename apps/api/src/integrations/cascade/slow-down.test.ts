/** Real call ef773841 (17 December 2026), its own lines: a caller who has lost the thread gets one simple question. SIMULATION ONLY. */

import { describe, expect, it } from 'vitest';

import { placeOnly } from '../../conversation/location';
import { questionsIn } from '../../conversation/response-check';
import { runCascadeCall, understood, type CascadeSimulatedCall } from '../telephony/twilio/testing/cascade-simulated-call';
import { save, say, type CallerStep } from '../telephony/twilio/testing/simulated-call';
import { SIMPLE, confusion } from './slow-down';
import { notForSaving } from './verdict';

const run = async (steps: CallerStep[]): Promise<CascadeSimulatedCall> => {
  const call = await runCascadeCall({ name: 'slow-down', steps: [...steps, { kind: 'silent', ms: 1_500 }, { kind: 'hangup' }] }, { seed: 1 });
  if (process.env.SHOW) console.log(`${said(call).join('\n')}\n${JSON.stringify(call.finalContext.values)}\n`);
  return call;
};
const said = (call: CascadeSimulatedCall) => call.receptionist.filter((line) => line.kind !== 'filler').map((line) => line.text);

describe('the words', () => {
  it('a lost caller is heard anywhere in the line', () => {
    for (const one of ["I I didn't catch you. What do you mean? Make and model of what?", 'No. What do you mean?', 'For what?', 'Sorry, what do you mean?', "I don't understand.", "I'm so confused."]) expect(confusion(one), one).toBe('lost');
    for (const one of ['What was the question?', 'What did you ask me?', 'What are you asking?']) expect(confusion(one), one).toBe('question');
    for (const one of ['Yeah. So okay. What was the question you asked me before that?', 'No. What do you mean? I asked you what was the question that you asked before this turns before one?']) expect(confusion(one), one).toBe('earlier');
    expect(confusion('No. No. Before that.', true)).toBe('earlier');
    expect(confusion('No. No. Before that.')).toBeNull();
    for (const one of ["Yes. Who who who said it can move? I didn't say that.", "I didn't say that.", 'I never said that.']) expect(confusion(one), one).toBe('denied');
  });

  it('an answer is not', () => {
    for (const one of ['It is a Honda Civic.', "What do you mean? It's a Honda Civic.", "I don't know.", "No, it can't move.", 'I was before that exit on the highway.', 'What do you charge for a tow?', 'The engine died.', "He said it won't start."]) {
      expect(confusion(one), one).toBeNull();
    }
  });

  it('a no that comes with a question back saves nothing', () => {
    expect(notForSaving(undefined, 'No. What do you mean?')).toBe(true);
  });

  it('every plain question is known as its own topic’s, and as one question', () => {
    for (const [topic, { ask, again, alone }] of Object.entries(SIMPLE)) {
      for (const line of [ask, again, alone]) if (line) expect(questionsIn(line).map((one) => one.topics), line).toEqual([[topic === 'year' ? 'vehicle' : topic]]);
    }
  });

  it('a stray article comes off a place name only', () => {
    expect(placeOnly('a Saint John Petersburg')).toBe('Saint John Petersburg');
    expect(placeOnly('a gas station on Main Street')).toBe('a gas station on Main Street');
    expect(placeOnly('A1 Motors')).toBe('A1 Motors');
  });
});

const upToVehicle: CallerStep[] = [
  say('So yeah, my name is Waqar.', { calls: save({ customerName: 'Waqar' }) }),
  say('I need a tow, it makes a grinding noise.', { calls: save({ serviceType: 'tow', vehicleCondition: 'makes a grinding noise' }) }),
  say('500 Main Street in Dallas.', { calls: save({ location: '500 Main Street in Dallas', locationPrecise: true }) }),
];

describe('on the call', () => {
  it('a question not understood is put again in plain words, alone, and answered', async () => {
    const call = await run([
      ...upToVehicle,
      say("I I didn't catch you. What do you mean? Make and model of what?", { calls: understood('none', 'question') }),
      say('An SUV.', { calls: save({ vehicleType: 'SUV' }) }),
    ]);
    expect(said(call).join(' ')).toContain('Sorry, let me slow down. I was asking what type of vehicle you have. Is it a car, a truck, or an SUV?');
    expect(call.finalContext.values.vehicleType).toMatch(/suv/i);
    expect(said(call).at(-1)).not.toMatch(/make|model|year/i);
  });

  it('"what did you ask before that?" is answered from the record, one further back each time', async () => {
    const call = await run([
      ...upToVehicle,
      say('A Honda Civic.', { calls: save({ vehicleMake: 'Honda', vehicleModel: 'Civic' }) }),
      say('What was the question you asked me before that?', { calls: understood('none', 'question') }),
      say('No. No. Before that.', { calls: understood('no') }),
    ]);
    const lines = said(call).join('\n');
    expect(lines).toMatch(/Before that, I asked what type of vehicle you have, and you said a Honda Civic\./);
    expect(lines).toMatch(/Before that, I asked where the car is, and you said .*Main Street/);
    expect(call.finalContext.values.vehicleMovable).toBeUndefined();
  });

  it('a no with a question back is not saved, and the question stays', async () => {
    const call = await run([
      ...upToVehicle,
      say('A Honda Civic.', { calls: save({ vehicleMake: 'Honda', vehicleModel: 'Civic' }) }),
      say('No. What do you mean?', { calls: understood('no', 'question') }),
    ]);
    expect(call.finalContext.values.vehicleMovable).toBeUndefined();
    expect(said(call).at(-1)).toContain('Can the car still move?');
  });

  it('a lost year question is put once more, then left', async () => {
    const lost = say('What do you mean?', { calls: understood('none', 'question') });
    const call = await run([...upToVehicle, say('A Honda Civic.', { calls: save({ vehicleMake: 'Honda', vehicleModel: 'Civic' }) }), say('It is stuck.', { calls: save({ vehicleMovable: false }) }), lost, say('2015.')]);
    expect(said(call).join(' ')).toContain('I was asking what year the car is.');
    expect(call.finalContext.vehicleYear).toBeTruthy();
  });

  it('a detail they never gave comes off, and is asked for alone', async () => {
    const call = await run([
      ...upToVehicle,
      say('A Honda Civic.', { calls: save({ vehicleMake: 'Honda', vehicleModel: 'Civic' }) }),
      say('It is stuck here.', { calls: save({ vehicleMovable: false }) }),
      say("Who who said it can move? I didn't say that.", { calls: understood('none', 'complaint') }),
    ]);
    expect(call.finalContext.values.vehicleMovable).toBeUndefined();
    expect(said(call).at(-1)).toMatch(/move|roll/i);
    expect(said(call).at(-1)!.match(/\?/g)).toHaveLength(1);
  });

  it('it never loops: after two plain tries the question is left', async () => {
    const lost = say('What do you mean?', { calls: understood('none', 'question') });
    const call = await run([...upToVehicle, lost, lost, lost]);
    const lines = said(call);
    expect(lines.filter((line) => line.includes('Is it a car, a truck, or an SUV?'))).toHaveLength(1);
    expect(lines.join(' ')).toContain('Okay, one thing at a time. What brand is it, like Honda or Ford?');
    expect(lines.filter((line) => /sorry/i.test(line))).toHaveLength(1);
    expect(lines.join(' ')).toContain("That's okay, we can skip that one.");
  });

  it('the whole of the real call: nothing false saved, no new question while they are lost', async () => {
    const question = { calls: understood('none', 'question') };
    const call = await run([
      say("That's it. Okay. So yeah, my name is Waqar. There is a block call.", { calls: save({ customerName: 'Waqar' }) }),
      say('No. Thank you. But school. But school. Yeah. Okay. So I need a tow.', { calls: save({ serviceType: 'tow' }) }),
      say("Yeah. I'm a Saint John Petersburg.", { calls: save({ location: 'a Saint John Petersburg', locationPrecise: false }) }),
      say("Yeah. I don't have any of that."),
      say("Yeah. I don't have that."),
      say("I I didn't catch you. What do you mean? Make and model of what?", question),
      say('I should know that. Right?', question),
      say('Yeah. So okay. What was the question you asked me before that?', question),
      say('No. No. Before that.', { calls: understood('no') }),
      say('No. What do you mean? I asked you what was the question that you asked before this turns before one?', { calls: understood('no', 'question') }),
      say("Yes. Who who who said it can move? I didn't say that.", { calls: understood('yes', 'complaint') }),
      say('It is an SUV.', { calls: [...understood('none'), ...save({ vehicleType: 'SUV' })] }),
    ]);
    const lines = said(call);
    expect(lines.join(' ')).toMatch(/so you're at Saint John Petersburg\./i);
    expect(call.finalContext.values).toMatchObject({ customerName: 'Waqar', serviceType: 'tow', location: 'Saint John Petersburg', vehicleType: 'SUV' });
    expect(call.finalContext.values.vehicleMovable).toBeUndefined();
    expect(call.finalContext.phoneConfirmed ?? false).toBe(false);
    for (const line of lines.slice(1)) expect((line.match(/\?/g) ?? []).length, line).toBeLessThanOrEqual(1);
  });
});
