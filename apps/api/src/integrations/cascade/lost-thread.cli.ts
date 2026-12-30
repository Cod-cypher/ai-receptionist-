/**
 * Asks the real small model to read lines of callers who have, and have not, lost the thread: no phone, no voice.
 *
 *   npm run call:thread                 says what it would do, and calls nothing
 *   npm run call:thread -- --live       reads each line twice, by the call's own request and rules (uses API credit)
 */

import '../../database/load-env';

import { extractRequestFor, saveMessage, understandMessage, understandRequestFor } from './cascade-prompt';
import { SIMPLE, questionNamed, type AskedAbout } from './slow-down';
import { createCascadeModels, readTextModelProvider } from './text-model.factory';
import type { TextModel, TextModelRequest } from './text-model';
import { parseUnderstanding, settleUnderstanding, topicOf } from './understanding';

interface Line {
  words: string;
  action: string;
  question: string;
  asked: AskedAbout[];
  before?: string;
  thread: string | null;
  meant?: AskedAbout;
  /** They also asked something. */
  asks?: boolean;
}

const VEHICLE = "What's the make and model?";
const WRONG = "What's wrong with the car, in a few words?";
const upTo: AskedAbout[] = ['service', 'location', 'vehicle'];
const past: AskedAbout[] = [...upTo, 'condition'];

/** The first ones are real calls' own lines (3008c30e, ef773841); the rest are in words the prompt does not give. */
const LINES: readonly Line[] = [
  { words: "No. You didn't say model? What did you mean by model?", action: 'ASK_VEHICLE', question: 'And the vehicle?', asked: upTo, thread: 'lost', meant: 'vehicle' },
  { words: "No. You said vehicle make and model, something like that, didn't you?", action: 'ASK_VEHICLE', question: 'Is it a car, a truck, or an SUV?', asked: upTo, before: 'What did you mean by model?', thread: 'question', meant: 'vehicle' },
  { words: "No. You didn't say that. You said what was the make and model of the car.", action: 'ASK_VEHICLE_CONDITION', question: WRONG, asked: past, before: 'What was your question about the make and model?', thread: 'question', meant: 'vehicle' },
  { words: 'No. Do you remember that? Saying that. Do you remember?', action: 'ASK_VEHICLE_CONDITION', question: "What happened to it: a flat, won't start, an accident?", asked: past, before: "No. You didn't say that. You said what was the make and model of the car.", thread: 'question', meant: 'vehicle' },
  { words: "You didn't even say nothing.", action: 'AWAIT_CONFIRMATION', question: 'Is all that right?', asked: [...past, 'name'], thread: 'lost' },
  { words: 'Hang on, go back to the one about my car.', action: 'ASK_CUSTOMER_NAME', question: "What's your first name?", asked: [...past, 'name'], thread: 'question', meant: 'vehicle' },
  { words: "Wait, weren't we talking about where I was?", action: 'ASK_VEHICLE', question: VEHICLE, asked: upTo, thread: 'question', meant: 'location' },
  { words: "That went right over my head.", action: 'ASK_VEHICLE', question: VEHICLE, asked: upTo, thread: 'lost' },
  { words: "Yeah. It's Michael.", action: 'ASK_CUSTOMER_NAME', question: "What's your first name?", asked: [...past, 'name'], thread: null },
  { words: "Yeah. It's it's a Ford.", action: 'ASK_VEHICLE', question: VEHICLE, asked: upTo, thread: null },
  { words: "I said it's all good. Good. Yeah.", action: 'ASK_LOCATION_DETAIL', question: 'Could you say that again?', asked: ['service', 'location'], thread: null },
  { words: "Yes. So I'm at the highway near Saint Petersburg.", action: 'ASK_LOCATION', question: 'Where are you right now?', asked: ['service', 'location'], thread: null },
  { words: 'Not really. No.', action: 'ASK_VEHICLE_MOVABLE', question: 'Can the car still move?', asked: past, thread: null },
  { words: 'How much is this going to cost me?', action: 'ASK_VEHICLE', question: VEHICLE, asked: upTo, thread: null, asks: true },
  { words: 'Why do you need my name?', action: 'ASK_CUSTOMER_NAME', question: "What's your first name?", asked: [...past, 'name'], thread: null, asks: true },
  { words: "It's a Honda Civic, how long will it take?", action: 'ASK_VEHICLE', question: VEHICLE, asked: upTo, thread: null, asks: true },
];

