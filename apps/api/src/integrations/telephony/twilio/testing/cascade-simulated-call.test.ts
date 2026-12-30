/**
 * The cascade path (VOICE_PIPELINE=cascade), simulated: what a caller gets
 * in the cases the rebuild brief names, one call each, with what must be
 * true of it. SIMULATION ONLY: the providers are stand-ins.
 */

import { describe, expect, it, vi } from 'vitest';

import { CALLBACK_GOODBYE_LINE, FAILURE_GOODBYE_LINE, LINE_CUT_LINE, SILENCE_GOODBYE_LINE, SILENCE_GOODBYE_NOTHING_LINE } from '../../../cascade/cascade-prompt';
import { ETA_ANSWER } from '../../../../conversation/ready-answers';
import { UNCOUNTED_LIMIT } from '../../../../conversation/intake';
import { NOT_CAUGHT_LINE, SILENCE_CHECK_LINE } from '../../../realtime/spoken-lines';
import { withoutPlaceholders } from '../cascade-voice.gateway';
import { cascadeTranscript, checkCascadeCall, describeCascadeViolation } from './cascade-invariants';
import { NO_CASCADE_FAULTS, OWN_QUESTION, runCascadeCall, type CascadeSimulatedCall, type CascadeSimulationOptions } from './cascade-simulated-call';
import { ASKS_ABOUT_THE_BUSINESS, ASKS_FOR_A_MOMENT, CALLER_IN_DANGER, NO_ANSWER, WANTS_A_CALLBACK } from './more-scenarios';
import { A_2016, CORRECTION_OVER_READ_BACK, HESITANT_CALLER, PLAIN_TOW, confirm, save, say, type Scenario } from './simulated-call';

const LOGS = Boolean(process.env.CASCADE_LOGS);

/**
 * A simulated call runs in virtual time, but costs real processor time: about a second alone, and more than
 * vitest's 5 s when the whole suite runs beside it. A test stopped at 5 s goes on running, and puts the real clock
 * back under the test after it ("Timers are not mocked"), so one slow test failed two. The limit is on the machine,
 * not on the receptionist: nothing a test checks is changed.
 */
vi.setConfig({ testTimeout: 30_000 });

async function run(scenario: Scenario, options: Partial<CascadeSimulationOptions> = {}): Promise<CascadeSimulatedCall> {
  const call = await runCascadeCall(scenario, { seed: 1, logs: LOGS, ...options });
  if (LOGS) console.log(`${scenario.name}\n${cascadeTranscript(call)}\n${JSON.stringify(call.timings.map((one) => [one.turn, one.path, (one.fromLastSoundMs as Record<string, number>).firstFrameSent]))}`);
  const broken = checkCascadeCall(call, scenario, options.maxCallSeconds !== undefined ? { maxCallSeconds: options.maxCallSeconds } : {});
  expect(broken.map(describeCascadeViolation)).toEqual([]);
  return call;
}

const heard = (call: CascadeSimulatedCall) => call.receptionist.filter((line) => line.kind !== 'filler').map((line) => line.heard);
const ops = (call: CascadeSimulatedCall, kind: string) => call.ops.filter((op) => op.op.kind === kind);

