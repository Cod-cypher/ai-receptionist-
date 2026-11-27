/**
 * The simulated call held to what real calls do: its delays to the delays
 * real calls measured, its pauses to the pauses that did and did not end a
 * turn on them, and the gateway, under those delays, to what it should do
 * with a caller who pauses, goes on, is heard two ways, or breaks in.
 *
 * WHAT THIS DOES AND DOES NOT TEST. The gateway here is the real one, given
 * real Twilio media messages through the door real ones come in by. OpenAI
 * and Deepgram are stand-ins. The stand-in turn detector is told whether
 * each frame is sound or quiet and keeps OpenAI's clocks; it does not listen
 * to audio. So these tests show what the gateway does with the events a real
 * call sends, at the times a real call sends them. They do not show that
 * OpenAI's detector hears a given voice, at a given threshold, on a given
 * line, as speech: for that there is only real audio through the real
 * session (see the last test).
 */

import { describe, expect, it } from 'vitest';

import type { JournalEntry } from '../../../realtime/journal/call-journal';
import { checkCall, describeCallViolation } from './call-invariants';
import { STAGES, callTiming, describeTiming, mergeTimings, spread, type CallTiming, type StageName } from './call-timing';
import { checkInvariants } from './invariants';
import {
  REAL_CALL_TIMING,
  REAL_CALLS_TURNS,
  REAL_LIVE_NEVER_SETTLED,
  REAL_LIVE_SETTLED_BEFORE_COMMIT,
  REAL_PAUSE_ALWAYS_ENDS_A_TURN_OVER_MS,
  REAL_PAUSE_NEVER_ENDS_A_TURN_UNDER_MS,
} from './real-call-timing';
import {
  ADDRESS_WITH_PAUSES,
  AS_ON_A_REAL_CALL,
  ASKS_A_QUESTION_MID_INTAKE,
  BREAKS_IN_WITH_A_DETAIL,
  CORRECTS_WHAT_THEY_SAID,
  NORMAL_TOWING_REQUEST,
  PAUSES_MS,
  REALISTIC_SCENARIOS,
  SEVERAL_DETAILS_AT_ONCE,
  SLOW_AND_IN_PIECES,
  TRANSCRIBERS_DISAGREE,
  goesOnAt,
} from './realistic-scenarios';
import {
  DEFAULT_TIMINGS,
  MEASURED_TIMINGS,
  MEASURED_TRANSCRIBER,
  STEADY_TRANSCRIBER,
  confirm,
  runSimulatedCall,
  say,
  sayInParts,
  type PauseUntil,
  type Scenario,
  type SimulatedCall,
  type SimulationOptions,
} from './simulated-call';

const TIMEOUT = 180_000;
/** Seeds each call is run on. The same seeds give the same calls, so a count here is a fact until the gateway or the simulator changes. */
const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];

const real = (scenario: Scenario, seed: number, extra: Partial<SimulationOptions> = {}) => runSimulatedCall(scenario, { seed, ...AS_ON_A_REAL_CALL, ...extra });
/** One at a time: every simulated call takes the fake clock for itself. */
async function each(scenario: Scenario, extra: Partial<SimulationOptions> = {}, seeds: readonly number[] = SEEDS): Promise<SimulatedCall[]> {
  const calls: SimulatedCall[] = [];
  for (const seed of seeds) calls.push(await real(scenario, seed, extra));
  return calls;
}

const fields = (value: unknown) => (value ?? {}) as Record<string, unknown>;
const trail = (call: SimulatedCall, type: string): Array<Record<string, unknown> & { turn: number }> =>
  call.events.filter((event) => event.type === type).map((event) => ({ ...fields(event.payload), turn: typeof fields(event.payload).turn === 'number' ? (fields(event.payload).turn as number) : event.turn }));
const committed = (call: SimulatedCall) => call.turns.filter((turn) => turn.committedAt !== null);
/** The turns the parts of step `step` ended up in, in order. */
const turnsOf = (call: SimulatedCall, step: number) => committed(call).filter((turn) => turn.parts.some((part) => part.step === step));
const turnNumber = (call: SimulatedCall, turn: SimulatedCall['turns'][number]) => committed(call).indexOf(turn) + 1;
/** What the model was told the caller had just said, in order. */
const quoted = (call: SimulatedCall) => trail(call, 'REPLY_REQUESTED').flatMap((asked) => (typeof asked.said === 'string' ? [asked.said] : []));
/** The model's own replies the caller heard something of, with the turn each answered. */
const heardReplies = (call: SimulatedCall) => trail(call, 'AI_RESPONSE').filter((said) => !said.filler && !said.greeting && Number(said.heardMs) > 0);
/** Whether the caller heard a reply of the model's to the first half of the line said in two (step 1), which they had not finished. */
function heardAReplyToTheHalf(call: SimulatedCall): boolean {
  const [first, second] = turnsOf(call, 1);
  if (!first || !second) return false;
  const number = turnNumber(call, first);
  return heardReplies(call).some((said) => said.turn === number);
}
const journalOf = (call: SimulatedCall): readonly JournalEntry[] => call.journal!.entries;
const inputs = (call: SimulatedCall, source: string, name: string) => journalOf(call).filter((entry) => entry.dir === 'in' && entry.source === source && entry.name === name);
/** The rules of invariants.ts a call breaks, but for the filler over a caller who went on, which is known and kept in call-fuzz.test.ts (lead 17). */
const brokenRules = (call: SimulatedCall) => checkInvariants(journalOf(call)).filter((broken) => !(broken.rule === 'starts-over-caller' && broken.message.startsWith('filler '))).map((broken) => `${broken.rule}: ${broken.message}`);
const healthy = (call: SimulatedCall) => ({ errors: call.errors, tornDown: call.tornDown, timersLeft: call.timersLeft, endedBy: call.endedBy === 'limit' ? 'limit' : 'ended' });
const HEALTHY = { errors: [], tornDown: true, timersLeft: 0, endedBy: 'ended' };

