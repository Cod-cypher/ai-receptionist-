/**
 * The regression set made of real calls: plays the caller's recorded voice
 * from one or more call journals through the production gateway and the real
 * services (the realtime model, both transcribers, the judge), and reports
 * what the receptionist did with it.
 *
 *   npm run call:regress -- --list                      the calls that can be replayed, and what a run costs
 *   npm run call:regress -- d16a64b4 57e0a497           these calls, by the start of their ids
 *   npm run call:regress -- --all --label phase1        every call with audio; results kept under that label
 *   npm run call:regress -- --all --label phase2 --compare phase1
 *
 * THIS COSTS MONEY: every call replayed is a real session with OpenAI and
 * Deepgram, at real-time speed (a two-minute call takes two minutes and a
 * few cents). `--list` is free and prints an estimate.
 *
 * What it is and is not. The caller's turns are cut from the recording
 * (`callerTurns`) and played one after another, each once the receptionist
 * has finished replying to the one before: the caller's audio is the real
 * one, with its noise, accent and pauses inside a turn, and the transcribers
 * mishear it as they did. But the caller is a recording: they answer the
 * questions they were asked on the day, in that order. Once the receptionist
 * asks something else, the next recorded turn answers a question that was
 * not put. So this measures how the call is HANDLED (how long before each
 * reply, apologies, a question put again, what was saved, how it ended); it
 * does not show what a caller would have said to the new replies. Only a
 * call on the phone shows that.
 *
 * Reported per call:
 *   gap        the end of the caller's last sound in a turn to the first sound of the model's reply
 *   sorry      replies with an apology in them
 *   repeats    a detail asked for on more caller turns than the ask limit (`MAX_ASKS`)
 *   outcome    lead, callback or neither, and what was saved
 *   clean      no apology, no detail asked for past the limit, no reply stopped, no error
 *
 * Results are written to realtime-eval-results/regress-<label>.json.
 */

import '../../database/load-env';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

import { MAX_ASKS, type Topic } from '../../conversation/next-action';
import { questionsIn } from '../../conversation/response-check';
import { mulawToLinear } from '../audio/g711';
import { createCallJudge } from '../judgment/judgment.module';
import { runCall, type HarnessOptions, type RunRecord } from './eval/harness';
import { RealtimeFillerBank } from './filler-bank';
import { parseJournal } from './journal/call-journal';
import { callerTurns, mulawOfWav, turnAudio } from './journal/caller-audio';
import { audioFileOf } from './journal/file-sink';
import { createLineStore } from './line-store';
import { OpenAiRealtimeConversation, readReasoningEffort, type RealtimeConversationFactory } from './openai-realtime-conversation';
import { describeUsage, emptyUsage, estimateCost, mergeUsage, pricesFromEnv, type UsageTotals } from './usage';

const API_ROOT = resolve(__dirname, '../../..');
const RESULTS_DIR = resolve(API_ROOT, 'realtime-eval-results');

/** A frame of the caller's audio counts as sound from this loudness (linear RMS), as the call timing counts it. */
const VOICED_RMS = 120;
const FRAME_BYTES = 160;
const APOLOGY = /\b(?:sorry|apologi[sz]e|apologies)\b/i;

interface TurnResult {
  turn: number;
  /** What the transcribers wrote on the day: the session's own, then the live one's. */
  saidThen: string | null;
  liveThen: string | null;
  replies: string[];
  /** Last sound of the caller's turn to the first sound of the model's reply, or null where no reply came. */
  gapMs: number | null;
}

interface CallResult {
  call: string;
  turns: TurnResult[];
  medianGapMs: number | null;
  maxGapMs: number | null;
  apologies: number;
  /** Each detail asked about, and on how many caller turns. */
  asked: Partial<Record<Topic | 'unplaced', number>>;
  overLimit: string[];
  stopped: number;
  outcome: 'lead' | 'callback' | 'none';
  saved: Record<string, unknown>;
  errors: string[];
  clean: boolean;
  seconds: number;
  usage: UsageTotals;
}

function fail(message: string): never {
  console.error(`\n✗ ${message}\n`);
  process.exit(1);
}

const median = (values: readonly number[]): number | null => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)]!;
};