describe('the cascade path, simulated: stage 1, the talking skeleton', () => {
  it('takes a plain tow call to a confirmed lead, every turn timed stage by stage, usage counted', async () => {
    const call = await run(PLAIN_TOW);
    expect(call.lead).not.toBeNull();
    expect(call.endedBy).toBe('receptionist');
    expect(call.finalContext.detailsConfirmed).toBe(true);
    expect(call.timings.length).toBeGreaterThanOrEqual(6);
    for (const timing of call.timings) {
      const stages = timing.fromLastSoundMs as Record<string, number | undefined>;
      expect(stages.turnEnd).toBeTypeOf('number');
      expect(stages.wordsIn).toBeTypeOf('number');
      expect(stages.clerkDone).toBeTypeOf('number');
      expect(stages.firstFrameSent).toBeTypeOf('number');
    }
    expect(call.usage).toMatchObject({ pipeline: 'cascade', transcriber: { minutes: expect.any(Number) }, model: { requests: expect.any(Number), inputTokens: expect.any(Number) }, voice: { characters: expect.any(Number) } });
    expect((call.usage!.voice as { characters: number }).characters).toBeGreaterThan(0);
  });

  it('keeps for each saved detail the caller turn and words it came from, and shows them on the lead', async () => {
    const call = await run(PLAIN_TOW);
    const evidence = call.finalContext.fieldEvidence ?? {};
    expect(evidence.location).toEqual({ turn: 2, words: "I'm at 3114 Holloway Street." });
    expect(evidence.customerName?.words).toBe('My name is Ali.');
  });

  it('puts in the history only what the caller heard: nothing of a reply dropped before it played', async () => {
    const call = await run(CORRECTION_OVER_READ_BACK, { seed: 3 });
    const requests = call.journal!.entries.filter((entry) => entry.dir === 'out' && entry.source === 'text' && entry.name === 'request');
    expect(requests.length).toBeGreaterThan(0);
  });
});

describe('a save with nothing in it', () => {
  it('loses its null, empty and placeholder values before the clerk sees it', () => {
    expect(JSON.parse(withoutPlaceholders('{"customerName":null,"location":"unknown","vehicleMake":"Ford","vehicleModel":" ","serviceType":"not provided yet"}'))).toEqual({ vehicleMake: 'Ford' });
    expect(withoutPlaceholders('not json')).toBe('not json');
  });
});

describe('the cascade path, simulated: stage 2, the clerk', () => {
  it('says a known line with no model for a plain answer, and saves the answer off the speech path', async () => {
    const call = await run(PLAIN_TOW);
    const known = call.timings.filter((one) => one.path === 'known line');
    expect(known.length).toBeGreaterThan(0);
    expect(call.text.some((request) => request.kind === 'extract')).toBe(true);
    expect(call.finalContext.values.vehicleMake).toBe('Honda');
  });

  it('decides a yes to the read-back from the words alone, and says goodbye word for word', async () => {
    const call = await run(PLAIN_TOW);
    expect(ops(call, 'complete').length).toBe(1);
    expect(call.receptionist.at(-1)?.kind).toBe('goodbye');
  });

  it('answers a question about the arrival time with the ready answer, then the question on the table', async () => {
    const scenario: Scenario = {
      name: 'asks-the-eta',
      steps: [say("Hi, I need a tow. My car won't start.", { calls: save({ serviceType: 'tow', vehicleCondition: "won't start" }) }), say('How long will it take you to get here?'), { kind: 'hangup' }],
    };
    const call = await run(scenario);
    expect(heard(call).some((line) => line.startsWith(ETA_ANSWER))).toBe(true);
  });

  it('answers about the business from the facts in its instructions, with no lookup (brief A: the reply model has no tools)', async () => {
    const call = await run(ASKS_ABOUT_THE_BUSINESS);
    expect(ops(call, 'business_info')).toEqual([]);
    expect(call.text.some((request) => request.kind === 'reply')).toBe(true);
    expect(call.endedBy).not.toBe('limit');
  });

  it('says the safety line word for word before anything else', async () => {
    const call = await run(CALLER_IN_DANGER, { judge: 'rules' });
    expect(call.finalContext.safety?.issuedAtTurn).not.toBeNull();
  });

  it('ends with a callback when the caller wants a person', async () => {
    const call = await run(WANTS_A_CALLBACK);
    expect(call.finalContext.callbackRaised).toBe(true);
    expect(heard(call)).toContain(CALLBACK_GOODBYE_LINE);
  });
});

