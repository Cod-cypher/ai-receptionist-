/**
 * Compares reply models on the reaction (CASCADE_REACT, `react.ts`). Measures only: nothing in the app is switched.
 *
 *   npm run call:react -- --dry                 builds every prompt, prints the request count and an estimated cost. No model is called.
 *   npm run call:react -- --env=<path to .env>  the paid run (a few cents): asks each model, writes a markdown and a JSON file.
 *     --no-next        only the note that hides the clerk's next question (half the requests)
 *     --lines=<n>      at most n lines from real calls (default 20)
 *     --out=<folder>   where the files go (default apps/api/.cache/react-compare)
 *
 * For each caller line: what the receptionist really said on that call (old), and for each model the new reaction and
 * the clerk's question after it, with the time to the reaction's first sentence and whether the app's checks would
 * let it be said. Each line is asked twice of each model: with the clerk's next question hidden (as the app does
 * now), and shown as "the next thing the caller will hear", to see which duplicates or contradicts it less.
 *
 * The lines: those kept from real calls (`from-calls/`) that the gate would ask about, and sixteen written ones
 * (`react-written-lines.ts`), marked as written. The models, all through the app's own OpenRouter client:
 * openai/gpt-5.4-nano (today's reply model), Claude Haiku 5.5 with thinking off and a strict cap, and gpt-oss-120b on Groq.
 */

import '../../database/load-env';

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { EVAL_FACTS } from '../realtime/eval/harness';
import { ACK_LINES, cascadeReplyPrompt, claimsReady, promisesHelp } from './cascade-prompt';
import { sameWords } from './cascade-helpers';
import { OpenAiTextModel } from './openai-text-model';
import { REACT_MAX_TOKENS, checkReaction, reactionNote, worthReaction } from './react';
import { WRITTEN_LINES } from './react-written-lines';
import { SentenceCutter } from './sentences';
import { OPENROUTER_BASE_URL } from './text-model.factory';
import type { ChatMessage, TextModel } from './text-model';
import { questionIn } from './understanding';
import { firstGuess } from './verdict';

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const value = (name: string) => args.find((one) => one.startsWith(`--${name}=`))?.slice(name.length + 3);

const DRY = flag('dry');
const MAX_REAL = Number(value('lines') ?? 20);
const OUT = resolve(value('out') ?? join(__dirname, '../../../.cache/react-compare'));
/** The paid run stops if its estimated spend passes this. */
const SPEND_LIMIT_USD = 0.5;
const PAUSE_MS = 300;
const TIMEOUT_MS = 20_000;

/**
 * The models compared. `usdPer1kPromptTokens`: what a reply request cost per thousand prompt tokens when last
 * measured (31 December 2026, D:\ai-receptionist-wt\reply-model-test\results.json: about 1,200 prompt tokens and 20 to
 * 40 out a request), for the estimate only. The paid run reports tokens; OpenRouter's activity page has the real cost.
 */
const CANDIDATES = [
  { key: 'nano', label: "openai/gpt-5.4-nano (today's reply model)", model: 'openai/gpt-5.4-nano', maxTokens: REACT_MAX_TOKENS, extra: {}, usdPer1kPromptTokens: 0.00022 },
  { key: 'haiku', label: 'Claude Haiku 5.5, thinking off, capped', model: 'anthropic/claude-haiku-5.5', maxTokens: REACT_MAX_TOKENS, extra: {}, usdPer1kPromptTokens: 0.00011 },
  // It thinks a little before it writes, and its thinking counts against the cap: a larger one, and Groq alone serves it.
  { key: 'oss120-groq', label: 'gpt-oss-120b on Groq', model: 'openai/gpt-oss-120b', maxTokens: 160, extra: { reasoning: { effort: 'low' }, provider: { order: ['Groq'], allow_fallbacks: false } }, usdPer1kPromptTokens: 0.00026 },
] as const;

interface Line {
  id: string;
  /** `written`: made up for this comparison. `call`: a caller's line on a real call. */
  source: 'call' | 'written';
  after: string | null;
  action: string;
  said: string;
  /** What the receptionist really said next on that call; for a written line, what today's rules would say. */
  old: string | null;
  /** The clerk's question after the reaction. */
  next: string | null;
}

interface KeptCall {
  call: string;
  lines?: Array<{ call: string; after: string | null; said: string; action?: string }>;
}

/** A real caller's first name in the kept calls is never sent to a model provider: another first name stands in for it. */
const REAL_FIRST_NAMES = /\bwaqar\b/gi;
const STAND_IN_NAME = 'Daniel';
const named = <T extends string | null>(text: T): T => (text === null ? text : (text.replace(REAL_FIRST_NAMES, STAND_IN_NAME) as T));

