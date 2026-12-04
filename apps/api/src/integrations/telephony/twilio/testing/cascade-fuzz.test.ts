/**
 * The cascade path's fuzzer: every scenario the realtime path's simulator
 * has, on the cascade gateway, each call with its own timing and its own
 * provider faults drawn from a seed, and every rule of cascade-invariants.ts
 * checked over it.
 *
 *   CASCADE_FUZZ_SEEDS=1000 npx vitest run src/integrations/telephony/twilio/testing/cascade-fuzz.test.ts
 *   CASCADE_FUZZ_SEED=123 ...     the one call a failure named, with its transcript
 */

import { appendFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { cascadeTranscript, checkCascadeCall, describeCascadeViolation } from './cascade-invariants';
import { UNRULY_CASCADE, runCascadeCall, type CascadeSimulationOptions } from './cascade-simulated-call';
import { ALL_SCENARIOS } from './more-scenarios';
import { REALISTIC_SCENARIOS } from './realistic-scenarios';
import { Seeded } from './seeded';
import { FLAKY_TRANSCRIBER, MEASURED_TRANSCRIBER, STEADY_TRANSCRIBER, WIDE_TIMINGS, type Scenario } from './simulated-call';

const SCENARIOS: readonly Scenario[] = [...ALL_SCENARIOS, ...REALISTIC_SCENARIOS];
const SEEDS = Number(process.env.CASCADE_FUZZ_SEEDS ?? 60);
const ONE = process.env.CASCADE_FUZZ_SEED !== undefined ? Number(process.env.CASCADE_FUZZ_SEED) : null;

/** The call a seed makes: its scenario, and what goes wrong on it. */
export function fuzzCase(seed: number): { scenario: Scenario; options: CascadeSimulationOptions } {
  const rng = new Seeded(seed).fork('cascade-fuzz');
  const scenario = rng.pick(SCENARIOS);
  const transcriber = rng.pick([STEADY_TRANSCRIBER, MEASURED_TRANSCRIBER, FLAKY_TRANSCRIBER, { ...MEASURED_TRANSCRIBER, stallAtMs: rng.between(4_000, 30_000) }]);
  const faults = rng.chance(0.5) ? UNRULY_CASCADE : {};
  const wide = rng.chance(0.25);
  return {
    scenario,
    options: {
      seed,
      transcriber,
      faults,
      ...(wide ? { timings: { ...WIDE_TIMINGS, sttEndpointMs: 400 } } : {}),
      ...(rng.chance(0.2) ? { twilio: { lateMark: 0.2 } } : {}),
      ...(rng.chance(0.3) ? { judge: 'rules' as const } : {}),
      ...(rng.chance(0.15) ? { recordedLines: false } : {}),
      callerWaitsOutCutOffs: true,
    },
  };
}

describe('the cascade fuzzer', () => {
  it(`holds every rule on ${ONE !== null ? `seed ${ONE}` : `${SEEDS} simulated calls`}`, async () => {
    const failures: string[] = [];
    const seeds = ONE !== null ? [ONE] : Array.from({ length: SEEDS }, (_, i) => i + 1);
    for (const seed of seeds) {
      // CASCADE_FUZZ_PROGRESS=<file>: each seed written as it starts, so a seed that never ends is named (it shows nothing else).
      if (process.env.CASCADE_FUZZ_PROGRESS) appendFileSync(process.env.CASCADE_FUZZ_PROGRESS, `${seed}
`);
      const { scenario, options } = fuzzCase(seed);
      const call = await runCascadeCall(scenario, { ...options, logs: ONE !== null && Boolean(process.env.CASCADE_LOGS) });
      // A scenario whose right answer only a second transcriber heard: on this path Deepgram is the only one, so what the lead
      // must hold cannot be asked of it. Every other rule still holds.
      const twoTranscribers = scenario.steps.some((step) => step.kind === 'say' && (step.parts ?? []).some((part) => part.liveTranscript !== undefined && part.liveTranscript !== part.text));
      const broken = checkCascadeCall(call, scenario, twoTranscribers ? { skip: ['confirmed-details'] } : {});
      if (ONE !== null) console.log(`${scenario.name} (seed ${seed}, ${JSON.stringify(options.transcriber)}, faults ${JSON.stringify(options.faults)})\n${cascadeTranscript(call)}`);
      if (ONE !== null && process.env.CASCADE_JOURNAL) {
        const [from, to] = process.env.CASCADE_JOURNAL.split('-').map(Number);
        const shown = (call.journal?.entries ?? []).filter((entry) => {
          const t = entry.t - 1767625200000;
          return t >= from! && t <= to! && !(entry.source === 'twilio' && (entry.name === 'media' || entry.name === 'mark')) && !(entry.source === 'turns' && entry.name === 'window') && !(entry.source === 'voice' && entry.name === 'audio') && !(entry.source === 'stt' && entry.name === 'health');
        });
        console.log(shown.map((entry) => `${entry.t - 1767625200000} ${entry.dir} ${entry.source} ${entry.name} ${JSON.stringify(entry.data).slice(0, 220)}`).join('\n'));
      }
      if (broken.length > 0) failures.push(`seed ${seed} (${scenario.name}): ${broken.map(describeCascadeViolation).join(' | ')}`);
    }
    expect(failures, failures.join('\n')).toEqual([]);
  }, 1_800_000);
});