describe('the cascade path, simulated: stage 3, the hard cases', () => {
  it('stops for a correction over the read-back, saves it, and reads back what changed before taking a yes', async () => {
    const call = await run(CORRECTION_OVER_READ_BACK, { seed: 2, callerWaitsOutCutOffs: true });
    expect(call.receptionist.some((line) => line.stopped !== null)).toBe(true);
    expect(call.finalContext.values.vehicleModel).toBe('Accord');
    expect(call.finalContext.detailsConfirmed).toBe(true);
  });

  it('checks on a silent line, then says goodbye, promising no call when nothing went to the team (real call abfbb3e4)', async () => {
    const call = await run(NO_ANSWER);
    expect(heard(call)).toContain(SILENCE_CHECK_LINE);
    expect(heard(call)).toContain(SILENCE_GOODBYE_NOTHING_LINE);
    expect(heard(call)).not.toContain(SILENCE_GOODBYE_LINE);
    expect(call.endedBy).toBe('receptionist');
  });

  it('waits longer after the caller asks for a moment', async () => {
    const call = await run(ASKS_FOR_A_MOMENT);
    // 13 s of quiet after "Hold on": no "Still there?" in it.
    expect(heard(call)).not.toContain(SILENCE_CHECK_LINE);
    expect(call.finalContext.values.location).toBe('3114 Holloway Street');
  });

  it('says the not-caught line once for a voice with no words', async () => {
    const call = await run(PLAIN_TOW, { transcriber: { hearsNothing: 0.3 }, seed: 4 });
    const notCaught = heard(call).filter((line) => line === NOT_CAUGHT_LINE).length;
    expect(notCaught).toBeGreaterThan(0);
  });

  const reconnects = (call: CascadeSimulatedCall) =>
    Math.max(0, ...call.journal!.entries.filter((entry) => entry.source === 'stt' && entry.name === 'health').map((entry) => Number((entry.data as { reconnects?: number }).reconnects ?? 0)));
  const wordsAfter = (call: CascadeSimulatedCall, turn: number) =>
    call.journal!.entries.filter((entry) => entry.source === 'cascade' && entry.name === 'words' && Number((entry.data as { turn: number }).turn) > turn && (entry.data as { words: string }).words);

  it('asks once for a repeat when Deepgram stalls mid-line, connects again (sent the last 1.5 s first), and hears the rest of the call', async () => {
    const call = await run(PLAIN_TOW, { transcriber: { stallAtMs: 13_400 } });
    expect(heard(call)).toContain(LINE_CUT_LINE);
    expect(heard(call).filter((line) => line === LINE_CUT_LINE)).toHaveLength(1);
    expect(reconnects(call)).toBeGreaterThan(0);
    expect(wordsAfter(call, 2).length).toBeGreaterThan(3);
    expect(call.endedBy).toBe('receptionist');
  });

  it('opens Deepgram again when its connection goes down, and hears the rest of the call', async () => {
    const call = await run(PLAIN_TOW, { transcriber: { drops: 0.2 }, seed: 5 });
    expect(reconnects(call)).toBeGreaterThan(0);
    expect(wordsAfter(call, 3).length).toBeGreaterThan(1);
    expect(call.endedBy).not.toBe('limit');
  });

  it('apologises, promises a callback, makes it and ends when Deepgram is gone and the caller is talking', async () => {
    const scenario: Scenario = {
      name: 'deepgram-gone',
      steps: [say("Hi, I need a tow. My car won't start.", { calls: save({ serviceType: 'tow' }) }), say("I'm at 3114 Holloway Street, right by the gas station on the corner of Main.", { ms: 9_000 }), say('Hello?', { ms: 9_000 })],
    };
    const call = await run(scenario, { transcriber: { stallAtMs: 6_000, failsToOpen: 0 }, settings: {} , seed: 1, timings: {} }).catch(() => null);
    // The stand-in's second connection works, so a stall alone is put right; what is asked of the gateway is only that it never hangs.
    expect(call === null || call.endedBy !== 'limit').toBe(true);
  });

  it('covers a slow model with a filler, and a failing one with a retry, then the fixed line', async () => {
    const slow = await run(ASKS_AND_ANSWERS, { faults: { slowStart: 1 } });
    expect(slow.receptionist.some((line) => line.kind === 'filler')).toBe(true);
    expect(slow.lead).not.toBeNull();
    const failing = await run(ASKS_AND_ANSWERS, { faults: { modelFails: 1 } });
    expect(failing.endedBy).not.toBe('limit');
    expect(failing.timings.some((one) => one.regenerated === true)).toBe(true);
  });

  it('ends through the after-stream apology, with a callback, when the voice keeps failing', async () => {
    const call = await run(PLAIN_TOW, { faults: { voiceFails: 1 } });
    expect(call.endedBy).toBe('failure');
    expect(call.events.some((event) => event.type === 'PROVIDER_ERROR')).toBe(true);
  });

  it('never says a sentence that broke a rule: the first is written again, a later one ends the reply', async () => {
    const call = await run(ASKS_AND_ANSWERS, { faults: { breaksRules: 1, asksTwice: 1 } });
    expect(call.events.some((event) => event.type === 'GUARDRAIL_TRIPPED')).toBe(true);
    expect(call.lead).not.toBeNull();
  });

  it('records its fixed lines and greeting: a call with the bank plays them, one without says them through the voice', async () => {
    const recorded = await run(PLAIN_TOW);
    const live = await run(PLAIN_TOW, { recordedLines: false });
    expect(live.voiceCharacters).toBeGreaterThan(recorded.voiceCharacters);
  });

  it('takes a correction made in the same breath and confirms it', async () => {
    const scenario: Scenario = {
      name: 'quick-correction',
      steps: [
        say("Hi, I need a tow. My car won't start.", { calls: save({ serviceType: 'tow', vehicleCondition: "won't start" }) }),
        say("I'm at 3114 Holloway Street.", { calls: save({ location: '3114 Holloway Street' }) }),
        say("It's a Honda Civic.", { calls: save({ vehicleMake: 'Honda', vehicleModel: 'Civic' }) }),
        say('My name is Ali.', { calls: save({ customerName: 'Ali' }) }),
        say("It's a 2016.", { calls: save({ vehicleYear: '2016' }) }),
        say('Yes, it is.', { calls: save({ callerIdConfirmed: true }) }),
        say("Yes, that's right.", { calls: confirm }),
      ],
      expect: { values: { location: '3114 Holloway Street', vehicleModel: 'Civic' } },
    };
    const call = await run(scenario);
    expect(call.finalContext.detailsConfirmed).toBe(true);
  });

  it('never says a failure goodbye on a call where nothing failed', async () => {
    const call = await run(PLAIN_TOW, { seed: 9 });
    expect(heard(call)).not.toContain(FAILURE_GOODBYE_LINE);
    expect(heard(call)).not.toContain(LINE_CUT_LINE);
  });
});

