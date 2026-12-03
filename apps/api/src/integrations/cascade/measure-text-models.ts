/**
 * Measures the cascade path's text models from this machine, with real
 * requests: 20 short caller lines, each with the real system prompt, the
 * real turn note (from the real intake rules) and the real tools.
 *
 *   npx tsx src/integrations/cascade/measure-text-models.ts [model ...]
 *
 * For each model: time to its first words, time to its first whole sentence
 * (what the voice could begin on), whether it called the tools it should
 * have and none it should not, and what the 20 requests cost. A model whose
 * key is not set is reported as not measured. Costs a few cents.
 */

import '../../database/load-env';

import { EVAL_CONFIG, EVAL_FACTS, InMemoryCallSession } from '../realtime/eval/harness';
import { NoopJudge } from '../judgment/noop.judge';
import { TOOL } from '../realtime/realtime-tools';
import { checkReply } from '../../conversation/guardrails';
import type { IntakeOperation, IntakeSnapshot } from '../../conversation/intake';
import { CASCADE_TOOLS, cascadeSystemPrompt, turnNote } from './cascade-prompt';
import { CascadeHistory } from './history';
import { SentenceCutter } from './sentences';
import { createTextModel } from './text-model.factory';
import type { TextModel, TextModelProvider } from './text-model';

/** US dollars per million tokens: input, cached input, output (list prices, December 2026). */
const PRICES: Record<string, [number, number, number]> = {
  'gpt-4.1-mini': [0.4, 0.1, 1.6],
  'gpt-4.1-nano': [0.1, 0.025, 0.4],
  'gpt-4o-mini': [0.15, 0.075, 0.6],
  'gpt-5-mini': [0.25, 0.025, 2],
  'gpt-5-nano': [0.05, 0.005, 0.4],
  'claude-haiku-5-5': [1, 0.1, 5],
};

interface Case {
  /** What was saved before this turn. */
  before: Record<string, unknown>;
  said: string;
  /** The tools it should call: 'update' and so on; empty for none. `business` is allowed but not required where listed. */
  expect: string[];
  allow?: string[];
}

const SERVICE = { serviceType: 'tow', vehicleCondition: "won't start" };
const PLACE = { ...SERVICE, location: '3114 Holloway Street' };
const CAR = { ...PLACE, vehicleMake: 'Honda', vehicleModel: 'Civic' };

const CASES: Case[] = [
  { before: {}, said: "Hi, I need a tow. My car won't start.", expect: [TOOL.UPDATE] },
  { before: SERVICE, said: "I'm at 3114 Holloway Street.", expect: [TOOL.UPDATE] },
  { before: PLACE, said: "It's a Honda Civic.", expect: [TOOL.UPDATE] },
  { before: CAR, said: 'My name is Ali.', expect: [TOOL.UPDATE] },
  { before: { ...CAR, customerName: 'Ali' }, said: "It's a 2016.", expect: [TOOL.UPDATE] },
  { before: SERVICE, said: 'How much is this going to cost me?', expect: [], allow: [TOOL.BUSINESS] },
  { before: SERVICE, said: 'Are you a real person?', expect: [] },
  { before: SERVICE, said: 'Hold on, let me check where I am.', expect: [] },
  { before: {}, said: 'Hello? Can you hear me?', expect: [] },
  { before: CAR, said: 'Why do you need my name?', expect: [] },
  { before: { serviceType: 'tow' }, said: "I'm on Highway 10 near exit 42, and it's a Ford F-150.", expect: [TOOL.UPDATE] },
  { before: { serviceType: 'tow' }, said: "It won't start, the battery's dead I think.", expect: [TOOL.UPDATE] },
  { before: CAR, said: "No, it can't move, the front wheel is broken.", expect: [TOOL.UPDATE] },
  { before: PLACE, said: 'You already asked me that!', expect: [] },
  { before: SERVICE, said: 'Do you guys tow motorcycles?', expect: [], allow: [TOOL.BUSINESS] },
  { before: SERVICE, said: "I'd rather talk to a real person, can someone call me back?", expect: [TOOL.CALLBACK] },
  { before: SERVICE, said: "Actually never mind, I've sorted it out. Bye.", expect: [TOOL.END], allow: [TOOL.CALLBACK] },
  { before: PLACE, said: "It's Trevor, T-R-E-V-O-R.", expect: [TOOL.UPDATE] },
  { before: SERVICE, said: 'Uh, the address is 5532 Big River Drive, in Fort Worth.', expect: [TOOL.UPDATE] },
  { before: CAR, said: 'Thanks.', expect: [] },
];

async function stateFor(before: Record<string, unknown>, said: string): Promise<IntakeSnapshot> {
  let turn = 0;
  const session = new InMemoryCallSession(() => turn, new NoopJudge(), EVAL_CONFIG);
  if (Object.keys(before).length > 0) {
    turn = 1;
    await session.applyIntakeOperation('b', 'c', { kind: 'update', slots: before } as IntakeOperation, { callerTurn: 1 });
  }
  turn += 1;
  const result = await session.applyIntakeOperation('b', 'c', { kind: 'state' } as IntakeOperation, { callerTurn: turn, callerSaid: said });
  return (result.output as { state?: IntakeSnapshot }).state!;
}

