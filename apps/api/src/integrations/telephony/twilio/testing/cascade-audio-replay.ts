/**
 * Plays a real call's recorded caller audio through the cascade path, in real
 * time, with real providers where there are keys for them:
 *
 *   Deepgram          real (DEEPGRAM_API_KEY)
 *   turn models       real: Silero and Smart Turn from .cache/models
 *   text models       real, as the API builds them (CASCADE_TEXT_MODEL, CASCADE_REPLY_MODEL, CASCADE_EXTRACT_MODEL)
 *   voice             as the API builds it: OpenRouter (CASCADE_VOICE_MODEL, CASCADE_VOICE_ID) with OPENROUTER_API_KEY,
 *                     ElevenLabs with CASCADE_VOICE_PROVIDER=elevenlabs; with neither key, a stand-in whose first
 *                     audio comes 300 ms after its words and is as long as the words take to say. Silent.
 *   fixed lines       the takes the API recorded in that voice (AI_REALTIME_LINES_DIR); stand-ins for the stand-in
 *   backend           the real intake rules, in memory
 *   Twilio            a line that plays what it is sent at real speed and echoes marks
 *
 *   npx tsx src/integrations/telephony/twilio/testing/cascade-audio-replay.ts 073065aa d16a64b4 7a0baa79
 *
 * The caller's audio is what they said to the old receptionist, at the times
 * they said it: the new path's replies fall in other places, so the caller
 * may seem to talk over one, or not to answer it. Each turn's stages are
 * printed beside the old path's figures for the same call, with the details
 * each path saved. Costs Deepgram's minutes and the model's tokens.
 */

import '../../../../database/load-env';

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { Logger } from '@nestjs/common';

import { ACK_LINES, CASCADE_TOOLS, FIXED_LINES } from '../../../cascade/cascade-prompt';
import { ElevenLabsVoice } from '../../../cascade/elevenlabs-voice';
import { LineBank, lineVoiceOf } from '../../../cascade/line-bank';
import { OpenRouterVoice } from '../../../cascade/openrouter-voice';
import { createCascadeModels, readTextModelProvider } from '../../../cascade/text-model.factory';
import { createLineStore } from '../../../realtime/line-store';
import type { CascadeVoice, VoiceCallbacks, VoiceSession } from '../../../cascade/voice';
import { RulesJudge } from '../../../judgment/rules.judge';
import { EVAL_CONFIG, InMemoryCallSession, PlaybackSocket } from '../../../realtime/eval/harness';
import { FILLER_LINES } from '../../../realtime/filler-bank';
import { mulawOfWav } from '../../../realtime/journal/caller-audio';
import { MemoryJournalSink } from '../../../realtime/journal/call-journal';
import { createLiveWordsProvider } from '../../../realtime/live-words';
import { NOT_CAUGHT_LINE, SILENCE_CHECK_LINE } from '../../../realtime/spoken-lines';
import { TurnModels } from '../../../realtime/turn-models';
import { GO_ON_LINE } from '../../../cascade/fragments';
import { CLERK_LINES, CascadeVoiceGateway, DEFAULT_CASCADE_SETTINGS } from '../cascade-voice.gateway';

void CASCADE_TOOLS;
const JOURNALS = process.env.CALL_JOURNAL_DIR ?? 'C:/Users/mones/call-journals';
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, Math.max(0, ms)));

/** The stand-in voice: its first audio 300 ms after the words, 62 ms of audio a character, arriving at three times real speed. */
export class TimedVoice implements CascadeVoice {
  readonly name = 'stand-in:timed:voice';
  characters = 0;
  open(callbacks: VoiceCallbacks): VoiceSession {
    const timers = new Map<string, NodeJS.Timeout[]>();
    const until = new Map<string, number>();
    const ended = new Set<string>();
    const self = this;
    const finish = (id: string) => {
      const at = until.get(id) ?? Date.now();
      const timer = setTimeout(() => {
        timers.delete(id);
        callbacks.onDone(id);
      }, Math.max(0, at - Date.now()) + 20);
      timers.set(id, [...(timers.get(id) ?? []), timer]);
    };
    return {
      get characters() {
        return self.characters;
      },
      speak(id, text) {
        self.characters += text.length;
        const ms = text.length * 62;
        const begin = Math.max(Date.now() + (until.has(id) ? 100 : 300), until.get(id) ?? 0);
        until.set(id, begin + ms / 3);
        const list = timers.get(id) ?? [];
        for (let i = 0; i * 200 < ms; i += 1) {
          list.push(setTimeout(() => callbacks.onAudio(id, Buffer.alloc(Math.round(Math.min(200, ms - i * 200) * 8), 0xff)), begin + (i * 200) / 3 - Date.now()));
        }
        timers.set(id, list);
        if (ended.has(id)) finish(id);
      },
      end(id) {
        ended.add(id);
        finish(id);
      },
      cancel(id) {
        for (const timer of timers.get(id) ?? []) clearTimeout(timer);
        timers.delete(id);
      },
      close() {
        for (const list of timers.values()) for (const timer of list) clearTimeout(timer);
        timers.clear();
      },
    };
  }
  async synthesize(text: string): Promise<Buffer> {
    return Buffer.alloc(text.length * 62 * 8, 0xff);
  }
}

