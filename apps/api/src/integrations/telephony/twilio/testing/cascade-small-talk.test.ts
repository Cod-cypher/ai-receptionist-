/**
 * A caller who only chats (CASCADE_SMALL_TALK and CASCADE_STAY_ON_QUESTION, `cascade/small-talk.ts`): the six turns
 * of real call babb4c39 (31 December 2026) as a simulated call, with the sentences the reply model wrote on that call
 * given back by a scripted model. SIMULATION ONLY: no model was asked anything.
 *
 *   CASCADE_LOGS=1 npx vitest run src/integrations/telephony/twilio/testing/cascade-small-talk.test.ts   shows each call
 */

import { describe, expect, it } from 'vitest';

import { DEFLECT_LINE, DOOR_LINE } from '../../../cascade/small-talk';
import { cascadeTranscript, checkCascadeCall } from './cascade-invariants';
import { runCascadeCall, understood, type CascadeSimulatedCall, type CascadeSimulationOptions } from './cascade-simulated-call';
import { save, say, type CallerStep } from './simulated-call';

/** What the caller said on the real call, and what the reply model wrote to it then. */
const SIX: Array<{ caller: string; kind: 'complaint' | 'question'; wrote: string }> = [
  { caller: 'Very mysterious you are. Then.', kind: 'complaint', wrote: 'Fair enough.' },
  { caller: "Who are you? What's your name?", kind: 'question', wrote: "I'm the receptionist for Liberty Towing, and my name isn't available." },
  { caller: "You're very mysterious. Should I say that? Very mysterious with the way you talk.", kind: 'complaint', wrote: "I'm calm and brief so the team can handle your call quickly." },
  { caller: "That's actually crazy. Which model are you, by the way?", kind: 'question', wrote: "I'm not a specific tow truck model, just our receptionist on this line." },
  { caller: 'I need... I I just wanna maybe chat for a bit. Is that fine with you?', kind: 'question', wrote: "Yeah, that's fine, you can chat for a bit." },
  { caller: 'So who do you think killed Bill Clinton?', kind: 'question', wrote: "I'm not sure who killed Bill Clinton, and the team can tell you." },
];
const sixSteps = (): CallerStep[] => SIX.map((one) => say(one.caller, { calls: understood('none', one.kind) }));
const wrote = (said: string, retry: boolean): string | null => (retry ? null : (SIX.find((one) => one.caller === said)?.wrote ?? null));

async function run(name: string, steps: CallerStep[], settings: CascadeSimulationOptions['settings'], more: Partial<CascadeSimulationOptions> = {}): Promise<CascadeSimulatedCall> {
  const scenario = { name, steps: [...steps, { kind: 'silent' as const, ms: 1_500 }, { kind: 'hangup' as const }] };
  const call = await runCascadeCall(scenario, { seed: 1, judge: 'rules', settings, replies: wrote, ...more });
  if (process.env.CASCADE_LOGS) console.log(`${name}\n${cascadeTranscript(call)}\n`);
  return call;
}
const heardAfter = (call: CascadeSimulatedCall, turn: number) => call.receptionist.filter((line) => line.turn === turn).map((line) => line.heard).join(' ');


const BOTH = { smallTalk: true, stayOnQuestion: true };
const questions = (call: CascadeSimulatedCall, turns: number): string[] => Array.from({ length: turns }, (_, i) => heardAfter(call, i + 1).match(/[^.!?]*\?/g)?.at(-1)?.trim() ?? '');
/** The model wrote the same on its second try: the worst case, where only the code's own lines are left. */
const wroteTwice = (said: string): string | null => SIX.find((one) => one.caller === said)?.wrote ?? null;