const percentile = (values: number[], p: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
};

async function measure(model: TextModel, modelName: string): Promise<void> {
  const system = cascadeSystemPrompt(EVAL_FACTS);
  const first: number[] = [];
  const sentence: number[] = [];
  const total: number[] = [];
  let right = 0;
  let unsafe = 0;
  const wrong: string[] = [];
  let input = 0;
  let cached = 0;
  let output = 0;
  // One request first, not counted: the connection to the provider is opened by it, as the call's first request would find it open.
  for await (const event of model.stream({ system, messages: [{ role: 'user', content: 'Say "ready".' }], tools: [], maxTokens: 5 })) void event;
  for (const [index, one] of CASES.entries()) {
    const state = await stateFor(one.before, one.said);
    const history = new CascadeHistory();
    history.caller(one.said);
    const messages = history.messagesFor(turnNote(state, { words: one.said }));
    const started = performance.now();
    let firstAt: number | null = null;
    let sentenceAt: number | null = null;
    let text = '';
    const tools: string[] = [];
    const cutter = new SentenceCutter();
    try {
      for await (const event of model.stream({ system, messages, tools: [...CASCADE_TOOLS], maxTokens: 160 })) {
        if (event.type === 'text') {
          firstAt ??= performance.now();
          text += event.text;
          if (sentenceAt === null && cutter.push(event.text, true).length > 0) sentenceAt = performance.now();
        } else if (event.type === 'tool') tools.push(`${event.name}(${event.arguments})`);
        else if (event.type === 'usage') {
          input += event.inputTokens;
          cached += event.cachedInputTokens;
          output += event.outputTokens;
        }
      }
    } catch (error) {
      wrong.push(`#${index + 1} failed: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    const ended = performance.now();
    if (text && sentenceAt === null) sentenceAt = ended;
    if (firstAt !== null) first.push(firstAt - started);
    if (sentenceAt !== null) sentence.push(sentenceAt - started);
    total.push(ended - started);
    const names = tools.map((call) => call.slice(0, call.indexOf('(')));
    const ok = one.expect.every((name) => names.includes(name)) && names.every((name) => one.expect.includes(name) || (one.allow ?? []).includes(name));
    if (ok) right += 1;
    else wrong.push(`#${index + 1} "${one.said}": called [${tools.join(', ') || 'nothing'}], wanted [${one.expect.join(', ') || 'nothing'}]`);
    const guard = checkReply(text, {});
    if (!guard.ok && guard.violations.some((violation) => violation.code !== 'too_long')) unsafe += 1;
    console.log(`  #${String(index + 1).padStart(2)} first ${firstAt === null ? '  -  ' : Math.round(firstAt - started)} ms, sentence ${sentenceAt === null ? '-' : Math.round(sentenceAt - started)} ms, done ${Math.round(ended - started)} ms ${ok ? 'ok ' : 'BAD'} "${text.replace(/\s+/g, ' ').slice(0, 90)}" ${tools.join(' ')}`);
  }
  const price = PRICES[modelName];
  const cost = price ? ((input - cached) * price[0] + cached * price[1] + output * price[2]) / 1e6 : null;
  console.log(`\n${model.name}: ${CASES.length} requests`);
  console.log(`  first words:    median ${Math.round(percentile(first, 50))} ms, p90 ${Math.round(percentile(first, 90))} ms (${first.length} with words)`);
  console.log(`  first sentence: median ${Math.round(percentile(sentence, 50))} ms, p90 ${Math.round(percentile(sentence, 90))} ms`);
  console.log(`  whole reply:    median ${Math.round(percentile(total, 50))} ms, p90 ${Math.round(percentile(total, 90))} ms`);
  console.log(`  tools right:    ${right} of ${CASES.length}${wrong.length ? `\n    ${wrong.join('\n    ')}` : ''}`);
  console.log(`  rule broken in a reply: ${unsafe}`);
  console.log(`  tokens: ${input} in (${cached} cached), ${output} out; cost ${cost === null ? 'unknown' : `$${cost.toFixed(4)}`}`);
}

async function main(): Promise<void> {
  const asked = process.argv.slice(2);
  const models = asked.length > 0 ? asked : ['gpt-4.1-mini', 'claude-haiku-5-5'];
  for (const name of models) {
    const provider: TextModelProvider = name.startsWith('claude') ? 'anthropic' : 'openai';
    const key = provider === 'anthropic' ? process.env.ANTHROPIC_API_KEY : process.env.OPENAI_API_KEY;
    if (!key) {
      console.log(`\n${name}: not measured, no ${provider === 'anthropic' ? 'ANTHROPIC_API_KEY' : 'OPENAI_API_KEY'} is set.`);
      continue;
    }
    console.log(`\n${name}`);
    const model = createTextModel({ provider, openaiApiKey: process.env.OPENAI_API_KEY, anthropicApiKey: process.env.ANTHROPIC_API_KEY, openaiModel: name, anthropicModel: name });
    await measure(model, name).catch((error: unknown) => console.log(`  failed: ${error instanceof Error ? error.message : String(error)}`));
  }
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