describe('the simulated call, against what real calls measured', () => {
  /** The stages that are the providers' and the backend's doing, not the gateway's own waiting. */
  const HELD_TO: StageName[] = [
    'firstSoundToSpeechStarted',
    'lastSoundToSpeechStopped',
    'committedToTranscript',
    'lastSoundToLiveSettled',
    'stateRead',
    'requestToResponseStarted',
    'responseStartedToFirstAudio',
    'requestToFirstAudio',
    'responseStartedToToolCall',
    'toolCallToResponseDone',
    'lastSoundToReplySent',
  ];
  let simulated: CallTiming;
  const measure = async () => (simulated ??= mergeTimings((await each(NORMAL_TOWING_REQUEST, {}, [...SEEDS, 13, 14, 15, 16, 17, 18, 19, 20])).map((call) => callTiming(journalOf(call)))));

  it('takes as long over each stage as real calls did: its median within what the middle four fifths of them took', { timeout: TIMEOUT }, async () => {
    const timing = await measure();
    const table: string[] = [];
    for (const stage of HELD_TO) {
      const sim = spread(timing[stage])!;
      const was = REAL_CALL_TIMING[stage];
      table.push(`${stage.padEnd(30)} real ${String(was.p10).padStart(5)} / ${String(was.median).padStart(5)} / ${String(was.p90).padStart(5)}    simulated ${String(sim.p10).padStart(5)} / ${String(sim.median).padStart(5)} / ${String(sim.p90).padStart(5)}`);
      expect(sim.median, stage).toBeGreaterThanOrEqual(was.p10);
      expect(sim.median, stage).toBeLessThanOrEqual(was.p90);
    }
    // eslint-disable-next-line no-console
    console.log(`Each stage in ms, as p10 / median / p90: ${REAL_CALLS_TURNS} real caller turns, ${timing.turns} simulated\n${table.join('\n')}`);
    // The turn follows the end of its speech at once, on both.
    expect(spread(timing.speechStoppedToCommitted)!.median).toBeLessThanOrEqual(4);
    expect(spread(timing.firstAudioToMediaSent)!.median).toBeLessThanOrEqual(REAL_CALL_TIMING.firstAudioToMediaSent.p90);
  });

  it('is told a turn has ended most of a second after the last sound, not after the 450 ms the detector is set to', { timeout: TIMEOUT }, async () => {
    const timing = await measure();
    const told = spread(timing.lastSoundToSpeechStopped)!;
    expect(MEASURED_TIMINGS.turnSilenceMs).toBe(450);
    expect(told.min).toBeGreaterThan(450 + 250);
    expect(told.max).toBeLessThan(REAL_CALL_TIMING.lastSoundToSpeechStopped.max + 50);
  });

  it('was optimistic before: with the simulator\'s first timings the gateway knows sooner than any real call let it', { timeout: TIMEOUT }, async () => {
    // Kept as they were, for the calls whose fingerprints are kept and for the seeds that drew them. What they stand for is said here.
    const first = mergeTimings((await each(NORMAL_TOWING_REQUEST, { timings: DEFAULT_TIMINGS, liveWords: STEADY_TRANSCRIBER })).map((call) => callTiming(journalOf(call))));
    expect(spread(first.lastSoundToSpeechStopped)!.median).toBeLessThan(REAL_CALL_TIMING.lastSoundToSpeechStopped.p10);
    expect(spread(first.firstSoundToSpeechStarted)!.median).toBeLessThan(REAL_CALL_TIMING.firstSoundToSpeechStarted.p10);
    // And the live transcriber always had the turn settled before it was committed: on real calls, one time in three.
    expect(first.liveSettledFirst).toBe(first.turns);
  });

  it('has the live transcriber settle a turn before it is committed about as often as on real calls, and never settle about as many', { timeout: TIMEOUT }, async () => {
    const timing = await measure();
    const share = timing.liveSettledFirst / timing.turns;
    const was = REAL_LIVE_SETTLED_BEFORE_COMMIT / REAL_CALLS_TURNS;
    expect(share).toBeGreaterThan(was - 0.15);
    expect(share).toBeLessThan(was + 0.15);
    expect(timing.liveNeverSettled / timing.turns).toBeLessThan(REAL_LIVE_NEVER_SETTLED / REAL_CALLS_TURNS + 0.1);
  });

  it('reads a real journal and a simulated one by the same rules: every stage is measured on both', { timeout: TIMEOUT }, async () => {
    const timing = await measure();
    expect(describeTiming(timing).split('\n')).toHaveLength(STAGES.length + 2);
    for (const stage of HELD_TO) expect(timing[stage].length, stage).toBeGreaterThan(0);
  });
});

describe('a line said in parts', () => {
  it('is kept as the stretches it was said in, each with when, and the quiet between them is the pause asked for', { timeout: TIMEOUT }, async () => {
    for (const pause of PAUSES_MS) {
      const call = await real(goesOnAt(`${pause}`, pause), 3);
      const [first, second] = call.segments.filter((part) => part.step === 1);
      expect([first!.text, second!.text], `${pause}`).toEqual(["I'm at 5532", 'Big River Drive.']);
      expect([first!.part, first!.last, second!.part, second!.last]).toEqual([0, false, 1, true]);
      // Sound, quiet, sound: the second part begins exactly the pause after the first ended.
      expect(second!.beganAt - first!.endedAt, `${pause}`).toBe(pause);
      expect(call.caller.filter((did) => did.what === 'paused' || did.what === 'resumed').map((did) => did.what)).toEqual(expect.arrayContaining(['paused', 'resumed']));
      // The frames themselves are quiet for that long: the gateway's own gauge is given the pause, not told of it.
      const loud = inputs(call, 'twilio', 'media').filter((frame) => Number(fields(frame.data).rms) >= 250).map((frame) => frame.t - call.startedAt);
      const gap = loud.find((at, index) => index > 0 && at > first!.beganAt && at - loud[index - 1]! > 20 && loud[index - 1]! < second!.beganAt)!;
      expect(gap - first!.endedAt, `${pause}`).toBe(pause);
    }
  });

  it('can hold several pauses, of any of the lengths, and a part can be heard two ways', { timeout: TIMEOUT }, async () => {
    const call = await real(ADDRESS_WITH_PAUSES, 2);
    const parts = call.segments.filter((part) => part.step === 1);
    expect(parts.map((part) => part.text)).toEqual(["I'm at 5532", 'Big River Drive.', "That's in Fort Worth."]);
    expect([parts[1]!.beganAt - parts[0]!.endedAt, parts[2]!.beganAt - parts[1]!.endedAt]).toEqual([500, 1_000]);

    const slow = await real(SLOW_AND_IN_PIECES, 2);
    const pauses = [0, 1, 2, 3, 4, 5].flatMap((step) => {
      const said = slow.segments.filter((part) => part.step === step);
      return said.slice(1).map((part, index) => part.beganAt - said[index]!.endedAt);
    });
    expect(pauses).toEqual([700, 500, 1_000, 700, 500, 300, 500, 500, 700]);
  });

  it(`under ${REAL_PAUSE_NEVER_ENDS_A_TURN_UNDER_MS} ms is one turn, and over ${REAL_PAUSE_ALWAYS_ENDS_A_TURN_OVER_MS} ms is two: between them it goes either way, as on real calls`, { timeout: TIMEOUT }, async () => {
    const turns = new Map<number, number[]>();
    for (const pause of PAUSES_MS) turns.set(pause, (await each(goesOnAt(`${pause}`, pause))).map((call) => turnsOf(call, 1).length));
    // A pause of 300 ms does not end the turn: the whole address is one turn.
    expect(new Set(turns.get(300))).toEqual(new Set([1]));
    // 500 ms is past the 450 the detector is set to, and still does not end the turn most of the time.
    expect(turns.get(500)!.filter((count) => count === 1).length).toBeGreaterThanOrEqual(SEEDS.length - 3);
    for (const pause of [700, 1_000, 1_500, 2_000]) expect(new Set(turns.get(pause)), `${pause}`).toEqual(new Set([2]));
  });

  it('puts each part in the turn it was said in: the first turn holds only what was said before the pause that ended it', { timeout: TIMEOUT }, async () => {
    const call = await real(goesOnAt('1500', 1_500), 4);
    const [first, second] = turnsOf(call, 1);
    expect(first!.parts.map((part) => part.text)).toEqual(["I'm at 5532"]);
    expect(second!.parts.map((part) => part.text)).toEqual(['Big River Drive.']);
    // The session's transcript of each turn is of that turn's words.
    expect([first!.transcript, second!.transcript]).toEqual(["I'm at 5532", 'Big River Drive.']);
    // The model took the half for the whole (as on the real call be577e89), and what they went on to say put it right.
    const saved = call.ops.filter((made) => made.op.kind === 'update').map((made) => (made.op as { slots?: { location?: string } }).slots?.location).filter(Boolean);
    expect(saved).toEqual(['5532', '5532 Big River Drive']);
    expect(call.finalContext.values.location).toBe('5532 Big River Drive');
  });
});

