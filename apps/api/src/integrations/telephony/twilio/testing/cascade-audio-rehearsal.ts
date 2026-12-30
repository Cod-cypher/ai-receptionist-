/**
 * The rehearsal that uses sound (9 December 2026). Text rehearsal cannot make a noise, a cut-off, a filler or a
 * silence, so real calls kept finding them. This one feeds 8 kHz caller audio to the cascade gateway at real speed,
 * as Twilio would (media frames in, media, marks and clears out, the marks echoed as the audio is played), keeps what
 * the receptionist played and when, and counts the same six things on every run (`audio-rehearsal/counts.ts`).
 *
 * Two sources of audio:
 *
 *   --calls all | <id> <id>     the caller audio kept with each cascade call's journal, at its own timing
 *   --personas a h call-6ab9104e --noise 1,2,3 [--interrupt]
 *                               a talking caller (`cascade-rehearsal.ts`), its lines said by a voice model, with a
 *                               noise bed and wordless bursts while the receptionist speaks (`audio-rehearsal/noise.ts`)
 *
 * A replayed call cannot react: the caller says what they said on the day, when they said it, whatever the
 * receptionist now says. That tests stopping, resuming, fillers and turn ends; it does not test whether a changed
 * reply would have gone down better. The personas react, but speak more cleanly than a person.
 *
 *   --out <dir>       each run's journal and both sides' audio, and counts.json
 *   --jev             Jev judges the caller's lines (TYPESAFE_API_KEY), in place of the rules
 *   --silent-voice    a stand-in voice that makes no sound and costs nothing (for working on stopping)
 *   --parallel <n>    runs at once (default 3)
 *   --label           caller lines with no kind in turn-kinds.json are labelled by the reliable model, and kept
 *
 * Costs Deepgram's minutes, the models' tokens and the voice's characters: about 3 to 7 US cents a replayed call,
 * about 8 a persona run.
 */

import '../../../../database/load-env';

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { Logger } from '@nestjs/common';

import { ACK_LINES, FIXED_LINES } from '../../../cascade/cascade-prompt';
import { GO_ON_LINE } from '../../../cascade/fragments';
import { LineBank, lineVoiceOf } from '../../../cascade/line-bank';
import { OpenRouterVoice } from '../../../cascade/openrouter-voice';
import { createCascadeModels, createTextModel, readTextModelProvider } from '../../../cascade/text-model.factory';
import type { TextModel } from '../../../cascade/text-model';
import type { CascadeVoice } from '../../../cascade/voice';
import type { CallJudge } from '../../../judgment/judgment.interface';
import { createCallJudge } from '../../../judgment/judgment.module';
import { RulesJudge } from '../../../judgment/rules.judge';
import { EVAL_CONFIG, InMemoryCallSession, PlaybackSocket } from '../../../realtime/eval/harness';
import { FILLER_LINES } from '../../../realtime/filler-bank';
import { mulawOfWav } from '../../../realtime/journal/caller-audio';
import { createLineStore } from '../../../realtime/line-store';
import { createLiveWordsProvider } from '../../../realtime/live-words';
import { NOT_CAUGHT_LINE, SILENCE_CHECK_LINE } from '../../../realtime/spoken-lines';
import { TurnModels } from '../../../realtime/turn-models';
import { CLERK_LINES, CascadeVoiceGateway, DEFAULT_CASCADE_SETTINGS } from '../cascade-voice.gateway';
import { COUNT_NAMES, countCall, countsLine, readCall, readEntries, type Counts, type Entry, type Truth } from './audio-rehearsal/counts';
import { BEDS, TV_TEXT, realSounds, type NoiseLevel, type NoiseSources } from './audio-rehearsal/noise';
import { RehearsalSink } from './audio-rehearsal/sink';
import { checkCaller, checksDetail, checksLine, type CallerChecks } from './audio-rehearsal/caller-checks';
import { kindOfLine, labelLines } from './audio-rehearsal/turn-kinds';
import { TimedVoice } from './cascade-audio-replay';
import { SCENARIOS, callScenarios, rehearse } from './cascade-rehearsal';

const JOURNALS = process.env.CALL_JOURNAL_DIR ?? 'C:/Users/mones/call-journals';
const GREETING = 'Thanks for calling Liberty Towing. How can I help?';
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, Math.max(0, ms)));
const INTERRUPT_TEXT = 'Hold on, hold on, wait a second, I need to ask you something first.';

