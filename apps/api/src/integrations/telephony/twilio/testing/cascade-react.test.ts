/**
 * React first, then ask (CASCADE_REACT=on, `cascade/react.ts`), on whole simulated calls with a scripted reply model:
 * a reaction said in the acknowledgement's place, `none`, a reaction that is late, one refused by a check, a caller
 * who talks over one, and the fixed lines the model words. SIMULATION ONLY: no model was asked anything.
 *
 *   CASCADE_LOGS=1 npx vitest run src/integrations/telephony/twilio/testing/cascade-react.test.ts   shows each call
 */

import { describe, expect, it } from 'vitest';

import { GREETING_BACK_LINE, NOT_SURE_LINE, SORRY_LINE } from '../../../cascade/cascade-prompt';
import { mannersFaults, type SpokenTurn } from '../../../cascade/manners';
import { cascadeTranscript, checkCascadeCall } from './cascade-invariants';
import { createCascadeModels } from '../../../cascade/text-model.factory';
import type { TextModel } from '../../../cascade/text-model';
import { runCascadeCall, understood, type CascadeSimulatedCall, type CascadeSimulationOptions, type ScriptedReaction } from './cascade-simulated-call';
import { save, say, type CallerStep } from './simulated-call';

const tell = (words: string, slots: Record<string, unknown>, extra: Partial<Omit<Extract<CallerStep, { kind: 'say' }>, 'kind' | 'text'>> = {}) =>
  say(words, { calls: [...save(slots), ...understood('detail')], ...extra });
const yes = (words = 'Yes.') => say(words, { calls: understood('yes') });

const STORY = "I'm stuck on the highway with my kids and the car died.";
const KIDS = "That's a lot with the kids in the car.";
/** The story, whole or as the transcriber had it at the turn's end, a word or two short. */
const isStory = (said: string): boolean => said.startsWith("I'm stuck on the highway");

/** A tow call that opens with a story: the first line is the one a reaction is for. */
const steps = (first: CallerStep = tell(STORY, { serviceType: 'tow', vehicleCondition: 'died', vehicleType: 'car' })): CallerStep[] => [
  first,
  tell("I'm on I-95 at exit 42.", { location: 'I-95, exit 42' }),
  yes("Yes, we're off the road."),
  tell("It's a Honda Accord.", { vehicleMake: 'Honda', vehicleModel: 'Accord' }),
  tell('It rolls fine.', { vehicleMovable: true }),
  tell("It's Daniel.", { customerName: 'Daniel' }),
  tell("It's a 2014.", { vehicleYear: '2014' }),
  say('Yes.', { calls: [...save({ callerIdConfirmed: true }), ...understood('yes')] }),
  yes(),
];

type Reactions = (said: string) => ScriptedReaction | null;

async function run(name: string, reactions: Reactions | null, callSteps: CallerStep[] = steps(), more: Partial<CascadeSimulationOptions> = {}): Promise<CascadeSimulatedCall> {
  const scenario = { name, steps: [...callSteps, { kind: 'silent' as const, ms: 1_500 }, { kind: 'hangup' as const }] };
  const call = await runCascadeCall(scenario, { seed: 1, judge: 'rules', settings: { react: reactions !== null }, ...(reactions ? { reactions } : {}), ...more });
  if (process.env.CASCADE_LOGS) console.log(`${name}\n${cascadeTranscript(call)}\n${JSON.stringify(reactionsOf(call))}\n`);
  return call;
}

/** The journal's record of each reaction: what was asked, what came back, how long it took, and what became of it. */
const reactionsOf = (call: CascadeSimulatedCall) =>
  (call.journal?.entries ?? []).filter((entry) => entry.dir === 'out' && entry.source === 'cascade' && entry.name === 'reaction').map((entry) => entry.data as { turn: number; asked: string; wrote?: string | null; ms?: number; outcome: string; why?: string });
const wordedOf = (call: CascadeSimulatedCall) =>
  (call.journal?.entries ?? []).filter((entry) => entry.dir === 'out' && entry.source === 'cascade' && entry.name === 'worded').map((entry) => entry.data as { turn: number; kind: string; fixed: string; wrote: string | null; outcome: string; why?: string });
