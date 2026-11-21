import { afterEach, describe, expect, it, vi } from 'vitest';

import { checkReply } from '../../../../conversation/guardrails';
import { inputs, outputs } from '../../../realtime/journal/call-journal';
import type { RealtimeConversationCallbacks } from '../../../realtime/openai-realtime-conversation';
import { Seeded, mulberry32 } from './seeded';
import {
  CORRECTION_OVER_READ_BACK,
  DEFAULT_TIMINGS,
  GUARDRAIL_BREAKING_LINES,
  HANG_UP_HALF_WAY,
  HESITANT_CALLER,
  OBEDIENT,
  PLAIN_TOW,
  SCENARIOS,
  SIMULATION_EPOCH,
  ScriptedModel,
  UNRULY,
  WIDE_TIMINGS,
  runSimulatedCall,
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
    expect(call.lead!.callerTurn).toBe(6);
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
    expect(eventsOf(call, 'GUARDRAIL_TRIPPED', 'ACTION_DEVIATION'), about(call)).toEqual([]);

    // Everything the model said reached the caller, whole and in the order it was said.
    const said = call.receptionist.filter((line) => !line.filler);
    expect(said.filter((line) => line.stopped)).toEqual([]);
    expect(said.map((line) => line.text)).toEqual(call.spoken.map((reply) => reply.text));
    expect(call.spoken.every((reply) => reply.status === 'completed' && reply.delivered === reply.text)).toBe(true);
    const order = ['Thanks for calling Liberty Towing', 'Where are you right now?', 'What are you driving?', 'who am I speaking with?', 'best number to reach you', "Let me make sure I've got this right. Ali, you need a tow", "You're all set, Ali."];
    expect(said).toHaveLength(order.length);
    order.forEach((words, i) => expect(said[i]!.text, about(call)).toContain(words));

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

    it('reaches teardown with an obedient model', async () => {
      for (const seed of seeds) expectCompleted(await runSimulatedCall(scenario, { seed, limitMs: LIMIT_MS }));
    });

    it('reaches teardown with a model that misbehaves', async () => {
      for (const seed of seeds) expectCompleted(await runSimulatedCall(scenario, { seed, misbehaviour: UNRULY, limitMs: LIMIT_MS }));
    });

    it('reaches teardown with every delay as wide as it can be, and without fillers', async () => {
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
      settings: { wordsWaitMs: 500, speakFirst: false, liveWords: false, fillers: true, gate: false, greetings: false },
    });
    expect(journal.entries[0]).toMatchObject({ seq: 0, t: SIMULATION_EPOCH, dir: 'in', source: 'twilio', name: 'start' });
    // In order, on the simulated clock.
    expect(journal.entries.every((entry, i) => entry.seq === i && (i === 0 || entry.t >= journal.entries[i - 1]!.t))).toBe(true);

    const count = (list: typeof journal.entries, source: string, name: string) => list.filter((entry) => entry.source === source && entry.name === name).length;
    const received = inputs(journal.entries);
    const did = outputs(journal.entries);
    // What the journal says came in is what the simulation sent...
    expect(count(received, 'twilio', 'media')).toBe(Math.round(call.simulatedMs / 20));
    expect(count(received, 'model', 'onCallerTurn')).toBe(6);
    expect(count(received, 'model', 'onResponseDone')).toBe(call.model.filter((entry) => entry.name === 'onResponseDone').length);
    expect(count(received, 'model', 'onAudio')).toBe(call.model.filter((entry) => entry.name === 'onAudio').length);
    // ...and what it says went out is what the simulation was sent.
    expect(count(did, 'twilio', 'media')).toBe(call.twilio.filter((sent) => sent.event === 'media').length);
    expect(count(did, 'twilio', 'mark')).toBe(call.twilio.filter((sent) => sent.event === 'mark').length);
    expect(count(did, 'model', 'requestResponse')).toBe(call.model.filter((entry) => entry.name === 'requestResponse').length);
    expect(count(did, 'model', 'submitToolResults')).toBe(6);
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
    scripted.lineEnded({ kind: 'say', text: "It's a Honda Civic.", calls: [{ tool: 'update_call_information', args: { vehicleMake: 'Honda', vehicleModel: 'Civic' } }] });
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
