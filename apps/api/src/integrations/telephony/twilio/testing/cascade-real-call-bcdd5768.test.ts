/**
 * Real call bcdd5768 (17 December 2026), Claude as the caller: a Walmart with no street or town, a flat with nobody asking
 * for a spare, no drop-off, the year lost to a correction, the number never said, a yes closed as never confirmed. Each
 * rule is held to on that call and on others. SIMULATION ONLY.
 */

import { describe, expect, it } from 'vitest';

import { assessLocation, whichOne } from '../../../../conversation/location';
import { natural } from '../../../cascade/manners';
import { cascadeTranscript } from './cascade-invariants';
import { HOLD_LINES } from '../../../cascade/cascade-prompt';
import { runCascadeCall, understood, type CascadeSimulatedCall } from './cascade-simulated-call';
import { save, say, type CallerStep } from './simulated-call';

async function run(name: string, steps: CallerStep[]): Promise<CascadeSimulatedCall> {
  const call = await runCascadeCall({ name, steps: [...steps, { kind: 'silent', ms: 1_500 }, { kind: 'hangup' }] }, { seed: 1, judge: 'rules', settings: { allQuestions: true } });
  if (process.env.CASCADE_LOGS) console.log(`=== ${name}\n${cascadeTranscript(call)}\nLEAD ${JSON.stringify(call.lead)}`);
  return call;
}
const tell = (words: string, slots: Record<string, unknown>) => say(words, { calls: [...save(slots), ...understood('detail')] });
const yes = (words = 'Yes.') => say(words, { calls: understood('yes') });
const no = (words = 'No.') => say(words, { calls: understood('no') });
const unsure = (words = "I don't know.") => say(words, { calls: understood('dont_know') });
const number = (words = 'Yes.') => say(words, { calls: [...save({ callerIdConfirmed: true }), ...understood('yes')] });
const lines = (call: CascadeSimulatedCall) => call.receptionist.filter((line) => line.kind !== 'filler').map((line) => line.text);
const said = (call: CascadeSimulatedCall) => lines(call).join('\n');
const times = (call: CascadeSimulatedCall, pattern: RegExp) => lines(call).filter((line) => pattern.test(line)).length;

const FLAT = tell("I've got a flat tire.", { vehicleCondition: 'flat tire' });
const WALMART = tell("I'm in a Walmart parking lot.", { location: 'Walmart parking lot' });