export interface RunResult {
  name: string;
  source: 'call' | 'persona';
  noise?: { level: NoiseLevel; bed: string };
  counts: Counts;
  checks?: CallerChecks;
  /** Each caller turn answered: its words, what was said to it, and the wait from the caller's last sound. */
  replies: Array<{ turn: number; words: string; said: string; waitMs: number | null }>;
  pass?: boolean;
  failures?: string[];
  score?: Record<string, unknown>;
  run?: number;
}

/** The cascade calls with caller audio kept: their journals. */
export function cascadeCalls(): Array<{ id: string; jsonl: string; wav: string }> {
  const out: Array<{ id: string; jsonl: string; wav: string }> = [];
  for (const name of readdirSync(JOURNALS).filter((one) => one.endsWith('.jsonl')).sort()) {
    const jsonl = join(JOURNALS, name);
    const wav = jsonl.replace(/\.jsonl$/, '.wav');
    let head = '';
    try {
      head = readFileSync(jsonl, 'utf8').slice(0, 800);
      readFileSync(wav).subarray(0, 4);
    } catch {
      continue;
    }
    if (head.includes('"pipeline":"cascade"')) out.push({ id: name.slice(0, 8), jsonl, wav });
  }
  return out;
}

export function repliesOf(entries: readonly Entry[]): RunResult['replies'] {
  const call = readCall(entries);
  const waits = new Map<number, number>();
  for (const event of call.events) if (event.type === 'TURN_TIMING') waits.set(Number(event.payload.turn), Number((event.payload.fromLastSoundMs as Record<string, number> | undefined)?.firstFrameSent ?? Number.NaN));
  const byTurn = new Map<number, string[]>();
  for (const event of call.events) {
    if (event.type !== 'AI_RESPONSE' || event.payload.kind === 'filler' || event.payload.kind === 'greeting') continue;
    const turn = Number(event.payload.turn ?? 0);
    const heard = String(event.payload.heard ?? '');
    if (heard) byTurn.set(turn, [...(byTurn.get(turn) ?? []), `${heard}${event.payload.stopped ? ` [${String(event.payload.stopped)}]` : ''}`]);
  }
  return [...byTurn].sort(([a], [b]) => a - b).map(([turn, said]) => ({ turn, words: call.turns.find((one) => one.turn === turn)?.words ?? '', said: said.join(' / '), waitMs: Number.isFinite(waits.get(turn)) ? Math.round(waits.get(turn)!) : null }));
}

interface Rig {
  turnModels: TurnModels | null;
  voice: CascadeVoice;
  bank: LineBank | null;
  recorded: Set<string>;
  judge: () => CallJudge;
  out: string | null;
  labelModel: TextModel | null;
  grader: TextModel | null;
}