describe('a caller turn, moment by moment', () => {
  it('keeps apart the last sound, the detector deciding, the gateway being told, the turn, its transcript, the request and the reply', { timeout: TIMEOUT }, async () => {
    const call = await real(NORMAL_TOWING_REQUEST, 5);
    const turns = committed(call);
    expect(turns.length).toBeGreaterThanOrEqual(6);
    for (const turn of turns) {
      // In order, and none of them the same moment as the one before.
      expect(turn.decidedAt).toBeGreaterThan(turn.lastSoundAt);
      expect(turn.stoppedAt!).toBeGreaterThan(turn.decidedAt);
      expect(turn.committedAt!).toBeGreaterThanOrEqual(turn.stoppedAt!);
      expect(turn.transcriptAt!).toBeGreaterThan(turn.committedAt!);
      // The detector waits for the silence it is set to and a little more; its word then takes a while to come back.
      expect(turn.decidedAt - turn.lastSoundAt).toBeGreaterThanOrEqual(MEASURED_TIMINGS.turnSilenceMs + MEASURED_TIMINGS.turnSilenceJitterMs.min);
      expect(turn.decidedAt - turn.lastSoundAt).toBeLessThanOrEqual(MEASURED_TIMINGS.turnSilenceMs + MEASURED_TIMINGS.turnSilenceJitterMs.max + 20);
      expect(turn.stoppedAt! - turn.decidedAt).toBeGreaterThanOrEqual(MEASURED_TIMINGS.vadEventLagMs.min);
      expect(turn.stoppedAt! - turn.decidedAt).toBeLessThanOrEqual(MEASURED_TIMINGS.vadEventLagMs.max);
    }
    const answered = turns.filter((turn) => turn.requestedAt !== null && turn.responseStartedAt !== null);
    expect(answered.length).toBeGreaterThanOrEqual(5);
    for (const turn of answered) {
      expect(turn.requestedAt!).toBeGreaterThan(turn.committedAt!);
      expect(turn.responseStartedAt!).toBeGreaterThan(turn.requestedAt!);
    }
    // The gateway's own journal has the same moments, at the same times: the turn as the model's callback, the request as its own doing.
    const given = inputs(call, 'model', 'onCallerTurn').map((entry) => entry.t - call.startedAt);
    expect(given).toEqual(turns.map((turn) => turn.committedAt));
    const told = inputs(call, 'model', 'onSpeechStopped').map((entry) => entry.t - call.startedAt);
    expect(told).toEqual(call.turns.filter((turn) => turn.stoppedAt !== null).map((turn) => turn.stoppedAt));
  });

  it('goes through the door real audio comes in by: every 20 ms a Twilio media message, sound or quiet, and nothing else says the caller spoke', { timeout: TIMEOUT }, async () => {
    const call = await real(NORMAL_TOWING_REQUEST, 5);
    const frames = inputs(call, 'twilio', 'media');
    // One a frame for the whole call, on the beat.
    expect(frames.length).toBeGreaterThan(call.simulatedMs / 20 - 5);
    expect(new Set(frames.slice(1).map((frame, index) => frame.t - frames[index]!.t))).toEqual(new Set([20]));
    // Sound here is one level and quiet is none: a script's sound, not a voice.
    expect(new Set(frames.map((frame) => Number(fields(frame.data).rms) > 0)).size).toBe(2);
    expect(new Set(frames.map((frame) => fields(frame.data).rms)).size).toBe(2);
  });
});