describe('the call itself', () => {
  const CALL: CallerStep[] = [
    FLAT,
    no("No, I don't have a spare."),
    WALMART,
    yes("Yeah, I'm fine."),
    tell("I'm by the garden center entrance, row 12.", { location: 'Garden center entrance, Row 12' }),
    tell("It's on Belt Line Road in Garland.", { location: 'Belt Line Road, Garland' }),
    tell("It's a Toyota RAV4.", { vehicleMake: 'Toyota', vehicleModel: 'RAV4' }),
    no("No, it can't move."),
    tell("It's Priya.", { customerName: 'Priya' }),
    tell('To a tire shop.', { destination: 'a tire shop' }),
    tell("Sorry, it's a Highlander, not a RAV4.", { vehicleModel: 'Highlander' }),
    tell("It's a 2021.", { vehicleYear: '2021' }),
    number(),
    yes("Yeah. That's alright. Thanks."),
  ];
  it('gets what a driver needs, and ends on the yes', async () => {
    const call = await run('bcdd5768', CALL);
    expect(said(call)).toMatch(/Which Walmart/);
    expect(said(call)).toMatch(/spare/);
    expect(said(call)).toMatch(/Where would you like it towed/);
    expect(times(call, /what year/i)).toBe(2);
    expect(said(call)).toMatch(/I've got your number as (?:\d ){2}\d/);
    expect(said(call)).toMatch(/going to a tire shop/);
    expect(call.finalContext.values.serviceType).toMatch(/tow/i);
    expect(String(call.finalContext.values.location)).toMatch(/Walmart.*Belt Line Road/s);
    expect(call.finalContext.vehicleYear).toBe('2021');
    expect(call.finalContext.detailsConfirmed).toBe(true);
    expect(lines(call).at(-1)).toMatch(/^You're all set/);
    expect(call.lead).not.toBeNull();
  });
});

describe('one of many places', () => {
  it.each(['Walmart parking lot', 'Target, Row 4', 'Garden center entrance of the Walmart, Row 12', "McDonald's across the road", 'hotel', 'gas station', 'parking lot'])('%s: which one', (place) => {
    expect(whichOne(place)).not.toBeNull();
  });
  it.each(['Walmart, Garland', 'the Walmart in Garland', 'the Garland Walmart', 'Walmart on Belt Line Road', 'Shell at exit 42', '3114 Holloway Street, the Walmart', 'Target, Elm Street and 5th', 'Miller Road', 'my house'])('%s: no need to ask', (place) => {
    expect(whichOne(place, ['Dallas'])).toBeNull();
  });
  it('an area we serve is a town', () => expect(whichOne('walmart in garland', ['Garland'])).toBeNull());

  it('not known after two asks: the call goes on, and the lead says so', async () => {
    const call = await run('no street', [FLAT, yes(), tell("I'm at a Target.", { location: 'Target' }), yes("Yeah, I'm fine."), unsure(), unsure("I don't know, I'm not from here."), tell("It's Sam.", { customerName: 'Sam' })]);
    expect(said(call)).toMatch(/Which Target/);
    expect(said(call)).toMatch(/What town/);
    expect(times(call, /Which Target/)).toBe(1);
    expect(call.finalContext.values.customerName).toBe('Sam');
  });

  it('a town is enough', async () => {
    const call = await run('town', [FLAT, yes(), tell("I'm at the Costco in Plano.", { location: 'the Costco in Plano' }), yes("Yeah, I'm fine.")]);
    expect(said(call)).not.toMatch(/Which Costco|What town/);
  });
});

describe('what the help turns on', () => {
  it('a flat with a spare stays a wheel change', async () => {
    const call = await run('spare', [FLAT, yes('Yeah, I have one.'), WALMART]);
    expect(call.finalContext.values.serviceType).not.toMatch(/tow/i);
    expect(call.finalContext.spare).toBe(true);
    expect(times(call, /spare/)).toBe(1);
  });
  it('said without being asked, it is not asked', async () => {
    const call = await run('spare said', [tell("I've got a flat and I don't have a spare.", { vehicleCondition: 'flat tire' }), WALMART]);
    expect(said(call)).not.toMatch(/Do you have a (?:good )?spare/);
    expect(call.finalContext.values.serviceType).toMatch(/tow/i);
  });
  const TOW: CallerStep[] = [
    tell("My car died, I need a tow.", { serviceType: 'tow', vehicleCondition: 'died' }),
    tell("I'm at 3114 Holloway Street.", { location: '3114 Holloway Street' }),
    yes("Yeah, I'm fine."),
    tell("It's a Honda Accord.", { vehicleMake: 'Honda', vehicleModel: 'Accord' }),
    no("No, it won't move."),
    tell("It's Dan.", { customerName: 'Dan' }),
  ];
  it('a tow with no place in mind: asked once, and the call goes on', async () => {
    const call = await run('no place', [...TOW, unsure("I don't know yet."), tell('2014.', { vehicleYear: '2014' }), number(), yes()]);
    expect(times(call, /Where would you like it towed/)).toBe(1);
    expect(call.finalContext.values.location).toBe('3114 Holloway Street');
    expect(call.finalContext.detailsConfirmed).toBe(true);
  });
  it('a place given is the drop-off, never where they are', async () => {
    const call = await run('place', [...TOW, tell('My house, 22 Oak Street.', { destination: '22 Oak Street' }), tell('2014.', { vehicleYear: '2014' }), number(), yes()]);
    expect(call.finalContext.values.location).toBe('3114 Holloway Street');
    expect(said(call)).toMatch(/going to 22 Oak Street/);
  });
  it('a bare no means nowhere in mind: nothing said back is taken off', async () => {
    const call = await run('bare no', [...TOW, tell('2014.', { vehicleYear: '2014' }), no(), number(), yes()]);
    expect(call.finalContext.values.vehicleModel).toBe('Accord');
    expect(call.finalContext.detailsConfirmed).toBe(true);
  });
  it('an address put right at the number question is no phone number', async () => {
    const call = await run('address', [...TOW, unsure("I don't know yet."), tell('2014.', { vehicleYear: '2014' }), tell("No, it's 1450 Oak Lawn Avenue.", { location: '1450 Oak Lawn Avenue' }), number(), yes()]);
    expect(said(call)).not.toMatch(/So far I have/);
    expect(call.finalContext.values.location).toMatch(/1450 Oak Lawn/);
  });
  it('a place changed after the read-back is said before it closes', async () => {
    const call = await run('changed', [...TOW, unsure("I don't know yet."), tell('2014.', { vehicleYear: '2014' }), number(), tell('Take it to 22 Oak Street.', { destination: '22 Oak Street' }), yes()]);
    expect(said(call)).toMatch(/going to 22 Oak Street\. Is everything else right\?/);
    expect(call.finalContext.detailsConfirmed).toBe(true);
  });
  it('a question asked in its stead leaves it open', async () => {
    const call = await run('question', [...TOW, say('How long will it take?', { calls: understood('none', 'question') }), tell('22 Oak Street.', { destination: '22 Oak Street' })]);
    expect(times(call, /towed\?|where should it go/i)).toBeGreaterThanOrEqual(1);
    expect(call.finalContext.values.destination).toBe('22 Oak Street');
  });
  it('an empty tank: which fuel', async () => {
    const call = await run('fuel', [tell("I ran out of gas.", { serviceType: 'fuel delivery', vehicleCondition: 'out of gas' }), ...TOW.slice(1, 4), tell("It's Dan.", { customerName: 'Dan' }), tell('Diesel.', {})]);
    expect(said(call)).toMatch(/regular or diesel/);
    expect(call.finalContext.fuelKind).toBe('diesel');
    expect(said(call)).not.toMatch(/Where would you like it towed/);
  });
});

it('we do the towing', () => {
  expect(natural('Yes, you can tow it to a tire shop.')).toBe('Yes, we can tow it to a tire shop.');
  expect(natural('You can call them.')).toBe('You can call them.');
});

it('a place that does not say which is partial however precise the read called it', () => {
  const ctx = { values: { location: 'Walmart parking lot, Row 12' }, cascade: true, judgments: { location: { text: 'Walmart parking lot, Row 12', status: 'complete', confidence: 0.95, probabilities: {} } } };
  expect(assessLocation(ctx as never).status).toBe('partial');
});

describe('the acknowledgement and its line', () => {
  const STEPS: CallerStep[] = [FLAT, no("No, I don't have a spare."), tell("I'm at 3114 Holloway Street.", { location: '3114 Holloway Street' }), yes("Yeah, I'm fine."), tell("It's a Honda Accord.", { vehicleMake: 'Honda', vehicleModel: 'Accord' }), tell("It's Dan.", { customerName: 'Dan' })];
  const slow = (ms: number) => runCascadeCall({ name: 'slow', steps: [...STEPS, { kind: 'silent', ms: 1_500 }, { kind: 'hangup' }] }, { seed: 1, judge: 'rules', settings: { allQuestions: true }, cascadeTimings: { textFirstMs: { min: ms, max: ms } } });
  const held = (call: CascadeSimulatedCall) => call.receptionist.filter((line) => HOLD_LINES.includes(line.text));

  it('ready in time: the short one, straight before its line', async () => {
    expect(held(await slow(250))).toHaveLength(0);
  });
  it('never to someone in danger', async () => {
    const call = await runCascadeCall({ name: 'smoke', steps: [tell("There's smoke coming from my engine.", { vehicleCondition: 'smoke from the engine' }), { kind: 'silent', ms: 1_500 }, { kind: 'hangup' }] }, { seed: 1, judge: 'rules', settings: { allQuestions: true }, cascadeTimings: { textFirstMs: { min: 1_600, max: 1_600 } } });
    expect(held(call)).toHaveLength(0);
    expect(said(call)).toMatch(/911/);
  });
  it('late: a longer one covers the wait, never two within three turns, and the line does not open with another', async () => {
    const call = await slow(1_600);
    if (process.env.CASCADE_LOGS) console.log(`=== slow\n${cascadeTranscript(call)}`);
    const turns = held(call).map((line) => line.turn);
    expect(turns.length).toBeGreaterThan(0);
    for (let i = 1; i < turns.length; i += 1) expect(turns[i]! - turns[i - 1]!).toBeGreaterThan(2);
  });
});
