/**
 * MODEL-LED MODE (CASCADE_LEAD=model): one lead model writes the reply on every caller turn, the clerk checks each
 * sentence before any audio, and the greeting, the read-back and the closing stay the clerk's. SIMULATION ONLY.
 */

import { describe, expect, it } from 'vitest';

import { leadNote, leadPrompt } from '../../../cascade/cascade-prompt';
import type { IntakeSnapshot } from '../../../../conversation/intake';
import { cascadeTranscript, checkCascadeCall, describeCascadeViolation } from './cascade-invariants';
import { runCascadeCall, type CascadeSimulatedCall, type CascadeSimulationOptions } from './cascade-simulated-call';
import { A_2016, PLAIN_TOW, confirm, save, say, type Scenario } from './simulated-call';

const LOGS = Boolean(process.env.CASCADE_LOGS);

async function run(scenario: Scenario, options: Partial<CascadeSimulationOptions> = {}): Promise<CascadeSimulatedCall> {
  const call = await runCascadeCall(scenario, { seed: 1, logs: LOGS, ...options, settings: { lead: 'model', ...(options.settings ?? {}) } });
  if (LOGS) console.log(`${scenario.name}\n${cascadeTranscript(call)}`);
  return call;
}

const journalled = (call: CascadeSimulatedCall, source: string, name: string) =>
  (call.journal?.entries ?? []).filter((entry) => entry.dir === 'out' && entry.source === source && entry.name === name).map((entry) => entry.data as Record<string, unknown>);

const ASKS_AND_ANSWERS: Scenario = {
  name: 'lead-asks-and-answers',
  steps: [
    say("Hi, I need a tow. My car won't start.", { calls: save({ serviceType: 'tow', vehicleCondition: "won't start" }) }),
    say('Why do you need that?'),
    say("I'm at 3114 Holloway Street.", { calls: save({ location: '3114 Holloway Street' }) }),
    say('You people are so slow, honestly.'),
    say("It's a Honda Civic.", { calls: save({ vehicleMake: 'Honda', vehicleModel: 'Civic' }) }),
    say('My name is Ali.', { calls: save({ customerName: 'Ali' }) }),
    A_2016,
    say('Yes, it is.', { calls: save({ callerIdConfirmed: true }) }),
    say("Yes, that's right.", { calls: confirm }),
  ],
};

describe('model-led mode', () => {
  it('a plain call makes its lead, with the lead model writing the replies and the clerk the read-back and the closing', async () => {
    const call = await run(PLAIN_TOW);
    expect(checkCascadeCall(call, PLAIN_TOW).map(describeCascadeViolation)).toEqual([]);
    expect(call.lead).not.toBeNull();
    const lead = journalled(call, 'text', 'request').filter((one) => one.kind === 'lead' || one.kind === 'lead again');
    expect(lead.length).toBeGreaterThanOrEqual(3);
    // The read-back is the clerk's line, word for word, and the goodbye is said.
    expect(call.receptionist.some((line) => /Is all that right\?|Does that sound right\?|Did I get all that right\?|Are those details right\?|So, is everything right\?/.test(line.text))).toBe(true);
    expect(call.receptionist.at(-1)?.kind).toBe('goodbye');
  });

  it('nothing waits in front of the lead model: no acknowledgement, no filler, no wait for the read', async () => {
    const call = await run(PLAIN_TOW);
    expect(journalled(call, 'cascade', 'ack')).toEqual([]);
    expect(journalled(call, 'cascade', 'filler').filter((one) => one.kind !== 'late' && one.kind !== 'stall')).toEqual([]);
    expect(journalled(call, 'cascade', 'clerk waited')).toEqual([]);
    const timings = journalled(call, 'cascade', 'timing');
    expect(timings.some((one) => one.path === 'lead')).toBe(true);
    expect(timings.every((one) => one.extractWaitMs === undefined)).toBe(true);
  });

  it('questions and complaints are answered by the lead model, and the call still makes its lead', async () => {
    const call = await run(ASKS_AND_ANSWERS);
    expect(checkCascadeCall(call, ASKS_AND_ANSWERS).map(describeCascadeViolation)).toEqual([]);
    expect(call.lead).not.toBeNull();
  });

  it('the clerk checks every sentence before any audio: one that breaks a rule is refused and written again', async () => {
    const call = await run(PLAIN_TOW, { faults: { breaksRules: 1 } });
    expect(journalled(call, 'cascade', 'refused').length).toBeGreaterThan(0);
    expect(call.lead).not.toBeNull();
  });

  it('clerk-led stays the default', async () => {
    const call = await runCascadeCall(PLAIN_TOW, { seed: 1 });
    expect(journalled(call, 'text', 'request').filter((one) => String(one.kind).startsWith('lead'))).toEqual([]);
  });
});

describe('the lead model’s prompt and the clerk’s note', () => {
  const facts = { name: 'Liberty Towing', serviceAreas: ['Dallas'], services: ['towing'], businessHoursText: '' };

  it('the prompt carries the brief’s rules', () => {
    const prompt = leadPrompt(facts);
    for (const rule of [/Answer a question directly/, /Own a complaint/, /what is wrong before asking for anything else/, /One thing at a time/, /Never promise a price, an arrival time, or that a truck is coming/, /Never say you have everything/, /check the caller is safe/, /did not catch something/, /Never repeat a sentence/]) expect(prompt).toMatch(rule);
  });

  it('the note says what is saved (sure and unsure), what is missing in order with its asks, and what the clerk wants next', () => {
    const state = {
      status: 'collecting',
      collected: { serviceType: 'tow', customerName: 'Travel', customerPhone: '+18175550100' },
      missing: [],
      locationStatus: 'missing',
      phoneConfirmed: false,
      urgent: false,
      acknowledgeUrgency: false,
      callbackRaised: false,
      nextAction: 'ASK_LOCATION',
      topic: 'location',
      needed: [
        { topic: 'location', asked: 1 },
        { topic: 'vehicle', asked: 0 },
      ],
      ask: 'Ask where the vehicle is. Say it like: "Where are you right now?"',
      doNotAsk: ['service'],
      unsure: ['customerName'],
    } as unknown as IntakeSnapshot;
    const note = leadNote(state, { words: 'Can you hear me?' });
    expect(note).toMatch(/Saved: help needed: tow/);
    expect(note).toMatch(/not clearly heard: name: Travel/);
    expect(note).toMatch(/Still missing, most important first: where the vehicle is \(asked 1 time\); the vehicle/);
    expect(note).toMatch(/The clerk's next item: Ask where the vehicle is\. \(why: so the driver can find you\)/);
    expect(note).toMatch(/Nothing has gone to the towing team yet/);
    expect(note).toMatch(/THE CALLER JUST SAID: "Can you hear me\?"/);
  });
});
