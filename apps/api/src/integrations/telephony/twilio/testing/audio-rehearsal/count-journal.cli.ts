/**
 * The audio rehearsal's counts on a call's own journal: what the call itself did, counted the way a rehearsal is.
 *
 *   npx tsx src/integrations/telephony/twilio/testing/audio-rehearsal/count-journal.cli.ts 6ab9104e [more] [--detail] [--no-grade]
 */

import '../../../../../database/load-env';

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { createTextModel } from '../../../../cascade/text-model.factory';
import { checkCaller, checksDetail, checksLine } from './caller-checks';
import { countCall, countsLine, readEntries } from './counts';
import { kindOfLine } from './turn-kinds';

const JOURNALS = process.env.CALL_JOURNAL_DIR ?? 'C:/Users/mones/call-journals';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const detail = args.includes('--detail');
  // The reliable model grades the checks that need judgement (about a fifth of a cent a call).
  const key = process.env.OPENROUTER_API_KEY;
  const grader = key && !args.includes('--no-grade') ? createTextModel({ provider: 'openrouter', openrouterApiKey: key, openaiModel: process.env.CASCADE_EXTRACT_MODEL || 'gpt-5.4-mini' }) : null;
  for (const id of args.filter((arg) => !arg.startsWith('--'))) {
    const file = id.endsWith('.jsonl') ? id : readdirSync(JOURNALS).filter((name) => name.startsWith(id) && name.endsWith('.jsonl')).map((name) => join(JOURNALS, name))[0];
    if (!file) {
      console.log(`${id}: no journal`);
      continue;
    }
    const entries = readEntries(readFileSync(file, 'utf8'));
    const counts = countCall(entries, { kindOf: kindOfLine });
    const checks = await checkCaller(entries, grader);
    console.log(`${id}: ${countsLine(counts)}`);
    console.log(`${id}: ${checksLine(checks)}`);
    for (const row of checksDetail(checks)) console.log(row);
    if (detail) console.log(JSON.stringify({ ...counts.detail, overReplies: counts.overReplies }, null, 1));
  }
}

void main();
