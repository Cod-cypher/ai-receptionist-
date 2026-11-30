import { afterEach, describe, expect, it, vi } from 'vitest';

import { checkReply } from '../../../../conversation/guardrails';
import { inputs, outputs } from '../../../realtime/journal/call-journal';
import type { RealtimeConversationCallbacks } from '../../../realtime/openai-realtime-conversation';
import {
  ANSWERS_AS_REPLY_ENDS,
  ASKS_ABOUT_THE_BUSINESS,
  ASKS_FOR_A_MOMENT,
  CALLER_IN_DANGER,
  CORRECTS_MID_INTAKE,
  GOES_QUIET,
  HANGS_UP_WHILE_SAVING,
  HEARD_BADLY,
  MORE_SCENARIOS,
  NOISE_AND_A_DROPPED_YES,
  NO_ANSWER,
  SPELLS_THEIR_NAME,
  TALKS_OVER_GREETING,
  UH_HUH_OVER_REPLIES,
  WANTS_A_CALLBACK,
} from './more-scenarios';
import { SPELL_YOUR_NAME } from '../../../realtime/realtime-instructions';
import { Seeded, mulberry32 } from './seeded';
import {
  CORRECTION_OVER_READ_BACK,
  DEFAULT_TIMINGS,
  FLAKY_TRANSCRIBER,
  GUARDRAIL_BREAKING_LINES,
  HANG_UP_HALF_WAY,
  HARSH,
  HESITANT_CALLER,
  OBEDIENT,
  PLAIN_TOW,
  SCENARIOS,
  SIMULATION_EPOCH,
  ScriptedModel,
  UNRULY,
  WIDE_TIMINGS,
  confirm,
  runSimulatedCall,
  save,
  say,
  type Scenario,
  type SimulatedCall,
} from './simulated-call';

/** A call that is still up at this point of simulated time has hung. */
const LIMIT_MS = 240_000;

const eventsOf = (call: SimulatedCall, ...types: string[]) => call.events.filter((event) => types.includes(event.type));
const about = (call: SimulatedCall) => `${call.scenario}, seed ${call.seed}`;

/** The call reached its end by itself, the gateway finalised it, and nothing was left behind. */
function expectCompleted(call: SimulatedCall): void {
  expect(call.endedBy, `${about(call)}: still up after ${LIMIT_MS} ms of simulated time`).not.toBe('limit');
  expect(call.tornDown, `${about(call)}: the gateway never finalised the call`).toBe(true);
  expect(call.errors, `${about(call)}: something threw, or the scripted model was told something it does not know`).toEqual([]);
  expect(call.timersLeft, `${about(call)}: timers still armed after the call`).toBe(0);
}

describe('Seeded', () => {
  it('gives the same sequence for the same seed', () => {
    const a = mulberry32(42);
    const b = mulberry32(42);
    expect(Array.from({ length: 50 }, a)).toEqual(Array.from({ length: 50 }, b));

    const one = new Seeded(7);
    const two = new Seeded(7);
    const draw = (rng: Seeded) => [rng.next(), rng.between(1, 6), rng.in({ min: 400, max: 560 }), rng.float({ min: 2, max: 6 }), rng.chance(0.5), rng.pick(['a', 'b', 'c'])];
    expect(Array.from({ length: 20 }, () => draw(one))).toEqual(Array.from({ length: 20 }, () => draw(two)));
  });

  it('gives a different sequence for a different seed', () => {
    const a = new Seeded(1);
    const b = new Seeded(2);
    expect(Array.from({ length: 10 }, () => a.next())).not.toEqual(Array.from({ length: 10 }, () => b.next()));
  });

  it('stays within what it is asked for, and reaches both ends', () => {
    const rng = new Seeded(3);
    const seen = new Set<number>();
    for (let i = 0; i < 500; i += 1) {
      const n = rng.between(3, 6);
      expect(Number.isInteger(n) && n >= 3 && n <= 6).toBe(true);
      seen.add(n);
      const f = rng.float({ min: 2, max: 6 });
      expect(f >= 2 && f < 6).toBe(true);
      const unit = rng.next();
      expect(unit >= 0 && unit < 1).toBe(true);
    }
    expect([...seen].sort()).toEqual([3, 4, 5, 6]);
    expect(rng.between(5, 5)).toBe(5);
    expect(rng.in({ min: 9, max: 2 })).toBeGreaterThanOrEqual(2);
  });

  it('draws a number for a chance whatever the odds, so a switch does not move the draws after it', () => {
    const off = new Seeded(11);
    const on = new Seeded(11);
    expect(off.chance(0)).toBe(false);
    expect(on.chance(1)).toBe(true);
    expect(off.drawn).toBe(1);
    expect(off.next()).toBe(on.next());
  });

  it('picks from the list, and not from an empty one', () => {
    const rng = new Seeded(5);
    const list = ['x', 'y', 'z'];
    const picked = new Set(Array.from({ length: 100 }, () => rng.pick(list)));
    expect([...picked].sort()).toEqual(list);
    expect(() => rng.pick([])).toThrow();
  });

  it('forks a stream of its own, the same for the same label, whatever was drawn before', () => {
    const fresh = new Seeded(9);
    const used = new Seeded(9);
    for (let i = 0; i < 17; i += 1) used.next();
    const a = fresh.fork('model');
    const b = used.fork('model');
    const other = fresh.fork('caller');
    const first = Array.from({ length: 10 }, () => a.next());
    expect(first).toEqual(Array.from({ length: 10 }, () => b.next()));
    expect(first).not.toEqual(Array.from({ length: 10 }, () => other.next()));
  });
});

