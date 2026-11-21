/**
 * Replays the journal of one call through the voice gateway: the same inputs
 * at the same times, with no phone, no model and no cost, and says whether
 * the gateway did again what it did on the call.
 *
 *   npm run call:replay -- <path-to-journal.jsonl>
 *   npm run call:replay -- latest        the journal written last in CALL_JOURNAL_DIR
 *
 * The replay itself is the test in call-replay.test.ts. This finds the file,
 * names it to the test (CALL_JOURNAL_FILE) and runs vitest on that one test,
 * with vitest's own output and exit code: 0 when the replay matched the
 * recording, 1 with the first difference when it did not.
 *
 * A path is looked for from apps/api, from where the command was typed, and
 * in CALL_JOURNAL_DIR, so a bare file name is enough.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

import { parse } from 'dotenv';

import { latestJournalFile } from '../../../realtime/journal/file-sink';

/** apps/api: where vitest's configuration is, and where a relative CALL_JOURNAL_DIR is taken from. */
const API_ROOT = resolve(__dirname, '../../../../..');
const REPLAY_TEST = 'src/integrations/telephony/twilio/testing/call-replay.test.ts';

function fail(message: string): never {
  console.error(`\n✗ ${message}\n`);
  process.exit(1);
}

/**
 * CALL_JOURNAL_DIR as an absolute path, or null when it is not set: from the
 * environment, or else from the `.env` that `database/load-env` would load.
 *
 * Only this one value is read from the file. The rest of `.env` is kept out
 * of this process, and so out of the test it starts: a replay must run as it
 * does under `npm test`, whatever the settings for live calls are, and with
 * no key it could spend.
 */
function journalDir(): string | null {
  let setting = process.env.CALL_JOURNAL_DIR?.trim();
  if (!setting) {
    const file = [resolve(process.cwd(), '.env'), resolve(API_ROOT, '../../.env')].find((path) => existsSync(path));
    if (file) setting = parse(readFileSync(file)).CALL_JOURNAL_DIR?.trim();
  }
  return setting ? resolve(API_ROOT, setting) : null;
}

const isFile = (path: string) => existsSync(path) && statSync(path).isFile();

/** Runs one test file under vitest with its output passed through, and returns vitest's exit code. */
function runVitest(testFile: string, env: Record<string, string>): number {
  // Node on vitest's own entry file: no shell and no `.cmd`, so it starts the
  // same way on Windows and on Linux, and a path with a space in it is safe.
  const result = spawnSync(process.execPath, [require.resolve('vitest/vitest.mjs'), 'run', testFile], {
    cwd: API_ROOT,
    stdio: 'inherit',
    env: { ...process.env, ...env },
  });
  if (result.error) fail(`vitest could not be started: ${result.error.message}`);
  return result.status ?? 1;
}

function main(): void {
  const arg = process.argv.slice(2).find((a) => !a.startsWith('--'));
  if (!arg) {
    console.error('\nUsage: npm run call:replay -- <path-to-journal.jsonl|latest>\n');
    process.exit(1);
  }

  const dir = journalDir();
  let file: string;
  if (arg === 'latest') {
    if (!dir) fail('CALL_JOURNAL_DIR is not set in .env, so there is no directory to take the latest journal from. Set it, or give the path of a journal.');
    const latest = latestJournalFile(dir);
    if (!latest) fail(`No journal (.jsonl) in ${dir}. One is written per call, and per eval run, while CALL_JOURNAL_DIR is set.`);
    file = latest;
  } else {
    // npm starts this in apps/api; INIT_CWD is where the command was typed.
    const places = [process.cwd(), process.env.INIT_CWD, dir].filter((place): place is string => Boolean(place));
    const looked = [...new Set(places.map((place) => resolve(place, arg)))];
    const found = looked.find(isFile);
    if (!found) fail(`No journal file ${arg}. Looked for:\n${looked.map((path) => `    ${path}`).join('\n')}`);
    file = found;
  }

  if (!isFile(resolve(API_ROOT, REPLAY_TEST))) fail(`The replay test is not there: ${resolve(API_ROOT, REPLAY_TEST)}`);

  console.log(`Replaying ${file}`);
  process.exit(runVitest(REPLAY_TEST, { CALL_JOURNAL_FILE: file }));
}

main();
