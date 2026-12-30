/** A caller's line is read while our detector is still deciding they have finished (`readAhead`): sooner answered, and nothing else changed. SIMULATION ONLY. */

import { afterEach, describe, expect, it } from 'vitest';

import { CLERK_LINES } from '../cascade-voice.gateway';
import { runCascadeCall, understood, type CascadeSimulatedCall } from './cascade-simulated-call';
import { save, say, sayInParts, type CallerStep } from './simulated-call';

const run = (steps: CallerStep[], seed = 1): Promise<CascadeSimulatedCall> =>
  runCascadeCall(
    { name: 'read-ahead', steps: [...steps, { kind: 'silent', ms: 1_500 }, { kind: 'hangup' }] },
    // As on real call ef773841: about a second to read a line, and 0.6 to 0.9 s to voice a reply.
    { seed, cascadeTimings: { textFirstMs: { min: 850, max: 1_150 }, voiceFirstAudioMs: { min: 600, max: 900 } } },
  );
const STEPS: CallerStep[] = [
  say('So yeah, my name is Waqar.', { calls: [...understood('none'), ...save({ customerName: 'Waqar' })] }),
  say('I need a tow, it makes a grinding noise.', { calls: [...understood('none'), ...save({ serviceType: 'tow', vehicleCondition: 'makes a grinding noise' })] }),
  say('I am at Saint John Petersburg.', { calls: [...understood('none'), ...save({ location: 'Saint John Petersburg', locationPrecise: false })] }),
  say('It is a Honda Civic.', { calls: [...understood('none'), ...save({ vehicleMake: 'Honda', vehicleModel: 'Civic' })] }),
];
const waits = (call: CascadeSimulatedCall) => call.timings.map((one) => (one.fromLastSoundMs as { firstFrameSent?: number }).firstFrameSent ?? 0);
const median = (all: number[]) => [...all].sort((a, b) => a - b)[all.length >> 1]!;

afterEach(() => {
  delete process.env.CASCADE_READ_AHEAD;
});

describe('read-ahead', () => {
  it('saves the same details, and is answered sooner', async () => {
    const before: number[] = [];
    const after: number[] = [];
    for (let seed = 1; seed <= 6; seed += 1) {
      process.env.CASCADE_READ_AHEAD = 'off';
      const off = await run(STEPS, seed);
      delete process.env.CASCADE_READ_AHEAD;
      const on = await run(STEPS, seed);
      expect(on.finalContext.values).toEqual(off.finalContext.values);
      before.push(...waits(off));
      after.push(...waits(on));
    }
    expect(median(after)).toBeLessThan(median(before) - 150);
  }, 60_000);

  it('a caller who pauses and goes on: the first half is never saved as the answer', async () => {
    const whole = save({ location: '5532 Big River Drive', locationPrecise: true });
    const call = await run([
      say('I need a tow.', { calls: save({ serviceType: 'tow' }) }),
      sayInParts([{ text: "I'm at 5532", ifCut: save({ location: '5532', locationPrecise: false }) }, { text: 'Big River Drive.', pause: 500, calls: whole }]),
    ]);
    expect(call.finalContext.values.location).toBe('5532 Big River Drive');
    expect(call.events.filter((one) => JSON.stringify(one).includes('"value":"5532"'))).toEqual([]);
  });

  it('the slow-down lines are recorded beforehand: none waits for the voice', () => {
    for (const line of ['Sorry, let me slow down.', 'Okay, one thing at a time.', 'I was asking what type of vehicle you have.', 'Is it a car, a truck, or an SUV?']) expect(CLERK_LINES, line).toContain(line);
  });
});
