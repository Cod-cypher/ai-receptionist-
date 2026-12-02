/**
 * Where the live transcriber's stall rule would have fired on recorded calls
 * (`call-stall.ts`). Free: journals only, nothing sent anywhere.
 *
 *   npm run call:stall -- [journal.jsonl | directory]
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

import '../../../../database/load-env';
import { parseJournal } from '../../../realtime/journal/call-journal';
import { STALL_BACKLOG_BYTES, STALL_BEHIND_MS, openingsOf, placings, stallsFired } from './call-stall';

const where = process.argv.slice(2).filter((arg) => !arg.startsWith('--'));
const places = where.length > 0 ? where : process.env.CALL_JOURNAL_DIR ? [process.env.CALL_JOURNAL_DIR] : [];
if (places.length === 0) throw new Error('No journals: give a file or directory, or set CALL_JOURNAL_DIR.');
const files = places.flatMap((place) => {
  const path = [resolve(process.cwd(), place), resolve(process.env.INIT_CWD ?? process.cwd(), place)].find((candidate) => existsSync(candidate));
  if (!path) throw new Error(`Nothing at ${place}`);
  return statSync(path).isDirectory() ? readdirSync(path).filter((name) => name.endsWith('.jsonl')).map((name) => join(path, name)) : [path];
});

console.log(`\nA stall: Deepgram more than ${STALL_BEHIND_MS} ms behind the audio sent to it, or more than ${STALL_BACKLOG_BYTES} bytes waiting. Judged at each place a journal gives Deepgram.\n`);
let withDeepgram = 0;
for (const file of files.sort()) {
  const entries = parseJournal(readFileSync(file, 'utf8')).entries;
  const placed = placings(entries);
  if (placed.length === 0) continue;
  withDeepgram += 1;
  const fired = stallsFired(placed, openingsOf(entries));
  const worst = Math.max(...placed.map((placing) => placing.behindMs));
  console.log(
    `  ${basename(file).slice(0, 8)}  ${String(placed.length).padStart(4)} places  worst ${(worst / 1000).toFixed(2).padStart(6)} s behind  fires ${fired.length}${fired.length > 0 ? `: ${fired.map((placing) => `at ${(placing.atMs / 1000).toFixed(1)} s (${placing.what}, ${(placing.behindMs / 1000).toFixed(1)} s behind)`).join('; ')}` : ''}`,
  );
}
console.log(`\n${withDeepgram} journals with Deepgram entries.\n`);