/** A turn's audio without the quiet after its last sound, so that a gap is counted from the caller's last sound. */
function trimmed(mulaw: Buffer): Buffer {
  let last = -1;
  for (let offset = 0; offset + FRAME_BYTES <= mulaw.length; offset += FRAME_BYTES) {
    let sum = 0;
    for (let i = 0; i < FRAME_BYTES; i += 1) {
      const sample = mulawToLinear(mulaw[offset + i]!);
      sum += sample * sample;
    }
    if (Math.sqrt(sum / FRAME_BYTES) >= VOICED_RMS) last = offset + FRAME_BYTES;
  }
  return last === -1 ? mulaw : mulaw.subarray(0, last);
}

interface Replayable {
  call: string;
  journalFile: string;
  /** One label per caller turn, in order: what `runCall` is given as the caller's lines. */
  labels: string[];
  audio: Map<string, Buffer>;
  then: Map<string, { said: string | null; live: string | null }>;
  seconds: number;
}

/** The calls in `dir` that have their caller audio beside the journal, oldest first. */
function replayable(dir: string, wanted: readonly string[] | null): Replayable[] {
  if (!existsSync(dir)) fail(`No directory ${dir} (CALL_JOURNAL_DIR).`);
  const files = readdirSync(dir)
    .filter((name) => name.endsWith('.jsonl'))
    .filter((name) => wanted === null || wanted.some((id) => name.startsWith(id)))
    .map((name) => join(dir, name));
  const calls: Replayable[] = [];
  for (const journalFile of files) {
    const audioFile = audioFileOf(journalFile);
    if (!existsSync(audioFile)) continue;
    const journal = parseJournal(readFileSync(journalFile, 'utf8'));
    const mulaw = mulawOfWav(readFileSync(audioFile));
    const call = basename(journalFile).slice(0, 8);
    const labels: string[] = [];
    const audio = new Map<string, Buffer>();
    const then = new Map<string, { said: string | null; live: string | null }>();
    for (const turn of callerTurns(journal)) {
      const slice = trimmed(turnAudio(mulaw, turn));
      if (slice.length < FRAME_BYTES) continue;
      const label = `${call} turn ${String(turn.turn).padStart(2, '0')}`;
      labels.push(label);
      audio.set(label, slice);
      then.set(label, { said: turn.transcript, live: turn.live });
    }
    if (labels.length > 0) calls.push({ call, journalFile, labels, audio, then, seconds: Math.round(mulaw.length / 8000) });
  }
  // By the time in the file name, which every journal of a real call ends with.
  return calls.sort((a, b) => Number(/-(\d+)\.jsonl$/.exec(a.journalFile)?.[1] ?? 0) - Number(/-(\d+)\.jsonl$/.exec(b.journalFile)?.[1] ?? 0));
}

function resultOf(replay: Replayable, run: RunRecord): CallResult {
  const turns: TurnResult[] = run.turns.map((turn, index) => ({
    turn: index + 1,
    saidThen: replay.then.get(turn.caller)?.said ?? null,
    liveThen: replay.then.get(turn.caller)?.live ?? null,
    replies: turn.replies,
    gapMs: null,
  }));
  // The harness measures one gap for each turn that got a reply from the model, in order.
  const answered = turns.filter((turn) => turn.replies.length > 0);
  run.lastWordToReplyMs.forEach((gap, index) => {
    if (answered[index]) answered[index]!.gapMs = gap;
  });
  const gaps = turns.map((turn) => turn.gapMs).filter((gap): gap is number => gap !== null);

  const asked: CallResult['asked'] = {};
  for (const turn of turns) {
    const topics = new Set<Topic | 'unplaced'>();
    for (const reply of turn.replies) for (const question of questionsIn(reply)) for (const topic of question.topics) topics.add(topic as Topic | 'unplaced');
    for (const topic of topics) asked[topic] = (asked[topic] ?? 0) + 1;
  }
  // The read-back's own question and a question nobody could place are not asks of a detail.
  const overLimit = Object.entries(asked)
    .filter(([topic, times]) => topic !== 'details' && topic !== 'unplaced' && (times ?? 0) > MAX_ASKS)
    .map(([topic, times]) => `${topic} ×${times}`);
  const apologies = turns.reduce((n, turn) => n + turn.replies.filter((reply) => APOLOGY.test(reply)).length, 0);
  const stopped = run.events.filter((event) => event.type === 'AI_RESPONSE' && Boolean((event.payload as { stopped?: string | null } | undefined)?.stopped)).length;
  const ctx = run.finalContext;
  const outcome: CallResult['outcome'] = ctx.leadCreated ? 'lead' : ctx.callbackRaised ? 'callback' : 'none';
  const saved: Record<string, unknown> = { ...ctx.values, ...(ctx.vehicleYear ? { vehicleYear: ctx.vehicleYear } : {}) };
  delete saved.customerPhone;
  const errors = run.errors;
  return {
    call: replay.call,
    turns,
    medianGapMs: median(gaps),
    maxGapMs: gaps.length > 0 ? Math.max(...gaps) : null,
    apologies,
    asked,
    overLimit,
    stopped,
    outcome,
    saved,
    errors,
    clean: apologies === 0 && overLimit.length === 0 && stopped === 0 && errors.length === 0,
    seconds: Math.round(run.durationMs / 1000),
    usage: run.usage,
  };
}

