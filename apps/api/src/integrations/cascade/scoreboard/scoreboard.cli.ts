/**
 * The understanding step's scoreboard (`score.ts`), on the labelled lines of the real calls (`lines.json`).
 *
 *   npx tsx src/integrations/cascade/scoreboard/scoreboard.cli.ts --rules     no model: the word rules alone, free
 *   npx tsx src/integrations/cascade/scoreboard/scoreboard.cli.ts --live      the read before and after, through
 *                                                                             OpenRouter (CASCADE_EXTRACT_MODEL)
 *   ... --replay <file>                                                       score again from a --live run's kept
 *                                                                             model outputs (--out): free, for a
 *                                                                             change to the code after the model
 *   ... --unsure                                                              list the labels marked unsure
 *   ... --unsure-csv <file>                                                   write them as a CSV to correct (D12)
 *   ... --show-check                                                          list the check set's wrong lines too
 *   ... --out <file>                                                          keep every line's readings
 *
 * --live makes the save's request for every line (the same before and after: the save did not change) and the
 * understanding's where the clerk's rules do not read the line: about 600 requests for the 324 lines, about 15 US
 * cents on gpt-5.4-mini. The spend is read from the key's usage before and after.
 */

import '../../../database/load-env';

import { readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:https';

import { TOOL } from '../../realtime/realtime-tools';
import { CASCADE_TOOLS, UNDERSTAND_SYSTEM, UNDERSTAND_TOOLS, understandMessage } from '../cascade-prompt';
import { createTextModel, DEFAULT_EXTRACT_MODEL } from '../text-model.factory';
import type { TextModel, TextModelRequest } from '../text-model';
import { parseUnderstanding, settleUnderstanding, topicOf, understandByRules, UNDERSTAND_TOOL, type Understanding } from '../understanding';
import { EXTRACT_SYSTEM_BEFORE, extractMessageBefore } from './extract-before';
import { callTestLines } from '../call-to-test';
import { alsoRight, answerRight, loadLines, percent, readingAfter, readingBefore, setOf, tally, unsureCsv, type Reading, type ScoreLine } from './score';

const GREETING = 'Thanks for calling Liberty Towing. How can I help?';
/** The tools the read had before the understanding step. */
const TOOLS_BEFORE = CASCADE_TOOLS.filter((tool) => tool.name === TOOL.UPDATE || tool.name === TOOL.CALLBACK || tool.name === TOOL.END);
/** What a save may hold that is a detail of the job; the rest (`inferredFields`, a reason) is not. */
const SLOT_KEYS = new Set(['serviceType', 'location', 'destination', 'vehicleMake', 'vehicleModel', 'vehicleType', 'vehicleYear', 'vehicleCondition', 'vehicleMovable', 'customerName', 'customerPhone']);

interface Read {
  saved: Record<string, unknown>;
  /** A yes or no to the number, saved as `callerIdConfirmed`. */
  number?: boolean;
  understood: Understanding | null;
  tokens: { input: number; cached: number; output: number };
}

async function read(model: TextModel, req: TextModelRequest): Promise<Read> {
  const out: Read = { saved: {}, understood: null, tokens: { input: 0, cached: 0, output: 0 } };
  for (let attempt = 0; ; attempt += 1) {
    try {
      for await (const event of model.stream(req)) {
        if (event.type === 'usage') {
          out.tokens.input += event.inputTokens;
          out.tokens.cached += event.cachedInputTokens;
          out.tokens.output += event.outputTokens;
        }
        if (event.type !== 'tool') continue;
        if (event.name === UNDERSTAND_TOOL) out.understood ??= parseUnderstanding(event.arguments);
        if (event.name === TOOL.UPDATE) {
          const args = JSON.parse(event.arguments || '{}') as Record<string, unknown>;
          for (const [key, value] of Object.entries(args)) if (SLOT_KEYS.has(key) && value !== null && value !== '') out.saved[key] = value;
          if (typeof args.callerIdConfirmed === 'boolean') out.number = args.callerIdConfirmed;
        }
      }
      return out;
    } catch (error) {
      if (attempt >= 2) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1_000 * (attempt + 1)));
    }
  }
}

/** A yes or no to the number, saved as `callerIdConfirmed` and nothing else, is the yes or no it is. */
function withNumber(reading: Reading, line: ScoreLine, number: boolean | undefined): Reading {
  if (number === undefined || Object.keys(reading.slots).length > 0 || reading.answer !== 'none') return reading;
  return line.action === 'CONFIRM_CALLBACK_NUMBER' || line.action === 'ASK_CALLBACK_NUMBER' ? { ...reading, answer: number ? 'yes' : 'no' } : reading;
}