/** What must and must not be saved from a line. */
const SAVES: ReadonlyArray<{ words: string; action: string; said: string; has?: RegExp; not?: RegExp }> = [
  { words: "Yeah. It's it's a Ford. No. No. What did you ask me?", action: 'ASK_VEHICLE', said: VEHICLE, has: /Ford/ },
  { words: "Yeah. So I don't know. There's enough.", action: 'ASK_LOCATION_DETAIL', said: 'And where exactly?', not: /"location"/ },
  { words: "No. You said vehicle make and model, something like that, didn't you?", action: 'ASK_VEHICLE', said: 'Is it a car, a truck, or an SUV?', not: /"vehicle/ },
];

async function read(model: TextModel, request: TextModelRequest): Promise<{ args: string; ms: number }> {
  const began = performance.now();
  let args = '';
  for await (const event of model.stream(request)) if (event.type === 'tool') args += event.arguments;
  return { args, ms: performance.now() - began };
}

async function main(): Promise<void> {
  const times = 2;
  const count = (LINES.length + SAVES.length) * times;
  if (!process.argv.includes('--live')) {
    console.log(`${count} short requests ready. Nothing was asked: add --live to ask the real model, which uses your API credit.`);
    return;
  }
  const { extract } = createCascadeModels({
    provider: readTextModelProvider(process.env.CASCADE_TEXT_MODEL),
    openaiApiKey: process.env.OPENAI_API_KEY,
    anthropicApiKey: process.env.ANTHROPIC_API_KEY,
    openrouterApiKey: process.env.OPENROUTER_API_KEY,
    extractModel: process.env.CASCADE_EXTRACT_MODEL,
    extractProvider: process.env.CASCADE_EXTRACT_PROVIDER ? readTextModelProvider(process.env.CASCADE_EXTRACT_PROVIDER) : undefined,
  });
  let right = 0;
  const took: number[] = [];
  for (const line of LINES) {
    for (let i = 0; i < times; i += 1) {
      const asked = line.asked.map((about) => `${about} (${SIMPLE[about]!.about})`);
      const { args, ms } = await read(extract, understandRequestFor(understandMessage(line.question, topicOf(line.action), line.question, line.words, { asked, ...(line.before ? { before: line.before } : {}) })));
      took.push(ms);
      const raw = parseUnderstanding(args);
      const got = raw ? settleUnderstanding(raw, line.question, line.words) : null;
      const meant = questionNamed(line.words) ?? got?.meant;
      // "lost" and "question" are both met with the question itself: which of the two is no fault.
      const ok = got !== null && Boolean(got.thread) === Boolean(line.thread) && (!line.meant || meant === line.meant) && (line.thread !== null || (got.also === 'question') === Boolean(line.asks));
      if (ok) right += 1;
      console.log(`${ok ? 'ok  ' : 'FAIL'} ${line.words}\n       ${args || 'nothing'}  (${Math.round(ms)} ms)`);
    }
  }
  for (const line of SAVES) {
    for (let i = 0; i < times; i += 1) {
      const { args, ms } = await read(extract, extractRequestFor(extract, saveMessage(line.action, line.said, line.words)));
      const ok = (!line.has || line.has.test(args)) && (!line.not || !line.not.test(args));
      if (ok) right += 1;
      console.log(`${ok ? 'ok  ' : 'FAIL'} save: ${line.words}\n       ${args || 'none'}  (${Math.round(ms)} ms)`);
    }
  }
  took.sort((a, b) => a - b);
  console.log(`\n${right} of ${count} read right by ${extract.name}; a reading took ${Math.round(took[took.length >> 1]!)} ms (median)`);
  if (right < count) process.exitCode = 1;
}

void main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
