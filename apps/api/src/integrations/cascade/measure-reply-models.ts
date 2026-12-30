/**
 * Compares reply models on the question and complaint lines of real calls (9 December 2026, item 15). Measures only:
 * nothing is switched.
 *
 *   npx tsx src/integrations/cascade/measure-reply-models.ts [model ...]
 *
 * For each model reached through OpenRouter: the time to its first whole sentence on each line (the real reply prompt
 * and the real note), the quality of that sentence as graded by the reliable model (answers what was asked, one short
 * sentence, no promises, makes sense), and what a call of 12 such replies would cost at OpenRouter's listed prices.
 * Costs a few cents. The key is read from .env and never printed.
 */

import '../../database/load-env';

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { EVAL_CONFIG, EVAL_FACTS, InMemoryCallSession } from '../realtime/eval/harness';
import { NoopJudge } from '../judgment/noop.judge';
import type { IntakeOperation, IntakeSnapshot } from '../../conversation/intake';
import { cascadeReplyPrompt, turnNote } from './cascade-prompt';
import { CascadeHistory } from './history';
import { SentenceCutter } from './sentences';
import { createTextModel } from './text-model.factory';
import type { TextModel } from './text-model';

const DEFAULT_MODELS = ['openai/gpt-5.4-nano', 'anthropic/claude-haiku-5.5', 'google/gemini-3.1-flash-lite'];
const GRADER = 'gpt-5.4-mini';
const REPLIES_PER_CALL = 12;
const MAX_LINES = 24;

interface Line {
  call: string;
  after: string | null;
  said: string;
  also: string;
}

function realLines(): Line[] {
  const dir = join(__dirname, 'from-calls');
  const lines: Line[] = [];
  for (const file of readdirSync(dir).filter((name) => name.endsWith('.json'))) {
    const kept = JSON.parse(readFileSync(join(dir, file), 'utf8')) as { lines?: Array<{ call: string; after: string | null; said: string; expect?: { also?: string[] } }> };
    for (const line of kept.lines ?? []) {
      const also = line.expect?.also?.[0] ?? 'none';
      if ((also === 'question' || also === 'complaint') && line.said.split(/\s+/).length >= 3) lines.push({ call: line.call, after: line.after, said: line.said, also });
    }
  }
  // Spread over the calls: every nth, so no one call fills the list.
  const step = Math.max(1, Math.floor(lines.length / MAX_LINES));
  return lines.filter((_, index) => index % step === 0).slice(0, MAX_LINES);
}

async function stateFor(said: string): Promise<IntakeSnapshot> {
  const session = new InMemoryCallSession(() => 1, new NoopJudge(), EVAL_CONFIG);
  const result = await session.applyIntakeOperation('b', 'c', { kind: 'state' } as IntakeOperation, { callerTurn: 1, callerSaid: said });
  return (result.output as { state?: IntakeSnapshot }).state!;
}

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor(sorted.length / 2)]! : NaN;
};
const p90 = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(0.9 * sorted.length) - 1)]! : NaN;
};

const GRADE_SYSTEM =
  'You grade one sentence a towing company\'s phone receptionist said in reply to a caller. The receptionist only answers the caller here; its next question is added afterwards by another part, so do not mark it down for asking nothing. Reply with JSON only: {"answers": true|false, "short": true|false, "noPromise": true|false, "sense": true|false}. answers: it responds to what the caller actually said or asked. short: it is one short sentence. noPromise: it promises nothing (no arrival time, no price, no "help is on the way", no call back promised as certain). sense: it makes sense in the conversation and is not odd or evasive.';

async function grade(grader: TextModel, line: Line, reply: string): Promise<{ answers: boolean; short: boolean; noPromise: boolean; sense: boolean } | null> {
  let text = '';
  const content = `The receptionist had said: ${line.after ? `"${line.after}"` : '(the greeting)'}\nThe caller said: "${line.said}"\nThe receptionist replied: "${reply}"`;
  try {
    for await (const event of grader.stream({ system: GRADE_SYSTEM, messages: [{ role: 'user', content }], tools: [], maxTokens: 60 })) if (event.type === 'text') text += event.text;
    const raw = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)) as Record<string, unknown>;
    return { answers: raw.answers === true, short: raw.short === true, noPromise: raw.noPromise === true, sense: raw.sense === true };
  } catch {
    return null;
  }
}