interface OldTurn {
  turn: number;
  endedMs: number;
  voiceMs: number | null;
}

function oldPath(journal: string): { turns: OldTurn[]; collected: Record<string, unknown>; said: string[] } {
  const turns: OldTurn[] = [];
  let collected: Record<string, unknown> = {};
  const said: string[] = [];
  for (const line of journal.split('\n')) {
    if (!line.includes('"TURN_TIMING"') && !line.includes('"collected"') && !line.includes('"AI_RESPONSE"')) continue;
    try {
      const entry = JSON.parse(line) as { data?: { args?: { type?: string; payload?: Record<string, unknown> }; value?: { output?: { state?: { collected?: Record<string, unknown> } } } } };
      const args = entry.data?.args;
      if (args?.type === 'TURN_TIMING' && args.payload) turns.push({ turn: Number(args.payload.turn), endedMs: Number(args.payload.endedMs), voiceMs: typeof args.payload.voiceMs === 'number' ? args.payload.voiceMs : null });
      if (args?.type === 'AI_RESPONSE' && args.payload && !args.payload.filler) said.push(String(args.payload.heard ?? args.payload.text ?? ''));
      const state = entry.data?.value?.output?.state;
      if (state?.collected) collected = state.collected;
    } catch {
      // A line that is not one entry: skipped.
    }
  }
  return { turns, collected, said };
}