async function pool<T, R>(items: readonly T[], size: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: size }, async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await work(items[i]!);
      }
    }),
  );
  return results;
}

async function keyUsage(apiKey: string): Promise<number | null> {
  return new Promise((done) => {
    const req = request({ hostname: 'openrouter.ai', path: '/api/v1/key', method: 'GET', headers: { Authorization: `Bearer ${apiKey}` } }, (res) => {
      let body = '';
      res.on('data', (chunk: Buffer) => (body += chunk.toString()));
      res.on('end', () => {
        try {
          const usage = (JSON.parse(body) as { data?: { usage?: number } }).data?.usage;
          done(typeof usage === 'number' ? usage : null);
        } catch {
          done(null);
        }
      });
    });
    req.on('error', () => done(null));
    req.setTimeout(8_000, () => req.destroy());
    req.end();
  });
}

function report(name: string, lines: readonly ScoreLine[], readings: Map<number, Reading>): void {
  // The tuning set and the check set apart (D11), and all of them.
  // And the lines kept from calls since (C9), labelled by the call itself: apart, and not in "all".
  const sets = [['tuning', lines.filter((line) => setOf(line) === 'tuning')], ['check', lines.filter((line) => setOf(line) === 'check')], ['calls', lines.filter((line) => setOf(line) === 'calls')], ['all', lines.filter((line) => setOf(line) !== 'calls')]] as const;
  for (const [set, some] of sets) {
    if (some.length === 0) continue;
    const t = tally(some, readings);
    const c = tally(some.filter((line) => !line.unsure), readings);
    console.log(`${name.padEnd(7)}${set.padEnd(7)} ${String(t.lines).padStart(3)} lines  answer ${percent(t.answer, t.lines).padStart(6)}  also ${percent(t.also, t.lines).padStart(6)}  both ${percent(t.both, t.lines).padStart(6)}   (certain labels only: both ${percent(c.both, c.lines)} of ${c.lines})`);
  }
}