describe('a simulated call', () => {
  it.each([1, 2, 3, 11, 42])('takes a plain tow from the greeting to a confirmed lead with an obedient model (seed %i)', async (seed) => {
    const call = await runSimulatedCall(PLAIN_TOW, { seed, limitMs: LIMIT_MS });

    expectCompleted(call);
    expect(call.endedBy).toBe('receptionist');
    expect(call.lead, `${about(call)}: no lead`).not.toBeNull();
    // Seven caller turns: the year of the car is asked for once the name is saved, before the number.
    expect(call.lead!.callerTurn).toBe(7);
    expect(call.finalContext.leadCreated).toBe(true);
    expect(call.finalContext.detailsConfirmed).toBe(true);
    expect(call.finalContext.values).toMatchObject({
      serviceType: 'tow',
      location: '3114 Holloway Street',
      vehicleMake: 'Honda',
      vehicleModel: 'Civic',
      customerName: 'Ali',
      vehicleMovable: false,
    });
    expect(call.finalContext.vehicleYear).toBe('2016');
    // The caller's "Yes, it is." and "Yes, that's right." are answers, not notes for the driver.
    expect(call.finalContext.values.additionalNotes).toBeUndefined();
    expect(eventsOf(call, 'GUARDRAIL_TRIPPED', 'ACTION_DEVIATION'), about(call)).toEqual([]);

    // Everything the model said reached the caller, whole and in the order it was said.
    const said = call.receptionist.filter((line) => !line.filler);
    expect(said.filter((line) => line.stopped)).toEqual([]);
    expect(said.map((line) => line.text)).toEqual(call.spoken.map((reply) => reply.text));
    expect(call.spoken.every((reply) => reply.status === 'completed' && reply.delivered === reply.text)).toBe(true);
    const order = [
      'Thanks for calling Liberty Towing',
      'Where are you right now?',
      "What's the make and model?",
      'who am I speaking with?',
      'What year is the Civic?',
      'best number to reach you',
      "A tow for the 2016 Honda Civic at 3114 Holloway Street. We'll call you back on this number. Did I get all that right?",
      "You're all set, Ali.",
    ];
    expect(said).toHaveLength(order.length);
    order.forEach((words, i) => expect(said[i]!.text, about(call)).toContain(words));
    // The read-back is those two sentences and the question, and nothing else: no name, nothing about the car but what it is.
    expect(said[6]!.text).toBe(order[6]);

    // And as audio: every byte the model produced went to Twilio, with nothing cleared.
    const fromModel = call.model.filter((entry) => entry.name === 'onAudio').reduce((sum, entry) => sum + (entry.data as [string, { bytes: number }])[1].bytes, 0);
    const toTwilio = call.twilio.filter((sent) => sent.event === 'media').reduce((sum, sent) => sum + (sent.bytes ?? 0), 0);
    expect(toTwilio).toBeGreaterThanOrEqual(fromModel);
    expect(call.twilio.some((sent) => sent.event === 'clear')).toBe(false);
  });

  it.each([
    ['an obedient model', HESITANT_CALLER, OBEDIENT, 7],
    ['a model that misbehaves', CORRECTION_OVER_READ_BACK, UNRULY, 3],
  ] as const)('goes the same way twice from the same seed, entry for entry, with %s', async (_what, scenario, misbehaviour, seed) => {
    const first = await runSimulatedCall(scenario, { seed, misbehaviour, limitMs: LIMIT_MS });
    const second = await runSimulatedCall(scenario, { seed, misbehaviour, limitMs: LIMIT_MS });

    expect(first.journal).not.toBeNull();
    expect(second.journal!.header).toEqual(first.journal!.header);
    expect(second.journal!.entries.length).toBe(first.journal!.entries.length);
    expect(second.journal!.entries).toEqual(first.journal!.entries);
    expect(second.model).toEqual(first.model);
    expect(second.twilio).toEqual(first.twilio);
    expect(second.caller).toEqual(first.caller);
    expect(second.events).toEqual(first.events);
    expect(second.ops).toEqual(first.ops);
    expect(second.spoken).toEqual(first.spoken);
    expect(second.finalContext).toEqual(first.finalContext);
    expect(second.lead).toEqual(first.lead);
    expect([second.endedBy, second.simulatedMs, second.timersLeft]).toEqual([first.endedBy, first.simulatedMs, first.timersLeft]);
  });

  it('times a call differently for a different seed', async () => {
    const one = await runSimulatedCall(PLAIN_TOW, { seed: 1, limitMs: LIMIT_MS });
    const two = await runSimulatedCall(PLAIN_TOW, { seed: 2, limitMs: LIMIT_MS });

    // The same call, said in the same words...
    expect(two.spoken.map((reply) => reply.text.replace(/^(?:Okay|Got it|Alright)\. /, ''))).toEqual(one.spoken.map((reply) => reply.text.replace(/^(?:Okay|Got it|Alright)\. /, '')));
    // ...at other times.
    const when = (call: SimulatedCall, name: string) => call.model.filter((entry) => entry.name === name).map((entry) => entry.t);
    expect(when(two, 'onCallerTurn')).not.toEqual(when(one, 'onCallerTurn'));
    expect(when(two, 'onResponseStarted')).not.toEqual(when(one, 'onResponseStarted'));
    expect(two.caller.map((entry) => entry.t)).not.toEqual(one.caller.map((entry) => entry.t));
    expect(two.simulatedMs).not.toBe(one.simulatedMs);
  });

  describe.each(SCENARIOS.map((scenario) => [scenario.name, scenario] as const))('%s', (_name, scenario: Scenario) => {
    const seeds = [1, 2, 3, 4, 5, 6];

    // Six whole calls each, and three for the last: about two and a half seconds alone, and past the default five
    // when every other file is running beside it. Given what they take, with room; no other test's limit is changed.
    const WHOLE_CALLS_MS = 30_000;

    it('reaches teardown with an obedient model', { timeout: WHOLE_CALLS_MS }, async () => {
      for (const seed of seeds) expectCompleted(await runSimulatedCall(scenario, { seed, limitMs: LIMIT_MS }));
    });

    it('reaches teardown with a model that misbehaves', { timeout: WHOLE_CALLS_MS }, async () => {
      for (const seed of seeds) expectCompleted(await runSimulatedCall(scenario, { seed, misbehaviour: UNRULY, limitMs: LIMIT_MS }));
    });

    it('reaches teardown with every delay as wide as it can be, and without fillers', { timeout: WHOLE_CALLS_MS }, async () => {
      for (const seed of seeds.slice(0, 3)) {
        expectCompleted(await runSimulatedCall(scenario, { seed, misbehaviour: UNRULY, timings: WIDE_TIMINGS, fillers: false, limitMs: LIMIT_MS }));
      }
    });
  });

  it('really misbehaves when told to: replies are stopped, redirected and failed', async () => {
    const seen = new Set<string>();
    for (const seed of [1, 2, 3, 4, 5, 6]) {
      const call = await runSimulatedCall(PLAIN_TOW, { seed, misbehaviour: UNRULY, limitMs: LIMIT_MS });
      for (const event of eventsOf(call, 'GUARDRAIL_TRIPPED', 'ACTION_DEVIATION', 'PROVIDER_ERROR')) seen.add(event.type);
      if (call.spoken.some((reply) => !reply.requested)) seen.add('unasked');
    }
    expect([...seen].sort()).toEqual(['ACTION_DEVIATION', 'GUARDRAIL_TRIPPED', 'PROVIDER_ERROR', 'unasked']);
    // The lines it breaks the rules with are lines the rules catch.
    for (const line of GUARDRAIL_BREAKING_LINES) expect(checkReply(line).ok, line).toBe(false);
  });

  it.each([1, 2, 3])('has a correction made over the read-back saved, and the details read back again (seed %i)', async (seed) => {
    const call = await runSimulatedCall(CORRECTION_OVER_READ_BACK, { seed, limitMs: LIMIT_MS });

    expectCompleted(call);
    expect(eventsOf(call, 'AI_INTERRUPTED'), about(call)).toHaveLength(1);
    const readBacks = call.receptionist.filter((line) => line.inReplyTo === 'read-back');
    expect(readBacks.map((line) => line.stopped)).toEqual(['interrupted', null]);
    // Cut short: the caller did not hear the whole of the first one.
    expect(readBacks[0]!.heard.length).toBeLessThan(readBacks[0]!.text.length);
    expect(readBacks[0]!.text).toContain('Honda Civic');
    expect(readBacks[1]!.text).toContain('Honda Accord');
    expect(call.finalContext.values.vehicleModel).toBe('Accord');
    expect(call.lead).not.toBeNull();
  });

  it.each([1, 2, 3])('checks on a caller who goes quiet, and takes a location given in two parts (seed %i)', async (seed) => {
    const call = await runSimulatedCall(HESITANT_CALLER, { seed, limitMs: LIMIT_MS });

    expectCompleted(call);
    expect(call.receptionist.filter((line) => line.inReplyTo === 'silence-check').map((line) => line.text)).toEqual(['Still there?']);
    expect(eventsOf(call, 'CUSTOMER_SILENCE')).toHaveLength(1);
    expect(call.finalContext.values.location).toBe('Highway 10, near exit 42, by the Shell station');
    expect(call.lead, about(call)).not.toBeNull();

    // They said only "my truck": its make and model are asked for once, by name, and its year once, after their name.
    const asked = (question: string) => call.receptionist.filter((line) => !line.filler && line.text.includes(question));
    expect(asked("What's the make and model of the truck?"), about(call)).toHaveLength(1);
    expect(asked('What year is the F-150?'), about(call)).toHaveLength(1);
    expect(call.receptionist.filter((line) => /\byear\b/i.test(line.text)), about(call)).toHaveLength(1);
    const said = call.receptionist.filter((line) => !line.filler).map((line) => line.text);
    expect(said.findIndex((text) => text.includes('who am I speaking with?'))).toBeLessThan(said.findIndex((text) => text.includes('What year is the F-150?')));
    expect(said.findIndex((text) => text.includes('What year is the F-150?'))).toBeLessThan(said.findIndex((text) => text.includes('best number to reach you')));
    expect(call.finalContext.values).toMatchObject({ vehicleMake: 'Ford', vehicleModel: 'F-150', vehicleType: 'Truck' });
    // "I don't know." to the year: accepted, nothing saved for it, and the call goes on to the next question.
    expect(call.finalContext.vehicleYear).toBeUndefined();
    expect(call.finalContext.values.additionalNotes).toBeUndefined();
    expect(call.finalContext.detailsConfirmed).toBe(true);
    expect(said.find((text) => text.includes('Did I get all that right?'))).toBe(
      "A tow for the Ford F-150 truck on Highway 10, near exit 42, by the Shell station. We'll call you back on this number. Did I get all that right?",
    );
  });

  it.each([1, 2, 3])('ends as a hang-up when the caller leaves half-way (seed %i)', async (seed) => {
    const call = await runSimulatedCall(HANG_UP_HALF_WAY, { seed, limitMs: LIMIT_MS });

    expectCompleted(call);
    expect(call.endedBy).toBe('caller');
    expect(call.caller.at(-1)!.what).toBe('hung up');
    expect(call.lead).toBeNull();
    expect(call.finalContext.values.customerName).toBeUndefined();
    // They left while the next question was being asked.
    expect(call.receptionist.at(-1)).toMatchObject({ stopped: 'hangup', filler: false });
  });

  it("returns the gateway's own journal of the call", async () => {
    const call = await runSimulatedCall(PLAIN_TOW, { seed: 1, limitMs: LIMIT_MS });
    const journal = call.journal!;

    expect(journal).not.toBeNull();
    expect(journal.header).toMatchObject({
      callId: 'plain-tow-1',
      businessId: 'simulated',
      startedAt: SIMULATION_EPOCH,
      // The gateway's own default for the wait (WORDS_WAIT_MS), which a simulated call is run with.
      settings: { wordsWaitMs: 300, speakFirst: false, liveWords: false, fillers: true, gate: false, greetings: false },
    });
    expect(journal.entries[0]).toMatchObject({ seq: 0, t: SIMULATION_EPOCH, dir: 'in', source: 'twilio', name: 'start' });
    // In order, on the simulated clock.
    expect(journal.entries.every((entry, i) => entry.seq === i && (i === 0 || entry.t >= journal.entries[i - 1]!.t))).toBe(true);

    const count = (list: typeof journal.entries, source: string, name: string) => list.filter((entry) => entry.source === source && entry.name === name).length;
    const received = inputs(journal.entries);
    const did = outputs(journal.entries);
    // What the journal says came in is what the simulation sent...
    expect(count(received, 'twilio', 'media')).toBe(Math.round(call.simulatedMs / 20));
    expect(count(received, 'model', 'onCallerTurn')).toBe(7);
    expect(count(received, 'model', 'onResponseDone')).toBe(call.model.filter((entry) => entry.name === 'onResponseDone').length);
    expect(count(received, 'model', 'onAudio')).toBe(call.model.filter((entry) => entry.name === 'onAudio').length);
    // ...and what it says went out is what the simulation was sent.
    expect(count(did, 'twilio', 'media')).toBe(call.twilio.filter((sent) => sent.event === 'media').length);
    expect(count(did, 'twilio', 'mark')).toBe(call.twilio.filter((sent) => sent.event === 'mark').length);
    expect(count(did, 'model', 'requestResponse')).toBe(call.model.filter((entry) => entry.name === 'requestResponse').length);
    expect(count(did, 'model', 'submitToolResults')).toBe(7);
    expect(count(did, 'call', 'callSession.handleEvent')).toBe(1);
    // Entries written after the call was handed over are in it too: the session's close comes last.
    expect(journal.entries.at(-1)).toMatchObject({ dir: 'in', source: 'model', name: 'onClose' });

    const without = await runSimulatedCall(PLAIN_TOW, { seed: 1, journal: false, limitMs: LIMIT_MS });
    expect(without.journal).toBeNull();
    // Watching a call does not change it.
    expect(without.model).toEqual(call.model);
  });

  it('cuts off a call that never ends, and says so', async () => {
    const call = await runSimulatedCall(PLAIN_TOW, { seed: 1, limitMs: 20_000 });
    expect(call.endedBy).toBe('limit');
    expect(call.simulatedMs).toBe(20_000);
    expect(call.tornDown).toBe(true);
  });

  it('simulates a minute of call in a fraction of a second', async () => {
    await runSimulatedCall(PLAIN_TOW, { seed: 1 });
    const calls = [];
    for (const seed of [2, 3, 4, 5, 6]) calls.push(await runSimulatedCall(PLAIN_TOW, { seed }));
    const real = calls.reduce((sum, call) => sum + call.realMs, 0);
    const simulated = calls.reduce((sum, call) => sum + call.simulatedMs, 0);
    const perMinute = real / (simulated / 60_000);
    console.log(`simulated calls: ${Math.round(perMinute)} ms of real time per simulated minute (${calls.length} calls, ${Math.round(simulated / 1000)} s simulated)`);
    expect(simulated / calls.length).toBeGreaterThan(55_000);
    // Generous: the suite runs beside other work, and a fuzz run of hundreds of calls only needs this to stay well under a second.
    expect(perMinute).toBeLessThan(1_500);
  });

  it('gives the real clock back, also when the call throws', async () => {
    await runSimulatedCall(HANG_UP_HALF_WAY, { seed: 1 });
    expect(vi.isFakeTimers()).toBe(false);
    expect(Date.now()).toBeGreaterThan(SIMULATION_EPOCH + 86_400_000);

    await expect(runSimulatedCall({ name: 'broken', steps: null as never }, { seed: 1 })).rejects.toThrow();
    expect(vi.isFakeTimers()).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 1));
  });
});