/** The caller lines of real calls the gate would ask about, each with what the receptionist really said next. */
function realLines(): Line[] {
  const dir = join(__dirname, 'from-calls');
  const lines: Line[] = [];
  for (const file of readdirSync(dir).filter((name) => name.endsWith('.json')).sort()) {
    const kept = JSON.parse(readFileSync(join(dir, file), 'utf8')) as KeptCall;
    (kept.lines ?? []).forEach((line, i, all) => {
      const action = line.action ?? 'ASK_SERVICE_TYPE';
      const gate = worthReaction({ words: line.said, action, verdict: firstGuess(action, questionIn(line.after), line.said), numberOpen: false, checking: false });
      // The next line's `after` is what was said to this one: the same call's next entry.
      const old = all[i + 1]?.after ?? null;
      if (gate.ask && old && old !== line.after) lines.push({ id: `${kept.call} #${i + 1}`, source: 'call', after: named(line.after), action, said: named(line.said), old: named(old), next: named(questionIn(old)) });
    });
  }
  // Spread over the calls: every nth, so no one call fills the list.
  const step = Math.max(1, Math.ceil(lines.length / MAX_REAL));
  return lines.filter((_, index) => index % step === 0).slice(0, MAX_REAL);
}

function writtenLines(): Line[] {
  return WRITTEN_LINES.map((line) => ({ id: line.id, source: 'written' as const, after: line.after, action: line.action, said: line.said, old: `${ACK_LINES[1]} ${line.next}`, next: line.next }));
}

/** The request as the app would make it: the reply prompt, the line they had just heard, and the reaction's note. */
function messagesFor(line: Line, showNext: boolean): ChatMessage[] {
  const note = reactionNote({ words: line.said, lastOpenings: [], saidSorry: false, ...(showNext && line.next ? { next: line.next } : {}) });
  return [...(line.after ? [{ role: 'assistant' as const, content: line.after }] : []), { role: 'user' as const, content: note }];
}

/** About four characters a token: an estimate, for the dry run. */
const tokensOf = (text: string) => Math.ceil(text.length / 4);

interface Result {
  line: string;
  model: string;
  nextShown: boolean;
  wrote: string;
  firstSentence: string | null;
  firstSentenceMs: number | null;
  fullMs: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  /** What the app's checks make of it: said, `none`, or refused and why. */
  verdict: string;
  /** What the caller would hear: the reaction and the clerk's question, or the recorded acknowledgement and the question. */
  heard: string;
  /** It says the clerk's next question, or part of it. */
  echoesNext: boolean;
  error?: string;
}

/** Three words running of the clerk's question in the reaction: it has said the question too. */
function echoes(reaction: string, next: string | null): boolean {
  if (!next) return false;
  const said = sameWords(reaction).split(/\s+/).filter(Boolean);
  const theirs = ` ${sameWords(next)} `;
  for (let i = 0; i + 3 <= said.length; i += 1) if (theirs.includes(` ${said.slice(i, i + 3).join(' ')} `)) return true;
  return false;
}

async function ask(model: TextModel, system: string, line: Line, showNext: boolean, maxTokens: number, name: string): Promise<Result> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), TIMEOUT_MS);
  const result: Result = { line: line.id, model: name, nextShown: showNext, wrote: '', firstSentence: null, firstSentenceMs: null, fullMs: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, verdict: '', heard: '', echoesNext: false };
  const cutter = new SentenceCutter();
  const started = performance.now();
  try {
    for await (const event of model.stream({ system, messages: messagesFor(line, showNext), tools: [], maxTokens, signal: abort.signal })) {
      if (event.type === 'text') {
        result.wrote += event.text;
        if (result.firstSentence === null) {
          const [sentence] = cutter.push(event.text, false);
          if (sentence) {
            result.firstSentence = sentence;
            result.firstSentenceMs = Math.round(performance.now() - started);
          }
        }
      } else if (event.type === 'usage') {
        result.inputTokens = event.inputTokens;
        result.cachedInputTokens = event.cachedInputTokens;
        result.outputTokens = event.outputTokens;
      }
    }
    if (abort.signal.aborted) result.error = `timed out after ${TIMEOUT_MS} ms`;
  } catch (error) {
    result.error = error instanceof Error ? error.message.slice(0, 300) : String(error);
  } finally {
    clearTimeout(timer);
  }
  result.fullMs = Math.round(performance.now() - started);
  // One sentence with no space after its stop: known when the reply ends, as in the app (`firstSentence`).
  if (result.firstSentence === null && result.wrote.trim()) {
    result.firstSentence = result.wrote.trim();
    result.firstSentenceMs = result.fullMs;
  }
  const first = result.firstSentence ?? '';
  const checked = checkReaction(first, { words: line.said, lastOpenings: [] });
  // The checks every model sentence has, as far as they can be made without a call's state.
  const more = checked.type === 'say' ? (promisesHelp(checked.sentence) ? 'promised a call or help' : claimsReady(checked.sentence) ? 'said it has what it needs' : null) : null;
  result.verdict = result.error ? `failed: ${result.error}` : !first ? 'wrote nothing' : more ? `refused: ${more}` : checked.type === 'say' ? 'said' : checked.type === 'none' ? 'none' : `refused: ${checked.why}`;
  const reaction = result.verdict === 'said' && checked.type === 'say' ? checked.sentence : ACK_LINES[1]!;
  result.heard = [reaction, line.next ?? ''].filter(Boolean).join(' ');
  result.echoesNext = echoes(first, line.next);
  return result;
}

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor(sorted.length / 2)]! : NaN;
};
const p90 = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(0.9 * sorted.length) - 1)]! : NaN;
};
const cell = (text: string) => text.replace(/\|/g, '\\|').replace(/\s+/g, ' ');