describe('a caller who goes on with their sentence, by when they go on', () => {
  /** Where the second half began, against the moments of the turn their pause made. */
  const went = (call: SimulatedCall) => {
    const [first] = turnsOf(call, 1);
    const second = call.segments.find((part) => part.step === 1 && part.part === 1)!;
    return { first: first!, resumedAt: second.beganAt, turns: turnsOf(call, 1).length };
  };
  const whole = (call: SimulatedCall) => quoted(call).some((said) => said.includes('5532') && said.includes('Big River'));
  const count = (calls: SimulatedCall[], is: (call: SimulatedCall) => boolean) => calls.filter(is).length;

  it('before the detector has decided anything: nobody knows there was a pause, and it is one turn', { timeout: TIMEOUT }, async () => {
    const calls = await each(goesOnAt('early', 300));
    for (const call of calls) {
      expect(went(call).turns).toBe(1);
      expect(whole(call) || quoted(call).every((said) => !said.includes('5532'))).toBe(true);
      expect(call.finalContext.values.location).toBe('5532 Big River Drive');
    }
  });

  it('once the detector has decided and before the gateway is told: they are talking again when the gateway hears their turn has ended', { timeout: TIMEOUT }, async () => {
    const calls = await each(goesOnAt('decided', { until: 'detector-decided', plusMs: 20 }));
    for (const call of calls) {
      const { first, resumedAt, turns } = went(call);
      expect(turns).toBe(2);
      // The race a real call has, and the first simulator could not make: the caller resumed first.
      expect(resumedAt).toBeGreaterThan(first.decidedAt);
      expect(resumedAt).toBeLessThan(first.stoppedAt!);
      expect(call.finalContext.values.location).toBe('5532 Big River Drive');
      expect(heardAReplyToTheHalf(call)).toBe(false);
    }
  });

  it.each([
    ['just after the gateway is told their speech stopped', { until: 'speech-stopped', plusMs: 20 } as PauseUntil],
    ['just after the gateway is given the turn', { until: 'committed', plusMs: 20 } as PauseUntil],
  ])('%s: the wait given to an answer catches them, and the two halves are answered as one', { timeout: TIMEOUT }, async (_when, pause) => {
    const calls = await each(goesOnAt('told', pause));
    // The quote is still made on nearly every call: if this falls, the wait is no longer catching the words.
    expect(count(calls, whole)).toBeGreaterThanOrEqual(calls.length - 2);
    for (const call of calls) {
      const { first, resumedAt, turns } = went(call);
      expect(turns).toBe(2);
      expect(resumedAt).toBeGreaterThanOrEqual(first.stoppedAt!);
      // `carried`: the turn that finishes the sentence quotes its start, where its words were here within the
      // wait for them (AI_REALTIME_WORDS_WAIT_MS, 300 ms since 27 November 2026). On one seed in twelve the
      // transcript comes later than that, and the reply is asked for on what the model heard, with no quote:
      // the price of the shorter wait. What is held to on every seed is below.
      expect(whole(call) || quoted(call).every((said) => !said.includes('Big River'))).toBe(true);
      expect(heardAReplyToTheHalf(call)).toBe(false);
      expect(call.finalContext.values.location).toBe('5532 Big River Drive');
      expect(checkCall(call, goesOnAt('told', pause)).map(describeCallViolation)).toEqual([]);
    }
  });

  it('while a reply to the half is being made, or once they have begun to hear it: what they went on to say is kept either way', { timeout: TIMEOUT }, async () => {
    const stages: Array<[string, PauseUntil]> = [
      ['the reply has been asked for', { until: 'requested', plusMs: 20 }],
      ['the reply has started', { until: 'response-started', plusMs: 100 }],
      ['its first audio is 60 ms off', { until: 'first-audio', plusMs: -60 }],
      ['they have heard 300 ms of it', { until: 'heard', plusMs: 300 }],
      ['they have heard 1.2 s of it', { until: 'heard', plusMs: 1_200 }],
    ];
    for (const [when, pause] of stages) {
      const scenario = goesOnAt(when, pause);
      for (const call of await each(scenario, {}, SEEDS.slice(0, 8))) {
        const { first, resumedAt, turns } = went(call);
        expect(turns, when).toBe(2);
        // They went on at the point asked for, and not before.
        const at = pause.until === 'requested' ? first.requestedAt! : pause.until === 'response-started' ? first.responseStartedAt! : first.firstAudioDueAt!;
        expect(resumedAt, when).toBeGreaterThanOrEqual(at + Math.min(0, pause.plusMs ?? 0));
        // What happens to the reply is the gateway's rules for it (a hold, a stale reply dropped, an interruption). Whatever
        // they decide, the caller's words are kept, each turn's line is its own, and the lead is the whole address.
        expect(call.finalContext.values.location, when).toBe('5532 Big River Drive');
        expect(call.finalContext.detailsConfirmed, when).toBe(true);
        expect(checkCall(call, scenario).map(describeCallViolation), when).toEqual([]);
        expect(brokenRules(call), when).toEqual([]);
        expect(healthy(call), when).toEqual(HEALTHY);
      }
    }
  });

  it('once they have heard part of the reply: they were answered on half an address, and whether the gateway even takes it for an interruption depends on how much of the reply was left', { timeout: TIMEOUT }, async () => {
    let noticed = 0;
    const calls = await each(goesOnAt('heard', { until: 'heard', plusMs: 300 }), {}, SEEDS.slice(0, 8));
    for (const call of calls) {
      const number = turnNumber(call, went(call).first);
      expect(heardReplies(call).some((said) => said.turn === number)).toBe(true);
      // Paused for them, given up, or recorded as talked over: only if the gateway learnt they were speaking while the reply
      // was still playing. It learns some 400 ms after they began, and a short question is over by then.
      if ([...trail(call, 'AI_INTERRUPTED'), ...trail(call, 'HOLD_RESUMED'), ...trail(call, 'TALKED_OVER')].length > 0) noticed += 1;
      expect(call.finalContext.values.location).toBe('5532 Big River Drive');
    }
    // eslint-disable-next-line no-console
    console.log(`A caller who goes on 300 ms into a reply: the gateway recorded a pause, an interruption or having talked over them on ${noticed} of ${calls.length} calls.`);
  });

  /**
   * KNOWN AND NOT YET PUT RIGHT (lead 18). The gateway learns that a caller
   * has started speaking from the turn detector, some 400 ms after they did.
   * Until then it takes them for quiet. So the wait it gives an answer
   * (AI_REALTIME_PATIENCE_MS, 600) only catches a caller who goes on within
   * about 200 ms of their turn being ended, and a reply asked for while they
   * are already talking again is played to them once they stop. On the real
   * calls with that wait (bdb29285, 4dbce454) it caught nothing in 14 turns.
   * These say what should be so, and are expected to fail until it is.
   */
  describe('known, and not put right here (lead 18)', () => {
    // Put right on 25 November 2026, after real call ada4611e: the wait no longer runs out while the line is
    // loud with the caller and OpenAI has not yet said they are speaking (`isSounding`).
    it('the wait given to an answer catches a caller who goes on 300 ms into it (fixed)', { timeout: TIMEOUT }, async () => {
      const calls = await each(goesOnAt('in the wait', { until: 'committed', plusMs: 300 }));
      expect(count(calls, heardAReplyToTheHalf)).toBe(0);
    });

    it.fails('a caller who pauses a second and a half in the middle of an address hears no reply to the half they had said', { timeout: TIMEOUT }, async () => {
      const calls = [...(await each(goesOnAt('1500', 1_500))), ...(await each(goesOnAt('2000', 2_000)))];
      expect(count(calls, heardAReplyToTheHalf)).toBe(0);
    });

    it('how often, for the record: counted, and printed', { timeout: TIMEOUT }, async () => {
      const rows: string[] = [];
      const tried: Array<[string, number | PauseUntil]> = [
        ...PAUSES_MS.map((pause): [string, number] => [`a pause of ${pause} ms`, pause]),
        ['300 ms into the wait given to an answer', { until: 'committed', plusMs: 300 }],
        ['as the reply is asked for', { until: 'requested', plusMs: 20 }],
        ['60 ms before its first audio', { until: 'first-audio', plusMs: -60 }],
      ];
      for (const [name, pause] of tried) {
        const calls = await each(goesOnAt(name, pause));
        rows.push(`${name.padEnd(42)} two turns ${String(count(calls, (call) => went(call).turns === 2)).padStart(2)}/${calls.length}   answered as one ${String(count(calls, whole)).padStart(2)}/${calls.length}   heard a reply to the half ${String(count(calls, heardAReplyToTheHalf)).padStart(2)}/${calls.length}`);
        for (const call of calls) expect(call.finalContext.values.location, name).toBe('5532 Big River Drive');
      }
      // eslint-disable-next-line no-console
      console.log(`"I'm at 5532" ... "Big River Drive.", by when they went on (${SEEDS.length} calls each, as on a real call)\n${rows.join('\n')}`);
    });
  });
});

