/**
 * The schedule fuzzer: many simulated calls through the real gateway, every
 * delay drawn from a seed, each call's journal checked against the rules that
 * must hold on every call.
 *
 * A timing race is an ordering of events nobody thought of. On the phone each
 * one costs a real call to find, and cannot be made to happen again. Here a
 * seed is an ordering: a rule broken under seed N is broken under seed N
 * every time, and its journal is written out to be read and replayed.
 *
 *   npm run call:fuzz                  200 seeds, as in `npm test`
 *   npm run call:fuzz -- --seeds 5000  more of them
 *   npm run call:fuzz -- --seed 137    one seed, with what it broke in full
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { serializeJournal, type JournalEntry } from '../../../realtime/journal/call-journal';
import { checkInvariants, describeViolation, type Violation } from './invariants';
import { DEFAULT_TIMINGS, OBEDIENT, SCENARIOS, UNRULY, WIDE_TIMINGS, runSimulatedCall, type SimulatedCall } from './simulated-call';

const SEEDS = Number(process.env.CALL_FUZZ_SEEDS ?? 200);
const ONE_SEED = process.env.CALL_FUZZ_SEED === undefined ? null : Number(process.env.CALL_FUZZ_SEED);
/**
 * How long the caller may hear nothing after their turn when no filler lines
 * are available. With fillers, a slow reply is covered within 5 s. Without
 * them the gateway has nothing to say, and gives the model 6 × 5 s before it
 * ends the call as a failure: that is the bound it keeps.
 */
const NO_FILLER_DEAD_AIR_MS = 30_500;

/**
 * Faults that are known, reproduced here, and not yet fixed, because the fix
 * is a choice about the product and not about the code. A call that breaks a
 * rule only in one of these ways does not fail the run; the count is printed
 * every time so it cannot be forgotten.
 */
const OPEN_FAULTS: Array<{ rule: string; what: string; applies: (entries: readonly JournalEntry[]) => boolean }> = [];

/** Where the journal of a call that broke a rule is written. */
const OUT_DIR = join(tmpdir(), 'call-fuzz');

/**
 * What a seed stands for besides its delays, so that a seed alone names the
 * call: the scenario, whether the model misbehaves, whether delays are drawn
 * from what real calls showed or from what is physically possible, and
 * whether filler lines are available.
 */
export function callFor(seed: number) {
  const scenario = SCENARIOS[seed % SCENARIOS.length]!;
  const unruly = Math.floor(seed / SCENARIOS.length) % 2 === 1;
  const wide = Math.floor(seed / (SCENARIOS.length * 2)) % 2 === 1;
  const fillers = Math.floor(seed / (SCENARIOS.length * 4)) % 4 !== 3;
  return { scenario, unruly, wide, fillers };
}

const labelFor = (seed: number) => {
  const { scenario, unruly, wide, fillers } = callFor(seed);
  return `seed ${seed}: ${scenario.name}, ${unruly ? 'misbehaving' : 'obedient'} model, ${wide ? 'wide' : 'usual'} timings, ${fillers ? 'fillers' : 'no fillers'}`;
};

async function run(seed: number): Promise<{ call: SimulatedCall; violations: Violation[]; open: Violation[]; problems: string[] }> {
  const { scenario, unruly, wide, fillers } = callFor(seed);
  const call = await runSimulatedCall(scenario, {
    seed,
    misbehaviour: unruly ? UNRULY : OBEDIENT,
    timings: wide ? WIDE_TIMINGS : DEFAULT_TIMINGS,
    fillers,
  });
  const problems: string[] = [];
  if (call.endedBy === 'limit') problems.push('the call was still up at the time limit');
  if (!call.tornDown) problems.push('the call was never torn down');
  if (call.timersLeft > 0) problems.push(`${call.timersLeft} timer(s) still armed after the call`);
  for (const error of call.errors) problems.push(`error: ${error}`);
  const entries = call.journal?.entries ?? [];
  const found = call.journal ? checkInvariants(entries, fillers ? {} : { deadAirMs: NO_FILLER_DEAD_AIR_MS }) : [];
  if (!call.journal) problems.push('no journal came back');
  const isOpen = (violation: Violation) => OPEN_FAULTS.some((fault) => fault.rule === violation.rule && fault.applies(entries));
  return { call, violations: found.filter((v) => !isOpen(v)), open: found.filter(isOpen), problems };
}

