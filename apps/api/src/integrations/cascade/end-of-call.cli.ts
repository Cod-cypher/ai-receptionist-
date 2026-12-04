/**
 * The end-of-call pass (C8, `end-of-call.ts`) run over past calls: each journal in CALL_JOURNAL_DIR read back
 * (`journal-call.ts`), its whole transcript given to the reliable model (CASCADE_EXTRACT_MODEL through the configured
 * provider), and where the final details differ from what was saved turn by turn.
 *
 *   npm run cascade:end-of-call -- [call ...] [--out <file>]   a cent or so a call
 */

import '../../database/load-env';

import { readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { endOfCallPass, type EndOfCallCheck } from './end-of-call';
import { readJournalCall } from './journal-call';
import { createCascadeModels, readTextModelProvider } from './text-model.factory';

async function keyUsage(key: string | undefined): Promise<number | null> {
  if (!key) return null;
  try {
    const res = await fetch('https://openrouter.ai/api/v1/key', { headers: { Authorization: `Bearer ${key}` } });
    const usage = ((await res.json()) as { data?: { usage?: number } }).data?.usage;
    return typeof usage === 'number' ? usage : null;
  } catch {
    return null;
  }
}

async function main(): Promise<void> {
  const env = process.env;
  const dir = env.CALL_JOURNAL_DIR;
  if (!dir) throw new Error('CALL_JOURNAL_DIR is not set in .env.');
  const argv = process.argv.slice(2);
  const outAt = argv.indexOf('--out');
  const wanted = argv.filter((arg, i) => !arg.startsWith('--') && i !== outAt + 1);
  const files = readdirSync(dir)
    .filter((name) => name.endsWith('.jsonl') && (wanted.length === 0 || wanted.some((call) => name.startsWith(call))))
    .map((name) => join(dir, name));
  const { extract } = createCascadeModels({ provider: readTextModelProvider(env.CASCADE_TEXT_MODEL), openaiApiKey: env.OPENAI_API_KEY, anthropicApiKey: env.ANTHROPIC_API_KEY, openrouterApiKey: env.OPENROUTER_API_KEY, replyModel: env.CASCADE_REPLY_MODEL, extractModel: env.CASCADE_EXTRACT_MODEL, openaiModel: env.CASCADE_OPENAI_MODEL, anthropicModel: env.CASCADE_ANTHROPIC_MODEL });
  console.log(`model ${extract.name}, ${files.length} journals`);
  const before = await keyUsage(env.OPENROUTER_API_KEY);
  const kept: Record<string, { outcome: string | null; saved: Record<string, unknown>; check: EndOfCallCheck | null }> = {};
  let differing = 0;
  for (const file of files) {
    const call = readJournalCall(file);
    if (!call.lines.some((line) => line.who === 'caller')) continue;
    let check: EndOfCallCheck | null = null;
    try {
      check = await endOfCallPass(extract, call);
    } catch (error) {
      console.log(`\n${call.callId}: failed: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    kept[call.callId] = { outcome: call.outcome, saved: call.saved, check };
    const differences = check?.differences ?? [];
    if (differences.length > 0) differing += 1;
    console.log(`\n${call.callId} (${call.outcome ?? 'no outcome'}): ${check ? `${differences.length} difference(s)` : 'no details given'}${check?.unquoted.length ? `, ${check.unquoted.length} set aside unquoted` : ''}`);
    for (const one of differences) console.log(`  ${one.field.padEnd(16)} saved ${one.saved === null ? '-' : `"${one.saved}"`}   whole call ${one.final === null ? '-' : `"${one.final}"`}${one.words ? `   from "${one.words}"` : ''}${one.sure ? '' : '  (unsure)'}`);
    for (const one of check?.unquoted ?? []) console.log(`  (set aside) ${one.field}: "${one.value}", words not in the transcript: "${one.words}"`);
  }
  const after = await keyUsage(env.OPENROUTER_API_KEY);
  console.log(`\n${Object.keys(kept).length} calls read, ${differing} with a difference; spend ${before !== null && after !== null ? `about $${(after - before).toFixed(4)}` : 'unknown'}`);
  if (outAt >= 0) writeFileSync(argv[outAt + 1]!, JSON.stringify(kept, null, 1));
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
