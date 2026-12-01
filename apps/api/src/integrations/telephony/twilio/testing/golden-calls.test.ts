/**
 * Golden calls: a fixed set of simulated calls whose journals must not change.
 *
 * Moving the gateway's logic into the kernel's machines is meant to change
 * nothing a call does. A simulated call is closed-loop and deterministic: the
 * same scenario and seed give the same journal, entry for entry, unless the
 * gateway (or the simulator) behaves differently. So each call's journal is
 * reduced to a fingerprint, kept in `golden-calls.json`, and compared here.
 * One changed output, one timer that fires a millisecond apart, and the
 * fingerprint differs.
 *
 * When behaviour is changed on purpose, say so in the commit, and write the
 * fingerprints again:
 *
 *   CALL_GOLDEN_UPDATE=1 npx vitest run src/integrations/telephony/twilio/testing/golden-calls.test.ts
 *
 * A difference that was not meant is a fault in the change, not in this file.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { serializeJournal } from '../../../realtime/journal/call-journal';
import { DEFAULT_TIMINGS, OBEDIENT, SCENARIOS, UNRULY, WIDE_TIMINGS, runSimulatedCall } from './simulated-call';

const FILE = join(__dirname, 'golden-calls.json');
const UPDATE = process.env.CALL_GOLDEN_UPDATE === '1';
const SEEDS = [1, 2, 3];

interface GoldenCall {
  key: string;
  scenario: string;
  unruly: boolean;
  wide: boolean;
  seed: number;
}

const CALLS: GoldenCall[] = SCENARIOS.flatMap((scenario) =>
  [false, true].flatMap((unruly) =>
    [false, true].flatMap((wide) =>
      SEEDS.map((seed) => ({
        key: `${scenario.name} | ${unruly ? 'misbehaving' : 'obedient'} | ${wide ? 'wide' : 'usual'} | seed ${seed}`,
        scenario: scenario.name,
        unruly,
        wide,
        seed,
      })),
    ),
  ),
);

async function fingerprint(call: GoldenCall): Promise<{ sha: string; entries: number }> {
  const scenario = SCENARIOS.find((s) => s.name === call.scenario)!;
  const result = await runSimulatedCall(scenario, {
    seed: call.seed,
    misbehaviour: call.unruly ? UNRULY : OBEDIENT,
    timings: call.wide ? WIDE_TIMINGS : DEFAULT_TIMINGS,
  });
  if (!result.journal) throw new Error(`${call.key}: no journal came back`);
  return { sha: createHash('sha256').update(serializeJournal(result.journal)).digest('hex'), entries: result.journal.entries.length };
}

/**
 * The same, for calls whose turns the gateway ends itself
 * (AI_REALTIME_ENDPOINT=own), kept apart in their own file: a steady live
 * transcriber that says where it places the words, as the gate needs, and
 * Silero and Smart Turn stood in for.
 */
const OWN_FILE = join(__dirname, 'golden-own-calls.json');
const OWN_CALLS = SCENARIOS.flatMap((scenario) =>
  [false, true].flatMap((unruly) => SEEDS.map((seed) => ({ key: `${scenario.name} | ${unruly ? 'misbehaving' : 'obedient'} | own | seed ${seed}`, scenario: scenario.name, unruly, seed }))),
);

async function ownFingerprint(call: (typeof OWN_CALLS)[number]): Promise<{ sha: string; entries: number }> {
  const scenario = SCENARIOS.find((s) => s.name === call.scenario)!;
  const result = await runSimulatedCall(scenario, { seed: call.seed, misbehaviour: call.unruly ? UNRULY : OBEDIENT, endpoint: 'own', liveWords: true, providerMeta: true });
  if (!result.journal) throw new Error(`${call.key}: no journal came back`);
  return { sha: createHash('sha256').update(serializeJournal(result.journal)).digest('hex'), entries: result.journal.entries.length };
}

describe('golden calls with our own turn ends', () => {
  it(
    UPDATE ? `writes the fingerprints of ${OWN_CALLS.length} simulated calls with our own turn ends` : `${OWN_CALLS.length} simulated calls with our own turn ends do exactly what they did before`,
    async () => {
      const now: Record<string, { sha: string; entries: number }> = {};
      for (const call of OWN_CALLS) now[call.key] = await ownFingerprint(call);
      if (UPDATE) {
        writeFileSync(OWN_FILE, `${JSON.stringify(now, null, 2)}\n`);
        return;
      }
      expect(existsSync(OWN_FILE), `${OWN_FILE} is missing: write it with CALL_GOLDEN_UPDATE=1`).toBe(true);
      const before = JSON.parse(readFileSync(OWN_FILE, 'utf8')) as typeof now;
      const changed = OWN_CALLS.filter((call) => before[call.key]?.sha !== now[call.key]!.sha).map(
        (call) => `${call.key}: ${before[call.key] ? `${before[call.key]!.entries} entries before, ${now[call.key]!.entries} now` : 'not in the file'}`,
      );
      expect(changed, 'these simulated calls no longer do what they did').toEqual([]);
    },
    120_000,
  );
});

describe('golden calls', () => {
  it(
    UPDATE ? `writes the fingerprints of ${CALLS.length} simulated calls` : `${CALLS.length} simulated calls do exactly what they did before`,
    async () => {
      const now: Record<string, { sha: string; entries: number }> = {};
      for (const call of CALLS) now[call.key] = await fingerprint(call);

      if (UPDATE) {
        writeFileSync(FILE, `${JSON.stringify(now, null, 2)}\n`);
        return;
      }
      expect(existsSync(FILE), `${FILE} is missing: write it with CALL_GOLDEN_UPDATE=1`).toBe(true);
      const before = JSON.parse(readFileSync(FILE, 'utf8')) as typeof now;
      const changed = CALLS.filter((call) => before[call.key]?.sha !== now[call.key]!.sha).map(
        (call) => `${call.key}: ${before[call.key] ? `${before[call.key]!.entries} entries before, ${now[call.key]!.entries} now` : 'not in the file'}`,
      );
      expect(changed, 'these simulated calls no longer do what they did').toEqual([]);
    },
    120_000,
  );
});
