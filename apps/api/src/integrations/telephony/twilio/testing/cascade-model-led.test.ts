/**
 * MODEL-LED MODE (CASCADE_LEAD=model): one lead model writes the reply on every caller turn, the clerk checks each
 * sentence before any audio, and the greeting, the read-back and the closing stay the clerk's. SIMULATION ONLY.
 */

import { describe, expect, it } from 'vitest';

import { leadNote, leadPrompt } from '../../../cascade/cascade-prompt';
import type { IntakeSnapshot } from '../../../../conversation/intake';
import { asksForNumber } from '../cascade-voice.gateway';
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

/** The vehicle is asked for and never given: each time, the caller asks back. The clerk's plan gives it up; the close does not. */
const VEHICLE_NEVER_ANSWERED: Scenario = {
  name: 'lead-vehicle-never-answered',
  steps: [
    say("Hi, I need a tow. My car won't start and it can't move.", { calls: save({ serviceType: 'tow', vehicleCondition: "won't start", vehicleMovable: false }) }),
    say("I'm at 3114 Holloway Street.", { calls: save({ location: '3114 Holloway Street' }) }),
    say('Why do you need that?'),
    say('Why does that matter?'),
    say('My name is Ali.', { calls: save({ customerName: 'Ali' }) }),
    say('Yes, it is.', { calls: save({ callerIdConfirmed: true }) }),
    say('What did I just tell you?'),
    say("It's a Honda Civic.", { calls: save({ vehicleMake: 'Honda', vehicleModel: 'Civic' }) }),
    say("Yes, that's right.", { calls: confirm }),
  ],
};

describe('model-led mode', () => {
  it('a plain call makes its lead, with the lead model writing the replies and the clerk the read-back and the closing', async () => {
    const call = await run(PLAIN_TOW);
    expect(checkCascadeCall(call, PLAIN_TOW).map(describeCascadeViolation)).toEqual([]);
    expect(call.lead).not.toBeNull();
    // Asked at the turn's end, or early (while the turn was still being judged over): with the extra wait before a
    // turn ends (CASCADE_TURN_HOLD_MS), more of the replies are the early request's.
    const lead = journalled(call, 'text', 'request').filter((one) => one.kind === 'lead' || one.kind === 'lead again' || one.kind === 'lead early');
    expect(lead.length).toBeGreaterThanOrEqual(3);
    expect(call.receptionist.filter((line) => line.kind === 'model').length).toBeGreaterThanOrEqual(3);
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

  it('the callback number has one owner: the lead model never asks for it, and the clerk does', async () => {
    const call = await run(PLAIN_TOW, { faults: { asksNumber: 1 } });
    expect(journalled(call, 'cascade', 'refused').some((one) => /callback number, which the clerk asks itself/.test(String(one.why)))).toBe(true);
    // No sentence of the lead model's about a number was heard.
    expect(call.receptionist.some((line) => /what number should we call you on/.test(line.text))).toBe(false);
    expect(call.lead).not.toBeNull();
  });

  it('a question about a phone number is told from one about a house or exit number', () => {
    for (const one of ['And what number should we call you on?', "What's the best number to reach you?", 'Is this number okay to call you back on?', 'Can I get a phone number for you?', 'Should they use a different number?']) expect(asksForNumber(one), one).toBe(true);
    for (const one of ["What's the house number?", 'Which exit number are you near?', 'What street are you on?', 'The team will call the number you rang from.', "What's the number on the building?"]) expect(asksForNumber(one), one).toBe(false);
  });

  it('the lead request is begun at our turn end and kept when the settled words and the note are the same', async () => {
    const call = await run(PLAIN_TOW);
    const early = journalled(call, 'text', 'request').filter((one) => one.kind === 'lead early');
    const outcomes = journalled(call, 'cascade', 'early');
    expect(early.length).toBeGreaterThan(0);
    expect(outcomes.some((one) => one.kept === true)).toBe(true);
    // One reply a caller turn at most, kept or not: an early request given up is never heard.
    expect(checkCascadeCall(call, PLAIN_TOW).map(describeCascadeViolation)).toEqual([]);
    expect(call.lead).not.toBeNull();
  });

  it('no call closes with a required detail missing before the caller has had two fair chances to give it', async () => {
    const call = await run(VEHICLE_NEVER_ANSWERED);
    // The plan had given the vehicle up and the read-back was due: the clerk checked the list first.
    const held = journalled(call, 'cascade', 'close check');
    expect(held.length).toBeGreaterThan(0);
    expect(held[0]!.missing).toBe('vehicle');
    // The read-back comes only after the vehicle is in, and has it.
    const readBack = call.receptionist.find((line) => /Is all that right\?|Does that sound right\?|Did I get all that right\?|Are those details right\?|So, is everything right\?/.test(line.text));
    expect(readBack?.text).toMatch(/Civic/);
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
    // Written before the caller's last line, and says so; the last line wins.
    expect(note).toMatch(/written before the caller's last line/);
    expect(note).toMatch(/they win over it/);
  });

  it('the callback number is not on the lead model’s list, and the prompt says never to ask for it', () => {
    expect(leadPrompt(facts)).toMatch(/Never ask for a phone number/);
    expect(leadPrompt(facts)).toMatch(/The last line wins over the note/);
    expect(leadPrompt(facts)).not.toMatch(/never by saying it back/);
    const state = {
      status: 'collecting',
      collected: { serviceType: 'tow', customerPhone: '+18175550100' },
      missing: ['customerPhone'],
      phoneConfirmed: false,
      nextAction: 'CONFIRM_CALLBACK_NUMBER',
      topic: 'callback_number',
      needed: [{ topic: 'callback_number', asked: 0 }],
      ask: 'Ask if this number is the best one. Say it like: "Is this the best number to call you back on?"',
      doNotAsk: [],
    } as unknown as IntakeSnapshot;
    const note = leadNote(state, { words: 'My name is Ali.' });
    expect(note).not.toMatch(/Still missing/);
    expect(note).not.toMatch(/Is this the best number/);
    expect(note).toMatch(/the clerk asks it itself, right after your words/);
    expect(note).toMatch(/ask nothing/);
  });

  it('with the read-back due and a detail missing, the note names the single detail to get', () => {
    const state = { status: 'collecting', collected: { serviceType: 'tow' }, missing: ['location'], phoneConfirmed: true, nextAction: 'CONFIRM_DETAILS', topic: 'details', needed: [], ask: 'Read the details back.', doNotAsk: [] } as unknown as IntakeSnapshot;
    const note = leadNote(state, { words: 'Okay.', get: { topic: 'location', chances: 1, sample: 'Where are you right now?' } });
    expect(note).toMatch(/Still missing: where the vehicle is\./);
    expect(note).toMatch(/The call cannot close without one detail: where the vehicle is\. Get that one detail now, and ask for nothing else\./);
    expect(note).toMatch(/ask in a different, easier way/);
  });
});