/** The journal's entries from one source, by name. */
const journalled = (call: SimulatedCall, dir: 'in' | 'out', source: string, name: string) =>
  call.journal!.entries.filter((entry) => entry.dir === dir && entry.source === source && entry.name === name);
const requested = (call: SimulatedCall) => eventsOf(call, 'REPLY_REQUESTED').map((event) => (event.payload as { reason: string }).reason);
const saidInReplyTo = (call: SimulatedCall, reason: string) => call.receptionist.filter((line) => line.inReplyTo === reason).map((line) => line.text);

describe('the callers written since the first four', () => {
  it.each(MORE_SCENARIOS.map((scenario) => [scenario.name, scenario] as const))('%s reaches teardown, with an obedient model and with one that misbehaves', async (_name, scenario) => {
    // Two calls each: the fuzzer runs every one of them many more ways.
    expectCompleted(await runSimulatedCall(scenario, { seed: 1, limitMs: LIMIT_MS }));
    expectCompleted(await runSimulatedCall(scenario, { seed: 2, misbehaviour: UNRULY, timings: WIDE_TIMINGS, limitMs: LIMIT_MS }));
  });

  it('checks on a caller who never speaks, then says goodbye and hangs up', async () => {
    const call = await runSimulatedCall(NO_ANSWER, { seed: 1, limitMs: LIMIT_MS });
    expect(call.endedBy).toBe('receptionist');
    expect(call.caller).toEqual([]);
    expect(eventsOf(call, 'CUSTOMER_SILENCE').map((event) => (event.payload as { streak: number }).streak)).toEqual([1, 2]);
    expect(call.receptionist.map((line) => line.inReplyTo)).toEqual(['greeting', 'silence-check', 'silence-goodbye']);
    expect(saidInReplyTo(call, 'silence-check')).toEqual(['Still there?']);
    expect(call.lead).toBeNull();
  });

  it('gives a caller who asked for a moment the long wait, and takes what they come back with', async () => {
    const call = await runSimulatedCall(ASKS_FOR_A_MOMENT, { seed: 1, limitMs: LIMIT_MS });
    expect(call.receptionist.map((line) => line.text)).toContain('Sure, take your time.');
    // Thirteen seconds of quiet, and no "Still there?": the seven-second check is put off for them.
    expect(saidInReplyTo(call, 'silence-check')).toEqual([]);
    expect(call.finalContext.values.location).toBe('3114 Holloway Street');
  });

  it('raises a callback when the caller asks for a person, and ends the call when they say they are done', async () => {
    const call = await runSimulatedCall(WANTS_A_CALLBACK, { seed: 1, limitMs: LIMIT_MS });
    expect(call.ops.map((record) => record.op.kind)).toEqual(expect.arrayContaining(['callback', 'end']));
    expect(call.endedBy).toBe('receptionist');
    expect(requested(call)).toContain('tool-results-goodbye');
  });

  it('has a question about the business looked up in the same reply as the save, two tool calls together', async () => {
    const call = await runSimulatedCall(ASKS_ABOUT_THE_BUSINESS, { seed: 1, limitMs: LIMIT_MS });
    const together = call.model.filter((entry) => entry.name === 'submitToolResults').map((entry) => (entry.data as { results: unknown[] }).results.length);
    expect(Math.max(...together)).toBe(2);
    expect(call.ops.map((record) => record.op.kind)).toContain('business_info');
    expect(call.finalContext.values.location).toBe('3114 Holloway Street');
  });

  it('gives a caller in danger the safety line before anything else', async () => {
    const call = await runSimulatedCall(CALLER_IN_DANGER, { seed: 1, limitMs: LIMIT_MS });
    const said = call.receptionist.filter((line) => !line.filler && !line.greeting).map((line) => line.text);
    expect(said[0]).toContain('call 911 right now');
  });

  it('has the caller speak over the greeting, over a question and over the read-back, and still reach a lead', async () => {
    const over = await runSimulatedCall(TALKS_OVER_GREETING, { seed: 1, limitMs: LIMIT_MS });
    // They began before the greeting had played out.
    const greeting = journalled(over, 'out', 'twilio', 'media').findLast((entry) => (entry.data as { item: string }).item === 'item_a1')!;
    expect(over.caller[0]!.t).toBeLessThan(greeting.t - SIMULATION_EPOCH + 3_000);
    expect(over.finalContext.values).toMatchObject({ serviceType: 'tow', location: '3114 Holloway Street', vehicleModel: 'Civic' });

    const listening = await runSimulatedCall(UH_HUH_OVER_REPLIES, { seed: 1, limitMs: LIMIT_MS });
    // Each sound of listening was talked through or paused for, and the reply carried on: nothing was cut off.
    expect(eventsOf(listening, 'HOLD_RESUMED').length).toBeGreaterThanOrEqual(2);
    expect(eventsOf(listening, 'AI_INTERRUPTED')).toEqual([]);
    expect(listening.lead).not.toBeNull();
    expect(listening.finalContext.detailsConfirmed).toBe(true);

    const corrected = await runSimulatedCall(CORRECTS_MID_INTAKE, { seed: 1, limitMs: LIMIT_MS });
    expect(corrected.finalContext.values).toMatchObject({ vehicleMake: 'Toyota', vehicleModel: 'Corolla', customerName: 'Ali' });

    const quick = await runSimulatedCall(ANSWERS_AS_REPLY_ENDS, { seed: 1, limitMs: LIMIT_MS });
    expect(quick.finalContext.values).toMatchObject({ location: '3114 Holloway Street', vehicleModel: 'Civic', customerName: 'Ali' });
  });

  it('drops what the transcriber wrote in another script, and the receptionist\'s own words heard back', async () => {
    const call = await runSimulatedCall(HEARD_BADLY, { seed: 1, limitMs: LIMIT_MS });
    const dropped = eventsOf(call, 'TRANSCRIPT_DROPPED').map((event) => event.payload as { reason: string; text?: string; kept?: string });
    expect(dropped).toEqual(expect.arrayContaining([expect.objectContaining({ reason: 'script', text: "I'm at 5522 ہائی وے 10.", kept: "I'm at 5522 10." })]));
    expect(dropped).toEqual(expect.arrayContaining([expect.objectContaining({ reason: 'echo', text: 'Thanks for calling Liberty Towing.' })]));
    expect(call.finalContext.values.location).toBe('5522 Highway 10');
  });
});

