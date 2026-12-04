/**
 * Real call df64611e (4 December 2026, 05:42), the first real call on the cascade path, made into simulated calls
 * from its own turns: the caller's words as Deepgram settled them, its pauses and its timing where they mattered.
 * Each test is one fault of that call (docs/cascade-build-log.md, "First real call"). SIMULATION ONLY.
 */

import { describe, expect, it } from 'vitest';

import { NOT_CAUGHT_LINE } from '../../../realtime/spoken-lines';
import { cascadeTranscript, checkCascadeCall, describeCascadeViolation } from './cascade-invariants';
import { runCascadeCall, type CascadeSimulatedCall, type CascadeSimulationOptions } from './cascade-simulated-call';
import { PLAIN_TOW, say, sayInParts, type Scenario } from './simulated-call';

const LOGS = Boolean(process.env.CASCADE_LOGS);

async function run(scenario: Scenario, options: Partial<CascadeSimulationOptions> = {}): Promise<CascadeSimulatedCall> {
  const call = await runCascadeCall(scenario, { seed: 1, logs: LOGS, judge: 'rules', ...options });
  if (LOGS) console.log(`${scenario.name}\n${cascadeTranscript(call)}`);
  const broken = checkCascadeCall(call, scenario);
  expect(broken.map(describeCascadeViolation)).toEqual([]);
  return call;
}

const heard = (call: CascadeSimulatedCall) => call.receptionist.filter((line) => line.kind !== 'filler').map((line) => line.heard);
const journalled = (call: CascadeSimulatedCall, name: string) => call.journal!.entries.filter((entry) => entry.source === 'cascade' && entry.name === name).map((entry) => entry.data as Record<string, unknown>);

/**
 * The call's first 20 s. A half-second sound Deepgram made nothing of, just as the greeting ended, then 0.6 s later
 * "Hi. How's it going?"; after the reply, a second's sound with no words, then 1.4 s later "Fuck you, Liberty Time."
 * Both times "I didn't catch that" went out with the caller already into their next line.
 */
const DF_OPENING: Scenario = {
  name: 'df64611e-opening',
  steps: [
    sayInParts([{ text: 'Mm.', liveTranscript: null, ms: 512 }, { text: "Hi. How's it going?", pause: 580, ms: 960 }], { when: { at: 'as-reply-ends', aroundMs: { min: 60, max: 60 } } }),
    sayInParts([{ text: 'Uh.', liveTranscript: null, ms: 990 }, { text: 'Fuck you, Liberty Time.', pause: 1_360, ms: 1_350 }], { when: { at: 'after-reply', pauseMs: { min: 1_100, max: 1_100 } } }),
    say('Something else.'),
    { kind: 'hangup' },
  ],
};

describe('real call df64611e, item 1: late words are not missing words', () => {
  it('never says "I didn\'t catch that" to a turn with no words while the caller is already saying their next line', async () => {
    for (const seed of [1, 2, 3, 4, 5]) {
      const call = await run(DF_OPENING, { seed });
      expect(heard(call)).not.toContain(NOT_CAUGHT_LINE);
      // Both lines got a real reply of the model's.
      const answered = call.timings.filter((one) => one.path === 'model').map((one) => String(one.words));
      expect(answered.some((words) => /How's it going/.test(words))).toBe(true);
      expect(answered.some((words) => /Liberty Time/.test(words))).toBe(true);
      expect(journalled(call, 'no words, caller speaking').length).toBeGreaterThan(0);
    }
  });

  it('waits for words Deepgram is late with, the filler covering the wait, and answers them', async () => {
    const call = await run(PLAIN_TOW, { transcriber: { lagMs: 2_400 } });
    expect(heard(call)).not.toContain(NOT_CAUGHT_LINE);
    expect(journalled(call, 'late words').length).toBeGreaterThan(0);
    expect(call.receptionist.some((line) => line.kind === 'filler')).toBe(true);
    expect(call.lead).not.toBeNull();
  });

  it('still says it, once, when Deepgram has caught up and found nothing, and the caller is quiet', async () => {
    const scenario: Scenario = {
      name: 'voice-no-words',
      steps: [say('Mm.', { liveTranscript: null, ms: 900 }), say("Hi, I need a tow. My car won't start."), { kind: 'hangup' }],
    };
    const call = await run(scenario);
    expect(heard(call).filter((line) => line === NOT_CAUGHT_LINE)).toHaveLength(1);
  });
});