describe('the six turns of real call babb4c39', () => {
  it('with both settings off: the call as it was heard, bad replies and all', async () => {
    const call = await run('six turns, off', sixSteps(), {}, { replies: wroteTwice });
    expect(heardAfter(call, 2)).toContain("my name isn't available");
    expect(heardAfter(call, 4)).toContain('tow truck model');
    expect(heardAfter(call, 6)).toContain('the team can tell you');
    // A question after every reply, and three different ones: what they need, where they are, the vehicle.
    const asked = questions(call, 6);
    expect(asked.every(Boolean)).toBe(true);
    expect(asked[0]).toMatch(/tow/);
    expect(asked[3]).toMatch(/where/i);
    expect(asked[5]).toMatch(/vehicle|make and model/i);
  });

  it('who it is and what it is are said by the code, with the business\'s name, and no model is asked', async () => {
    const asked: string[] = [];
    const call = await run('six turns, small talk', sixSteps(), { smallTalk: true }, { replies: (said: string, retry: boolean) => (asked.push(said), wrote(said, retry)) });
    expect(heardAfter(call, 2)).toMatch(/^I'm Liberty Towing's virtual receptionist\./);
    expect(heardAfter(call, 4)).toContain("I'm an AI receptionist for Liberty Towing, I take the calls and pass the details on to the team.");
    expect(asked).not.toContain(SIX[1]!.caller);
    expect(asked).not.toContain(SIX[3]!.caller);
    const all = SIX.map((_, i) => heardAfter(call, i + 1)).join(' ');
    expect(all).not.toMatch(/my name|calm and brief|truck model|the team can tell you/);
    expect(checkCascadeCall(call, { name: 'six turns, small talk', steps: [] })).toEqual([]);
  });

  it('a sentence about its own manner, or one that offers the team for the news, is refused; written again; then the code\'s line', async () => {
    const call = await run('six turns, the model wrong twice', sixSteps(), { smallTalk: true }, { replies: wroteTwice });
    expect(heardAfter(call, 3)).not.toContain('calm and brief');
    expect(heardAfter(call, 6)).toContain(DEFLECT_LINE);
    expect(heardAfter(call, 6)).not.toMatch(/team/);
    const refused = (call.journal?.entries ?? []).filter((entry) => entry.source === 'cascade' && entry.name === 'refused').map((entry) => (entry.data as { why: string }).why);
    expect(refused.filter((why) => /own name or manner/.test(why))).toHaveLength(2);
    expect(refused.filter((why) => /not about a vehicle/.test(why))).toHaveLength(2);
  });

  it('with the question paced too: answers alone, the same question led back to, then the door left open, and no more asking', async () => {
    const call = await run('six turns, both', sixSteps(), BOTH, { replies: wroteTwice });
    const asked = questions(call, 6);
    // 1: the answer alone. 2: led back to what they need. 3: alone. 4: led back, the same question. 5: the door. 6: alone.
    expect(asked[0]).toBe('');
    expect(heardAfter(call, 2)).toBe("I'm Liberty Towing's virtual receptionist. Whenever you're ready, is it a tow you need, or something else?");
    // The same first question again, and nothing that takes a car or a fault for granted: none was mentioned.
    expect(asked[3]).toBe('No rush, but is it a tow you need, or something else?');
    expect(SIX.map((_, i) => heardAfter(call, i + 1)).join(' ')).not.toMatch(/the car|wrong with/i);
    expect(heardAfter(call, 5)).toContain(`Yeah, that's fine, you can chat for a bit. ${DOOR_LINE}`);
    expect(heardAfter(call, 6)).toMatch(new RegExp(`${DEFLECT_LINE}$`));
    // Never where they are, never the vehicle: nothing about a job was said.
    expect(asked.join(' ')).not.toMatch(/where are you|make and model|vehicle\?/i);
    const paces = (call.journal?.entries ?? []).filter((entry) => entry.source === 'cascade' && entry.name === 'chat pace').map((entry) => (entry.data as { pace: string }).pace);
    expect(paces).toEqual(['alone', 'bridge', 'alone', 'bridge', 'door', 'alone']);
    expect(checkCascadeCall(call, { name: 'six turns, both', steps: [] })).toEqual([]);
  });

  it('the numbers are the settings\': led back once only with CASCADE_STAY_NO_JOB_ASKS=1', async () => {
    const call = await run('six turns, one ask', sixSteps(), { ...BOTH, stayNoJobAsks: 1 }, { replies: wroteTwice });
    expect(questions(call, 6).filter((one) => /tow|car/.test(one))).toHaveLength(1);
  });
});

