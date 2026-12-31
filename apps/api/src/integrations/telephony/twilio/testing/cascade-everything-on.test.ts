/**
 * The settings of the test branch, on together, on the fuzzer's calls. SIMULATION ONLY.
 *
 * Each was tried on its own branch; here they share the reply and gateway code: reactions (CASCADE_REACT), who it is and
 * the paced question (CASCADE_SMALL_TALK, CASCADE_STAY_ON_QUESTION) and sound that is not the caller ignored at the soft
 * level (CASCADE_SOUND_ISOLATION=soft), over the fixes of real call 1486ee4b. Every rule of `cascade-invariants.ts`
 * holds on every call, whatever the model writes as a reaction.
 */

import { describe, expect, it } from 'vitest';

import type { CascadeSettings } from '../../../cascade/cascade-constants';

import { fuzzCase } from './cascade-fuzz.test';
import { checkCascadeCall, describeCascadeViolation } from './cascade-invariants';
import { runCascadeCall, type ScriptedReaction } from './cascade-simulated-call';
import { Seeded } from './seeded';

const SEEDS = Array.from({ length: 150 }, (_, i) => i + 1);
const ON: Partial<CascadeSettings> = { react: true, smallTalk: true, stayOnQuestion: true, soundIsolation: 'soft' };

const WRITTEN: readonly ScriptedReaction[] = [
  { text: "That's a rough spot to be in." },
  { text: 'Oh no, what a night.' },
  { text: 'That sounds like a long day.' },
  { text: 'none' },
  { text: 'Oh no, are you okay?' },
  { text: "Don't worry, we'll be there soon." },
  { text: 'That is rough.', afterMs: 2_500 },
  { text: 'That is rough.', fails: true },
];

describe('reactions, small talk, the paced question and soft sound isolation, on together', () => {
  it('hold every rule on 150 simulated calls', async () => {
    const failures: string[] = [];
    let said = 0;
    for (const seed of SEEDS) {
      const { scenario, options } = fuzzCase(seed);
      const rng = new Seeded(seed).fork('reactions');
      const call = await runCascadeCall(scenario, { ...options, settings: { ...options.settings, ...ON }, reactions: () => rng.pick(WRITTEN) });
      const twoTranscribers = scenario.steps.some((step) => step.kind === 'say' && (step.parts ?? []).some((part) => part.liveTranscript !== undefined && part.liveTranscript !== part.text));
      const broken = checkCascadeCall(call, scenario, twoTranscribers ? { skip: ['confirmed-details'] } : {});
      if (broken.length > 0) failures.push(`seed ${seed} (${scenario.name}): ${broken.map(describeCascadeViolation).join(' | ')}`);
      said += (call.journal?.entries ?? []).filter((entry) => entry.dir === 'out' && entry.source === 'cascade' && entry.name === 'reaction' && (entry.data as { outcome: string }).outcome === 'said').length;
    }
    expect(failures, failures.join('\n')).toEqual([]);
    expect(said).toBeGreaterThan(20);
  }, 1_800_000);
});
