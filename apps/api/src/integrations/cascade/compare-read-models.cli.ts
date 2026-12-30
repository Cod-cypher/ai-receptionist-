/**
 * Compares two models on the two reads of a caller's line, with the requests the live call makes: the details to save
 * and what the line means. Every labelled line of the real calls (`scoreboard/lines.json`) and, with --calls, the lines kept since.
 *
 *   npx tsx src/integrations/cascade/compare-read-models.cli.ts --out <file> [--limit 6]
 *
 * gpt-5.4-mini through OpenRouter, as on a call, and Claude Haiku 5.5 on Anthropic's own API (ANTHROPIC_API_KEY or
 * ANTHROPIC_KEY). Paid: about 25 US cents for all the lines. Nothing is switched, and no key is printed.
 */

import '../../database/load-env';

import { writeFileSync } from 'node:fs';

import { TOOL } from '../realtime/realtime-tools';
import { callTestLines } from './call-to-test';
import { extractRequestFor, saveMessage, understandMessage, understandRequestFor } from './cascade-prompt';
import { alsoRight, answerRight, loadLines, readingAfter, setOf, type Reading, type ScoreLine } from './scoreboard/score';
import type { TextModel, TextModelRequest } from './text-model';
import { createTextModel } from './text-model.factory';
import { parseUnderstanding, settleUnderstanding, topicOf, understandByRules, UNDERSTAND_TOOL, type Understanding } from './understanding';

const GREETING = 'Thanks for calling Liberty Towing. How can I help?';
const SLOTS = new Set(['serviceType', 'location', 'destination', 'vehicleMake', 'vehicleModel', 'vehicleType', 'vehicleYear', 'vehicleCondition', 'vehicleMovable', 'customerName', 'customerPhone']);
/** US dollars a million tokens: input, cached input, output. */
const PRICE: Record<string, [number, number, number]> = { mini: [0.75, 0.075, 4.5], haiku: [0.1, 0.01, 0.5] };

interface Read {
  saved: Record<string, unknown>;
  number?: boolean;
  model: Understanding | null;
  ms: number;
  bad: string | null;
}

interface Totals {
  input: number;
  cached: number;
  output: number;
  failed: number;
  retried: number;
}

async function read(model: TextModel, request: TextModelRequest, totals: Totals): Promise<Read> {
  for (let attempt = 0; ; attempt += 1) {
    const out: Read = { saved: {}, model: null, ms: 0, bad: null };
    const began = performance.now();
    try {
      for await (const event of model.stream(request)) {
        if (event.type === 'usage') {
          totals.input += event.inputTokens;
          totals.cached += event.cachedInputTokens;
          totals.output += event.outputTokens;
        }
        if (event.type !== 'tool') continue;
        if (event.name === UNDERSTAND_TOOL) {
          out.model ??= parseUnderstanding(event.arguments);
          if (!out.model) out.bad = event.arguments.slice(0, 200);
        }
        if (event.name === TOOL.UPDATE) {
          let args: Record<string, unknown> = {};
          try {
            args = JSON.parse(event.arguments || '{}') as Record<string, unknown>;
          } catch {
            out.bad = event.arguments.slice(0, 200);
          }
          for (const [key, value] of Object.entries(args)) if (SLOTS.has(key) && value !== null && value !== '') out.saved[key] = value;
          if (typeof args.callerIdConfirmed === 'boolean') out.number = args.callerIdConfirmed;
        }
      }
      out.ms = performance.now() - began;
      return out;
    } catch (error) {
      if (attempt >= 3) {
        totals.failed += 1;
        return { ...out, bad: error instanceof Error ? error.message.slice(0, 200) : 'failed' };
      }
      totals.retried += 1;
      await new Promise((resolve) => setTimeout(resolve, 2_000 * (attempt + 1)));
    }
  }
}