/** One kept call's caller audio, played to the gateway as it was said. */
async function replayCall(call: { id: string; jsonl: string; wav: string }, rig: Rig): Promise<RunResult> {
  const mulaw = mulawOfWav(readFileSync(call.wav));
  const original = readCall(readEntries(readFileSync(call.jsonl, 'utf8')));
  const truth: Truth = {
    speech: original.turns.filter((turn) => turn.words).map((turn) => ({ fromMs: turn.fromMs, toMs: turn.lastSpeechMs, text: turn.words })),
    noise: original.turns.filter((turn) => !turn.words && !turn.joined).map((turn) => ({ fromMs: turn.fromMs, toMs: turn.lastSpeechMs })),
  };
  const env = process.env;
  let turn = 0;
  const session = new InMemoryCallSession(() => turn, rig.judge(), EVAL_CONFIG);
  const backend = {
    applyIntakeOperation: (...args: Parameters<InMemoryCallSession['applyIntakeOperation']>) => {
      const callerTurn = (args[3] as { callerTurn?: number } | undefined)?.callerTurn;
      if (typeof callerTurn === 'number') turn = Math.max(turn, callerTurn);
      return session.applyIntakeOperation(...args);
    },
    judgeCallerLine: (...args: Parameters<InMemoryCallSession['judgeCallerLine']>) => session.judgeCallerLine(...args),
    judgeReply: (...args: Parameters<InMemoryCallSession['judgeReply']>) => session.judgeReply(...args),
    recordLateDetail: (...args: Parameters<InMemoryCallSession['recordLateDetail']>) => session.recordLateDetail(...args),
    appendAiTranscriptLine: () => session.appendAiTranscriptLine(),
    logCallEvent: (...args: Parameters<InMemoryCallSession['logCallEvent']>) => session.logCallEvent(...args),
    handleEvent: (...args: Parameters<InMemoryCallSession['handleEvent']>) => session.handleEvent(...args),
  };
  const businessConfig = { load: async () => ({ flow: EVAL_CONFIG, defaultRegionPrefix: '+1' }) };
  const models = createCascadeModels({ provider: readTextModelProvider(env.CASCADE_TEXT_MODEL), openaiApiKey: env.OPENAI_API_KEY, anthropicApiKey: env.ANTHROPIC_API_KEY, openrouterApiKey: env.OPENROUTER_API_KEY, replyModel: env.CASCADE_REPLY_MODEL, extractModel: env.CASCADE_EXTRACT_MODEL, extractProvider: env.CASCADE_EXTRACT_PROVIDER ? readTextModelProvider(env.CASCADE_EXTRACT_PROVIDER) : undefined, leadModel: env.CASCADE_LEAD_MODEL, openaiModel: env.CASCADE_OPENAI_MODEL, anthropicModel: env.CASCADE_ANTHROPIC_MODEL });
  const lines = rig.bank ?? { get: (text: string) => (rig.recorded.has(text) ? Buffer.alloc(text.length * 62 * 8, 0xff) : null), has: (text: string) => rig.recorded.has(text), make: async () => undefined };
  const transcriber = createLiveWordsProvider({ setting: 'deepgram', deepgramApiKey: env.DEEPGRAM_API_KEY, deepgramModel: env.DEEPGRAM_MODEL });
  const name = `replay-${call.id}`;
  const sink = new RehearsalSink(rig.out, name);
  const voice = rig.voice instanceof TimedVoice ? new TimedVoice() : new OpenRouterVoice({ apiKey: env.OPENROUTER_API_KEY!, model: env.CASCADE_VOICE_MODEL || undefined, voice: env.CASCADE_VOICE_ID || undefined, primeSpeech: true });
  const gateway = new CascadeVoiceGateway(backend as never, businessConfig as never, models.reply, voice, lines as never, transcriber, null, rig.turnModels, null, sink, { ...DEFAULT_CASCADE_SETTINGS, lead: env.CASCADE_LEAD === 'model' ? 'model' : 'clerk' }, models.extract, models.lead);
  const line = new PlaybackSocket(1);
  gateway.handleConnection(line as never);
  line.fromTwilio({ event: 'start', streamSid: `MZ${name}`, start: { callSid: `CA${name}`, customParameters: { businessId: 'replay', callId: name, greeting: GREETING, callerNumber: '+12145550123' } } });

  // The caller's audio at the pace it was said: 20 ms a frame, held to the clock.
  const began = Date.now();
  for (let at = 0; at < mulaw.length && !line.closed; at += 160) {
    const due = began + at / 8;
    if (due > Date.now()) await sleep(due - Date.now());
    line.fromTwilio({ event: 'media', media: { payload: mulaw.subarray(at, at + 160).toString('base64') } });
  }
  // The call's own end: the caller hung up as the audio ran out.
  if (!line.closed) {
    line.fromTwilio({ event: 'stop' });
    line.close();
  }
  await sleep(2_500);
  const entries = (sink.last?.entries ?? []) as unknown as Entry[];
  if (rig.labelModel) await labelLines(readCall(entries).turns.filter((one) => one.words).map((one) => ({ said: one.words })), rig.labelModel).catch(() => 0);
  const counts = countCall(entries, { truth, kindOf: kindOfLine });
  const checks = await checkCaller(entries, rig.grader);
  return { name: call.id, source: 'call', counts, checks, replies: repliesOf(entries) };
}

function table(results: readonly RunResult[]): string {
  const rows = [`run | ${COUNT_NAMES.map(([, name]) => name).join(' | ')} | false stops | median wait`];
  for (const one of results) {
    const waits = [...one.counts.replyWaitsMs].sort((a, b) => a - b);
    rows.push(
      `${one.name}${one.noise ? ` noise ${one.noise.level} (${one.noise.bed})` : ''} | ${COUNT_NAMES.map(([key]) => (key === 'speechNotStoppedIn600' ? `${one.counts[key] as number}/${one.counts.speechOverReplies}` : String(one.counts[key]))).join(' | ')} | ${one.counts.falseStops} | ${waits.length ? `${Math.round(waits[Math.floor(waits.length / 2)]!)} ms` : '-'}${one.pass === undefined ? '' : one.pass ? ' | PASS' : ` | FAIL (${(one.failures ?? []).join('; ')})`}`,
    );
  }
  return rows.join('\n');
}