/** What the caller heard after their nth line, fillers and all, in order. */
const heardAfter = (call: CascadeSimulatedCall, turn: number) => call.receptionist.filter((line) => line.turn === turn).map((line) => line.heard).join(' ');
const turnsOf = (call: CascadeSimulatedCall, callSteps: CallerStep[]): SpokenTurn[] =>
  ['', ...callSteps.flatMap((step) => (step.kind === 'say' ? [step.text] : []))].map((caller, i) => ({ caller, said: heardAfter(call, i) }));
/** From the caller's last sound to the first thing they heard after a line: an acknowledgement, or the reply's first audio. */
const firstSoundMs = (call: CascadeSimulatedCall, turn: number): number => {
  const timing = call.timings.find((one) => one.turn === turn) as { ackPlayed?: number; fromLastSoundMs?: { firstFrameSent?: number } } | undefined;
  return Math.min(timing?.ackPlayed ?? Infinity, timing?.fromLastSoundMs?.firstFrameSent ?? Infinity);
};
/** All the caller heard, line by line. */
const heard = (call: CascadeSimulatedCall) => call.receptionist.map((line) => `[${line.turn}] ${line.kind}: ${line.heard}`);

describe('a reaction said', () => {
  it('is heard in the acknowledgement\'s place, and the clerk\'s own question follows it', async () => {
    const off = await run('story, setting off', null);
    const on = await run('story, a reaction', (said) => (isStory(said) ? { text: KIDS } : null));
    expect(heardAfter(on, 1)).toMatch(new RegExp(`^${KIDS.replace(/[.']/g, '\\$&')} `));
    // The same question, word for word, as without the setting; and the same call from there on.
    const question = (text: string) => text.match(/[^.!?]*\?$/)?.[0].trim();
    expect(question(heardAfter(on, 1))).toBe(question(heardAfter(off, 1)));
    expect(heardAfter(on, 1)).not.toMatch(/\b(?:Okay|Got it|Alright|Right)\./);
    expect(on.lead).not.toBeNull();
    expect(on.finalContext.values).toEqual(off.finalContext.values);
    expect(reactionsOf(on).filter((one) => one.outcome === 'said')).toEqual([expect.objectContaining({ turn: 1, asked: STORY, wrote: KIDS, outcome: 'said' })]);
    // Every rule of a call that held without the setting holds with it.
    expect(checkCascadeCall(on, { name: 'story', steps: steps() })).toEqual(checkCascadeCall(off, { name: 'story', steps: steps() }));
    expect(mannersFaults(turnsOf(on, steps()))).toEqual([]);
  });
});

