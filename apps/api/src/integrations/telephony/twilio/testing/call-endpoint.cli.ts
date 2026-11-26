/**
 * What the gateway's own end-of-turn detector would have said on recorded
 * calls, against what happened on them (`call-endpoint.ts`).
 *
 *   npm run call:endpoint -- <journal.jsonl | directory> [more of either] [--calls]
 *
 * `--calls`: every stretch of speech of every call as well, a line each.
 *
 * Free, and nothing leaves this machine: it reads the journals and prints.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

import { parseJournal } from '../../../realtime/journal/call-journal';
import { callEndpoints, describeCall, describeEndpoints } from './call-endpoint';

const args = process.argv.slice(2);
const places = args.filter((arg) => !arg.startsWith('--'));
if (places.length === 0) {
  console.error('\nUsage: npm run call:endpoint -- <journal.jsonl | directory> [more] [--calls]\n');
  process.exit(1);
}
const files = places.flatMap((place) => {
  const path = [resolve(process.cwd(), place), resolve(process.env.INIT_CWD ?? process.cwd(), place)].find((candidate) => existsSync(candidate));
  if (!path) {
    console.error(`\n✗ Nothing at ${place}\n`);
    process.exit(1);
  }
  return statSync(path).isDirectory() ? readdirSync(path).filter((name) => name.endsWith('.jsonl')).map((name) => join(path, name)) : [path];
});
const calls = files.map((file) => callEndpoints(basename(file).slice(0, 8), parseJournal(readFileSync(file, 'utf8')).entries));
console.log(`\n${describeEndpoints(calls)}\n`);
if (args.includes('--calls')) for (const call of calls) console.log(`${describeCall(call)}\n`);
