/**
 * Runs the schedule fuzzer for longer than `npm test` does, or runs one seed
 * of it again.
 *
 *   npm run call:fuzz -- --seeds 2000    2,000 simulated calls, each with its own timing
 *   npm run call:fuzz -- --seed 12345    the one call a failure named
 *   npm run call:fuzz                    as in `npm test`
 *
 * The fuzzer itself is the test in call-fuzz.test.ts: a scripted caller and a
 * scripted model on the real gateway, every delay drawn from a seed, and the
 * rules that must hold on any call checked over what the gateway did. No
 * phone, no model, no cost. This passes the numbers to the test
 * (CALL_FUZZ_SEEDS, CALL_FUZZ_SEED) and runs vitest on that one test, with
 * vitest's own output and exit code.
 *
 * `.env` is not loaded: a seed must run here as it does under `npm test`,
 * whatever the settings for live calls are.
 */

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

/** apps/api: where vitest's configuration is. */
const API_ROOT = resolve(__dirname, '../../../../..');
const FUZZ_TEST = 'src/integrations/telephony/twilio/testing/call-fuzz.test.ts';

const USAGE = 'Usage: npm run call:fuzz -- [--seeds <how many>] | [--seed <which one>]';

function fail(message: string): never {
  console.error(`\n✗ ${message}\n`);
  process.exit(1);
}

/** The whole number after `flag`, or null when the flag is not given. */
function numberAfter(argv: string[], flag: string, least: number): number | null {
  const i = argv.indexOf(flag);
  if (i < 0) return null;
  const text = argv[i + 1] ?? '';
  const value = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(value) || value < least) {
    fail(`${flag} takes a whole number${least > 0 ? ` of ${least} or more` : ''}, not "${text}".\n  ${USAGE}`);
  }
  return value;
}

/** Runs one test file under vitest with its output passed through, and returns vitest's exit code. */
function runVitest(testFile: string, env: NodeJS.ProcessEnv): number {
  // Node on vitest's own entry file: no shell and no `.cmd`, so it starts the
  // same way on Windows and on Linux, and a path with a space in it is safe.
  const result = spawnSync(process.execPath, [require.resolve('vitest/vitest.mjs'), 'run', testFile], {
    cwd: API_ROOT,
    stdio: 'inherit',
    env,
  });
  if (result.error) fail(`vitest could not be started: ${result.error.message}`);
  return result.status ?? 1;
}

function main(): void {
  const argv = process.argv.slice(2);
  const unknown = argv.filter((arg, i) => arg !== '--seeds' && arg !== '--seed' && !['--seeds', '--seed'].includes(argv[i - 1] ?? ''));
  if (unknown.length > 0) fail(`Not understood: ${unknown.join(' ')}\n  ${USAGE}`);
  const seeds = numberAfter(argv, '--seeds', 1);
  const seed = numberAfter(argv, '--seed', 0);
  if (seeds !== null && seed !== null) fail(`--seeds runs many seeds and --seed runs one: give one of them.\n  ${USAGE}`);

  if (!existsSync(resolve(API_ROOT, FUZZ_TEST))) {
    fail(`The fuzzer is not built yet: there is no ${resolve(API_ROOT, FUZZ_TEST)}`);
  }

  const env = { ...process.env };
  if (seeds !== null) {
    env.CALL_FUZZ_SEEDS = String(seeds);
    // A single seed left in the shell would otherwise be run in place of the many asked for.
    delete env.CALL_FUZZ_SEED;
  }
  if (seed !== null) env.CALL_FUZZ_SEED = String(seed);

  console.log(seed !== null ? `Fuzzing seed ${seed}` : seeds !== null ? `Fuzzing ${seeds} seeds` : 'Fuzzing as many seeds as the test runs by default');
  process.exit(runVitest(FUZZ_TEST, env));
}

main();
