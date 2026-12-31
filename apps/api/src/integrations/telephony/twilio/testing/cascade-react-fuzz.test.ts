/**
 * CASCADE_REACT (`cascade/react.ts`) on the fuzzer's calls, each with its own timing and faults. SIMULATION ONLY.
 *
 * OFF (the default) changes nothing: all a call did (every entry of its journal: what came in, what was asked of the
 * models, what was said and when) is held to a digest taken on `main` without the reactions
 * (`cascade-react-fuzz.digests.json`, commit 652860a), once as the app is set by default and once with the work begun
 * before the turn's end on (CASCADE_REPLY_AHEAD, CASCADE_VOICE_AHEAD, CASCADE_LISTENING_SOUNDS).
 *
 * ON, with a model that writes a reaction every time it is asked for one (and now and then a bad one, a late one or
 * none): every rule of `cascade-invariants.ts` still holds on every call, with that early work off and on.
 *
 *   REACT_OFF_WRITE=1 npx vitest run src/integrations/telephony/twilio/testing/cascade-react-fuzz.test.ts
 *     writes the digests again: only ever on a commit whose behaviour with the setting off is meant to change.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { fuzzCase } from './cascade-fuzz.test';
import { checkCascadeCall, describeCascadeViolation } from './cascade-invariants';
import type { CascadeSettings } from '../../../cascade/cascade-constants';

import { runCascadeCall, type ScriptedReaction } from './cascade-simulated-call';
import { Seeded } from './seeded';

const FILE = join(__dirname, 'cascade-react-fuzz.digests.json');
const SEEDS = Array.from({ length: 150 }, (_, i) => i + 1);

/** All a call did, as one digest: its journal, its lines as the caller heard them, and what was saved. */
export async function digestOf(seed: number, settings: Partial<CascadeSettings> = {}): Promise<string> {
  const { scenario, options } = fuzzCase(seed);
  const call = await runCascadeCall(scenario, { ...options, settings: { ...options.settings, ...settings } });
  const hash = createHash('sha256');
  // Buffers of audio are journalled by their size, never their bytes; whatever is there is taken as it is.
  hash.update(JSON.stringify(call.journal?.entries ?? []));
  hash.update(JSON.stringify(call.receptionist));
  hash.update(JSON.stringify(call.finalContext.values));
  hash.update(JSON.stringify(call.text));
  return hash.digest('hex');
}

/** The work begun before the caller's turn has ended (listen while speaking), all of it on. */
const AHEAD: Partial<CascadeSettings> = { replyAhead: true, voiceAhead: true, listeningSounds: true };
const SETTINGS: ReadonlyArray<readonly [string, Partial<CascadeSettings>]> = [
  ['default', {}],
  ['ahead', AHEAD],
];

describe('CASCADE_REACT off', () => {
  it(`is main, entry for entry, on ${SEEDS.length} simulated calls, as set by default and with the early work on`, async () => {
    const digests: Record<string, Record<string, string>> = {};
    for (const [name, settings] of SETTINGS) {
      digests[name] = {};
      for (const seed of SEEDS) digests[name]![seed] = await digestOf(seed, settings);
    }
    if (process.env.REACT_OFF_WRITE === '1' || !existsSync(FILE)) writeFileSync(FILE, `${JSON.stringify(digests, null, 2)}\n`);
    const kept = JSON.parse(readFileSync(FILE, 'utf8')) as Record<string, Record<string, string>>;
    const changed = SETTINGS.flatMap(([name]) => SEEDS.filter((seed) => digests[name]![seed] !== kept[name]?.[seed]).map((seed) => `${name} ${seed}`));
    expect(changed, `calls that differ from main: ${changed.join(', ')}`).toEqual([]);
  }, 1_800_000);
});

/** What the scripted model writes as a reaction: mostly one fit to be said, sometimes one that is not, late, or `none`. */
const WRITTEN: readonly ScriptedReaction[] = [
  { text: "That's a rough spot to be in." },
  { text: 'Oh no, what a night.' },
  { text: 'That sounds like a long day.' },
  { text: "Ugh, that's the last thing you needed." },
  { text: 'none' },
  { text: 'Oh no, are you okay?' },
  { text: "Don't worry, we'll be there soon." },
  { text: 'That is rough.', afterMs: 2_500 },
  { text: 'That is rough.', fails: true },
];

describe('CASCADE_REACT on', () => {
  it.each(SETTINGS)('holds every rule on 150 simulated calls, whatever the model writes as a reaction (%s)', async (_name, more) => {
    const failures: string[] = [];
    let asked = 0;
    let said = 0;
    for (const seed of SEEDS) {
      const { scenario, options } = fuzzCase(seed);
      const rng = new Seeded(seed).fork('reactions');
      const call = await runCascadeCall(scenario, { ...options, settings: { ...options.settings, ...more, react: true }, reactions: () => rng.pick(WRITTEN) });
      const twoTranscribers = scenario.steps.some((step) => step.kind === 'say' && (step.parts ?? []).some((part) => part.liveTranscript !== undefined && part.liveTranscript !== part.text));
      const broken = checkCascadeCall(call, scenario, twoTranscribers ? { skip: ['confirmed-details'] } : {});
      if (broken.length > 0) failures.push(`seed ${seed} (${scenario.name}): ${broken.map(describeCascadeViolation).join(' | ')}`);
      const outcomes = (call.journal?.entries ?? []).filter((entry) => entry.dir === 'out' && entry.source === 'cascade' && entry.name === 'reaction').map((entry) => (entry.data as { outcome: string }).outcome);
      asked += outcomes.filter((one) => one !== 'not asked').length;
      said += outcomes.filter((one) => one === 'said').length;
    }
    expect(failures, failures.join('\n')).toEqual([]);
    // The test tests something: reactions were asked for, and some were said.
    expect(asked).toBeGreaterThan(50);
    expect(said).toBeGreaterThan(20);
    if (process.env.CASCADE_LOGS) console.log(`${_name}: reactions asked for: ${asked}, said: ${said}`);
  }, 1_800_000);
});

describe('CASCADE_SMALL_TALK and CASCADE_STAY_ON_QUESTION on', () => {
  it.each([
    ['alone', {}],
    ['with reactions', { react: true }],
  ] as const)('hold every rule on 150 simulated calls (%s)', async (_name, more) => {
    const failures: string[] = [];
    let paced = 0;
    for (const seed of SEEDS) {
      const { scenario, options } = fuzzCase(seed);
      const rng = new Seeded(seed).fork('reactions');
      const call = await runCascadeCall(scenario, { ...options, settings: { ...options.settings, ...more, smallTalk: true, stayOnQuestion: true }, reactions: () => rng.pick(WRITTEN) });
      const twoTranscribers = scenario.steps.some((step) => step.kind === 'say' && (step.parts ?? []).some((part) => part.liveTranscript !== undefined && part.liveTranscript !== part.text));
      const broken = checkCascadeCall(call, scenario, twoTranscribers ? { skip: ['confirmed-details'] } : {});
      if (broken.length > 0) failures.push(`seed ${seed} (${scenario.name}): ${broken.map(describeCascadeViolation).join(' | ')}`);
      paced += (call.journal?.entries ?? []).filter((entry) => entry.dir === 'out' && entry.source === 'cascade' && entry.name === 'chat pace').length;
    }
    expect(failures, failures.join('\n')).toEqual([]);
    if (process.env.CASCADE_LOGS) console.log(`${_name}: turns paced as chat: ${paced}`);
  }, 1_800_000);
});
