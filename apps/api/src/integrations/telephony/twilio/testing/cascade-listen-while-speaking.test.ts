/**
 * Work begun before the caller's turn has ended (CASCADE_REPLY_AHEAD, CASCADE_VOICE_AHEAD): the same call, said the
 * same, sooner. And a sound of listening in the pause of an unfinished answer (CASCADE_LISTENING_SOUNDS). SIMULATION ONLY.
 */

import { describe, expect, it } from 'vitest';

import { checkCascadeCall, describeCascadeViolation } from './cascade-invariants';
import { runCascadeCall, type CascadeSimulatedCall, type CascadeSimulationOptions } from './cascade-simulated-call';
import type { CascadeSettings } from '../cascade-voice.gateway';
import { A_2016, confirm, save, say, sayInParts, type Scenario } from './simulated-call';

/** A call with lines the model answers: a why, a complaint, small talk. */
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

/**
 * The voice as on the real calls, 0.6 to 0.9 s to its first audio. `more`: what makes the work begun ahead worth
 * having. The voice asked ahead gains only where the reply's words are in before they may be said (a quick reply
 * model: the words then wait for the caller's to settle and the clerk to read them). The reply begun in the quiet
 * needs the caller's words to be in while the turn is still open (a detector slow to end the turn).
 */
const run = (settings: Partial<CascadeSettings>, seed: number, more: Partial<CascadeSimulationOptions> = {}): Promise<CascadeSimulatedCall> =>
  runCascadeCall(ASKS_AND_ANSWERS, { seed, settings, ...more, cascadeTimings: { voiceFirstAudioMs: { min: 600, max: 900 }, ...more.cascadeTimings } });
const QUICK_MODEL = { cascadeTimings: { textFirstMs: { min: 150, max: 250 } } };
const SLOW_TURN_END = { smartTurnMs: 800, cascadeTimings: { textFirstMs: { min: 850, max: 1_150 } } };
const journalled = (call: CascadeSimulatedCall, source: string, name: string) => (call.journal?.entries ?? []).filter((entry) => entry.source === source && entry.name === name).map((entry) => entry.data as Record<string, unknown>);
const said = (call: CascadeSimulatedCall) => call.receptionist.filter((line) => line.kind !== 'filler').map((line) => line.text);
const modelWaits = (call: CascadeSimulatedCall) => call.timings.filter((one) => one.path === 'model').map((one) => (one.fromLastSoundMs as { firstFrameSent?: number }).firstFrameSent ?? 0);
const median = (all: number[]) => [...all].sort((a, b) => a - b)[all.length >> 1]!;
const sound = (call: CascadeSimulatedCall) => expect(checkCascadeCall(call, ASKS_AND_ANSWERS).map(describeCascadeViolation)).toEqual([]);

describe('the voice asked ahead (CASCADE_VOICE_AHEAD)', () => {
  it('says the same lines and saves the same details, and a sentence voiced ahead has a head start', async () => {
    const saved: number[] = [];
    for (let seed = 1; seed <= 4; seed += 1) {
      const off = await run({}, seed, QUICK_MODEL);
      const on = await run({ voiceAhead: true }, seed, QUICK_MODEL);
      sound(on);
      expect(on.finalContext.values).toEqual(off.finalContext.values);
      expect(said(on)).toEqual(said(off));
      expect(journalled(off, 'voice', 'ahead')).toEqual([]);
      expect(journalled(off, 'voice', 'ahead asked')).toEqual([]);
      const ahead = journalled(on, 'voice', 'ahead');
      // Every sentence asked ahead is either said or thrown away, never both and never left.
      expect(ahead.length).toBe(journalled(on, 'voice', 'ahead asked').length);
      saved.push(...ahead.filter((one) => one.kept === true).map((one) => Number(one.savedMs)));
      // The turn's timing says its reply began with audio asked ahead.
      expect(on.timings.filter((one) => one.voiceAheadMs !== undefined).length).toBe(ahead.filter((one) => one.kept === true).length);
    }
    expect(saved.length).toBeGreaterThan(0);
    // In the simulation it is small or nothing (0 to 170 ms): the reply's words come about when they may be said.
    expect(Math.min(...saved)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...saved)).toBeGreaterThan(0);
  }, 120_000);
});