describe('what a simulated call can be asked for', () => {
  it('has a live transcriber listen beside the session: its words are in the journal, and replies are asked for with them', async () => {
    const call = await runSimulatedCall(PLAIN_TOW, { seed: 1, liveWords: true, limitMs: LIMIT_MS });
    expectCompleted(call);
    expect(call.journal!.header.settings.liveWords).toBe(true);
    expect(journalled(call, 'in', 'stt', 'opened')).toHaveLength(1);
    expect(journalled(call, 'in', 'stt', 'onSettledSegment').map((entry) => (entry.data as { text: string }).text)).toEqual(PLAIN_TOW.steps.map((step) => (step as { text: string }).text));
    expect(journalled(call, 'in', 'stt', 'onInterimTranscript').length).toBeGreaterThan(6);
    // Asked for with the live words, before the session's own transcript was here.
    expect(eventsOf(call, 'REPLY_REQUESTED').some((event) => (event.payload as { live?: boolean }).live === true)).toBe(true);
    expect(call.lead).not.toBeNull();
  });

  it('goes on without live words when the transcriber cannot be reached, hears nothing, or goes down', async () => {
    const unreachable = await runSimulatedCall(PLAIN_TOW, { seed: 1, liveWords: { failsToOpen: 1 }, limitMs: LIMIT_MS });
    expectCompleted(unreachable);
    expect(journalled(unreachable, 'in', 'stt', 'openFailed')).toHaveLength(1);
    expect(journalled(unreachable, 'in', 'stt', 'onSettledSegment')).toEqual([]);
    expect(unreachable.lead).not.toBeNull();

    const deaf = await runSimulatedCall(PLAIN_TOW, { seed: 1, liveWords: { hearsNothing: 1 }, limitMs: LIMIT_MS });
    expectCompleted(deaf);
    expect(journalled(deaf, 'in', 'stt', 'onInterimTranscript')).toEqual([]);
    expect(deaf.lead).not.toBeNull();

    const dropped = await runSimulatedCall(PLAIN_TOW, { seed: 1, liveWords: { drops: 1 }, limitMs: LIMIT_MS });
    expectCompleted(dropped);
    expect(journalled(dropped, 'in', 'stt', 'onClose')).toHaveLength(1);
    expect(dropped.lead).not.toBeNull();

    const flaky = await runSimulatedCall(NOISE_AND_A_DROPPED_YES, { seed: 3, liveWords: FLAKY_TRANSCRIBER, limitMs: LIMIT_MS });
    expectCompleted(flaky);
  });

  it('asks the next question before the save when told to speak first', async () => {
    const call = await runSimulatedCall(PLAIN_TOW, { seed: 1, speakFirst: true, limitMs: LIMIT_MS });
    expectCompleted(call);
    expect(call.journal!.header.settings.speakFirst).toBe(true);
    expect(requested(call)).toEqual(expect.arrayContaining(['speak-first', 'save-after']));
    const spokenFirst = call.journal!.entries
      .filter((entry) => entry.dir === 'out' && entry.source === 'model' && entry.name === 'requestResponse' && (entry.data as { request?: { reason?: string } }).request?.reason === 'speak-first')
      .map((entry) => String((entry.data as { request: { instructions?: string } }).request.instructions));
    // Every answer is spoken to first. Where no line is known to follow it, the model is given what is still needed:
    // the first is the caller's opening line, which says what help they need and what is wrong.
    expect(spokenFirst[0]).toContain('Do not call a tool in this reply: what they said is saved straight after it.');
    expect(spokenFirst[0]).toContain('Still needed, in order: ');
    expect(spokenFirst[0]).not.toContain('ask exactly:');
    // Where one is known, it is asked word for word: "It's a Honda Civic." has a make and model in it, and the name follows.
    const vehicle = spokenFirst.find((instructions) => instructions.includes('The caller just answered your question: "It\'s a Honda Civic."'));
    expect(vehicle).toContain('ask exactly: "And who am I speaking with?"');
    // Each is followed by its save, and the lead has everything.
    expect(requested(call).filter((reason) => reason === 'save-after').length).toBe(requested(call).filter((reason) => reason === 'speak-first').length);
    expect(call.finalContext.values).toMatchObject({ serviceType: 'tow', vehicleCondition: "won't start", location: '3114 Holloway Street', vehicleMake: 'Honda', vehicleModel: 'Civic', customerName: 'Ali' });
    expect(call.lead).not.toBeNull();
  });

  it('asks a caller whose name did not come through to spell it, says none of it back, and keeps the spelled name (579edadd)', async () => {
    for (const speakFirst of [true, false]) {
      const call = await runSimulatedCall(SPELLS_THEIR_NAME, { seed: 1, speakFirst, spellNames: true, limitMs: LIMIT_MS });
      expectCompleted(call);
      const said = call.spoken.map((reply) => reply.text);
      expect(said).toContain(SPELL_YOUR_NAME);
      expect(said.join(' ')).not.toMatch(/travel/i);
      expect(call.lead).not.toBeNull();
      expect(call.finalContext.values.customerName).toBe('Trevor');
      expect(call.finalContext.values.additionalNotes).toBeUndefined();
      if (speakFirst) expect(said).toContainEqual(expect.stringContaining('Thanks, Trevor.'));
    }
  });

  it('with no spelling asked for, saves the name the model heard, and says none of what the transcriber wrote back', async () => {
    // The model hears the audio: "It's Trevor", written "It's travel.".
    const HEARD_RIGHT: Scenario = {
      name: 'name-heard-right',
      steps: [
        ...SPELLS_THEIR_NAME.steps.slice(0, 3),
        say("It's Trevor.", { transcript: "It's travel.", liveTranscript: "It's travel.", calls: save({ customerName: 'Trevor' }) }),
        ...SPELLS_THEIR_NAME.steps.slice(5),
      ],
    };
    for (const speakFirst of [true, false]) {
      const call = await runSimulatedCall(HEARD_RIGHT, { seed: 1, speakFirst, limitMs: LIMIT_MS });
      expectCompleted(call);
      const said = call.spoken.map((reply) => reply.text);
      expect(said).not.toContain(SPELL_YOUR_NAME);
      expect(said.join(' ')).not.toMatch(/travel/i);
      expect(call.finalContext.values.customerName).toBe('Trevor');
      expect(call.lead).not.toBeNull();
    }
  });

  it('gives a caller who pauses in an answer time to go on, and answers the whole of it once (40098d72)', async () => {
    // "I am in 70", a pause longer than the turn detector's silence (450 to 570 ms here; about 1 s on a real
    // call, where the pause was 1.3 s), then the rest.
    const PAUSES: Scenario = {
      name: 'pauses-in-the-address',
      steps: [
        say("Hi, I need a tow. My car won't start.", { calls: save({ serviceType: 'tow', vehicleCondition: "won't start" }) }),
        say('I am in 70', { transcript: 'I am in 70' }),
        say('Second Street on Broadway Avenue.', { when: { at: 'after-pause', pauseMs: { min: 900, max: 900 } }, calls: save({ location: '70 Second Street on Broadway Avenue' }) }),
        { kind: 'hangup' },
      ],
    };
    const patient = await runSimulatedCall(PAUSES, { seed: 1, patienceMs: 600, limitMs: LIMIT_MS });
    expectCompleted(patient);
    const asked = (call: SimulatedCall) => requested(call).filter((reason) => reason === 'caller-turn').length;
    const hasty = await runSimulatedCall(PAUSES, { seed: 1, limitMs: LIMIT_MS });
    expectCompleted(hasty);
    // Without the wait, the pause gets a reply of its own.
    expect(asked(patient)).toBeLessThan(asked(hasty));
  });

  it('asks a caller who gives only a kind of vehicle for its make and model, and not the question named to follow a make and model', async () => {
    // "It's a pickup." answers "What's the make and model?" with neither. The question named to follow the
    // vehicle is for an answer that has them: asked here, the name would come before the make and model.
    const A_PICKUP: Scenario = {
      name: 'only-a-pickup',
      steps: [
        say("Hi, I need a tow. My car won't start.", { calls: save({ serviceType: 'tow', vehicleCondition: "won't start" }) }),
        say("I'm at 3114 Holloway Street.", { calls: save({ location: '3114 Holloway Street' }) }),
        say("It's a pickup.", { calls: save({ vehicleType: 'pickup' }) }),
        say("No, I don't."),
        say('My name is Ali.', { calls: save({ customerName: 'Ali' }) }),
        say('Yes, it is.', { calls: save({ callerIdConfirmed: true }) }),
        say("Yes, that's right.", { calls: confirm }),
      ],
    };
    // An obedient model; one that saves and asks in one reply wherever the note names a question; and the gateway asking first.
    for (const options of [{}, { misbehaviour: { speaksWithSave: 1 } }, { speakFirst: true }]) {
      const call = await runSimulatedCall(A_PICKUP, { seed: 1, limitMs: LIMIT_MS, ...options });
      expectCompleted(call);
      const said = call.receptionist.filter((line) => !line.filler).map((line) => line.text);
      const at = (words: string) => said.findIndex((text) => text.includes(words));
      // Asked once, in other words than the question they have just heard, and before the name.
      expect(said.filter((text) => text.includes('Do you know the make and model?')), JSON.stringify(options)).toHaveLength(1);
      expect(at("What's the make and model?")).toBeLessThan(at('Do you know the make and model?'));
      expect(at('Do you know the make and model?')).toBeLessThan(at('who am I speaking with?'));
      // "No, I don't.": the call moves on, and no year is asked of a vehicle with no name.
      expect(said.some((text) => /\byear\b/i.test(text))).toBe(false);
      const pickup = eventsOf(call, 'REPLY_REQUESTED')
        .map((event) => event.payload as { reason: string; said?: string; instructions?: string })
        .filter((asked) => asked.said === "It's a pickup.");
      expect(pickup).toHaveLength(1);
      // Never answered with the line named to follow a make and model, asked word for word.
      expect(String(pickup[0]!.instructions ?? '')).not.toContain('ask exactly:');
      if ('speakFirst' in options) {
        // The backend took the kind of vehicle from their words, so there is nothing left for a save after: the reply
        // goes the ordinary way. Every other answer on the call is spoken to first.
        expect(pickup[0]).toMatchObject({ reason: 'caller-turn' });
        expect(requested(call)).toContain('speak-first');
      } else {
        expect(requested(call)).not.toContain('speak-first');
      }
      expect(eventsOf(call, 'ACTION_DEVIATION'), JSON.stringify(options)).toEqual([]);
      expect(call.finalContext.detailsConfirmed).toBe(true);
      expect(said.find((text) => text.includes('Did I get all that right?'))).toBe("A tow for the pickup at 3114 Holloway Street. We'll call you back on this number. Did I get all that right?");
    }
  });

  it('has the word lists judge the caller\'s lines, as a call without Jev does', async () => {
    const call = await runSimulatedCall(PLAIN_TOW, { seed: 1, judge: 'rules', limitMs: LIMIT_MS });
    expectCompleted(call);
    expect(call.ops.map((record) => record.op.kind)).toContain('judgment');
    expect(call.lead).not.toBeNull();
  });

  it('plays the greeting from a recording, and the caller answers it as they would the model\'s', async () => {
    const call = await runSimulatedCall(PLAIN_TOW, { seed: 1, recordedGreeting: true, limitMs: LIMIT_MS });
    expectCompleted(call);
    expect(call.journal!.header.settings.greetings).toBe(true);
    expect(requested(call)).not.toContain('greeting');
    expect(call.model.filter((entry) => entry.name === 'addAssistantMessage').map((entry) => (entry.data as { text: string }).text)).toEqual(['Thanks for calling Liberty Towing. How can I help?']);
    // Sent the instant the stream started; the caller speaks once it has played, not after waiting for a reply that never comes.
    expect(journalled(call, 'out', 'twilio', 'media')[0]).toMatchObject({ t: SIMULATION_EPOCH, data: { item: 'greeting' } });
    expect(call.caller[0]!.t).toBeLessThan(5_000);
    expect(call.lead).not.toBeNull();
  });

  it('ends the call at the tenant\'s maximum length, and at its turn limit', async () => {
    const timed = await runSimulatedCall(PLAIN_TOW, { seed: 1, maxCallSeconds: 20, limitMs: LIMIT_MS });
    expectCompleted(timed);
    expect(timed.endedBy).toBe('receptionist');
    expect(journalled(timed, 'in', 'timer', 'limit').map((entry) => entry.t - SIMULATION_EPOCH)).toEqual([expect.closeTo(20_000, -2)]);
    expect(requested(timed)).toContain('time-limit-goodbye');
    expect(timed.simulatedMs).toBeLessThan(42_000);

    const turns = await runSimulatedCall(PLAIN_TOW, { seed: 1, flow: { maxTurns: 3 }, limitMs: LIMIT_MS });
    expectCompleted(turns);
    expect(requested(turns)).toContain('turn-limit-goodbye');
    expect(turns.caller.filter((entry) => entry.what === 'began').length).toBeLessThan(6);
  });

  it('holds Twilio\'s marks up, or loses them, when told to', async () => {
    const late = await runSimulatedCall(PLAIN_TOW, { seed: 1, twilio: { lateMark: 0.2 }, limitMs: LIMIT_MS });
    expectCompleted(late);
    const sent = journalled(late, 'out', 'twilio', 'mark').map((entry) => (entry.data as { name: string }).name);
    const echoed = journalled(late, 'in', 'twilio', 'mark').map((entry) => (entry.data as { name: string }).name);
    // Held up, and still in the order they were sent: they come over one socket.
    expect(echoed).toEqual(sent.filter((name) => echoed.includes(name)));
    expect(late.lostMarks).toEqual([]);

    const lost = await runSimulatedCall(GOES_QUIET, { seed: 1, twilio: { lostMark: 1 }, limitMs: 60_000 });
    expect(journalled(lost, 'in', 'twilio', 'mark')).toEqual([]);
    expect(lost.lostMarks.length).toBe(journalled(lost, 'out', 'twilio', 'mark').length);
  });

  it('ignores a second start on a stream that has already named its call', async () => {
    const call = await runSimulatedCall(PLAIN_TOW, { seed: 1, repeatedStartAfterMs: 400, limitMs: LIMIT_MS });
    expectCompleted(call);
    expect(journalled(call, 'in', 'twilio', 'start')).toHaveLength(2);
    expect(call.sessionsOpened).toBe(1);
    expect(call.sessionsLeftOpen).toBe(0);
    // And the call it carries is the call it would have been.
    const plain = await runSimulatedCall(PLAIN_TOW, { seed: 1, limitMs: LIMIT_MS });
    expect(call.spoken).toEqual(plain.spoken);
  });

  it('admits a stream through a gate, when there is one', async () => {
    const call = await runSimulatedCall(PLAIN_TOW, { seed: 1, gate: true, limitMs: LIMIT_MS });
    expectCompleted(call);
    expect(call.journal!.header.settings.gate).toBe(true);
    expect(journalled(call, 'out', 'call', 'gate.admit')).toHaveLength(1);
    expect(call.lead).not.toBeNull();
  });

  it('has the backend fail, or be slow, over what it is asked', async () => {
    const failing = await runSimulatedCall(PLAIN_TOW, { seed: 1, backendFailure: 1, backendFailureOf: ['update'], limitMs: LIMIT_MS });
    expect(failing.tornDown).toBe(true);
    expect(failing.errors).toEqual([]);
    const unsaved = eventsOf(failing, 'TOOL_CALL')
      .map((event) => event.payload as { kind?: string; understood?: boolean; output?: { error?: string } })
      .filter((payload) => payload.kind === 'update_call_information');
    expect(unsaved.length).toBeGreaterThan(0);
    expect(unsaved.every((payload) => payload.understood === false && payload.output?.error === 'could not be saved')).toBe(true);
    expect(failing.finalContext.values.location).toBeUndefined();

    // Slow enough for the caller to hang up while a save is with the backend.
    const hung = await runSimulatedCall(HANGS_UP_WHILE_SAVING, { seed: 1, slowSaves: 1, limitMs: LIMIT_MS });
    expectCompleted(hung);
    const entries = hung.journal!.entries;
    const stop = entries.find((entry) => entry.dir === 'in' && entry.source === 'twilio' && entry.name === 'stop')!;
    const open = journalled(hung, 'out', 'call', 'callSession.applyIntakeOperation').filter((entry) => {
      const kind = (entry.data as { args: { op: { kind: string } } }).args.op.kind;
      const result = entries.find((answer) => answer.dir === 'in' && answer.source === 'result' && (answer.data as { of: number }).of === entry.seq);
      return kind === 'update' && entry.seq < stop.seq && result !== undefined && result.seq > stop.seq;
    });
    expect(open).toHaveLength(1);
  });

  it('has the session itself go wrong: slow to start, never starting, reporting an error, going down', async () => {
    const stuck = await runSimulatedCall(PLAIN_TOW, { seed: 1, misbehaviour: { neverStarts: 1 }, limitMs: LIMIT_MS });
    expectCompleted(stuck);
    // Nothing ever starts: the greeting is given half a minute, covered by a filler every five seconds, and the call ends as a failure.
    expect(stuck.endedBy).toBe('failure');
    expect(stuck.simulatedMs).toBeGreaterThanOrEqual(30_000);
    expect(stuck.simulatedMs).toBeLessThan(31_000);
    expect(stuck.receptionist.every((line) => line.filler)).toBe(true);
    expect(stuck.receptionist.filter((line) => line.inReplyTo === 'filler').length).toBeGreaterThanOrEqual(5);
    expect(eventsOf(stuck, 'PROVIDER_ERROR').map((event) => (event.payload as { stage: string }).stage)).toEqual(['reply_stalled', 'fatal']);

    const slow = await runSimulatedCall(PLAIN_TOW, { seed: 2, misbehaviour: { slowStart: 0.3 }, limitMs: LIMIT_MS });
    expectCompleted(slow);
    expect(eventsOf(slow, 'PROVIDER_ERROR').map((event) => (event.payload as { stage: string }).stage)).toContain('reply_stalled');
    expect(slow.lead).not.toBeNull();

    const erring = await runSimulatedCall(PLAIN_TOW, { seed: 1, misbehaviour: { sessionError: 1 }, limitMs: LIMIT_MS });
    expectCompleted(erring);
    // One for each of the caller's seven turns.
    expect(eventsOf(erring, 'PROVIDER_ERROR').filter((event) => (event.payload as { stage: string }).stage === 'error')).toHaveLength(7);
    // An error the session reports and survives costs the call nothing.
    expect(erring.lead).not.toBeNull();

    const down = await runSimulatedCall(PLAIN_TOW, { seed: 1, misbehaviour: { sessionDrops: 1 }, limitMs: LIMIT_MS });
    expectCompleted(down);
    expect(down.endedBy).toBe('failure');
    expect(journalled(down, 'in', 'model', 'onClose')).toHaveLength(1);
    expect(down.caller.filter((entry) => entry.what === 'began')).toHaveLength(1);

    // Down during the goodbye: the lead is made already, and the call just ends.
    const leaving = await runSimulatedCall(PLAIN_TOW, { seed: 1, misbehaviour: { dropsInGoodbye: 1 }, limitMs: LIMIT_MS });
    expectCompleted(leaving);
    expect(leaving.endedBy).toBe('receptionist');
    expect(leaving.lead).not.toBeNull();
  });

  it('has the model garble a tool call and send it again, or lose a detail for good', async () => {
    const garbled = await runSimulatedCall(PLAIN_TOW, { seed: 1, misbehaviour: { garbledToolCall: 0.4 }, limitMs: LIMIT_MS });
    expectCompleted(garbled);
    expect(eventsOf(garbled, 'TOOL_CALL').some((event) => (event.payload as { understood?: boolean }).understood === false)).toBe(true);
    // Sent again with the next reply: nothing the caller said is lost.
    expect(garbled.finalContext.values).toMatchObject({ location: '3114 Holloway Street', vehicleModel: 'Civic', customerName: 'Ali' });

    const forgetful = await runSimulatedCall(PLAIN_TOW, { seed: 1, misbehaviour: { skipsSave: 1 }, limitMs: LIMIT_MS });
    expect(forgetful.tornDown).toBe(true);
    expect(forgetful.finalContext.values.location).toBeUndefined();
    expect(forgetful.finalContext.detailsConfirmed).toBeFalsy();
  });

  it('has the caller wait out a reply that is cut off, when told to', async () => {
    // A reply is stopped two words in. The first callers written answer the
    // question they heard the start of; a caller who waits, as a person does,
    // waits for what is said next. While the gateway asked for nothing in
    // place of a third stopped reply, the caller who waited was left in
    // silence and checked on ("Still there?"): that is what this call showed.
    // The gateway now has the fixed line said in place of every stopped reply
    // from the second on, so the caller who waits hears it, answers, and is
    // not checked on. On this call the two callers now go the same way.
    const options = { seed: 9, misbehaviour: { guardrailLine: 0.35 }, limitMs: LIMIT_MS };
    const answers = await runSimulatedCall(PLAIN_TOW, options);
    const waits = await runSimulatedCall(PLAIN_TOW, { ...options, callerWaitsOutCutOffs: true });
    expect(saidInReplyTo(answers, 'silence-check')).toEqual([]);
    expect(saidInReplyTo(waits, 'silence-check')).toEqual([]);
    // Three replies are stopped after the first on this call, one more than before the year was asked for: one more question to put a price in front of.
    expect(saidInReplyTo(waits, 'guardrail-fallback')).toHaveLength(3);
  });

  it('goes the same way twice with everything switched on', async () => {
    const options = {
      seed: 5,
      misbehaviour: HARSH,
      timings: WIDE_TIMINGS,
      liveWords: FLAKY_TRANSCRIBER,
      speakFirst: true,
      judge: 'rules' as const,
      recordedGreeting: true,
      gate: true,
      twilio: { lateMark: 0.1 },
      slowSaves: 0.5,
      backendFailure: 0.03,
      maxCallSeconds: 70,
      limitMs: LIMIT_MS,
    };
    const first = await runSimulatedCall(HEARD_BADLY, options);
    const second = await runSimulatedCall(HEARD_BADLY, options);
    expect(second.journal!.entries).toEqual(first.journal!.entries);
    expect(second.model).toEqual(first.model);
    expect(second.caller).toEqual(first.caller);
  });
});

