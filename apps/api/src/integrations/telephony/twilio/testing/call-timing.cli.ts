/**
 * Prints how long each step of the caller turns took in one or more call
 * journals (`call-timing.ts`): what a simulated call is held to.
 *
 *   npm run call:timing -- <journal.jsonl | directory> [more of either] [--bar 120] [--positions]
 *
 * `--positions`: for each journal as well, where each provider's audio positions lie in the gateway's own
 * timeline, whether they map to it by one constant origin, and each caller turn's end step by step
 * (`call-positions.ts`).
 *
 * Free, and nothing leaves this machine: it reads the journals and prints.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { parseJournal } from '../../../realtime/journal/call-journal';
import { checkPositions, describePositions } from './call-positions';
import { TIMING_VOICED_RMS, callTiming, describeTiming, mergeTimings } from './call-timing';

const args = process.argv.slice(2);
const bar = args.includes('--bar') ? Number(args[args.indexOf('--bar') + 1]) : TIMING_VOICED_RMS;
const positions = args.includes('--positions');
const places = args.filter((arg, i) => !arg.startsWith('--') && args[i - 1] !== '--bar');
if (places.length === 0) {
  console.error('\nUsage: npm run call:timing -- <journal.jsonl | directory> [more] [--bar 120]\n');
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
const timings = files.map((file) => callTiming(parseJournal(readFileSync(file, 'utf8')).entries, bar));
console.log(`\n${files.length} journal(s), a frame counted as sound from ${bar} RMS\n`);
console.log(describeTiming(mergeTimings(timings)));
if (positions) {
  for (const file of files) {
    const journal = parseJournal(readFileSync(file, 'utf8'));
    console.log(`
${describePositions(checkPositions(journal.entries, String(journal.header.callId ?? file), bar))}`);
  }
}
console.log('');