function report(lines: Line[], results: Result[], variants: boolean[], system: string): string {
  const out: string[] = ['# Reactions: old and new, side by side', ''];
  out.push(`Run ${new Date().toISOString()}. ${lines.filter((one) => one.source === 'call').length} lines from real calls, ${lines.filter((one) => one.source === 'written').length} WRITTEN lines (made up, marked below). The reply prompt is ${tokensOf(system)} tokens or so.`, '');
  out.push('## Summary', '', 'model | next question | first sentence, median | p90 | said | none | refused | failed | says the question too', '--- | --- | --- | --- | --- | --- | --- | --- | ---');
  for (const candidate of CANDIDATES) {
    for (const shown of variants) {
      const mine = results.filter((one) => one.model === candidate.key && one.nextShown === shown);
      const times = mine.filter((one) => one.firstSentenceMs !== null && !one.error).map((one) => one.firstSentenceMs!);
      const count = (test: (one: Result) => boolean) => mine.filter(test).length;
      out.push(
        `${candidate.label} | ${shown ? 'shown' : 'hidden'} | ${Math.round(median(times))} ms | ${Math.round(p90(times))} ms | ${count((one) => one.verdict === 'said')} | ${count((one) => one.verdict === 'none')} | ${count((one) => one.verdict.startsWith('refused'))} | ${count((one) => one.verdict.startsWith('failed') || one.verdict === 'wrote nothing')} | ${count((one) => one.echoesNext)}`,
      );
    }
  }
  out.push('', '## Line by line', '');
  for (const line of lines) {
    out.push(`### ${line.id}${line.source === 'written' ? ' (WRITTEN, not from a call)' : ''}`, '');
    if (line.after) out.push(`Receptionist had said: "${line.after}"`, '');
    out.push(`**Caller:** "${line.said}"`, '');
    out.push(`**Old${line.source === 'written' ? " (what today's rules say: the recorded acknowledgement, then the question)" : ' (what was really said on the call)'}:** "${line.old ?? ''}"`, '');
    out.push('model | next question | new: what the caller would hear | the model wrote | checks | first sentence', '--- | --- | --- | --- | --- | ---');
    for (const candidate of CANDIDATES) {
      for (const shown of variants) {
        const one = results.find((result) => result.line === line.id && result.model === candidate.key && result.nextShown === shown);
        if (!one) continue;
        out.push(`${candidate.key} | ${shown ? 'shown' : 'hidden'} | ${cell(one.heard)} | ${cell(one.wrote.trim())} | ${cell(one.verdict)}${one.echoesNext ? ', says the question too' : ''} | ${one.firstSentenceMs ?? '-'} ms`);
      }
    }
    out.push('');
  }
  return out.join('\n');
}