function wrong(lines: readonly ScoreLine[], readings: Map<number, Reading>, limit: number): void {
  // The tuning set's only: the check set is not looked at for tuning (--show-check to see it anyway).
  const shown = process.argv.includes('--show-check') ? lines : lines.filter((line) => setOf(line) !== 'check');
  const misses = shown.filter((line) => {
    const r = readings.get(line.id);
    return r && !(answerRight(line, r) && alsoRight(line, r));
  });
  console.log(`\n${misses.length} lines wrong after${shown.length < lines.length ? ' (tuning set)' : ''}:`);
  for (const line of misses.slice(0, limit)) {
    const r = readings.get(line.id)!;
    const slots = Object.keys(r.slots).length ? ` ${JSON.stringify(r.slots)}` : '';
    console.log(`  #${line.id} [${line.action}] "${line.question ?? ''}" -> "${line.said}": got ${r.answer}${r.option ? ` (${r.option})` : ''}/${r.also}${slots} by ${r.by}; want ${line.expect.answer.join('|')}/${line.expect.also.join('|')}${line.expect.means ? ` ${JSON.stringify(line.expect.means)}` : ''}`);
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  // The labelled lines, and those kept from calls since that have a label (C9); every kept line goes in the CSV to correct.
  const kept = callTestLines();
  const lines = [...loadLines(), ...kept.filter((line) => line.expect.answer.length > 0)];
  const outAt = argv.indexOf('--out');
  const csvAt = argv.indexOf('--unsure-csv');
  if (csvAt >= 0) {
    const all = [...loadLines(), ...kept];
    writeFileSync(argv[csvAt + 1]!, unsureCsv(all));
    console.log(`${all.filter((one) => one.unsure).length} unsure labels written to ${argv[csvAt + 1]}`);
    return;
  }
  if (argv.includes('--unsure')) {
    for (const line of lines.filter((one) => one.unsure)) console.log(`#${line.id} ${line.call} "${line.question ?? ''}" -> "${line.said}": ${line.expect.answer.join('|')} / ${line.expect.also.join('|')}  (${line.unsure})`);
    return;
  }
  const before = new Map<number, Reading>();
  const after = new Map<number, Reading>();
  const replayAt = argv.indexOf('--replay');
  if (replayAt >= 0) {
    // The model's outputs of a --live run, read again with the code as it is now.
    type Kept = { id: number; raw?: { saved: Record<string, unknown>; number?: boolean; model: Understanding | null } };
    const kept = new Map((JSON.parse(readFileSync(argv[replayAt + 1]!, 'utf8')) as Kept[]).map((row) => [row.id, row.raw]));
    for (const line of lines) {
      const raw = kept.get(line.id);
      if (!raw) continue;
      before.set(line.id, withNumber(readingBefore(line, raw.saved), line, raw.number));
      const rules = understandByRules(line.action, line.question, line.said);
      // A line the rules read now, but the model read then: the rules', as the gateway would.
      const understood = rules ?? (raw.model ? settleUnderstanding(raw.model, line.question, line.said) : null);
      after.set(line.id, withNumber(readingAfter(line, understood, raw.saved), line, raw.number));
    }
    console.log(`${before.size} lines, the model's outputs kept from ${argv[replayAt + 1]}:`);
    report('before', lines, before);
    report('after', lines, after);
    wrong(lines, after, 80);
    return;
  }
  if (!argv.includes('--live')) {
    for (const line of lines) {
      before.set(line.id, readingBefore(line, {}));
      const rules = understandByRules(line.action, line.question, line.said);
      if (rules) after.set(line.id, readingAfter(line, rules, {}));
    }
    console.log(`${lines.length} lines, no model (the read's saves are missing, so this is not the score):`);
    report('before', lines, before);
    const fast = tally(lines, after);
    console.log(`after: the clerk's fast path reads ${fast.lines} lines, ${fast.both} of them right; the model reads the rest (--live)`);
    return;
  }
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) throw new Error('--live needs OPENROUTER_API_KEY in .env.');
  const modelName = process.env.CASCADE_EXTRACT_MODEL || DEFAULT_EXTRACT_MODEL;
  const model = createTextModel({ provider: 'openrouter', openrouterApiKey: apiKey, openaiModel: modelName });
  const spentBefore = await keyUsage(apiKey);
  const tokens = { input: 0, cached: 0, output: 0, requests: 0 };
  const count = (one: Read) => {
    tokens.input += one.tokens.input;
    tokens.cached += one.tokens.cached;
    tokens.output += one.tokens.output;
    tokens.requests += 1;
  };
  let done = 0;
  const raw = new Map<number, unknown>();
  await pool(lines, 6, async (line) => {
    const lastSaid = line.after || GREETING;
    // The save, as it was and is: its request is the same before and after the understanding step.
    const rules = understandByRules(line.action, line.question, line.said);
    const [old, now] = await Promise.all([
      read(model, { system: EXTRACT_SYSTEM_BEFORE, messages: [{ role: 'user', content: extractMessageBefore(line.action, lastSaid, line.said) }], tools: [...TOOLS_BEFORE], maxTokens: 160 }),
      rules ? Promise.resolve(null) : read(model, { system: UNDERSTAND_SYSTEM, messages: [{ role: 'user', content: understandMessage(line.question, topicOf(line.action), lastSaid, line.said) }], tools: [...UNDERSTAND_TOOLS], maxTokens: 80 }),
    ]);
    count(old);
    if (now) count(now);
    before.set(line.id, withNumber(readingBefore(line, old.saved), line, old.number));
    const understood = rules ?? (now?.understood ? settleUnderstanding(now.understood, line.question, line.said) : null);
    after.set(line.id, withNumber(readingAfter(line, understood, old.saved), line, old.number));
    raw.set(line.id, { saved: old.saved, ...(old.number !== undefined ? { number: old.number } : {}), model: now?.understood ?? null });
    done += 1;
    if (done % 50 === 0) console.error(`${done}/${lines.length}`);
  });
  const spentAfter = await keyUsage(apiKey);
  console.log(`${lines.length} lines, ${modelName} through OpenRouter, ${tokens.requests} requests:`);
  report('before', lines, before);
  report('after', lines, after);
  const rulesRead = [...after.values()].filter((r) => r.by === 'rules').length;
  console.log(`after: ${rulesRead} lines read by the clerk's rules, ${lines.length - rulesRead} by the model`);
  wrong(lines, after, 80);
  const usd = spentBefore !== null && spentAfter !== null ? spentAfter - spentBefore : null;
  console.log(`\ntokens: ${tokens.input} in (${tokens.cached} cached), ${tokens.output} out; spend: ${usd === null ? 'unknown' : `about $${usd.toFixed(3)} (the key's usage, can lag a minute)`}`);
  if (outAt >= 0) {
    const rows = lines.map((line) => ({ id: line.id, said: line.said, before: before.get(line.id), after: after.get(line.id), raw: raw.get(line.id) }));
    writeFileSync(argv[outAt + 1]!, JSON.stringify(rows, null, 1));
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
