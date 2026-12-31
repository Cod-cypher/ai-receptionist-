/**
 * What each level of CASCADE_SOUND_ISOLATION would have done on a recorded
 * call (`call-isolation.ts`). Free, offline.
 *
 *   npm run call:isolation -- [latest | call id or its first letters | journal.jsonl] [--level soft]
 *
 * No call given: the latest in CALL_JOURNAL_DIR.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

import '../../../../database/load-env';
import { SOUND_ISOLATION_LEVELS, type SoundIsolation } from '../../../cascade/sound-isolation';
import { parseJournal } from '../../../realtime/journal/call-journal';
import { callAsItWent, describeIsolation, replayLevels } from './call-isolation';

function journalOf(which: string): string {
  if (existsSync(which) && statSync(which).isFile()) return resolve(which);
  const dir = process.env.CALL_JOURNAL_DIR ?? 'C:/Users/mones/call-journals';
  const journals = readdirSync(dir)
    .filter((name) => name.endsWith('.jsonl'))
    .map((name) => ({ name, at: statSync(join(dir, name)).mtimeMs }))
    .sort((a, b) => b.at - a.at);
  const found = which === 'latest' ? journals[0] : journals.find((journal) => journal.name.startsWith(which));
  if (!found) throw new Error(`No journal for "${which}" in ${dir}.`);
  return join(dir, found.name);
}

const args = process.argv.slice(2);
const levelAt = args.indexOf('--level');
const only = levelAt >= 0 ? (args[levelAt + 1] as SoundIsolation) : null;
if (only && !SOUND_ISOLATION_LEVELS.includes(only)) throw new Error(`--level is one of ${SOUND_ISOLATION_LEVELS.join(', ')}.`);
const which = args.find((arg, i) => !arg.startsWith('--') && (levelAt < 0 || i !== levelAt + 1)) ?? 'latest';

const path = journalOf(which);
const journal = parseJournal(readFileSync(path, 'utf8'));
console.log(`Call ${journal.header.callId}\n${path}\n`);
// Off is always replayed: it is the check that the replay gives the call as it went.
const levels: SoundIsolation[] = only ? [only] : [...SOUND_ISOLATION_LEVELS];
console.log(describeIsolation(replayLevels(journal.entries, levels), callAsItWent(journal.entries)));