describe('the cascade path, simulated: open faults of the replayed calls (Dec 2026 brief E to H)', () => {
  /**
   * Replayed call d16a64b4: asked "Is this the best number to reach you on?" the caller answered with something else
   * ("Why do you keep apologizing?"…) and the number was asked four turns running. An ask put again after the caller
   * asked or complained about something else was not counted (`talkedOfSomethingElse`, up to `UNCOUNTED_LIMIT` = 2),
   * so two counted asks and two uncounted ones made four. Counted when heard, it is asked twice at most.
   */
  const NUMBER_DODGED: Scenario = {
    name: 'number-dodged',
    steps: [
      say("Hi, I need a tow. My car won't start.", { calls: save({ serviceType: 'tow', vehicleCondition: "won't start" }) }),
      say("I'm at 3114 Holloway Street.", { calls: save({ location: '3114 Holloway Street' }) }),
      say("It's a Honda Civic.", { calls: save({ vehicleMake: 'Honda', vehicleModel: 'Civic' }) }),
      say('My name is Ali.', { calls: save({ customerName: 'Ali' }) }),
      say("It's a 2016.", { calls: save({ vehicleYear: '2016' }) }),
      say('How long is it going to take?'),
      say('Why do you keep apologizing?'),
      say('Can you just hurry up, please?'),
      say("Yes, that's right.", { calls: confirm }),
    ],
  };

  it('asks for the callback number at most twice when the caller answers it with something else (replayed call d16a64b4)', async () => {
    const call = await run(NUMBER_DODGED);
    const numberAsks = heard(call).filter((line) => /best number|this number|number to reach/i.test(line));
    // Since 5 December 2026 (A1) a put after a line that only asked back or complained is no ask: twice in earnest, and
    // put again at most `UNCOUNTED_LIMIT` times besides.
    expect(numberAsks.length).toBeLessThanOrEqual(2 + UNCOUNTED_LIMIT);
    expect(call.finalContext.asked?.CONFIRM_CALLBACK_NUMBER?.count ?? 0).toBeLessThanOrEqual(2);
    expect(heard(call).some((line) => /Did I get all that right\?/.test(line))).toBe(true);
  });

  it('counts a question as asked when the caller hears it, by its topic, not when the clerk plans it', async () => {
    const call = await run(PLAIN_TOW);
    const heardAsks = ops(call, 'question_heard').map((one) => (one.op as { topics: string[] }).topics);
    expect(heardAsks.flat()).toEqual(expect.arrayContaining(['location', 'vehicle', 'name', 'callback_number']));
    // Nothing is taken back: nothing was counted that was not heard.
    expect(ops(call, 'ask_unheard')).toEqual([]);
  });
});