const secs = (ms: number | null) => (ms === null ? '   —  ' : `${(ms / 1000).toFixed(2)} s`);

function printCall(result: CallResult, verbose: boolean): void {
  console.log(
    `\n${result.call}  ${result.clean ? 'CLEAN' : 'not clean'}  ·  gap median ${secs(result.medianGapMs)}, worst ${secs(result.maxGapMs)}  ·  sorry ×${result.apologies}  ·  ` +
      `${result.overLimit.length > 0 ? `asked past the limit: ${result.overLimit.join(', ')}` : 'no detail asked past the limit'}  ·  stopped ×${result.stopped}  ·  ${result.outcome}`,
  );
  if (result.errors.length > 0) console.log(`  errors: ${result.errors.join(' | ')}`);
  console.log(`  saved: ${JSON.stringify(result.saved)}`);
  if (!verbose) return;
  for (const turn of result.turns) {
    console.log(`  ${String(turn.turn).padStart(2)}. caller (as written on the day): ${turn.saidThen ?? '—'}${turn.liveThen && turn.liveThen !== turn.saidThen ? `  /  ${turn.liveThen}` : ''}`);
    if (turn.replies.length === 0) console.log('      receptionist: (nothing)');
    turn.replies.forEach((reply, index) => console.log(`      receptionist${index === 0 ? ` [${secs(turn.gapMs).trim()}]` : ''}: ${reply}`));
  }
}