async function openrouterUsage(): Promise<number | null> {
  const key = process.env.OPENROUTER_API_KEY;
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
  if (!process.env.CASCADE_REHEARSAL_LOGS) Logger.overrideLogger(['error']);
  // A rehearsal is not a call to keep as a test.
  process.env.CASCADE_CALL_TESTS = 'off';
  const args = process.argv.slice(2);
  const valueOf = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
  const listAfter = (flag: string): string[] => {
    const at = args.indexOf(flag);
    if (at < 0) return [];
    const out: string[] = [];
    for (let i = at + 1; i < args.length && !args[i]!.startsWith('--'); i += 1) out.push(...args[i]!.split(',').filter(Boolean));
    return out;
  };
  const env = process.env;
  if (!env.DEEPGRAM_API_KEY) throw new Error('The audio rehearsal needs DEEPGRAM_API_KEY in .env.');
  const out = valueOf('--out') ? resolve(valueOf('--out')!) : null;
  if (out) {
    mkdirSync(out, { recursive: true });
    env.CASCADE_REHEARSAL_DIR = out;
  }
  const parallel = Math.max(1, Number(valueOf('--parallel') ?? 3));
  const silent = args.includes('--silent-voice') || !env.OPENROUTER_API_KEY;
  const turnModels = await TurnModels.load(resolve('.cache/models'), 2);
  const voice: CascadeVoice = silent ? new TimedVoice() : new OpenRouterVoice({ apiKey: env.OPENROUTER_API_KEY!, model: env.CASCADE_VOICE_MODEL || undefined, voice: env.CASCADE_VOICE_ID || undefined });
  const texts = [...new Set([...FIXED_LINES, SILENCE_CHECK_LINE, NOT_CAUGHT_LINE, GO_ON_LINE, ...ACK_LINES, ...Object.values(FILLER_LINES).flat(), ...CLERK_LINES, GREETING])];
  const bank = silent ? null : new LineBank(voice, createLineStore(env.AI_REALTIME_LINES_DIR || './.cache/realtime-lines', lineVoiceOf(voice.name)));
  if (bank) await bank.make(texts);
  const jev = args.includes('--jev');
  const judge = (): CallJudge => (jev ? createCallJudge({ apiKey: env.TYPESAFE_API_KEY, model: env.TYPESAFE_MODEL, timeoutMs: Number(env.TYPESAFE_TIMEOUT_MS ?? 1500), enabled: 'on' }, new Logger('CallJudge')) : new RulesJudge());
  const labelModel = args.includes('--label') && env.OPENROUTER_API_KEY ? createTextModel({ provider: 'openrouter', openrouterApiKey: env.OPENROUTER_API_KEY, openaiModel: 'gpt-5.4-mini' }) : null;
  const grader = env.OPENROUTER_API_KEY ? createTextModel({ provider: 'openrouter', openrouterApiKey: env.OPENROUTER_API_KEY, openaiModel: env.CASCADE_EXTRACT_MODEL || 'gpt-5.4-mini' }) : null;
  const rig: Rig = { turnModels, voice, bank, recorded: new Set(texts), judge, out, labelModel, grader };

  const spentBefore = await openrouterUsage();
  const jobs: Array<() => Promise<RunResult>> = [];

  const wanted = listAfter('--calls');
  if (wanted.length > 0) {
    const calls = cascadeCalls().filter((call) => wanted.includes('all') || wanted.includes(call.id));
    for (const call of calls) jobs.push(() => replayCall(call, rig));
  }

  const personas = listAfter('--personas');
  if (personas.length > 0) {
    if (silent || !bank) throw new Error('The personas need OPENROUTER_API_KEY: their lines are said by a voice model.');
    const levels = (listAfter('--noise').length ? listAfter('--noise') : ['0']).map(Number) as NoiseLevel[];
    const scenarios = [...SCENARIOS, ...callScenarios()].filter((one) => personas.includes(one.id));
    const callerModel = createTextModel({ provider: 'openrouter', openrouterApiKey: env.OPENROUTER_API_KEY!, openaiModel: env.REHEARSAL_CALLER_MODEL || 'gpt-5.4-mini' });
    const callerVoice = new OpenRouterVoice({ apiKey: env.OPENROUTER_API_KEY!, model: env.CASCADE_VOICE_MODEL || undefined, voice: env.REHEARSAL_CALLER_VOICE || 'brian' });
    const sources: NoiseSources = { real: realSounds(JOURNALS) };
    if (levels.some((level) => level > 0)) sources.tv = await new OpenRouterVoice({ apiKey: env.OPENROUTER_API_KEY!, model: env.CASCADE_VOICE_MODEL || undefined, voice: 'eric' }).synthesize(TV_TEXT);
    const interrupt = args.includes('--interrupt') ? { text: INTERRUPT_TEXT, audio: await callerVoice.synthesize(INTERRUPT_TEXT) } : undefined;
    scenarios.forEach((scenario, i) => {
      for (const level of levels) for (let run = 1; run <= Math.max(1, Number(valueOf("--runs") ?? 1)); run += 1) {
        const bed = BEDS[(i + level) % BEDS.length]!;
        jobs.push(async () => {
          const score = await rehearse(scenario, run, turnModels, bank, callerModel, callerVoice, {
            ...(level > 0 ? { noise: { plan: { level, bed, bursts: true }, sources } } : {}),
            ...(interrupt ? { interrupt } : {}),
            judge: judge(),
            tag: `-n${level}`,
            ...(labelModel ? { labelModel } : {}),
            grader,
          });
          if (out) writeFileSync(join(out, `rehearsal-${scenario.id}${run}-n${level}-transcript.txt`), score.transcript.join('\n'));
          const entries = out ? readEntries(readFileSync(join(out, `rehearsal-${scenario.id}${run}-n${level}.jsonl`), 'utf8')) : [];
          return { name: scenario.id, source: 'persona' as const, noise: { level, bed: level > 0 ? bed : 'none' }, counts: score.counts!, checks: score.checks, replies: repliesOf(entries), pass: score.pass, failures: score.failures, run, score: { ...score, transcript: undefined, counts: undefined, checks: undefined, values: undefined } };
        });
      }
    });
  }

  const results: RunResult[] = [];
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const job = jobs[next++]!;
      try {
        const result = await job();
        results.push(result);
        console.log(`${result.name}${result.noise ? ` n${result.noise.level}` : ''}: ${countsLine(result.counts)}`);
        if (result.checks) console.log(`${result.name}${result.noise ? ` n${result.noise.level}` : ''}: ${checksLine(result.checks)}`);
      } catch (error) {
        console.log(`ERROR ${(error as Error).stack ?? String(error)}`);
      }
    }
  };
  await Promise.all(Array.from({ length: parallel }, worker));
  results.sort((a, b) => a.name.localeCompare(b.name) || (a.noise?.level ?? 0) - (b.noise?.level ?? 0));
  console.log(`\n${table(results)}`);
  for (const one of results) {
    const d = one.counts.detail;
    console.log(`\n--- ${one.name}${one.noise ? ` noise ${one.noise.level}` : ''}`);
    for (const cut of d.cuts) console.log(`  cut ${cut.at}s by ${cut.by}: heard "${cut.heard}"${cut.saidAgain ? ', said again' : ', NOT said again'}`);
    for (const filler of d.fillersAfterWordless) console.log(`  filler after a wordless sound ${filler.at}s: "${filler.text}"`);
    for (const filler of d.fillerMisfits) console.log(`  filler misfit ${filler.at}s: "${filler.text}" to a ${filler.kind}: "${filler.words.slice(0, 50)}"`);
    for (const question of d.repeated) console.log(`  heard ${question.times} times: "${question.question}"`);
    for (const silence of d.silences) console.log(`  silence ${silence.ms} ms from ${silence.at}s, owed after ${silence.after}`);
    for (const speech of d.notStopped) console.log(`  not stopped ${speech.at}s: ${speech.overMs} ms of reply over "${speech.words}"`);
    console.log(`  topics heard: ${JSON.stringify(d.topicsHeard)}`);
    if (one.checks) for (const row of checksDetail(one.checks)) console.log(row);
  }
  const spentAfter = await openrouterUsage();
  const minutes = results.reduce((sum, one) => sum + one.counts.replyWaitsMs.length * 0, 0);
  void minutes;
  const spent = spentBefore !== null && spentAfter !== null ? spentAfter - spentBefore : null;
  console.log(`\nspend: OpenRouter about $${spent === null ? '?' : spent.toFixed(3)} (usage now $${spentAfter?.toFixed(3) ?? '?'}; it can lag a minute)`);
  if (out) writeFileSync(join(out, 'counts.json'), JSON.stringify({ at: new Date().toISOString(), jev, results, spentUsd: spent }, null, 1));
  process.exit(0);
}

if (require.main === module) {
  void main().catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
}
