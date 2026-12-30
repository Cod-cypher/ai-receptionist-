/**
 * The clerk leads (LONG RUN Part 3, items 12 to 16): an answer, a detail or an acknowledgement is met with the clerk's
 * own line, chosen after the turn's details are saved, with no reply model; a question, a complaint or small talk gets
 * one sentence from the model that asks nothing, and the clerk's line after it. SIMULATION ONLY.
 */

import { describe, expect, it } from 'vitest';

import { ASK_PHRASINGS } from '../../../../conversation/next-action';
import { questionsIn } from '../../../../conversation/response-check';
import { HOLD_LINES, ACK_LINES } from '../../../cascade/cascade-prompt';
import { cascadeTranscript, checkCascadeCall, describeCascadeViolation } from './cascade-invariants';
import { runCascadeCall, type CascadeSimulatedCall, type CascadeSimulationOptions } from './cascade-simulated-call';
import { A_2016, PLAIN_TOW, confirm, save, say, type Scenario } from './simulated-call';

const LOGS = Boolean(process.env.CASCADE_LOGS);

async function run(scenario: Scenario, options: Partial<CascadeSimulationOptions> = {}): Promise<CascadeSimulatedCall> {
  const call = await runCascadeCall(scenario, { seed: 1, logs: LOGS, ...options });
  if (LOGS) console.log(`${scenario.name}\n${cascadeTranscript(call)}`);
  expect(checkCascadeCall(call, scenario).map(describeCascadeViolation)).toEqual([]);
  return call;
}

const journalled = (call: CascadeSimulatedCall, source: string, name: string) =>
  (call.journal?.entries ?? []).filter((entry) => entry.dir === 'out' && entry.source === source && entry.name === name).map((entry) => entry.data as Record<string, unknown>);
const said = (call: CascadeSimulatedCall) => call.receptionist.filter((line) => line.kind !== 'filler' && line.kind !== 'greeting');

/** A call with lines the model answers: a why, a complaint, small talk. */
const ASKS_AND_ANSWERS: Scenario = {
  name: 'clerk-asks-and-answers',
  steps: [
    say("Hi, I need a tow. My car won't start.", { calls: save({ serviceType: 'tow', vehicleCondition: "won't start" }) }),
    say('Why do you need that?'),
    say("I'm at 3114 Holloway Street.", { calls: save({ location: '3114 Holloway Street' }) }),
    say('You people are so slow, honestly.'),
    say("It's a Honda Civic.", { calls: save({ vehicleMake: 'Honda', vehicleModel: 'Civic' }) }),
    say("How's your day going, by the way?"),
    say('My name is Ali.', { calls: save({ customerName: 'Ali' }) }),
    A_2016,
    say('Yes, it is.', { calls: save({ callerIdConfirmed: true }) }),
    say("Yes, that's right.", { calls: confirm }),
  ],
};

describe('the clerk leads (LONG RUN Part 3)', () => {
  it('item 12: answers and details get the clerk’s own line, with no reply model, chosen after the details are saved', async () => {
    const call = await run(PLAIN_TOW);
    expect(call.text.filter((request) => request.kind === 'reply')).toEqual([]);
    expect(call.lead).not.toBeNull();
    // Every detail turn was read before its line was chosen (or the clerk's readers had it already).
    const waited = journalled(call, 'cascade', 'clerk waited');
    expect(waited.every((one) => one.read === true)).toBe(true);
  });

  it('item 13: a question, a complaint or small talk gets one sentence from the model that asks nothing, then the clerk’s line', async () => {
    const call = await run(ASKS_AND_ANSWERS);
    const models = said(call).filter((line) => line.kind === 'model');
    expect(models.length).toBeGreaterThanOrEqual(2);
    for (const line of models) {
      // The model's sentence first, with no question in it; then the clerk's line.
      const first = /^.*?[.!?](?=\s|$)/.exec(line.text)?.[0] ?? line.text;
      expect(first, line.text).not.toMatch(/\?$/);
    }
    // The model was asked only on those turns: the why, the complaint, the small talk.
    const asked = new Set(call.text.filter((request) => request.kind === 'reply').map((request) => request.said));
    for (const words of asked) expect(words ?? '', String(words)).toMatch(/why|slow|day going/i);
    expect(call.lead).not.toBeNull();
  });

  it('item 14: the clerk asks in its own wordings, after what was just given is said back, and never the same wording twice running', async () => {
    const call = await run(ASKS_AND_ANSWERS);
    const lines = said(call).map((line) => line.text);
    expect(lines.some((line) => Object.values(ASK_PHRASINGS).flat().some((ask) => line.endsWith(ask)))).toBe(true);
    expect(journalled(call, 'cascade', 'said back').length).toBeGreaterThan(0);
    for (let i = 1; i < lines.length; i += 1) expect(lines[i]).not.toBe(lines[i - 1]);
  });

  it('item 15: a stored acknowledgement as soon as a detail turn’s words are in, never the same twice running, none before an answer to a question or complaint', async () => {
    const call = await run(ASKS_AND_ANSWERS);
    const acks = journalled(call, 'cascade', 'ack');
    expect(acks.length).toBeGreaterThan(2);
    for (const ack of acks) expect([...ACK_LINES, ...HOLD_LINES]).toContain(ack.text);
    for (let i = 1; i < acks.length; i += 1) expect(acks[i]!.text).not.toBe(acks[i - 1]!.text);
    const words = new Map(journalled(call, 'cascade', 'words').map((one) => [Number(one.turn), String(one.words)]));
    for (const ack of acks) expect(words.get(Number(ack.turn)) ?? '').not.toMatch(/\?|slow|day going/);
    // Heard before the line: the acknowledgement is the first thing on its turn.
    for (const ack of acks) {
      const first = call.receptionist.find((line) => line.turn === Number(ack.turn));
      expect(first?.text).toBe(ack.text);
    }
  });

  it('item 16: several details in one turn are all saved, and the next question is about something they did not say', async () => {
    const scenario: Scenario = {
      name: 'several-details-at-once',
      steps: [
        say('I need a tow, my name is Mike, my Honda Civic broke down on I-95 at exit 12.', {
          calls: save({ serviceType: 'tow', customerName: 'Mike', vehicleMake: 'Honda', vehicleModel: 'Civic', vehicleCondition: 'broke down', location: 'I-95 at exit 12' }),
        }),
        { kind: 'hangup' },
      ],
    };
    const call = await run(scenario);
    expect(call.finalContext.values).toMatchObject({ serviceType: 'tow', customerName: 'Mike', vehicleMake: 'Honda', vehicleModel: 'Civic' });
    expect(String(call.finalContext.values.location)).toMatch(/I-95/);
    const next = said(call).find((line) => line.turn === 1);
    expect(next).toBeDefined();
    const topics = questionsIn(next!.text).flatMap((question) => question.topics);
    for (const topic of ['service', 'name', 'vehicle', 'location']) expect(topics, next!.text).not.toContain(topic);
  });
});