function compare(now: readonly CallResult[], before: readonly CallResult[], label: string): void {
  console.log(`\nAgainst ${label}:`);
  for (const result of now) {
    const earlier = before.find((other) => other.call === result.call);
    if (!earlier) continue;
    console.log(
      `  ${result.call}  gap median ${secs(earlier.medianGapMs)} → ${secs(result.medianGapMs)}  ·  sorry ${earlier.apologies} → ${result.apologies}  ·  ` +
        `past the limit ${earlier.overLimit.length} → ${result.overLimit.length}  ·  ${earlier.clean ? 'clean' : 'not clean'} → ${result.clean ? 'clean' : 'not clean'}`,
    );
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const value = (flag: string) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
  const flagsWithValue = new Set(['--label', '--compare']);
  const ids = argv.filter((arg, i) => !arg.startsWith('--') && !flagsWithValue.has(argv[i - 1] ?? ''));
  const all = argv.includes('--all');
  const list = argv.includes('--list');
  const label = value('--label') ?? 'run';
  const dirSetting = process.env.CALL_JOURNAL_DIR?.trim();
  if (!dirSetting) fail('CALL_JOURNAL_DIR is not set in .env: there are no recorded calls to replay.');
  const calls = replayable(resolve(API_ROOT, dirSetting), all || list ? (ids.length > 0 ? ids : null) : ids);
  if (calls.length === 0) fail('No call with recorded audio matches. Give the start of a call id, or --all. Audio is kept only for calls taken with CALL_JOURNAL_AUDIO=on.');

  const prices = pricesFromEnv();
  const totalSeconds = calls.reduce((n, call) => n + call.seconds, 0);
  if (list) {
    for (const call of calls) console.log(`${call.call}  ${call.labels.length} caller turns, ${call.seconds} s of call`);
    console.log(`\n${calls.length} calls, ${Math.round(totalSeconds / 60)} minutes at real-time speed. Every replay is a paid session with OpenAI and Deepgram.`);
    return;
  }

  const apiKey = process.env.OPENAI_API_KEY?.trim();
  if (!apiKey) fail('OPENAI_API_KEY is not set in .env.');
  const model = process.env.AI_REALTIME_MODEL?.trim() || 'gpt-realtime-mini';
  const audio = new Map<string, Buffer>();
  for (const call of calls) for (const [turnLabel, buffer] of call.audio) audio.set(turnLabel, buffer);
  const options: HarnessOptions = {
    apiKey,
    model,
    voice: process.env.AI_REALTIME_VOICE?.trim() || 'marin',
    silenceMs: Number(process.env.AI_REALTIME_SILENCE_MS) || 900,
    turnDetection: process.env.AI_REALTIME_TURN_DETECTION?.trim() === 'semantic_vad' ? 'semantic_vad' : 'server_vad',
    eagerness: (['low', 'medium', 'high', 'auto'] as const).find((e) => e === process.env.AI_REALTIME_VAD_EAGERNESS?.trim()) ?? 'auto',
    noiseReduction: (['near_field', 'far_field', 'off'] as const).find((n) => n === process.env.AI_REALTIME_NOISE_REDUCTION?.trim()) ?? 'near_field',
    reasoningEffort: readReasoningEffort(process.env.AI_REALTIME_REASONING_EFFORT),
    transcriptionModel: process.env.AI_REALTIME_TRANSCRIPTION_MODEL?.trim() || 'gpt-4o-transcribe',
    // Real time: the turn detector and both transcribers work in audio time, and a gap is only a gap at ×1.
    speed: 1,
    callerAudio: async (turnLabel) => audio.get(turnLabel) ?? Buffer.alloc(0),
    judge: createCallJudge(
      { apiKey: process.env.TYPESAFE_API_KEY?.trim(), model: process.env.TYPESAFE_MODEL?.trim() || undefined, timeoutMs: Number(process.env.TYPESAFE_TIMEOUT_MS) || undefined, enabled: process.env.TYPESAFE_ENABLED },
      { log: () => {}, warn: (m: string) => console.warn(m), debug: () => {} },
    ),
  };
  // The recorded fillers and lines, from where the API keeps them: recorded again only where a line is new.
  const factory: RealtimeConversationFactory = ({ instructions, callbacks, label: sessionLabel }) =>
    new OpenAiRealtimeConversation({ apiKey, model, voice: options.voice, silenceMs: options.silenceMs, reasoningEffort: options.reasoningEffort, transcriptionModel: options.transcriptionModel, instructions, callbacks, label: sessionLabel });
  const linesDir = process.env.AI_REALTIME_LINES_DIR?.trim() || './.cache/realtime-lines';
  const speed = Number(process.env.AI_REALTIME_SPEED);
  const store = createLineStore(resolve(API_ROOT, linesDir), { voice: options.voice, model, ...(Number.isFinite(speed) && speed > 0 ? { speed } : {}) });
  const fillers = new RealtimeFillerBank(factory, store);
  await fillers.warmUp();
  options.fillers = fillers;

  console.log(`Replaying ${calls.length} real call(s) through ${model}: about ${Math.round(totalSeconds / 60)} minute(s) of calls, one at a time, at real-time speed.`);
  const results: CallResult[] = [];
  const total = emptyUsage();
  for (const call of calls) {
    const run = await runCall(options, call.labels);
    const result = resultOf(call, run);
    results.push(result);
    mergeUsage(total, run.usage);
    printCall(result, argv.includes('--verbose'));
  }

  const gaps = results.flatMap((result) => result.turns.map((turn) => turn.gapMs).filter((gap): gap is number => gap !== null));
  console.log(
    `\n${results.filter((result) => result.clean).length} of ${results.length} calls clean  ·  gap median ${secs(median(gaps))} over ${gaps.length} replies  ·  ` +
      `sorry ×${results.reduce((n, result) => n + result.apologies, 0)}  ·  calls with a detail asked past the limit: ${results.filter((result) => result.overLimit.length > 0).length}`,
  );
  console.log(`Tokens: ${describeUsage(total)}`);
  console.log(prices ? `Cost, at the prices in .env: about US$${estimateCost(total, prices).toFixed(2)} (Deepgram and the judge not counted)` : 'No REALTIME_PRICE_* in .env: no cost estimate.');

  mkdirSync(RESULTS_DIR, { recursive: true });
  const file = join(RESULTS_DIR, `regress-${label}.json`);
  writeFileSync(file, JSON.stringify({ label, model, at: new Date().toISOString(), results }, null, 2));
  console.log(`Saved to ${file}`);

  const against = value('--compare');
  if (against) {
    const other = join(RESULTS_DIR, `regress-${against}.json`);
    if (!existsSync(other)) console.log(`\nNothing to compare with: ${other} does not exist.`);
    else compare(results, (JSON.parse(readFileSync(other, 'utf8')) as { results: CallResult[] }).results, against);
  }
  process.exit(0);
}

main().catch((error: unknown) => fail(error instanceof Error ? (error.stack ?? error.message) : String(error)));