function keyFrom(path: string): string | undefined {
  if (!existsSync(path)) throw new Error(`no file at ${path}`);
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const found = /^\s*OPENROUTER_API_KEY\s*=\s*(.*)$/.exec(line);
    if (found) return found[1]!.trim().replace(/^["']|["']$/g, '');
  }
  return undefined;
}

async function main(): Promise<void> {
  const system = cascadeReplyPrompt(EVAL_FACTS);
  const lines = [...realLines(), ...writtenLines()];
  const variants = flag('no-next') ? [false] : [false, true];
  // Every request, built: the dry run and the paid run make the same ones.
  const requests = lines.flatMap((line) => variants.flatMap((showNext) => CANDIDATES.map((candidate) => ({ line, showNext, candidate, messages: messagesFor(line, showNext) }))));
  const promptTokens = (messages: ChatMessage[]) => tokensOf(system) + messages.reduce((sum, one) => sum + tokensOf(one.content), 0);
  const estimate = requests.reduce((sum, one) => sum + (promptTokens(one.messages) / 1000) * one.candidate.usdPer1kPromptTokens, 0);
  const warmUps = CANDIDATES.length;
  const warmUpCost = CANDIDATES.reduce((sum, one) => sum + (tokensOf(system) / 1000) * one.usdPer1kPromptTokens, 0);

  console.log(`${lines.length} caller lines: ${lines.filter((one) => one.source === 'call').length} from real calls, ${lines.filter((one) => one.source === 'written').length} written (marked as written)`);
  console.log(`${CANDIDATES.length} models x ${variants.length} note${variants.length > 1 ? 's (next question hidden, and shown)' : ' (next question hidden)'} = ${requests.length} requests, and ${warmUps} warm-ups`);
  console.log(`about ${Math.round(requests.reduce((sum, one) => sum + promptTokens(one.messages), 0) / requests.length)} prompt tokens a request; at most ${REACT_MAX_TOKENS} out (160 for gpt-oss-120b, which thinks first)`);
  for (const candidate of CANDIDATES) {
    const mine = requests.filter((one) => one.candidate === candidate);
    console.log(`  ${candidate.label}: ${mine.length} requests, about $${mine.reduce((sum, one) => sum + (promptTokens(one.messages) / 1000) * candidate.usdPer1kPromptTokens, 0).toFixed(4)}`);
  }
  console.log(`estimated cost: about $${(estimate + warmUpCost).toFixed(3)} (from what a reply request cost on 31 December 2026; the run stops itself past $${SPEND_LIMIT_USD.toFixed(2)})`);

  mkdirSync(OUT, { recursive: true });
  if (DRY) {
    const file = join(OUT, 'reactions-dry.json');
    writeFileSync(file, JSON.stringify({ made: new Date().toISOString(), dry: true, system, models: CANDIDATES, lines, requests: requests.map((one) => ({ line: one.line.id, model: one.candidate.key, nextShown: one.showNext, messages: one.messages })) }, null, 1));
    console.log(`\nDRY RUN: no model was called. Every prompt is in ${file}`);
    console.log('\n--- the note of the first request, as an example ---');
    console.log(requests[0]!.messages.at(-1)!.content);
    return;
  }

  const key = value('env') ? keyFrom(resolve(value('env')!)) : process.env.OPENROUTER_API_KEY;
  if (!key) throw new Error('No OpenRouter key: set OPENROUTER_API_KEY, or pass --env=<path to the .env that has it>.');
  if (existsSync('D:/ai-receptionist-wt/timing.lock')) console.log('NOTE: D:/ai-receptionist-wt/timing.lock is there: another timing test is running, and the times below may be slower for it.');
  const models = new Map<string, TextModel>(CANDIDATES.map((one) => [one.key, new OpenAiTextModel({ apiKey: key, model: one.model, baseURL: OPENROUTER_BASE_URL, extra: one.extra })]));
  // Warm-up, not measured: the connection, and the provider's side of it.
  for (const candidate of CANDIDATES) {
    try {
      for await (const event of models.get(candidate.key)!.stream({ system, messages: [{ role: 'user', content: 'Say "ready".' }], tools: [], maxTokens: candidate.maxTokens })) void event;
    } catch (error) {
      console.log(`warm-up of ${candidate.key} failed: ${error instanceof Error ? error.message.slice(0, 200) : String(error)}`);
    }
  }
  const results: Result[] = [];
  let spent = warmUpCost;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const save = () => {
    writeFileSync(join(OUT, `reactions-${stamp}.json`), JSON.stringify({ made: stamp, system, models: CANDIDATES, lines, results, estimatedSpendUsd: spent }, null, 1));
    writeFileSync(join(OUT, `reactions-${stamp}.md`), report(lines, results, variants, system));
  };
  for (const [i, line] of lines.entries()) {
    for (const showNext of variants) {
      // The order of the models turns with each line, so none is always first after the pause.
      const order = CANDIDATES.map((_, k) => CANDIDATES[(k + i) % CANDIDATES.length]!);
      for (const candidate of order) {
        const result = await ask(models.get(candidate.key)!, system, line, showNext, candidate.maxTokens, candidate.key);
        results.push(result);
        spent += ((result.inputTokens || promptTokens(messagesFor(line, showNext))) / 1000) * candidate.usdPer1kPromptTokens;
        await new Promise((done) => setTimeout(done, PAUSE_MS));
      }
    }
    save();
    if ((i + 1) % 6 === 0) console.log(`${i + 1}/${lines.length} lines, ${results.length} requests, about $${spent.toFixed(3)} so far, ${results.filter((one) => one.error).length} failed`);
    if (spent > SPEND_LIMIT_USD) {
      console.log(`STOPPED: the estimated spend passed $${SPEND_LIMIT_USD.toFixed(2)}`);
      break;
    }
  }
  save();
  console.log(`\ndone: ${results.length} requests, about $${spent.toFixed(3)}; ${join(OUT, `reactions-${stamp}.md`)}`);
}

void main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