describe('the two transcribers, each in its own time', () => {
  const settledAfter = (call: SimulatedCall, at: number) => inputs(call, 'stt', 'onSettledSegment').find((entry) => entry.t - call.startedAt >= at);

  it('has either of them first: the session\'s transcript before the live one\'s settled text on some turns, after it on others', { timeout: TIMEOUT }, async () => {
    let openaiFirst = 0;
    let liveFirst = 0;
    for (const call of await each(NORMAL_TOWING_REQUEST)) {
      for (const turn of committed(call)) {
        const settled = settledAfter(call, turn.lastSoundAt);
        if (!settled || turn.transcriptAt === null) continue;
        if (settled.t - call.startedAt < turn.transcriptAt) liveFirst += 1;
        else openaiFirst += 1;
      }
    }
    expect(openaiFirst).toBeGreaterThan(5);
    expect(liveFirst).toBeGreaterThan(5);
  });

  it('gets through a session transcript that comes seconds late, after the reply was asked for', { timeout: TIMEOUT }, async () => {
    for (const call of await each(NORMAL_TOWING_REQUEST, { misbehaviour: { lateTranscript: 1 } }, SEEDS.slice(0, 5))) {
      const late = committed(call).filter((turn) => turn.transcriptAt !== null && turn.requestedAt !== null);
      expect(late.length).toBeGreaterThan(3);
      for (const turn of late) expect(turn.transcriptAt! - turn.committedAt!).toBeGreaterThanOrEqual(2_000);
      expect(late.filter((turn) => turn.requestedAt! < turn.transcriptAt!).length).toBeGreaterThan(3);
      expect(healthy(call)).toEqual(HEALTHY);
      expect(checkCall(call, NORMAL_TOWING_REQUEST).map(describeCallViolation)).toEqual([]);
      expect(call.finalContext.detailsConfirmed).toBe(true);
    }
  });

  it('gets through a session transcript that never comes: the line is given up, on the record, and the call goes on', { timeout: TIMEOUT }, async () => {
    for (const call of await each(NORMAL_TOWING_REQUEST, { misbehaviour: { missingTranscript: 1 } }, SEEDS.slice(0, 5))) {
      expect(inputs(call, 'model', 'onCallerTranscript')).toHaveLength(0);
      expect(healthy(call)).toEqual(HEALTHY);
      expect(call.finalContext.detailsConfirmed).toBe(true);
      expect(trail(call, 'TRANSCRIPT_DROPPED').some((dropped) => dropped.reason === 'timeout' || dropped.reason === 'teardown')).toBe(true);
    }
  });

  it('writes a line once when the session reports its transcript twice', { timeout: TIMEOUT }, async () => {
    for (const call of await each(NORMAL_TOWING_REQUEST, { misbehaviour: { duplicateTranscript: 1 } }, SEEDS.slice(0, 5))) {
      expect(inputs(call, 'model', 'onCallerTranscript').length).toBe(committed(call).filter((turn) => turn.transcriptAt !== null).length * 2);
      expect(checkCall(call, NORMAL_TOWING_REQUEST, { only: ['line-written-twice', 'one-lead'] })).toEqual([]);
      expect(trail(call, 'LEAD_CREATED')).toHaveLength(1);
      expect(healthy(call)).toEqual(HEALTHY);
    }
  });

  it('has the live transcriber say the words as they come: running texts, then a settled one, final or not, late or never', { timeout: TIMEOUT }, async () => {
    const steady = await real(NORMAL_TOWING_REQUEST, 1, { liveWords: STEADY_TRANSCRIBER });
    // Several running texts to a line, each longer than the last, then the line settled and called final.
    expect(inputs(steady, 'stt', 'onInterimTranscript').length).toBeGreaterThan(inputs(steady, 'stt', 'onSettledSegment').length);
    expect(inputs(steady, 'stt', 'onFinalTranscript').length).toBe(inputs(steady, 'stt', 'onSettledSegment').length);

    const notFinal = await real(NORMAL_TOWING_REQUEST, 1, { liveWords: { ...STEADY_TRANSCRIBER, noSpeechFinal: 1 } });
    expect(inputs(notFinal, 'stt', 'onSettledSegment').length).toBeGreaterThan(4);
    expect(inputs(notFinal, 'stt', 'onFinalTranscript')).toHaveLength(0);

    const never = await real(NORMAL_TOWING_REQUEST, 1, { liveWords: { ...STEADY_TRANSCRIBER, neverSettles: 1 } });
    expect(inputs(never, 'stt', 'onSettledSegment')).toHaveLength(0);
    expect(inputs(never, 'stt', 'onInterimTranscript').length).toBeGreaterThan(4);

    const late = await real(NORMAL_TOWING_REQUEST, 1, { liveWords: { ...STEADY_TRANSCRIBER, lateSettle: 1 } });
    for (const turn of committed(late)) {
      const settled = settledAfter(late, turn.lastSoundAt);
      if (settled) expect(settled.t - late.startedAt).toBeGreaterThan(turn.committedAt!);
    }
    for (const call of [steady, notFinal, never, late]) {
      expect(healthy(call)).toEqual(HEALTHY);
      expect(call.finalContext.detailsConfirmed).toBe(true);
    }
  });

  it('can send a settled text twice, and a running text after the text it ran up to was settled', { timeout: TIMEOUT }, async () => {
    const call = await real(NORMAL_TOWING_REQUEST, 1, { liveWords: { ...STEADY_TRANSCRIBER, duplicateFinal: 1, staleInterim: 1 } });
    const live = journalOf(call).filter((entry) => entry.dir === 'in' && entry.source === 'stt');
    const settled = live.filter((entry) => entry.name === 'onSettledSegment').map((entry) => String(fields(entry.data).text));
    // Each settled text is there twice.
    expect(settled.length).toBeGreaterThan(8);
    expect(settled.filter((text, index) => settled.indexOf(text) !== index).length).toBe(settled.length / 2);
    // And a running text of a stretch comes after that stretch was settled: out of its order.
    const first = live.findIndex((entry) => entry.name === 'onSettledSegment');
    const after = live.slice(first + 1).find((entry) => entry.name === 'onInterimTranscript' && String(fields(live[first]!.data).text).startsWith(String(fields(entry.data).text)));
    expect(after).toBeDefined();
    expect(healthy(call)).toEqual(HEALTHY);
  });

  it('keeps apart what was said, where in the audio each provider places it, and when its word arrived', { timeout: TIMEOUT }, async () => {
    const call = await real(TRANSCRIBERS_DISAGREE, 2);
    const address = turnsOf(call, 1)[0]!;
    // The session's own account: a position in the audio it was sent, and the event's arrival, which is another thing.
    const stopped = inputs(call, 'model', 'onSpeechStopped').find((entry) => entry.t - call.startedAt === address.stoppedAt)!;
    const placed = fields(fields(stopped.data).meta);
    expect(Number(placed.audioEndMs)).toBeGreaterThan(Number(placed.audioStartMs));
    expect(Number(placed.audioEndMs)).not.toBe(stopped.t - call.startedAt);
    // The live transcriber's: its own count of its own audio, with how sure it was.
    const settled = inputs(call, 'stt', 'onSettledSegment').find((entry) => String(fields(entry.data).text).includes('5530'));
    if (settled) {
      const said = fields(fields(settled.data).meta);
      expect(said).toMatchObject({ confidence: 0.62, isFinal: true });
      expect(Number(said.endMs)).toBeGreaterThan(Number(said.startMs));
      // Arrival is long after the audio it is about: the two are not one figure.
      expect(settled.t - call.startedAt).toBeGreaterThan(address.lastSoundAt);
    }
    // Three records of one stretch of speech, none of them the others: what was said, and what each provider wrote.
    const said = call.segments.find((part) => part.step === 1)!;
    expect([said.text, said.transcript, said.liveTranscript]).toEqual(["I'm at 5532 Big River Drive.", "I'm at 5532 Big Rivera Dry.", "I'm at 5530 Big River Drive."]);
  });
});