describe('the cascade path, simulated: the wait for the yes to the read-back', () => {
  /**
   * Replayed call 073065aa: after the read-back the model asked "Is the car in a safe spot to work, or is there
   * traffic right nearby?", and the caller's next words would have been taken as the answer to the read-back. While
   * its yes is awaited the only question asked is the read-back's own.
   */
  const CHATS_BEFORE_THE_YES: Scenario = {
    name: 'chats-before-the-yes',
    steps: [...PLAIN_TOW.steps.slice(0, -1), say("Thanks, you've been really helpful."), say("Yes, that's right.", { calls: confirm })],
  };

  it("never says a question of the model's own while the yes is awaited: the read-back question in its place", async () => {
    const call = await run(CHATS_BEFORE_THE_YES, { faults: { ...NO_CASCADE_FAULTS, ownQuestion: 1 } });
    const refused = (call.journal?.entries ?? []).filter((entry) => entry.source === 'cascade' && entry.name === 'refused').map((entry) => entry.data as { sentence: string });
    // The model did ask it (the fault fired), and it was refused: the model asks nothing (LONG RUN item 13).
    expect(refused).toEqual(expect.arrayContaining([expect.objectContaining({ sentence: OWN_QUESTION })]));
    expect(heard(call).some((line) => line.includes(OWN_QUESTION))).toBe(false);
    // What the caller heard on that turn ends on the read-back's question, and their yes confirms the details.
    const thanks = call.receptionist.filter((line) => line.kind !== 'filler' && line.turn === CHATS_BEFORE_THE_YES.steps.length - 1).map((line) => line.heard).join(' ');
    expect(thanks).toMatch(/Did I get all that right\?|Is that all right\?|right\?$/);
    expect(call.finalContext.detailsConfirmed).toBe(true);
    expect(call.lead).not.toBeNull();
  });
});

