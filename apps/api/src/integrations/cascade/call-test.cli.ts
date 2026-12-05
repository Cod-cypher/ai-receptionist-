/**
 * Real calls as tests (C9, `call-to-test.ts`), by hand:
 *
 *   npm run cascade:call-test -- <call> [<call> ...]   flag calls: kept as tests whatever their outcome
 *   npm run cascade:call-test -- --all                 keep every journal in CALL_JOURNAL_DIR that ended without a lead
 *
 * The gateway keeps a call that ended without a lead by itself, when its journal is written, with the end-of-call pass
 * it journalled. A journal from before the pass has it run here (CASCADE_EXTRACT_MODEL, about a tenth of a cent a call).
 * A call kept already is left as it is.
 */

import '../../database/load-env';

import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { callTestsDir, journalledFinalDetails, keepCallTest } from './call-to-test';
import { endOfCallPass } from './end-of-call';
import { readJournalCall } from './journal-call';
import { createCascadeModels, readTextModelProvider } from './text-model.factory';

async function main(): Promise<void> {
  const env = process.env;
  const { extract } = createCascadeModels({ provider: readTextModelProvider(env.CASCADE_TEXT_MODEL), openaiApiKey: env.OPENAI_API_KEY, anthropicApiKey: env.ANTHROPIC_API_KEY, openrouterApiKey: env.OPENROUTER_API_KEY, replyModel: env.CASCADE_REPLY_MODEL, extractModel: env.CASCADE_EXTRACT_MODEL, openaiModel: env.CASCADE_OPENAI_MODEL, anthropicModel: env.CASCADE_ANTHROPIC_MODEL });
  const dir = process.env.CALL_JOURNAL_DIR;
  if (!dir) throw new Error('CALL_JOURNAL_DIR is not set in .env.');
  const argv = process.argv.slice(2);
  const all = argv.includes('--all');
  const wanted = argv.filter((arg) => !arg.startsWith('--'));
  if (!all && wanted.length === 0) {
    console.log('Give the calls to flag, or --all for every call that ended without a lead.');
    return;
  }
  const journals = readdirSync(dir).filter((name) => name.endsWith('.jsonl'));
  for (const call of wanted) if (!journals.some((name) => name.startsWith(call))) console.log(`${call}: no journal in ${dir}`);
  for (const name of journals) {
    const flagged = wanted.some((call) => name.startsWith(call));
    if (!flagged && !all) continue;
    const file = join(dir, name);
    const call = readJournalCall(file);
    if (call.outcome === 'lead_created' && !flagged) continue;
    if (existsSync(join(callTestsDir(), `${call.callId}.json`))) {
      console.log(`${name.slice(0, 8)}: kept already`);
      continue;
    }
    const final = journalledFinalDetails(file) ?? (await endOfCallPass(extract, call))?.details ?? null;
    const kept = keepCallTest(file, { flagged, final });
    console.log(`${name.slice(0, 8)}: ${kept ? `kept, ${kept}` : 'not kept (a lead was made, or the caller said nothing)'}`);
  }
  console.log(`tests from calls: ${callTestsDir()}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