describe('whole towing calls, as on a real call', () => {
  const SIX = SEEDS.slice(0, 6);
  const receptionist = (call: SimulatedCall) => call.receptionist.filter((line) => !line.filler && !line.greeting).map((line) => line.heard);

  it.each(REALISTIC_SCENARIOS.map((scenario) => [scenario.name, scenario] as const))('%s: ends with a lead the caller said yes to, with what they last said in it, and no rule broken', { timeout: TIMEOUT }, async (_name, scenario) => {
    for (const call of await each(scenario, {}, SIX)) {
      expect(healthy(call), `seed ${call.seed}`).toEqual(HEALTHY);
      expect(call.lead, `seed ${call.seed}`).not.toBeNull();
      expect(call.finalContext.detailsConfirmed, `seed ${call.seed}`).toBe(true);
      expect(call.finalContext.values, `seed ${call.seed}`).toMatchObject(scenario.expect!.values);
      expect(checkCall(call, scenario).map(describeCallViolation), `seed ${call.seed}`).toEqual([]);
      expect(brokenRules(call), `seed ${call.seed}`).toEqual([]);
    }
  });

  it('1. a normal request: what is wrong, where, the vehicle, the name and the number are in the lead', { timeout: TIMEOUT }, async () => {
    const call = await real(NORMAL_TOWING_REQUEST, 1);
    expect(call.finalContext.values).toMatchObject({ serviceType: 'tow', location: '5532 Big River Drive', vehicleMake: 'Ford', vehicleModel: 'Explorer', customerName: 'Jacob', customerPhone: '+18174098408' });
    expect(call.finalContext.phoneConfirmed).toBe(true);
    // Where the car is to go: the model on this pipeline has no field for it. What becomes of the caller's word for the driver is recorded, whichever way.
    const note = call.finalContext.values.additionalNotes;
    const refused = call.ops.some((made) => JSON.stringify(made.output).includes('additionalNotes') && JSON.stringify(made.output).includes('rejected'));
    expect(typeof note === 'string' ? note.includes("Joe's Garage") : refused || note === undefined).toBe(true);
  });

  it('2. an address with pauses: all three parts of it are in the lead, in the turns they were said in', { timeout: TIMEOUT }, async () => {
    for (const call of await each(ADDRESS_WITH_PAUSES, {}, SIX)) {
      expect(call.finalContext.values.location).toBe('5532 Big River Drive, Fort Worth');
      // The second pause, of a second, always ends a turn: the town is a turn of its own.
      const turns = turnsOf(call, 1);
      expect(turns.length).toBeGreaterThanOrEqual(2);
      expect(turns.at(-1)!.parts.at(-1)!.text).toBe("That's in Fort Worth.");
      expect(checkCall(call, ADDRESS_WITH_PAUSES, { only: ['words-in-the-wrong-turn'] })).toEqual([]);
    }
  });

  it('3. several details at once: the name and the vehicle are not asked for again', { timeout: TIMEOUT }, async () => {
    for (const call of await each(SEVERAL_DETAILS_AT_ONCE, {}, SIX)) {
      const asked = receptionist(call).join(' | ');
      expect(asked).not.toMatch(/who am I speaking with|your name/i);
      expect(asked).not.toMatch(/make and model|what are you driving|what kind of car/i);
      expect(trail(call, 'NEXT_ACTION').filter((next) => next.action === 'ASK_CUSTOMER_NAME' || next.action === 'ASK_VEHICLE').filter((next) => next.turn > 1)).toEqual([]);
    }
  });

  it('4. a correction: the street put right after a pause, and the vehicle put right over the read-back, are what the lead has', { timeout: TIMEOUT }, async () => {
    for (const call of await each(CORRECTS_WHAT_THEY_SAID, {}, SIX)) {
      expect(call.finalContext.values).toMatchObject({ location: '3114 Holland Street', vehicleModel: 'Expedition' });
      // The read-back was said again with the vehicle put right, before the yes that confirmed it.
      const readBacks = receptionist(call).filter((line) => /Did I get all that right/.test(line));
      expect(readBacks.at(-1)).toContain('Expedition');
      expect(readBacks.at(-1)).toContain('3114 Holland Street');
    }
  });

  it('5. two transcribers that disagree: the model is told of both readings and that neither is to be trusted, and the lead has what was said', { timeout: TIMEOUT }, async () => {
    let told = 0;
    let unsure = 0;
    for (const call of await each(TRANSCRIBERS_DISAGREE, {}, SIX)) {
      const number = turnNumber(call, turnsOf(call, 1)[0]!);
      const asked = trail(call, 'REPLY_REQUESTED').filter((request) => request.turn === number && typeof request.said === 'string');
      // Both readings were in hand when the reply was asked for, on the calls where the live one had come by then.
      if (asked.some((request) => typeof request.other === 'string')) {
        told += 1;
        const note = trail(call, 'MODEL_NOTE').find((made) => made.turn === number && String(made.text).includes('a second transcript has'));
        expect(note).toBeDefined();
        expect(String(note!.text)).toMatch(/rough transcript|trust neither/);
      }
      // Neither wrong reading is in the lead, and what the caller confirmed was the address they said.
      expect(call.finalContext.values.location).toBe('5532 Big River Drive');
      expect(receptionist(call).filter((line) => /Did I get all that right/.test(line)).at(-1)).toContain('5532 Big River Drive');
      // Saved while two settled transcripts of the turn disagreed on it: kept as not clearly heard, and checked with the caller once.
      if (call.finalContext.fieldSources?.location === 'unsure') {
        unsure += 1;
        expect(receptionist(call).some((line) => /where was that/i.test(line))).toBe(true);
      }
    }
    expect(told).toBeGreaterThan(0);
    // eslint-disable-next-line no-console
    console.log(`two transcribers that disagree: the address was kept as not clearly heard, and checked, on ${unsure} of ${SEEDS.length} calls`);
  });

  it('6. the caller breaks in with a detail: the detail is in the lead, whether or not the gateway knew in time that they had broken in', { timeout: TIMEOUT }, async () => {
    let noticed = 0;
    const calls = await each(BREAKS_IN_WITH_A_DETAIL, {}, SIX);
    for (const call of calls) {
      // What they broke in with is saved, and is what they are read back and say yes to.
      expect(String(call.finalContext.values.location)).toContain('parking garage');
      expect(receptionist(call).filter((line) => /Did I get all that right/.test(line)).at(-1)).toContain('parking garage');
      // They began speaking 0.3 to 0.9 s into "What's the make and model?". The gateway hears of it some 400 ms later:
      // often the question is over by then, and nothing was there to stop.
      if ([...trail(call, 'AI_INTERRUPTED'), ...trail(call, 'HOLD_RESUMED'), ...trail(call, 'TALKED_OVER')].length > 0) noticed += 1;
    }
    // eslint-disable-next-line no-console
    console.log(`A caller who breaks into a question with a detail: the gateway recorded a pause, an interruption or having talked over them on ${noticed} of ${calls.length} calls.`);
  });

  it('7. a slow caller in pieces: every detail arrives, and how often they were answered part-way through a line is counted', { timeout: TIMEOUT }, async () => {
    let partWay = 0;
    let lines = 0;
    for (const call of await each(SLOW_AND_IN_PIECES, {}, SIX)) {
      expect(call.finalContext.values).toMatchObject(SLOW_AND_IN_PIECES.expect!.values);
      for (const step of [0, 1, 2, 3, 4, 5]) {
        const turns = turnsOf(call, step);
        lines += 1;
        // Answered part-way: the caller heard a reply to a turn that did not hold the end of the line.
        const early = turns.filter((turn) => !turn.parts.at(-1)!.last).map((turn) => turnNumber(call, turn));
        if (heardReplies(call).some((said) => early.includes(Number(said.turn)))) partWay += 1;
      }
    }
    // eslint-disable-next-line no-console
    console.log(`A slow caller in pieces: answered part-way through a line on ${partWay} of ${lines} lines (lead 18: the gateway hears of speech some 400 ms after it began).`);
    expect(lines).toBe(36);
  });

  it('8. a question in the middle: it is answered, and the intake goes on to what is still missing', { timeout: TIMEOUT }, async () => {
    for (const call of await each(ASKS_A_QUESTION_MID_INTAKE, {}, SIX)) {
      const number = turnNumber(call, turnsOf(call, 2)[0]!);
      const reply = heardReplies(call).filter((said) => said.turn === number).map((said) => String(said.text)).join(' ');
      expect(reply).toContain('The team will go over that with you when they call.');
      // Then the vehicle, which was the next thing missing, and the rest of the call as it would have gone. They heard
      // "What's the make and model?" before their own question: it is put again in its other words, never the same ones twice.
      expect(reply).toMatch(/what kind of vehicle is it/i);
      expect(reply).not.toMatch(/what's the make and model\?/i);
      expect(call.finalContext.values).toMatchObject({ vehicleModel: 'Explorer', customerName: 'Jacob' });
    }
  });
});

/**
 * The three changes of 25 November 2026, held to what was asked of them, on
 * the calls above run as on a real call: patience by whether the answer is
 * whole, live words put to a turn by where in the audio they were said, and
 * two transcripts that disagree never taken as one fact.
 */
describe('patience, live words and two transcripts, as on a real call', () => {
  const SIX = SEEDS.slice(0, 6);
  /** Every realistic call, on six seeds: run once, and read by each test here. */
  let all: Array<{ scenario: Scenario; call: SimulatedCall }> | null = null;
  const everyCall = async () => {
    if (all) return all;
    const calls: Array<{ scenario: Scenario; call: SimulatedCall }> = [];
    for (const scenario of REALISTIC_SCENARIOS) for (const call of await each(scenario, {}, SIX)) calls.push({ scenario, call });
    all = calls;
    return calls;
  };
  const waits = (call: SimulatedCall) => trail(call, 'OVERLAP_DECIDED').filter((decided) => decided.patience === true);
  const operations = (call: SimulatedCall, kind: string) =>
    journalOf(call)
      .filter((entry) => entry.dir === 'out' && entry.name === 'callSession.applyIntakeOperation')
      .map((entry) => fields(fields(fields(entry.data).args).op))
      .filter((op) => op.kind === kind);

  it('gives the patience to three turns in ten at most, on every one of the eight calls', { timeout: TIMEOUT * 2 }, async () => {
    const rows: string[] = [];
    let turns = 0;
    let waited = 0;
    for (const scenario of REALISTIC_SCENARIOS) {
      const calls = (await everyCall()).filter((one) => one.scenario === scenario).map((one) => one.call);
      const said = calls.reduce((sum, call) => sum + committed(call).length, 0);
      const held = calls.reduce((sum, call) => sum + waits(call).length, 0);
      turns += said;
      waited += held;
      rows.push(`${scenario.name.padEnd(28)} ${String(held).padStart(3)} of ${String(said).padStart(3)} turns (${((100 * held) / said).toFixed(1)}%)`);
      expect(held / said, scenario.name).toBeLessThanOrEqual(0.3);
    }
    // eslint-disable-next-line no-console
    console.log(`Turns given the 600 ms patience:\n${rows.join('\n')}\n${'all eight'.padEnd(28)} ${String(waited).padStart(3)} of ${String(turns).padStart(3)} turns (${((100 * waited) / turns).toFixed(1)}%)`);
    expect(waited / turns).toBeLessThanOrEqual(0.3);
    // And it is still given: a caller part-way through a line is waited for.
    expect(waited).toBeGreaterThan(0);
  });

  it('gives it to no whole short answer, and still to a line the caller has not finished', { timeout: TIMEOUT * 2 }, async () => {
    const waitedOn = new Set<string>();
    for (const { call } of await everyCall()) for (const wait of waits(call)) waitedOn.add(String(wait.said));
    // Whole answers of these calls, as either transcriber has them: none was held for more.
    for (const whole of ["It's a Ford Explorer.", 'My name is Jacob.', "It's a 2019.", 'Yes, this number is fine.', "Yes, that's right.", "I'm at 5532 Big River Drive.", "My car won't start. I need a tow."]) {
      expect([...waitedOn], whole).not.toContain(whole);
    }
    // Lines broken off part-way were: a running text that stops mid-sentence, the first half of an address.
    expect([...waitedOn].some((said) => /\b(?:is|a|at \d+|River)$/.test(said))).toBe(true);
    // The first half of an address, cut off by a pause long enough to end the turn, is still given its moment to go on.
    let halves = 0;
    let held = 0;
    for (const call of await each(goesOnAt('1500', 1_500), {}, SIX)) {
      const [first, second] = turnsOf(call, 1);
      if (!first || !second || first === second) continue;
      halves += 1;
      const number = turnNumber(call, first);
      if (trail(call, 'OVERLAP_DECIDED').some((decided) => decided.turn === number && decided.decision === 'wait' && /5532$/.test(String(decided.said)))) held += 1;
    }
    // eslint-disable-next-line no-console
    console.log(`An address cut after its number ("I'm at 5532", then 1.5 s): the half was given a moment to go on, on ${held} of ${halves} calls.`);
    expect(halves).toBe(SIX.length);
    expect(held).toBeGreaterThan(0);
  });

  it('quotes to the model, for every turn of every call, only words said on that turn, placed by where in the audio they lie', { timeout: TIMEOUT * 2 }, async () => {
    let byAudio = 0;
    let byArrival = 0;
    for (const { scenario, call } of await everyCall()) {
      expect(checkCall(call, scenario, { only: ['words-in-the-wrong-turn'] }).map(describeCallViolation), `${scenario.name}`).toEqual([]);
      for (const asked of trail(call, 'REPLY_REQUESTED')) {
        if (asked.live !== true || typeof asked.said !== 'string') continue;
        if (asked.placedBy === 'audio') byAudio += 1;
        else byArrival += 1;
      }
    }
    // eslint-disable-next-line no-console
    console.log(`Live words quoted to the model: ${byAudio} placed by audio position, ${byArrival} by arrival.`);
    expect(byAudio).toBeGreaterThan(0);
    // Both providers said where their words lie, on every one of these calls: none had to be placed by arrival.
    expect(byArrival).toBe(0);
  });

  it('places a turn\'s words by arrival, as before, when the transcriber says nothing of where they lie', { timeout: TIMEOUT }, async () => {
    const call = await real(NORMAL_TOWING_REQUEST, 1, { providerMeta: false, liveWords: STEADY_TRANSCRIBER });
    const quotedLive = trail(call, 'REPLY_REQUESTED').filter((asked) => asked.live === true);
    expect(quotedLive.length).toBeGreaterThan(0);
    expect(quotedLive.every((asked) => asked.placedBy === undefined)).toBe(true);
    expect(call.finalContext.detailsConfirmed).toBe(true);
    expect(healthy(call)).toEqual(HEALTHY);
  });

  it('writes every caller line with the second transcript beside it, and what the call went by', { timeout: TIMEOUT * 2 }, async () => {
    let lines = 0;
    for (const { call } of await everyCall()) {
      for (const op of operations(call, 'caller_speech')) {
        const heard = op.heard as Record<string, unknown> | undefined;
        if (!heard) continue;
        lines += 1;
        expect(typeof heard.live).toBe('string');
        expect(typeof heard.liveFinal).toBe('boolean');
        expect(heard.source).toBe('openai');
        expect(typeof heard.disputed).toBe('boolean');
        // A dispute is two settled readings: a running text is never one side of it.
        if (heard.disputed) expect(heard.liveFinal).toBe(true);
      }
    }
    expect(lines).toBeGreaterThan(0);
  });

  it('never has a disputed address in the lead as heard: it is marked not clearly heard, and not asked about mid-call', { timeout: TIMEOUT * 2 }, async () => {
    let disputed = 0;
    for (const { scenario, call } of await everyCall()) {
      if (scenario !== TRANSCRIBERS_DISAGREE) continue;
      const line = operations(call, 'caller_speech').find((op) => String(op.text).includes('Big Rivera'));
      const known = Boolean(line && fields(line.heard).disputed);
      if (!known) continue;
      disputed += 1;
      // The two settled readings disagreed, and the model had saved the address on that turn: it was kept as not
      // clearly heard, and the caller was not asked about it mid-call. It stays so marked on the lead unless they then said a plain yes
      // to a read-back that had the address in it, which is them confirming it; that is on the trail, in their words.
      const kept = trail(call, 'FIELD_EXTRACTED').filter((saved) => saved.field === 'location').map((saved) => String(saved.source));
      expect(kept.some((source) => source.startsWith('not clearly heard'))).toBe(true);
      expect(call.receptionist.some((said) => /where was that/i.test(said.heard))).toBe(false);
      expect(JSON.stringify(trail(call, 'TOOL_CALL'))).not.toContain('CLARIFY_FIELD');
      if (call.finalContext.fieldSources?.location !== 'unsure') {
        expect(call.finalContext.detailsConfirmed).toBe(true);
        expect(kept.some((source) => source.startsWith('confirmed: read back to the caller'))).toBe(true);
      }
      expect(call.finalContext.values.location).toBe('5532 Big River Drive');
    }
    // eslint-disable-next-line no-console
    console.log(`Two transcripts of the address disagreed, both settled, on ${disputed} of ${SIX.length} calls: each time it was kept as not clearly heard, and not asked about mid-call.`);
    expect(disputed).toBeGreaterThan(0);
  });

  const DISPUTED_YES: Scenario = {
    name: 'disputed-yes',
    steps: [
      ...NORMAL_TOWING_REQUEST.steps.slice(0, -1),
      // The read-back is answered; one transcriber has a yes and the other a no.
      sayInParts([{ text: "Yes, that's right.", transcript: "Yes, that's right.", liveTranscript: "No, that's wrong.", calls: confirm }]),
      // Asked again, they say it again, and both have it.
      say('Yes.', { calls: confirm }),
    ],
  };

  it('does not take a yes to the read-back that one transcript has as a no: it asks once more, and takes the next', { timeout: TIMEOUT }, async () => {
    let refused = 0;
    for (const call of await each(DISPUTED_YES, { liveWords: STEADY_TRANSCRIBER }, SIX)) {
      const rejected = trail(call, 'CONFIRMATION_REJECTED').filter((event) => /was that a yes/i.test(String(event.reason)));
      const line = operations(call, 'caller_speech').find((op) => op.text === "Yes, that's right." && fields(op.heard).disputed === true);
      // Where both readings were settled when the yes was acted on, it was not taken.
      if (rejected.length > 0) {
        refused += 1;
        expect(line).toBeDefined();
        const at = call.events.findIndex((event) => event.type === 'CONFIRMATION_REJECTED');
        expect(call.events.slice(0, at).some((event) => event.type === 'LEAD_CREATED')).toBe(false);
      }
      // No lead on the word of the disputed yes alone: by the end the caller has said yes twice.
      expect(call.finalContext.detailsConfirmed).toBe(true);
      expect(trail(call, 'LEAD_CREATED')).toHaveLength(1);
      expect(healthy(call)).toEqual(HEALTHY);
    }
    // eslint-disable-next-line no-console
    console.log(`A yes to the read-back that the other transcript had as a no: not taken, and asked for again, on ${refused} of ${SIX.length} calls.`);
    expect(refused).toBeGreaterThan(0);
  });

  const DISPUTED_NOTHING_SAVED: Scenario = {
    name: 'disputed-nothing-saved',
    steps: [
      // Real call 4dbce454: "It's not starting", written down two ways, both wrong. Nothing in either to save.
      sayInParts([{ text: "It's not starting.", transcript: "He's not signing.", liveTranscript: "So it's not static." }]),
      ...NORMAL_TOWING_REQUEST.steps,
    ],
  };

  it('does not count against the caller a question asked again after a turn nobody could read', { timeout: TIMEOUT }, async () => {
    let givenBack = 0;
    for (const call of await each(DISPUTED_NOTHING_SAVED, { liveWords: STEADY_TRANSCRIBER }, SIX)) {
      if (operations(call, 'ask_unheard').length > 0) givenBack += 1;
      expect(call.finalContext.values).toMatchObject({ serviceType: 'tow', location: '5532 Big River Drive' });
      expect(call.finalContext.detailsConfirmed).toBe(true);
      expect(healthy(call)).toEqual(HEALTHY);
    }
    // eslint-disable-next-line no-console
    console.log(`A turn two transcripts read differently, with nothing saved: its question was given back on ${givenBack} of ${SIX.length} calls.`);
    expect(givenBack).toBeGreaterThan(0);
  });
});

describe('what a simulated call cannot show', () => {
  it('is not a test of OpenAI\'s turn detector: here a frame is sound because the script says so, at any level, and a real voice is not', { timeout: TIMEOUT }, async () => {
    // The stand-in is told sound or quiet for each frame (`ScriptedModel.hear`) and never reads the audio it is passed.
    // So nothing here says how a soft voice, a cough, a noisy line, an echo of the receptionist or a threshold of 0.5
    // would be heard. Those need real audio through the real session: the calls kept with CALL_JOURNAL_AUDIO=on are
    // that audio, and `npm run call:audio` and `npm run call:timing` read what the real detector made of them.
    const call = await real(NORMAL_TOWING_REQUEST, 1, { liveWords: MEASURED_TRANSCRIBER });
    const levels = new Set(inputs(call, 'twilio', 'media').map((frame) => fields(frame.data).rms));
    expect(levels.size).toBe(2);
    // And the delays are those of one line, measured on seven calls: a fit to them, not a model of the network.
    expect(MEASURED_TIMINGS.vadEventLagMs).toEqual({ min: 260, max: 370 });
  });
});
