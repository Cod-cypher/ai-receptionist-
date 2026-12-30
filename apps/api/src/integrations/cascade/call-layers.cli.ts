/**
 * Which layer made a call slow, or broke: every caller turn's wait split between turn end, transcriber, reading, reply
 * model, voice and our own code, with the one to blame named.
 *
 *   npm run call:layers -- latest
 *   npm run call:layers -- 3008c30e [--moments]     --moments: the clock time of every stage
 *
 * Free and offline: it reads the call's journal (CALL_JOURNAL_DIR), and works on calls taken before it existed.
 */

import '../../database/load-env';

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { parseJournal } from '../realtime/journal/call-journal';
import { latestJournalFile } from '../realtime/journal/file-sink';
import { mannersFaults, type SpokenTurn } from './manners';
import { layersReport, turnLayers } from './stages';

function main(): void {
  const args = process.argv.slice(2);
  const which = args.find((arg) => !arg.startsWith('--')) ?? 'latest';
  const set = process.env.CALL_JOURNAL_DIR?.trim();
  // A relative directory is taken from apps/api, as the API takes it.
  const dir = set ? resolve(__dirname, '../../..', set) : null;
  const named = dir && existsSync(dir) ? readdirSync(dir).filter((name) => name.startsWith(which) && name.endsWith('.jsonl')).sort().at(-1) : undefined;
  const file = which === 'latest' ? dir && latestJournalFile(dir) : existsSync(which) ? which : dir && named ? join(dir, named) : null;
  if (!file) {
    console.error(`\n✗ No journal for "${which}"${dir ? ` in ${dir}` : ': CALL_JOURNAL_DIR is not set in .env'}.\n`);
    process.exit(1);
  }
  const { header, entries } = parseJournal(readFileSync(file, 'utf8'));
  const turns = turnLayers(entries);
  console.log(`\nCall ${header.callId ?? file}, ${new Date(header.startedAt).toLocaleString()}\n`);
  if (turns.length === 0) console.log(header.settings.pipeline === 'cascade' ? 'The caller never finished a turn.' : 'This call ran on the older pipeline: use npm run call:trace for it.');
  else console.log(layersReport(turns, { moments: args.includes('--moments'), clock: (at) => `${new Date(at).toLocaleTimeString('en-GB')}.${String(at % 1000).padStart(3, '0')}` }));
  if (header.settings.pipeline !== 'cascade') return;
  const faults = mannersFaults(spokenTurns(entries));
  console.log(faults.length === 0 ? '\nGeneral rules: every line keeps them.\n' : `\nGeneral rules broken (${faults.length}):\n${faults.map((one) => `  - ${one}`).join('\n')}\n`);
}

/** The caller's lines, each with everything sent to be said after it. */
function spokenTurns(entries: ReturnType<typeof parseJournal>['entries']): SpokenTurn[] {
  const turns: SpokenTurn[] = [{ caller: '', said: '' }];
  for (const entry of entries as unknown as Array<{ source?: string; src?: string; name: string; data: Record<string, unknown> }>) {
    const source = entry.source ?? entry.src;
    if (source === 'cascade' && entry.name === 'words' && entry.data.words) turns.push({ caller: String(entry.data.words), said: '' });
    else if ((source === 'voice' && entry.name === 'speak') || (source === 'cascade' && entry.name === 'recorded line')) {
      const turn = turns.at(-1)!;
      turn.said = `${turn.said} ${String(entry.data.text)}`.trim();
    }
  }
  return turns;
}

main();