describe('the reply begun in the quiet (CASCADE_REPLY_AHEAD)', () => {
  it('is kept at the turn\'s end when nothing changed, and the call is said the same', async () => {
    let kept = 0;
    const before: number[] = [];
    const after: number[] = [];
    for (let seed = 1; seed <= 4; seed += 1) {
      const off = await run({}, seed, SLOW_TURN_END);
      const on = await run({ replyAhead: true, voiceAhead: true }, seed, SLOW_TURN_END);
      sound(on);
      expect(on.finalContext.values).toEqual(off.finalContext.values);
      expect(said(on)).toEqual(said(off));
      expect(journalled(off, 'cascade', 'reply ahead')).toEqual([]);
      kept += journalled(on, 'cascade', 'reply ahead').filter((one) => one.kept === true).length;
      before.push(...modelWaits(off));
      after.push(...modelWaits(on));
    }
    expect(kept).toBeGreaterThan(0);
    expect(median(after)).toBeLessThan(median(before) - 150);
  }, 120_000);
});

/** A caller who stops in the middle of two answers, long enough for the turn to end on half of each. */
const STOPS_HALFWAY: Scenario = {
  name: 'stops-halfway',
  steps: [
    say("Hi, I need a tow. My car won't start.", { calls: save({ serviceType: 'tow', vehicleCondition: "won't start" }) }),
    sayInParts([{ text: "I'm at 5532", ifCut: save({ location: '5532', locationPrecise: false }) }, { text: 'Big River Drive.', pause: 1_100, calls: save({ location: '5532 Big River Drive', locationPrecise: true }) }]),
    sayInParts([{ text: "It's a" }, { text: 'Honda Civic.', pause: 1_100, calls: save({ vehicleMake: 'Honda', vehicleModel: 'Civic' }) }]),
    say('My name is Ali.', { calls: save({ customerName: 'Ali' }) }),
    { kind: 'silent', ms: 1_500 },
    { kind: 'hangup' },
  ],
};

describe('a sound of listening (CASCADE_LISTENING_SOUNDS)', () => {
  it('is played into the pause of an unfinished answer, and the call is otherwise the same', async () => {
    let played = 0;
    for (let seed = 1; seed <= 4; seed += 1) {
      const off = await runCascadeCall(STOPS_HALFWAY, { seed });
      const on = await runCascadeCall(STOPS_HALFWAY, { seed, settings: { listeningSounds: true } });
      expect(checkCascadeCall(on, STOPS_HALFWAY).map(describeCascadeViolation)).toEqual([]);
      expect(journalled(off, 'cascade', 'listening sound')).toEqual([]);
      expect(on.finalContext.values).toEqual(off.finalContext.values);
      expect(on.finalContext.values.location).toBe('5532 Big River Drive');
      const sounds = (on.journal?.entries ?? []).filter((entry) => entry.source === 'cascade' && entry.name === 'listening sound');
      played += sounds.length;
      // Never two within six seconds, and never two on one turn.
      for (let i = 1; i < sounds.length; i += 1) {
        expect(sounds[i]!.t - sounds[i - 1]!.t).toBeGreaterThanOrEqual(6_000);
        expect((sounds[i]!.data as { turn: number }).turn).toBeGreaterThan((sounds[i - 1]!.data as { turn: number }).turn);
      }
      // Each is a filler: no reply to any turn is one, and the half answers are still read whole.
      expect(on.receptionist.filter((line) => line.text === 'Mm-hm.').every((line) => line.kind === 'filler')).toBe(true);
    }
    expect(played).toBeGreaterThan(0);
  }, 120_000);
});