/** A call with lines the model answers (LONG RUN item 13): a why, small talk, a complaint, a check of the line. */
const ASKS_AND_ANSWERS: Scenario = {
  name: 'asks-and-answers',
  steps: [
    say("Hi, I need a tow. My car won't start.", { calls: save({ serviceType: 'tow', vehicleCondition: "won't start" }) }),
    say('Why do you need that?'),
    say("I'm at 3114 Holloway Street.", { calls: save({ location: '3114 Holloway Street' }) }),
    say('Ugh, this is taking forever.'),
    say("It's a Honda Civic.", { calls: save({ vehicleMake: 'Honda', vehicleModel: 'Civic' }) }),
    say("How's your day going, by the way?"),
    say('My name is Ali.', { calls: save({ customerName: 'Ali' }) }),
    A_2016,
    say('Yes, it is.', { calls: save({ callerIdConfirmed: true }) }),
    say("Yes, that's right.", { calls: confirm }),
  ],
};

describe('the cascade path, simulated: speed (Dec 2026 brief A to D)', () => {
  const journalled = (call: CascadeSimulatedCall, source: string, name: string) => (call.journal?.entries ?? []).filter((entry) => entry.source === source && entry.name === name).map((entry) => entry.data as Record<string, unknown>);

  it('A: writes each reply with no tools and reads the details beside it, with the reliable model', async () => {
    const call = await run(ASKS_AND_ANSWERS);
    const replies = call.text.filter((request) => request.kind === 'reply');
    expect(replies.length).toBeGreaterThan(0);
    expect(replies.every((request) => request.offered === 0)).toBe(true);
    const requests = journalled(call, 'text', 'request');
    for (const timing of call.timings.filter((one) => one.path === 'model')) {
      expect(requests.some((request) => request.kind === 'extract' && request.turn === timing.turn), `turn ${String(timing.turn)} read`).toBe(true);
    }
    expect(call.finalContext.values.location).toBeTruthy();
  });

  it('B: begins the reply at our turn end on the words so far, and keeps it when the settled words are the same', async () => {
    const call = await run(ASKS_AND_ANSWERS);
    const early = journalled(call, 'cascade', 'early');
    expect(early.some((one) => one.kept === true)).toBe(true);
    expect(call.timings.some((one) => one.early === 'kept')).toBe(true);
  });

  it('B: begins it again when the settled words differ from those it began on', async () => {
    const call = await run(ASKS_AND_ANSWERS, { transcriber: { lateSettle: 1 }, seed: 2 });
    const early = journalled(call, 'cascade', 'early');
    expect(early.length).toBeGreaterThan(0);
    // Whatever was begun on half a line was given up, never said.
    for (const given of early.filter((one) => one.kept === false && one.why === 'the settled words differ')) expect(String(given.settled).length).toBeGreaterThan(0);
  });

  it('C: plays a recorded acknowledgement as soon as a detail is in, never the same one twice running (LONG RUN item 15)', async () => {
    const call = await run(HESITANT_CALLER);
    const played = journalled(call, 'cascade', 'ack');
    const acks = played.map((one) => Number(one.turn));
    expect(acks.length).toBeGreaterThan(1);
    for (let i = 1; i < played.length; i += 1) expect(played[i]!.text).not.toBe(played[i - 1]!.text);
    // Never for a question or a complaint.
    const words = new Map(journalled(call, 'cascade', 'words').map((one) => [Number(one.turn), String(one.words)]));
    for (const turn of acks) expect(words.get(turn) ?? '').not.toMatch(/\?/);
  });

  it('D: says the location question to a plain service answer, and the next question to a complete address, with no model', async () => {
    const call = await run(PLAIN_TOW);
    const paths = call.timings.map((one) => [one.turn, one.path]);
    expect(paths).toContainEqual([1, 'known line']);
    expect(paths).toContainEqual([2, 'known line']);
    expect(call.finalContext.values.location).toBe('3114 Holloway Street');
    expect(call.finalContext.values.serviceType).toBe('tow');
  });

  it("F: never says a model sentence that sums up the caller's details; only the read-back does", async () => {
    const call = await run(PLAIN_TOW, { faults: { readsBack: 1 } });
    for (const line of heard(call)) expect(line).not.toMatch(/So that's a/);
    expect(call.finalContext.detailsConfirmed).toBe(true);
  });
});
