/**
 * The audio rehearsal's counts on a call's own journal: what the call itself did, counted the way a rehearsal is.
 *
 *   npx tsx src/integrations/telephony/twilio/testing/audio-rehearsal/count-journal.cli.ts 6ab9104e [more] [--detail]
 */

import '../../../../../database/load-env';

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { countCall, countsLine, readEntries } from './counts';
import { kindOfLine } from './turn-kinds';

const JOURNALS = process.env.CALL_JOURNAL_DIR ?? 'C:/Users/mones/call-journals';

function main(): void {
  const args = process.argv.slice(2);
  const detail = args.includes('--detail');
  for (const id of args.filter((arg) => !arg.startsWith('--'))) {
    const file = id.endsWith('.jsonl') ? id : readdirSync(JOURNALS).filter((name) => name.startsWith(id) && name.endsWith('.jsonl')).map((name) => join(JOURNALS, name))[0];
    if (!file) {
      console.log(`${id}: no journal`);
      continue;
    }
    const counts = countCall(readEntries(readFileSync(file, 'utf8')), { kindOf: kindOfLine });
    console.log(`${id}: ${countsLine(counts)}`);
    if (detail) console.log(JSON.stringify({ ...counts.detail, overReplies: counts.overReplies }, null, 1));
  }
}

main();