const CHAT = ['Nice weather out there, huh.', 'Do you like music?', 'I had pasta for lunch.', 'My cousin plays the drums.', 'Do you ever sleep?', 'The game last night was wild.', 'What do you think about aliens?', 'I like your voice.', 'Do you have a favourite food?', 'My dog is called Biscuit.'];
const chatSteps = (n: number): CallerStep[] => CHAT.slice(0, n).map((text) => say(text, { calls: understood('none', text.endsWith('?') ? 'question' : 'small_talk') }));
const light = (said: string): string | null => (CHAT.includes(said) ? 'Ha, fair enough.' : null);
const JOB = say("My car died, I'm at 3114 Holloway Street.", { calls: [...save({ serviceType: 'tow', vehicleCondition: 'died', location: '3114 Holloway Street' }), ...understood('detail')] });

describe('a job is known, and the caller chats', () => {
  it('off: a different question after every second line of chat', async () => {
    const call = await run('job then chat, off', [JOB, ...chatSteps(8)], {}, { replies: light });
    const asked = questions(call, 9).slice(1);
    expect(asked.every(Boolean)).toBe(true);
    expect(asked.some((one) => /name|speaking with/i.test(one))).toBe(true);
  });

  it('on: the open question stays, on every other reply, three times, the last of them plainly; then the next one', async () => {
    const call = await run('job then chat, on', [JOB, ...chatSteps(10)], BOTH, { replies: light });
    const asked = questions(call, 11).slice(1);
    expect(asked.filter((_, i) => i % 2 === 0)).toEqual(['', '', '', '', '']);
    const [first, second, third, fourth] = asked.filter((_, i) => i % 2 === 1);
    for (const one of [first, second, third]) expect(one).toMatch(/vehicle|make and model/i);
    // In other words each time, and never the same question word for word twice.
    expect(new Set([first, second, third]).size).toBe(3);
    expect(third).not.toMatch(/ready|rush/i);
    expect(fourth).toMatch(/roll|move/i);
    expect(checkCascadeCall(call, { name: 'job then chat, on', steps: [] })).toEqual([]);
  });

  it('an answer in the middle of the chat is taken, and the pace starts again on the next question', async () => {
    const steps = [JOB, ...chatSteps(3), say("It's a Honda Accord.", { calls: [...save({ vehicleMake: 'Honda', vehicleModel: 'Accord' }), ...understood('detail')] }), ...chatSteps(5).slice(3)];
    const call = await run('job, chat, answer, chat', steps, BOTH, { replies: light });
    const asked = questions(call, steps.length);
    expect(asked[4]).toMatch(/roll|move/i);
    expect(asked[5]).toBe('');
  });
});

describe('the old fault does not come back (real call abfbb3e4: what they need asked six times)', () => {
  it.each([{}, BOTH])('%j: a caller who says yes to a tow that is never saved is not asked one thing more than twice in a row', async (settings) => {
    const yeses = Array.from({ length: 7 }, () => say('Yeah, I need a tow.', { calls: understood('none', 'small_talk') }));
    const call = await run('yes to a tow, never saved', yeses, settings, { replies: () => 'Sure thing.' });
    const topics = questions(call, 7).map((one) => (/roll|move/i.test(one) ? 'move' : /where/i.test(one) ? 'where' : /vehicle|make and model/i.test(one) ? 'vehicle' : /wrong/i.test(one) ? 'wrong' : /tow|car\?/i.test(one) ? 'need' : one));
    for (const topic of new Set(topics)) expect(topics.filter((one) => one === topic).length, topic).toBeLessThanOrEqual(2);
  });

  it('a caller who only chats, for ten lines: what they need is put twice, then never again', async () => {
    const call = await run('ten lines of chat', chatSteps(10), BOTH, { replies: light });
    const asked = questions(call, 10).filter(Boolean);
    expect(asked).toHaveLength(2);
    expect(SIX.length + (call.journal?.entries.length ?? 0)).toBeGreaterThan(0);
    expect(SIX.map((_, i) => heardAfter(call, i + 1)).join(' ').split(DOOR_LINE)).toHaveLength(2);
  });
});