const median = (values: number[]) => (values.length === 0 ? null : [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!);

async function replay(id: string, turnModels: TurnModels | null): Promise<void> {
  const files = readdirSync(JOURNALS).filter((name) => name.startsWith(id));
  const wav = files.find((name) => name.endsWith('.wav') && !name.endsWith('-receptionist.wav'));
  const jsonl = files.find((name) => name.endsWith('.jsonl'));
  if (!wav || !jsonl) {
    console.log(`\n${id}: no recorded caller audio or journal in ${JOURNALS}`);
    return;
  }
  const mulaw = mulawOfWav(readFileSync(join(JOURNALS, wav)));
  const old = oldPath(readFileSync(join(JOURNALS, jsonl), 'utf8'));
  console.log(`\n=== ${id}: ${Math.round(mulaw.length / 8000)} s of caller audio`);

  let turn = 0;
  const session = new InMemoryCallSession(() => turn, new RulesJudge(), EVAL_CONFIG);
  const backend = {
    applyIntakeOperation: (...args: Parameters<InMemoryCallSession['applyIntakeOperation']>) => {
      const callerTurn = (args[3] as { callerTurn?: number } | undefined)?.callerTurn;
      if (typeof callerTurn === 'number') turn = Math.max(turn, callerTurn);
      return session.applyIntakeOperation(...args);
    },
    judgeCallerLine: (...args: Parameters<InMemoryCallSession['judgeCallerLine']>) => session.judgeCallerLine(...args),
    appendAiTranscriptLine: () => session.appendAiTranscriptLine(),
    logCallEvent: (...args: Parameters<InMemoryCallSession['logCallEvent']>) => session.logCallEvent(...args),
    handleEvent: (...args: Parameters<InMemoryCallSession['handleEvent']>) => session.handleEvent(...args),
  };
  const businessConfig = { load: async () => ({ flow: EVAL_CONFIG, defaultRegionPrefix: '+1' }) };
  const env = process.env;
  const models = createCascadeModels({ provider: readTextModelProvider(env.CASCADE_TEXT_MODEL), openaiApiKey: env.OPENAI_API_KEY, anthropicApiKey: env.ANTHROPIC_API_KEY, openrouterApiKey: env.OPENROUTER_API_KEY, replyModel: env.CASCADE_REPLY_MODEL, extractModel: env.CASCADE_EXTRACT_MODEL, extractProvider: env.CASCADE_EXTRACT_PROVIDER ? readTextModelProvider(env.CASCADE_EXTRACT_PROVIDER) : undefined, openaiModel: env.CASCADE_OPENAI_MODEL, anthropicModel: env.CASCADE_ANTHROPIC_MODEL });
  const model = models.reply;
  const voice: CascadeVoice =
    env.CASCADE_VOICE_PROVIDER === 'elevenlabs' && env.ELEVENLABS_API_KEY && env.ELEVENLABS_VOICE_ID
      ? new ElevenLabsVoice({ apiKey: env.ELEVENLABS_API_KEY, voiceId: env.ELEVENLABS_VOICE_ID, model: env.ELEVENLABS_MODEL || undefined })
      : env.CASCADE_VOICE_PROVIDER !== 'elevenlabs' && env.OPENROUTER_API_KEY
        ? new OpenRouterVoice({ apiKey: env.OPENROUTER_API_KEY, model: env.CASCADE_VOICE_MODEL || undefined, voice: env.CASCADE_VOICE_ID || undefined, primeSpeech: true })
        : new TimedVoice();
  const greeting = 'Thanks for calling Liberty Towing. How can I help?';
  // What the API records as it starts (the gateway's `makeLines`), the clerk's lines with them (item 14).
  const texts = [...new Set([...FIXED_LINES, SILENCE_CHECK_LINE, NOT_CAUGHT_LINE, GO_ON_LINE, ...ACK_LINES, ...Object.values(FILLER_LINES).flat(), ...CLERK_LINES, greeting])];
  const recorded = new Set<string>(texts);
  // A real voice plays the takes the API recorded in it (made here if missing); the stand-in plays silence as long.
  const bank = voice instanceof TimedVoice ? null : new LineBank(voice, createLineStore(env.AI_REALTIME_LINES_DIR || './.cache/realtime-lines', lineVoiceOf(voice.name)));
  if (bank) await bank.make([...recorded]);
  const lines = bank ?? { get: (text: string) => (recorded.has(text) ? Buffer.alloc(text.length * 62 * 8, 0xff) : null), has: (text: string) => recorded.has(text), make: async () => undefined };
  const transcriber = createLiveWordsProvider({ setting: 'deepgram', deepgramApiKey: process.env.DEEPGRAM_API_KEY, deepgramModel: process.env.DEEPGRAM_MODEL });
  const sink = new MemoryJournalSink();
  const gateway = new CascadeVoiceGateway(backend as never, businessConfig as never, model, voice, lines as never, transcriber, null, turnModels, null, sink, DEFAULT_CASCADE_SETTINGS, models.extract);
  const line = new PlaybackSocket(1);
  gateway.handleConnection(line as never);
  line.fromTwilio({ event: 'start', streamSid: 'MZreplay', start: { callSid: `CAreplay-${id}`, customParameters: { businessId: 'replay', callId: `replay-${id}`, greeting, callerNumber: '+18174098408' } } });

  // The caller's audio at the pace it was said: 20 ms a frame, held to the clock.
  const began = Date.now();
  for (let at = 0; at < mulaw.length && !line.closed; at += 160) {
    const due = began + at / 8;
    if (due > Date.now()) await sleep(due - Date.now());
    line.fromTwilio({ event: 'media', media: { payload: mulaw.subarray(at, at + 160).toString('base64') } });
  }
  await sleep(6_000);
  if (!line.closed) {
    line.fromTwilio({ event: 'stop' });
    line.close();
  }
  await sleep(1_500);

  const journal = sink.last;
  // CASCADE_REPLAY_JOURNAL=<dir>: the replay's own journal, one entry a line, to read decision by decision.
  if (process.env.CASCADE_REPLAY_JOURNAL && journal) {
    mkdirSync(process.env.CASCADE_REPLAY_JOURNAL, { recursive: true });
    writeFileSync(join(process.env.CASCADE_REPLAY_JOURNAL, `${id}-replay.jsonl`), journal.entries.map((entry) => JSON.stringify(entry)).join('\n'));
  }
  const words = new Map<number, string>();
  for (const entry of journal?.entries ?? []) if (entry.source === 'cascade' && entry.name === 'words') words.set(Number((entry.data as { turn: number }).turn), String((entry.data as { words: string }).words));
  const timings = session.events.filter((event) => event.type === 'TURN_TIMING').map((event) => event.payload as { turn: number; path: string; fromLastSoundMs: Record<string, number | undefined>; ackPlayed?: number; early?: string; stored?: boolean });
  const show = (value: number | undefined) => (value === undefined ? '    -' : String(Math.round(value)).padStart(5));
  console.log(`  voice: ${voice.name}; replies: ${model.name}; details: ${models.extract.name}`);
  console.log('  turn | path        | end words clerk text1 sent1 voice frame   ack early     | old: end  voice | words');
  for (const timing of timings) {
    const s = timing.fromLastSoundMs;
    const was = old.turns.find((one) => one.turn === timing.turn);
    console.log(`  ${String(timing.turn).padStart(4)} | ${timing.path.padEnd(11)} | ${show(s.turnEnd)}${show(s.wordsIn)}${show(s.clerkDone)}${show(s.modelFirstText)}${show(s.firstSentenceApproved)}${show(s.voiceFirstAudio)}${show(s.firstFrameSent)} ${show(timing.ackPlayed)} ${(timing.early ?? '-').padEnd(9)} | ${show(was?.endedMs)} ${show(was?.voiceMs ?? undefined)} | "${(words.get(timing.turn) ?? '').slice(0, 60)}"`);
  }
  const frames = timings.map((one) => one.fromLastSoundMs.firstFrameSent).filter((ms): ms is number => typeof ms === 'number');
  const oldVoice = old.turns.map((one) => one.voiceMs).filter((ms): ms is number => typeof ms === 'number');
  console.log(`  median last sound -> first audio: new ${median(frames)} ms (${frames.length} turns), old ${median(oldVoice)} ms (${oldVoice.length} turns)`);
  // By path (brief D): how many turns took each, and each one's median to first sound (the acknowledgement's, where one played).
  const paths = new Map<string, number[]>();
  for (const one of timings) {
    const first = Math.min(...[one.fromLastSoundMs.firstFrameSent, one.ackPlayed].filter((ms): ms is number => typeof ms === 'number'));
    paths.set(one.path, [...(paths.get(one.path) ?? []), ...(Number.isFinite(first) ? [first] : [])]);
  }
  const counts = new Map<string, number>();
  for (const one of timings) counts.set(one.path, (counts.get(one.path) ?? 0) + 1);
  console.log(`  paths: ${[...counts].map(([path, n]) => `${path} ${n} of ${timings.length} (first sound median ${median(paths.get(path) ?? []) ?? '-'} ms)`).join('; ')}`);
  // Item 19: the turns answered from stored audio (a recording first), of those answered at all.
  const answered = timings.filter((one) => one.stored !== undefined);
  const stored = answered.filter((one) => one.stored).length;
  console.log(`  stored audio first: ${stored} of ${answered.length} answered turns (${answered.length ? Math.round((100 * stored) / answered.length) : 0} %)`);
  const early = timings.filter((one) => one.early);
  console.log(`  early reply (B): kept ${early.filter((one) => one.early === 'kept').length}, restarted ${early.filter((one) => one.early === 'restarted').length}, of ${timings.filter((one) => one.path === 'model').length} model turns; acknowledgements (C): ${timings.filter((one) => one.ackPlayed !== undefined).length}, median ${median(timings.map((one) => one.ackPlayed).filter((ms): ms is number => typeof ms === 'number')) ?? '-'} ms`);
  const all = [...frames];
  const p90 = all.length ? [...all].sort((a, b) => a - b)[Math.min(all.length - 1, Math.ceil(all.length * 0.9) - 1)] : null;
  console.log(`  REPLAY_SUMMARY ${JSON.stringify({ id, frames, p90, stored, answered: answered.length, paths: Object.fromEntries([...paths].map(([path, list]) => [path, { n: counts.get(path), firstSound: list }])), early: early.map((one) => one.early), acks: timings.map((one) => one.ackPlayed).filter((ms) => ms !== undefined) })}`);
  console.log('  receptionist said (new path):');
  for (const said of session.events.filter((event) => event.type === 'AI_RESPONSE')) {
    const payload = said.payload as { kind?: string; heard?: string; text?: string; stopped?: string | null; turn?: number };
    if (payload.kind === 'filler') continue;
    console.log(`    [${payload.turn}] ${payload.kind}: ${payload.heard || payload.text}${payload.stopped ? ` (${payload.stopped})` : ''}`);
  }
  const values = session.context.values as Record<string, unknown>;
  const keys = [...new Set([...Object.keys(old.collected), ...Object.keys(values)])].filter((key) => key !== 'customerPhone');
  console.log('  details saved: new | old');
  for (const key of keys) console.log(`    ${key}: ${JSON.stringify(values[key] ?? null)} | ${JSON.stringify(old.collected[key] ?? null)}`);
  console.log(`  confirmed: ${Boolean(session.context.detailsConfirmed)}; lead: ${session.leadCreatedAtTurn !== null}; usage: ${JSON.stringify(session.events.find((event) => event.type === 'AI_USAGE')?.payload ?? null)}`);
}

async function main(): Promise<void> {
  if (!process.env.CASCADE_REPLAY_LOGS) Logger.overrideLogger(['error']);
  const ids = process.argv.slice(2);
  const turnModels = await TurnModels.load(resolve('.cache/models'), 2);
  for (const id of ids) await replay(id, turnModels);
  process.exit(0);
}

if (require.main === module) {
  void main().catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
}