describe('no reaction: the recorded acknowledgement, as without the setting', () => {
  let off: CascadeSimulatedCall;
  const same = async (name: string, reactions: Reactions, outcome: string, why?: RegExp) => {
    off ??= await run('story, setting off', null);
    const on = await run(name, reactions);
    // Line for line what the caller hears without the setting, and no later.
    expect(heard(on)).toEqual(heard(off));
    expect(on.finalContext.values).toEqual(off.finalContext.values);
    expect(firstSoundMs(on, 1)).toBeLessThanOrEqual(firstSoundMs(off, 1) + 300);
    const record = reactionsOf(on).filter((one) => one.turn === 1 && one.asked === STORY);
    expect(record.at(-1)).toMatchObject({ outcome });
    if (why) expect(record.at(-1)?.why).toMatch(why);
    return on;
  };

  it('the model says there is nothing to react to (`none`)', async () => {
    await same('story, none', () => ({ text: 'none' }), 'none');
  });

  it('the reaction is late: the acknowledgement is not kept waiting for it', async () => {
    await same('story, late', () => ({ text: KIDS, afterMs: 6_000 }), 'late');
  });

  it('the request fails', async () => {
    await same('story, failed', () => ({ text: KIDS, fails: true }), 'failed');
  });

  it.each([
    ['a question', 'Oh no, are the kids okay?', /a question/],
    ['advice', "Don't worry, stay in the car.", /don't worry|advice/i],
    ['a time', "That's rough, we'll be there soon.", /a time/],
    ['a promise of help, by the checks every model sentence has', 'Oh no, the team is dispatching a driver.', /promised a call or help/],
    ['their own words said back', 'Stuck on the highway with your kids.', /own words/],
    ['a call-centre phrase', "I understand, that's stressful.", /I understand/],
    ['too long', "Oh no, that sounds like a really rough night for you and the little ones out there.", /words/],
  ])('refused by a check: %s', async (_what, text, why) => {
    await same(`story, refused: ${text}`, () => ({ text }), 'refused', why);
  });
});

describe('a reaction and the caller', () => {
  it('talked over: the call goes on, nothing is lost, and nothing is left open', async () => {
    const over = [
      tell(STORY, { serviceType: 'tow', vehicleCondition: 'died', vehicleType: 'car' }),
      tell("I'm on I-95 at exit 42.", { location: 'I-95, exit 42' }, { when: { at: 'over-reply', intoMs: { min: 500, max: 500 } } }),
      ...steps().slice(2),
    ];
    const on = await run('story, talked over', (said) => (isStory(said) ? { text: KIDS } : null), over);
    expect(reactionsOf(on).some((one) => one.outcome === 'said')).toBe(true);
    // The reaction was cut by their voice; what they said over it is read and saved.
    expect(on.receptionist.find((line) => line.turn === 1 && line.text.startsWith(KIDS))?.stopped).toBeTruthy();
    expect(on.finalContext.values).toMatchObject({ location: expect.stringContaining('I-95'), customerName: 'Daniel' });
    expect(on.lead).not.toBeNull();
    expect(on.errors).toEqual([]);
    expect(on.timersLeft).toBe(0);
  });

  it('is not asked for on a plain answer, a yes, a number, or at the read-back', async () => {
    const asked: string[] = [];
    await run('story, what is asked', (said) => {
      asked.push(said);
      return null;
    });
    expect([...new Set(asked.map((one) => (one.startsWith("I'm stuck") ? STORY : one)))]).toEqual([STORY]);
  });

  it('after one, the next turn gets one only for something that matters', async () => {
    const calls = [
      tell(STORY, { serviceType: 'tow', vehicleCondition: 'died', vehicleType: 'car' }),
      tell("We're on I-95 just past exit 42, heading north towards the city.", { location: 'I-95, exit 42, northbound' }),
      ...steps().slice(2),
    ];
    const on = await run('two long lines', () => ({ text: KIDS }), calls);
    expect(reactionsOf(on).find((one) => one.turn === 2)).toMatchObject({ outcome: 'not asked' });
  });
});

describe('the fixed lines the model words', () => {
  const complaint = (): CallerStep[] => [
    tell("My car won't start, I need a tow.", { serviceType: 'tow', vehicleCondition: "won't start", vehicleType: 'car' }),
    say('Why do you keep asking me the same thing?', { calls: understood('none', 'complaint') }),
    ...steps().slice(1),
  ];
  const OWNED = "Fair enough, that's on me.";
  /** The reply model as quick as it is on a good day: its first words 420 ms after it is asked. */
  const quick = { cascadeTimings: { textFirstMs: { min: 420, max: 420 } } };

  it('a complaint about the questions is owned in the model\'s words, and a different question follows', async () => {
    const off = await run('complaint, setting off', null, complaint());
    const on = await run('complaint, worded', () => null, complaint(), { ...quick, replies: (said) => (/same thing/.test(said) ? OWNED : null) });
    expect(heardAfter(off, 2)).toMatch(new RegExp(`^${SORRY_LINE} `));
    expect(heardAfter(on, 2)).toMatch(new RegExp(`^${OWNED} `));
    // The question after it is the clerk's, the same as without the setting.
    expect(heardAfter(on, 2).slice(OWNED.length)).toBe(heardAfter(off, 2).slice(SORRY_LINE.length));
    expect(wordedOf(on)).toEqual([expect.objectContaining({ turn: 2, kind: 'complaint', fixed: SORRY_LINE, wrote: OWNED, outcome: 'said' })]);
    expect(on.lead).not.toBeNull();
  });

  it('the fixed line when the model\'s sentence is refused, or late', async () => {
    const off = await run('complaint, setting off', null, complaint());
    const refused = await run('complaint, refused', () => null, complaint(), { ...quick, replies: (said) => (/same thing/.test(said) ? 'I apologize for the inconvenience.' : null) });
    expect(heardAfter(refused, 2)).toBe(heardAfter(off, 2));
    expect(wordedOf(refused)).toEqual([expect.objectContaining({ outcome: 'refused' })]);
    const late = await run('complaint, late', () => null, complaint(), { replies: (said) => (/same thing/.test(said) ? OWNED : null), cascadeTimings: { textFirstMs: { min: 2_500, max: 2_500 } } });
    expect(heardAfter(late, 2)).toMatch(new RegExp(`^${SORRY_LINE} `));
    expect(wordedOf(late)).toEqual([expect.objectContaining({ outcome: 'late' })]);
  });

  it('a greeting and nothing else is said back in the model\'s words', async () => {
    const hello = [say('Hi.'), ...steps()];
    const off = await run('greeting, setting off', null, hello);
    const on = await run('greeting, worded', () => null, hello, { ...quick, replies: (said) => (said === 'Hi.' ? 'Hey, good to hear from you.' : null) });
    expect(heardAfter(off, 1)).toMatch(new RegExp(`^${GREETING_BACK_LINE} `));
    expect(heardAfter(on, 1)).toMatch(/^Hey, good to hear from you\. /);
    expect(heardAfter(on, 1).slice('Hey, good to hear from you.'.length)).toBe(heardAfter(off, 1).slice(GREETING_BACK_LINE.length));
    expect(on.lead).not.toBeNull();
  });
});

describe("a reaction said, and then the turn wants the model's own sentence", () => {
  const DAY = 'Honestly this whole day has been a nightmare, the kids are screaming in the back.';
  const ROUGH = 'That sounds like an awful day.';
  const ASKS = 'This whole day has been a nightmare with the kids screaming, do you guys cover the highway.';
  const ANSWER = 'Yes, we cover the highways around here.';
  const opening = tell("My car died, I need a tow.", { serviceType: 'tow', vehicleCondition: 'died', vehicleType: 'car' });
  /** The reaction is written before the understanding is back (420 ms): it is being said when the turn's kind is known. */
  const early = (said: string): ScriptedReaction | null => (said === DAY || said === ASKS ? { text: ROUGH, afterMs: 100 } : null);
  const quick = { cascadeTimings: { textFirstMs: { min: 420, max: 420 } } };
  const repliesTo = (call: CascadeSimulatedCall, turn: number) => call.receptionist.filter((line) => line.turn === turn && line.kind !== 'filler');
  const answersOf = (call: CascadeSimulatedCall) =>
    (call.journal?.entries ?? []).filter((entry) => entry.dir === 'out' && entry.source === 'cascade' && entry.name === 'answer after reaction').map((entry) => entry.data as { turn: number; wrote: string | null; said: string | null; why?: string });

  /** One reply to the turn, the reaction first, the clerk's own next question last, and the call none the worse. */
  const oneReply = (on: CascadeSimulatedCall, calls: CallerStep[], between: string) => {
    expect(repliesTo(on, 2).map((line) => line.heard)).toEqual([`${ROUGH} ${between}And where are you?`]);
    expect(reactionsOf(on).filter((one) => one.turn === 2).at(-1)).toMatchObject({ outcome: 'said', wrote: ROUGH });
    expect(on.finalContext.values).toMatchObject({ location: expect.stringContaining('I-95'), customerName: 'Daniel' });
    expect(on.lead).not.toBeNull();
    expect(on.errors).toEqual([]);
    expect(on.timersLeft).toBe(0);
    expect(checkCascadeCall(on, { name: 'after a reaction', steps: calls }).filter((one) => one.rule === 'one-reply-per-turn')).toEqual([]);
  };

  it('no question in it: the reaction stands, and the clerk\'s question follows in the one reply', async () => {
    const calls = [opening, say(DAY, { calls: understood('none', 'small_talk') }), ...steps().slice(1)];
    const asked: string[] = [];
    const on = await run('small talk after a reaction', early, calls, { ...quick, replies: (said) => (asked.push(said), null) });
    oneReply(on, calls, '');
    expect(answersOf(on)).toEqual([{ turn: 2, wrote: null, said: null, why: 'the reaction is the answer' }]);
    // The reply model is not asked for a sentence of its own on that line.
    expect(asked).not.toContain(DAY);
  });

  it('a question in it: the answer is said after the reaction, then the clerk\'s question, in the one reply', async () => {
    const calls = [opening, say(ASKS, { calls: understood('none', 'question') }), ...steps().slice(1)];
    const on = await run('a question after a reaction', early, calls, { ...quick, replies: (said) => (said === ASKS ? ANSWER : null) });
    oneReply(on, calls, `${ANSWER} `);
    expect(answersOf(on)).toEqual([{ turn: 2, wrote: ANSWER, said: ANSWER }]);
  });

  it('the answer is refused by a check: "not sure" in its place, never nothing', async () => {
    const calls = [opening, say(ASKS, { calls: understood('none', 'question') }), ...steps().slice(1)];
    const on = await run('a refused answer after a reaction', early, calls, { ...quick, replies: (said) => (said === ASKS ? 'Yes, a driver is on the way to you now.' : null) });
    oneReply(on, calls, `${NOT_SURE_LINE} `);
    expect(answersOf(on)).toEqual([expect.objectContaining({ turn: 2, said: null, why: expect.stringMatching(/dispatched/) })]);
  });

  it('the answer is late: "not sure" in its place, and the turn is not kept past the model\'s deadline', async () => {
    const calls = [opening, say(ASKS, { calls: understood('none', 'question') }), ...steps().slice(1)];
    // Its first words come, and the rest of the sentence does not: never whole by the deadline.
    const on = await run('a late answer after a reaction', early, calls, { cascadeTimings: { textFirstMs: { min: 420, max: 420 }, textPieceMs: { min: 5_000, max: 5_000 } }, replies: (said) => (said === ASKS ? ANSWER : null) });
    oneReply(on, calls, `${NOT_SURE_LINE} `);
    expect(answersOf(on)).toEqual([{ turn: 2, wrote: null, said: null, why: 'nothing was written in time' }]);
  });
});

describe('the reaction has the time from the turn\'s end, not from the last word of the transcript', () => {
  const kept = (call: CascadeSimulatedCall) => (call.journal?.entries ?? []).filter((entry) => entry.dir === 'out' && entry.source === 'cascade' && entry.name === 'reaction kept').map((entry) => entry.data as { turn: number; asked: string; settled: string });

  it('asked for on the words so far, it is kept when the settled words only add a word or two', async () => {
    // 900 ms to its first sentence: longer than the 700 ms from the settled words to the recorded acknowledgement.
    const on = await run('story, a slower model', (said) => (isStory(said) ? { text: KIDS, afterMs: 900 } : null));
    expect(kept(on)).toEqual([expect.objectContaining({ turn: 1, settled: STORY })]);
    expect(kept(on)[0]!.asked.length).toBeLessThan(STORY.length);
    expect(heardAfter(on, 1)).toMatch(/^That's a lot with the kids in the car\. /);
    // One request, not two; and the journal's record of it is on the settled words.
    expect(on.text.filter((one) => one.kind === 'reaction' && isStory(one.said ?? ''))).toHaveLength(1);
    expect(reactionsOf(on).filter((one) => one.turn === 1)).toEqual([expect.objectContaining({ asked: STORY, outcome: 'said' })]);
  });

  it('the checks are run on the settled words: what the last word made of the line still counts', async () => {
    // "the car died" is the caller's own once the transcript is whole; four of their words running are not said back.
    const on = await run('story, their last words said back', (said) => (isStory(said) ? { text: 'Oh no, and the car died.' } : null));
    expect(reactionsOf(on).filter((one) => one.turn === 1).at(-1)).toMatchObject({ outcome: 'refused', why: "the caller's own words" });
  });
});

describe('a model of its own for the reactions (CASCADE_REACT_MODEL)', () => {
  it('words the reaction, and the reply model is not asked for one', async () => {
    const asked: string[] = [];
    const own: TextModel = {
      name: 'test:reactions',
      async *stream(request) {
        asked.push(String(request.messages.at(-1)?.content ?? ''));
        yield { type: 'text', text: KIDS };
      },
    };
    const on = await run('story, its own model', () => ({ text: 'Not from this one.' }), steps(), { reactModel: own });
    expect(heardAfter(on, 1)).toMatch(/^That's a lot with the kids in the car\. /);
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.every((note) => note.includes('WRITE A REACTION'))).toBe(true);
    expect(on.text.filter((one) => one.kind === 'reaction')).toEqual([]);
    expect(on.lead).not.toBeNull();
  });

  it('is built only when it is named: on OpenRouter, any maker\'s model', () => {
    const base = { provider: 'openrouter' as const, openrouterApiKey: 'test-key' };
    expect(createCascadeModels(base).react).toBeNull();
    expect(createCascadeModels({ ...base, reactModel: 'claude-haiku-5-5' }).react?.name).toMatch(/anthropic\/claude-haiku-5\.5/);
  });
});
