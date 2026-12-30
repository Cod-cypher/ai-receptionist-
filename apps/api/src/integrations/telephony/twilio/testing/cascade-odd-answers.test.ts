/**
 * Claude Haiku 5.5 reads the caller's lines (17 December 2026), and skips odd answers: "Clever" as a name, "It's a
 * city" for a Civic. Such an answer is said back once to be checked, never met with the bare question again.
 * SIMULATION ONLY, except the rules.
 */

import { describe, expect, it } from 'vitest';

import { extractRequestFor, EXTRACT_SYSTEM, understandRequestFor } from '../../../cascade/cascade-prompt';
import { didYouSay, MISHEARD_LINES, oddAnswer } from '../../../cascade/hearing';
import { createCascadeModels } from '../../../cascade/text-model.factory';
import { yesNoQuestion } from '../../../cascade/understanding';
import { cascadeTranscript, checkCascadeCall, describeCascadeViolation } from './cascade-invariants';
import { runCascadeCall, understood, type CascadeSimulatedCall } from './cascade-simulated-call';
import { confirm, save, say, type Scenario } from './simulated-call';

async function run(scenario: Scenario): Promise<CascadeSimulatedCall> {
  const call = await runCascadeCall(scenario, { seed: 1, logs: Boolean(process.env.CASCADE_LOGS), judge: 'rules' });
  if (process.env.CASCADE_LOGS) console.log(cascadeTranscript(call));
  expect(checkCascadeCall(call, scenario).map(describeCascadeViolation)).toEqual([]);
  return call;
}
const heard = (call: CascadeSimulatedCall) => call.receptionist.filter((line) => line.kind !== 'filler').map((line) => line.heard);

describe('who reads the lines', () => {
  const keys = { openrouterApiKey: 'x', anthropicApiKey: 'y' };
  it('the reading goes to its own provider; the words said and the check after the call stay', () => {
    const models = createCascadeModels({ provider: 'openrouter', ...keys, extractProvider: 'anthropic' });
    expect(models.extract.name).toBe('anthropic:claude-haiku-5-5');
    expect(models.reply.name).toContain('gpt-5.4-nano');
    expect(models.check.name).toContain('gpt-5.4-mini');
  });
  it('without the setting, as before', () => {
    const models = createCascadeModels({ provider: 'openrouter', ...keys });
    expect(models.extract.name).toContain('gpt-5.4-mini');
    expect(models.check).toBe(models.extract);
  });
  it('Claude alone is told not to explain itself', () => {
    expect(extractRequestFor({ name: 'openai:openai/gpt-5.4-mini' }, 'x').system).toBe(EXTRACT_SYSTEM);
    expect(extractRequestFor({ name: 'anthropic:claude-haiku-5-5' }, 'x').system).toContain('Never explain');
    expect(understandRequestFor('x').mustCall).toBe(true);
  });
});

describe('an odd answer is checked, not skipped', () => {
  it('takes the detail out of a short answer, and nothing longer or broken off', () => {
    expect(oddAnswer("It's a city.")).toBe('city');
    expect(oddAnswer('Clever')).toBe('Clever');
    expect(oddAnswer("It's German.")).toBe('German');
    expect(oddAnswer('Street. Just...')).toBeNull();
    expect(oddAnswer('I said I am at a really bad place.')).toBeNull();
    for (const field of ['customerName', 'location', 'vehicle'] as const) expect(yesNoQuestion(didYouSay(field, 'Clever')), field).toBe(true);
  });

  const START: Scenario['steps'] = [
    say('I need a tow, my Honda Civic broke down.', { calls: save({ serviceType: 'tow', vehicleMake: 'Honda', vehicleModel: 'Civic' }) }),
    say("I'm at 207 7th Street in Dallas.", { calls: save({ location: '207 7th Street in Dallas' }) }),
    say("It won't move.", { calls: save({ vehicleMovable: false }) }),
  ];
  const odd = say('Clever.', { calls: understood('detail') });
  const END: Scenario['steps'] = [say('Yes.', { calls: save({ callerIdConfirmed: true }) }), say('Yes.', { calls: confirm })];

  it('a yes saves it as heard', async () => {
    const call = await run({ name: 'odd-name-yes', steps: [...START, odd, say('Yes.', { calls: [] }), ...END] });
    expect(heard(call).filter((line) => line.includes('Did you say your name is Clever?')).length).toBe(1);
    expect(call.finalContext.values.customerName).toBe('Clever');
  });

  it('a no asks in other words, and the name given then is saved', async () => {
    const call = await run({ name: 'odd-name-no', steps: [...START, odd, say('No.', { calls: [] }), say('Trevor Johnson.', { calls: save({ customerName: 'Trevor Johnson' }) }), ...END] });
    expect(heard(call).some((line) => line.includes(MISHEARD_LINES.customerName))).toBe(true);
    expect(call.finalContext.values.customerName).toBe('Trevor Johnson');
  });

  it('a no with the right name in it is enough', async () => {
    const call = await run({ name: 'odd-name-corrected', steps: [...START, odd, say('No, Trevor Johnson.', { calls: save({ customerName: 'Trevor Johnson' }) }), ...END] });
    expect(heard(call).some((line) => line.includes(MISHEARD_LINES.customerName))).toBe(false);
    expect(call.finalContext.values.customerName).toBe('Trevor Johnson');
  });
});