const at = (values: number[], share: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? Math.round(sorted[Math.min(sorted.length - 1, Math.floor(share * sorted.length))]!) : NaN;
};
const pct = (n: number, of: number) => (of ? `${((100 * n) / of).toFixed(1)}% (${n}/${of})` : '-');

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const value = (flag: string) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
  const every = [...loadLines(), ...(argv.includes('--calls') ? callTestLines().filter((line) => line.expect.answer.length > 0) : [])];
  const lines = value('--limit') ? every.slice(40, 40 + Number(value('--limit'))) : every;
  const models: Record<string, TextModel> = {
    mini: createTextModel({ provider: 'openrouter', openrouterApiKey: process.env.OPENROUTER_API_KEY, openaiModel: 'gpt-5.4-mini' }),
    haiku: createTextModel({ provider: 'anthropic', anthropicApiKey: process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_KEY, anthropicModel: 'claude-haiku-5-5' }),
  };
  const names = Object.keys(models).filter((name) => !value('--only') || value('--only') === name);
  const totals = Object.fromEntries(names.map((name) => [name, { input: 0, cached: 0, output: 0, failed: 0, retried: 0 } as Totals]));
  const kept: Array<{ line: ScoreLine; by: Record<string, { save: Read; mean: Read | null; reading: Reading; right: boolean }> }> = [];
  // One warm-up each, so that no line pays for the connection.
  for (const name of names) await read(models[name]!, understandRequestFor('What the caller said: "Hello."'), { input: 0, cached: 0, output: 0, failed: 0, retried: 0 });
  let next = 0;
  const worker = async () => {
    while (next < lines.length) {
      const i = next++;
      const line = lines[i]!;
      const lastSaid = line.after || GREETING;
      const rules = understandByRules(line.action, line.question, line.said);
      const by: (typeof kept)[number]['by'] = {};
      // One model at a time, first one then the other by turns, so neither always meets the quieter line.
      for (const name of [...names.slice(i % names.length), ...names.slice(0, i % names.length)]) {
        const model = models[name]!;
        const [save, mean] = await Promise.all([
          read(model, extractRequestFor(model, saveMessage(line.action, lastSaid, line.said)), totals[name]!),
          // What the rules read for certain is not asked of a model, on a call either.
          rules ? Promise.resolve(null) : read(model, understandRequestFor(understandMessage(line.question, topicOf(line.action), lastSaid, line.said)), totals[name]!),
        ]);
        const understood = rules ?? (mean?.model ? settleUnderstanding(mean.model, line.question, line.said) : null);
        let reading = readingAfter(line, understood, save.saved);
        if (save.number !== undefined && Object.keys(reading.slots).length === 0 && reading.answer === 'none' && /CALLBACK_NUMBER/.test(line.action)) reading = { ...reading, answer: save.number ? 'yes' : 'no' };
        by[name] = { save, mean, reading, right: answerRight(line, reading) && alsoRight(line, reading) };
      }
      kept.push({ line, by });
      if (kept.length % 50 === 0) console.error(`${kept.length}/${lines.length}`);
    }
  };
  await Promise.all([worker(), worker(), worker()]);

  const labelled = kept.filter((one) => setOf(one.line) !== 'calls');
  const noDetail = labelled.filter((one) => one.line.expect.answer.join() === 'none' && !one.line.unsure);
  const detail = labelled.filter((one) => one.line.expect.answer.join() === 'detail' && !one.line.unsure);
  for (const name of names) {
    const t = totals[name]!;
    const of = (some: typeof kept, test: (one: (typeof kept)[number]) => boolean) => pct(some.filter(test).length, some.length);
    const price = PRICE[name]!;
    const usd = ((t.input - t.cached) * price[0] + t.cached * price[1] + t.output * price[2]) / 1e6;
    const saves = kept.map((one) => one.by[name]!.save.ms).filter(Boolean);
    const means = kept.map((one) => one.by[name]!.mean?.ms ?? 0).filter(Boolean);
    console.log(`\n${name} (${models[name]!.name})`);
    console.log(`  whole reading right          ${of(labelled, (one) => one.by[name]!.right)}`);
    console.log(`    the answer                 ${of(labelled, (one) => answerRight(one.line, one.by[name]!.reading))}`);
    console.log(`    question, complaint, chat  ${of(labelled, (one) => alsoRight(one.line, one.by[name]!.reading))}`);
    console.log(`    certain labels only        ${of(labelled.filter((one) => !one.line.unsure), (one) => one.by[name]!.right)}`);
    console.log(`  saved from a line with no detail (bad)  ${of(noDetail, (one) => Object.keys(one.by[name]!.save.saved).length > 0)}`);
    console.log(`  saved nothing from a line with one (bad) ${of(detail, (one) => Object.keys(one.by[name]!.save.saved).length === 0)}`);
    console.log(`  details read: middle ${at(saves, 0.5)} ms, slow (9 in 10) ${at(saves, 0.9)} ms;  meaning: ${at(means, 0.5)} ms, ${at(means, 0.9)} ms`);
    console.log(`  both, as a turn waits: middle ${at(kept.map((one) => Math.max(one.by[name]!.save.ms, one.by[name]!.mean?.ms ?? 0)), 0.5)} ms, slow ${at(kept.map((one) => Math.max(one.by[name]!.save.ms, one.by[name]!.mean?.ms ?? 0)), 0.9)} ms`);
    console.log(`  no meaning returned ${kept.filter((one) => one.by[name]!.mean && !one.by[name]!.mean!.model).length}, unreadable ${kept.filter((one) => one.by[name]!.save.bad || one.by[name]!.mean?.bad).length}, failed ${t.failed}, retried ${t.retried}`);
    console.log(`  tokens ${t.input} in (${t.cached} cached), ${t.output} out: $${usd.toFixed(3)} for ${saves.length + means.length} requests`);
  }
  const out = value('--out');
  if (out) writeFileSync(out, JSON.stringify(kept.sort((a, b) => a.line.id - b.line.id), null, 1));
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