/**
 * The scripted model keeps the books `OpenAiRealtimeConversation` keeps: one
 * reply at a time, one request held behind it, and a cancel that only reaches
 * a reply already reported started.
 */
describe('ScriptedModel', () => {
  afterEach(() => vi.useRealTimers());

  function model() {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: SIMULATION_EPOCH });
    const heard: string[] = [];
    const callbacks: RealtimeConversationCallbacks = {
      onSpeechStarted: () => heard.push('speech started'),
      onSpeechStopped: (ms) => heard.push(`speech stopped ${ms}`),
      onCallerTurn: (id) => heard.push(`turn ${id}`),
      onCallerTranscript: (id, text) => heard.push(`transcript ${id} ${text}`),
      onResponseStarted: (id, requested, reason, tag) => heard.push(`started ${id} ${requested ? reason : 'unasked'} ${tag ?? '-'}`),
      onToolCallStarted: (id, name) => heard.push(`tool ${id} ${name}`),
      onAudio: () => {},
      onSpokenText: () => {},
      onResponseDone: (response) => heard.push(`done ${response.id} ${response.status} ${response.toolCalls.map((call) => `${call.name}${call.arguments}`).join(',')}`.trim()),
      onError: (error) => heard.push(`error ${error.message}`),
      onClose: () => heard.push('closed'),
    };
    const rng = new Seeded(1);
    const scripted = new ScriptedModel(callbacks, DEFAULT_TIMINGS, OBEDIENT, rng.fork('model'), rng.fork('misbehaviour'), SIMULATION_EPOCH);
    const line = (text: string) => ({ instructions: `You are a receptionist.\n\nRIGHT NOW\nSay exactly this and nothing else: "${text}"`, toolChoice: 'none' as const });
    return { scripted, heard, line };
  }

  it('says a line it is given word for word, and reports the reason and number of the request it answers', () => {
    const { scripted, heard, line } = model();
    scripted.requestResponse({ ...line('Still there?'), reason: 'silence-check', tag: '4' });
    vi.advanceTimersByTime(10_000);

    expect(heard).toEqual(['started resp_1 silence-check 4', 'done resp_1 completed']);
    expect(scripted.spoken).toMatchObject([{ text: 'Still there?', delivered: 'Still there?', status: 'completed', requested: true, reason: 'silence-check' }]);
  });

  it('holds one request behind the reply under way, and the latest replaces the one held', () => {
    const { scripted, heard, line } = model();
    scripted.requestResponse({ ...line('One.'), reason: 'first', tag: '1' });
    scripted.requestResponse({ ...line('Two.'), reason: 'second', tag: '2' });
    scripted.requestResponse({ ...line('Three.'), reason: 'third', tag: '3' });
    vi.advanceTimersByTime(20_000);

    expect(heard).toEqual(['started resp_1 first 1', 'done resp_1 completed', 'started resp_2 third 3', 'done resp_2 completed']);
    expect(scripted.spoken.map((reply) => reply.text)).toEqual(['One.', 'Three.']);
  });

  it('cancels only a reply that has been reported started, and drops the request held unless told to keep it', () => {
    const { scripted, heard, line } = model();
    scripted.requestResponse({ ...line('One.'), reason: 'first', tag: '1' });
    scripted.requestResponse({ ...line('Two.'), reason: 'second', tag: '2' });
    // Not started yet: the cancel reaches nothing, but the request held is dropped.
    scripted.cancelResponse();
    vi.advanceTimersByTime(20_000);
    expect(heard).toEqual(['started resp_1 first 1', 'done resp_1 completed']);

    heard.length = 0;
    scripted.requestResponse({ ...line('A long line that takes a while to say in full.'), reason: 'third', tag: '3' });
    vi.advanceTimersByTime(DEFAULT_TIMINGS.responseCreatedMs.max + DEFAULT_TIMINGS.sessionReadyMs.max);
    expect(heard).toEqual(['started resp_2 third 3']);
    scripted.requestResponse({ ...line('Four.'), reason: 'fourth', tag: '4' });
    scripted.cancelResponse({ keepQueued: true });
    vi.advanceTimersByTime(20_000);
    expect(heard).toEqual(['started resp_2 third 3', 'done resp_2 cancelled', 'started resp_3 fourth 4', 'done resp_3 completed']);
  });

  it('follows the pinned note: saves what it heard, then asks the question the next note gives', () => {
    const { scripted, heard } = model();
    // The caller says a line, and goes quiet.
    for (let i = 0; i < 40; i += 1) {
      scripted.hear(true);
      vi.advanceTimersByTime(20);
    }
    scripted.partEnded({ step: 0, part: 0, last: true, text: "It's a Honda Civic.", calls: [{ tool: 'update_call_information', args: { vehicleMake: 'Honda', vehicleModel: 'Civic' } }], beganAt: 0, endedAt: 800 });
    for (let i = 0; i < 60; i += 1) {
      scripted.hear(false);
      vi.advanceTimersByTime(20);
    }
    expect(heard[0]).toBe('speech started');
    expect(heard[1]).toMatch(/^speech stopped \d+$/);
    expect(heard[2]).toBe('turn item_c1');
    expect(heard[3]).toBe("transcript item_c1 It's a Honda Civic.");
    // OpenAI's measure of the speech: the sound, the padding before it and the silence that ended it.
    expect(Number(heard[1]!.split(' ')[2])).toBeGreaterThanOrEqual(780 + DEFAULT_TIMINGS.vadPrefixPaddingMs + DEFAULT_TIMINGS.turnSilenceMs);

    heard.length = 0;
    scripted.addNote('CALL STATE\n- nothing saved yet\n\nREQUIRED ACTION: ASK_VEHICLE\nAsk what they\'re driving. Say it like: "What are you driving?"\n\nTHE CALLER JUST SAID: "It\'s a Honda Civic."\nSave it with update_call_information first and say nothing until the result.', { pinned: true });
    scripted.requestResponse({ reason: 'caller-turn', tag: '2' });
    vi.advanceTimersByTime(10_000);
    expect(heard).toEqual(['started resp_1 caller-turn 2', 'tool resp_1 update_call_information', 'done resp_1 completed update_call_information{"vehicleMake":"Honda","vehicleModel":"Civic"}']);

    heard.length = 0;
    scripted.submitToolResults(
      [{ callId: 'call_1', output: { saved: { vehicleMake: 'Honda', vehicleModel: 'Civic' } } }],
      'CALL STATE\n- Vehicle: Honda Civic\nThe caller has just heard a short ack from you. Don\'t say another: start with what comes next.\n\nREQUIRED ACTION: ASK_VEHICLE_CONDITION\nAsk what\'s wrong with the vehicle. Say it like: "What\'s wrong with it?"\n\nIf what they just said needs a reply, answer it in one sentence FIRST, then ask the next thing.',
      { tag: '3' },
    );
    vi.advanceTimersByTime(10_000);
    expect(heard).toEqual(['started resp_2 tool-results 3', 'done resp_2 completed']);
    // Saved once: the detail is not sent again.
    expect(scripted.spoken.map((reply) => reply.text)).toEqual(["What's wrong with it?"]);
  });

  it('goes on delivering what was on its way after it is closed, then reports the close and nothing more', () => {
    const { scripted, heard, line } = model();
    scripted.requestResponse({ ...line('One.'), reason: 'first', tag: '1' });
    vi.advanceTimersByTime(DEFAULT_TIMINGS.responseCreatedMs.max + DEFAULT_TIMINGS.sessionReadyMs.max);
    scripted.close();
    scripted.requestResponse({ ...line('Two.'), reason: 'second', tag: '2' });
    vi.advanceTimersByTime(20_000);

    expect(heard).toEqual(['started resp_1 first 1', 'closed']);
    expect(vi.getTimerCount()).toBe(0);
  });
});
