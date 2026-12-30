/**
 * Asks the real reply model the common questions, as text: no phone, no voice, no transcriber.
 *
 *   npm run call:questions                 says what it would do, and calls nothing
 *   npm run call:questions -- --live       asks them (one short request each, two where the first is refused)
 *   npm run call:questions -- --live --model claude-haiku-5.5
 *
 * The prompt, the note and the checks on the price and the claims are the call's own. What it cannot show: hearing,
 * timing, and how the clerk's next question sounds after the answer. Uses the model .env names, and its credit.
 */

import '../../database/load-env';

import { checkReply } from '../../conversation/guardrails';
import type { IntakeOperation, IntakeSnapshot } from '../../conversation/intake';
import { askedAbout, ETA_ANSWER } from '../../conversation/ready-answers';
import { DEMO_FACTS } from '../../database/demo-business';
import { NoopJudge } from '../judgment/noop.judge';
import { EVAL_CONFIG, InMemoryCallSession } from '../realtime/eval/harness';
import { priceFault, saidByBusiness } from './business-facts';
import { cascadeReplyPrompt, claimsReady, promisesHelp, turnNote } from './cascade-prompt';
import { COMMON_QUESTIONS, type CommonQuestion } from './common-questions';
import { CascadeHistory } from './history';
import { SentenceCutter, withoutQuestion } from './sentences';
import { createCascadeModels, readTextModelProvider } from './text-model.factory';
import type { TextModel } from './text-model';

const NEXT = 'Where are you right now?';

/** Why the call would not say this sentence; null when it would. */
function fault(sentence: string): string | null {
  const guard = checkReply(sentence, { allowPricing: true });
  const found = guard.ok ? undefined : guard.violations.find((one) => one.code !== 'too_long');
  if (found) return found.detail;
  if (sentence.includes('?')) return 'asked a question: only answer them';
  if (promisesHelp(sentence) && !saidByBusiness(sentence, DEMO_FACTS)) return 'promised a call or help under way';
  if (claimsReady(sentence)) return 'said you have what you need';
  return priceFault(sentence, DEMO_FACTS);
}

async function answerTo(model: TextModel, question: CommonQuestion): Promise<{ said: string | null; wrote: string; ms: number }> {
  if (askedAbout(question.ask).includes('eta')) return { said: ETA_ANSWER, wrote: ETA_ANSWER, ms: 0 };
  const session = new InMemoryCallSession(() => 1, new NoopJudge(), { ...EVAL_CONFIG, facts: DEMO_FACTS });
  const state = ((await session.applyIntakeOperation('b', 'c', { kind: 'state' } as IntakeOperation, { callerTurn: 1, callerSaid: question.ask })).output as { state?: IntakeSnapshot }).state!;
  const history = new CascadeHistory();
  if (question.before) {
    history.caller(question.before);
    history.replyBegun('r1');
    history.heard('r1', `Thanks. ${NEXT}`);
  }
  history.caller(question.ask);
  const began = performance.now();
  let wrote = '';
  let why: string | undefined;
  for (let tries = 0; tries < 2; tries += 1) {
    const note = turnNote(state, { words: question.ask, replyOnly: true, answerOnly: true, turnKind: 'question', ...(why ? { retryBecause: why } : {}) });
    const cutter = new SentenceCutter();
    let first: string | null = null;
    for await (const event of model.stream({ system: cascadeReplyPrompt(DEMO_FACTS), messages: history.messagesFor(note), tools: [], maxTokens: 160 })) {
      if (event.type === 'text') first ??= cutter.push(event.text, false)[0] ?? null;
    }
    wrote = first ?? cutter.flush() ?? '';
    const sentence = withoutQuestion(wrote) ?? wrote;
    why = sentence ? (fault(sentence) ?? undefined) : 'was empty';
    if (!why) return { said: sentence, wrote, ms: performance.now() - began };
  }
  return { said: null, wrote: `${wrote}  [refused: ${why}]`, ms: performance.now() - began };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const at = args.indexOf('--model');
  const named = at >= 0 ? args[at + 1] : undefined;
  if (!args.includes('--live')) {
    console.log(`${COMMON_QUESTIONS.length} questions ready. Nothing was asked: add --live to ask the real model, which uses your API credit.`);
    return;
  }
  const { reply } = createCascadeModels({
    provider: readTextModelProvider(process.env.CASCADE_TEXT_MODEL),
    openaiApiKey: process.env.OPENAI_API_KEY,
    anthropicApiKey: process.env.ANTHROPIC_API_KEY,
    openrouterApiKey: process.env.OPENROUTER_API_KEY,
    replyModel: named ?? process.env.CASCADE_REPLY_MODEL,
  });
  let right = 0;
  for (const question of COMMON_QUESTIONS) {
    const { said, wrote, ms } = await answerTo(reply, question);
    const ok = said !== null && question.expect.test(said);
    if (ok) right += 1;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${question.ask}\n       ${said ?? wrote}  (${Math.round(ms)} ms)`);
  }
  console.log(`\n${right} of ${COMMON_QUESTIONS.length} answered right by ${reply.name}`);
  if (right < COMMON_QUESTIONS.length) process.exitCode = 1;
}

void main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