function keep(seed: number, call: SimulatedCall): string | null {
  if (!call.journal) return null;
  mkdirSync(OUT_DIR, { recursive: true });
  const file = join(OUT_DIR, `seed-${seed}.jsonl`);
  writeFileSync(file, serializeJournal(call.journal));
  return file;
}

/**
 * Faults the fuzzer found, each kept as the call that showed it. They ran
 * outside the seed numbering above (a scenario, a seed and a model chosen by
 * hand), so they are named here in full.
 */
describe('faults the fuzzer found', () => {
  it('says one goodbye: a retry for a failed reply is dropped once another reply has answered', async () => {
    // A reply failed and its retry was set for 1.5 s later. Another reply
    // answered the turn first and the call began ending; the retry then fired
    // and asked for a second goodbye, which the caller heard, and the line
    // stayed open about 4 s longer.
    const call = await runSimulatedCall(SCENARIOS.find((s) => s.name === 'correction-over-read-back')!, { seed: 2, misbehaviour: UNRULY });
    const broken = checkInvariants(call.journal!.entries, { only: ['one-goodbye', 'line-left-open', 'asked-after-ending'] });
    expect(broken.map(describeViolation).join('\n\n')).toBe('');
  });
});

describe('the schedule fuzzer', () => {
  it.skipIf(ONE_SEED !== null)(
    `holds every rule on ${SEEDS} simulated calls`,
    async () => {
      const broken: string[] = [];
      const byRule = new Map<string, number[]>();
      const stillOpen = new Map<string, number[]>();
      for (let seed = 0; seed < SEEDS; seed += 1) {
        const { call, violations, open, problems } = await run(seed);
        for (const violation of open) {
          const seeds = stillOpen.get(violation.rule) ?? [];
          if (!seeds.includes(seed)) seeds.push(seed);
          stillOpen.set(violation.rule, seeds);
        }
        if (violations.length === 0 && problems.length === 0) continue;
        for (const violation of violations) {
          const seeds = byRule.get(violation.rule) ?? [];
          if (!seeds.includes(seed)) seeds.push(seed);
          byRule.set(violation.rule, seeds);
        }
        for (const problem of problems) {
          const seeds = byRule.get(problem) ?? [];
          seeds.push(seed);
          byRule.set(problem, seeds);
        }
        // The first few in full; the rest are in the count.
        if (broken.length < 5) {
          const file = keep(seed, call);
          broken.push(
            [labelFor(seed), ...problems.map((p) => `  ${p}`), ...violations.slice(0, 3).map((v) => `  ${describeViolation(v).replace(/\n/g, '\n  ')}`), file ? `  journal: ${file}` : '']
              .filter(Boolean)
              .join('\n'),
          );
        }
      }
      const summary = [...byRule.entries()].map(([rule, seeds]) => `${rule}: ${seeds.length} call(s), seeds ${seeds.slice(0, 12).join(', ')}${seeds.length > 12 ? ', …' : ''}`);
      for (const fault of OPEN_FAULTS) {
        const seeds = stillOpen.get(fault.rule) ?? [];
        // eslint-disable-next-line no-console
        if (seeds.length > 0) console.log(`Known and still open (${fault.rule}): ${fault.what}. ${seeds.length} of ${SEEDS} calls, seeds ${seeds.slice(0, 12).join(', ')}${seeds.length > 12 ? ', …' : ''}`);
      }
      expect([...summary, ...broken].join('\n\n')).toBe('');
    },
    Math.max(60_000, SEEDS * 1_500),
  );

  it.skipIf(ONE_SEED === null)('holds every rule on the one seed asked for', async () => {
    const seed = ONE_SEED!;
    const { call, violations: fresh, open, problems } = await run(seed);
    // Asked for by number, a seed shows everything it breaks, the known faults too.
    const violations = [...fresh, ...open].sort((a, b) => a.at - b.at);
    const file = keep(seed, call);
    const report = [labelFor(seed), `ended by the ${call.endedBy} after ${(call.simulatedMs / 1000).toFixed(1)} s`, file ? `journal: ${file}` : '', ...problems, ...violations.map(describeViolation)].filter(Boolean);
    // eslint-disable-next-line no-console
    console.log(report.join('\n'));
    expect(violations.map(describeViolation).concat(problems).join('\n\n')).toBe('');
  });
});