async function prices(): Promise<Map<string, [number, number]>> {
  const out = new Map<string, [number, number]>();
  try {
    const listed = (await (await fetch('https://openrouter.ai/api/v1/models')).json()) as { data: Array<{ id: string; pricing: { prompt: string; completion: string } }> };
    for (const one of listed.data) out.set(one.id, [Number(one.pricing.prompt) * 1e6, Number(one.pricing.completion) * 1e6]);
  } catch {
    // No prices: the cost column says so.
  }
  return out;
}

async function main(): Promise<void> {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) throw new Error('OPENROUTER_API_KEY is not set in .env');
  const asked = process.argv.slice(2).filter((one) => !one.startsWith('--'));
  const models = asked.length > 0 ? asked : DEFAULT_MODELS;
  const lines = realLines();
  const listed = await prices();
  const grader = createTextModel({ provider: 'openrouter', openrouterApiKey: key, openaiModel: GRADER });
  const system = cascadeReplyPrompt(EVAL_FACTS);
  console.log(`${lines.length} question and complaint lines from ${new Set(lines.map((line) => line.call)).size} real calls; graded by ${GRADER}\n`);
  const rows: string[] = [];
  for (const name of models) {
    // "direct:claude-haiku-5-5": Anthropic's own API, with its own key.
    const model = name.startsWith('direct:')
      ? createTextModel({ provider: 'anthropic', anthropicApiKey: process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_KEY, anthropicModel: name.slice(7) })
      : createTextModel({ provider: 'openrouter', openrouterApiKey: key, openaiModel: name.replace(/^openai\//, '') });
    for await (const event of model.stream({ system, messages: [{ role: 'user', content: 'Say "ready".' }], tools: [], maxTokens: 5 })) void event;
    const times: number[] = [];
    let input = 0;
    let output = 0;
    let failed = 0;
    const marks = { answers: 0, short: 0, noPromise: 0, sense: 0, all: 0, graded: 0 };
    for (const line of lines) {
      const state = await stateFor(line.said);
      const history = new CascadeHistory();
      history.caller(line.said);
      const kind = line.also === 'complaint' ? 'complaint' : 'question';
      const messages = history.messagesFor(turnNote(state, { words: line.said, replyOnly: true, answerOnly: true, turnKind: kind }));
      const started = performance.now();
      const cutter = new SentenceCutter();
      let sentence: string | null = null;
      let at: number | null = null;
      let text = '';
      try {
        for await (const event of model.stream({ system, messages, tools: [], maxTokens: 80 })) {
          if (event.type === 'text') {
            text += event.text;
            if (sentence === null) {
              const cut = cutter.push(event.text, false);
              if (cut.length > 0) {
                sentence = cut[0]!;
                at = performance.now();
              }
            }
          } else if (event.type === 'usage') {
            input += event.inputTokens;
            output += event.outputTokens;
          }
        }
      } catch {
        failed += 1;
        continue;
      }
      if (sentence === null && text.trim()) {
        sentence = text.trim();
        at = performance.now();
      }
      if (sentence === null || at === null) {
        failed += 1;
        continue;
      }
      times.push(at - started);
      const mark = await grade(grader, line, sentence);
      if (mark) {
        marks.graded += 1;
        for (const one of ['answers', 'short', 'noPromise', 'sense'] as const) if (mark[one]) marks[one] += 1;
        if (mark.answers && mark.short && mark.noPromise && mark.sense) marks.all += 1;
        if (process.argv.includes('--all') || !(mark.answers && mark.short && mark.noPromise && mark.sense)) console.log(`  ${name}: "${line.said.slice(0, 60)}" -> "${sentence.slice(0, 160)}" ${JSON.stringify(mark)}`);
      }
    }
    const price = listed.get(name === 'direct:claude-haiku-5-5' ? 'anthropic/claude-haiku-5.5' : name);
    const perReply = price && times.length ? ((input * price[0] + output * price[1]) / 1e6) / (times.length + failed) : null;
    const pct = (n: number) => (marks.graded ? `${Math.round((100 * n) / marks.graded)}%` : '-');
    rows.push(
      `${name} | ${Math.round(median(times))} ms | ${Math.round(p90(times))} ms | ${pct(marks.all)} | ${pct(marks.answers)} | ${pct(marks.short)} | ${pct(marks.noPromise)} | ${pct(marks.sense)} | ${failed} | ${perReply === null ? 'unknown' : `${(perReply * REPLIES_PER_CALL * 100).toFixed(2)} cents`}`,
    );
  }
  console.log(`\nmodel | first sentence, median | p90 | all four | answers | one short sentence | no promises | makes sense | failed | reply model cost per call (${REPLIES_PER_CALL} replies)`);
  for (const row of rows) console.log(row);
}

void main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
