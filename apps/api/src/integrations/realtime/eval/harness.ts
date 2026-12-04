/**
 * Runs one scripted call through the production realtime gateway.
 *
 * Only the edges are simulated: Twilio is a socket that plays audio back at
 * (sped-up) real time and echoes playback marks, and the database is an
 * in-memory store running the real intake rules. The gateway, prompt, tools
 * and gpt-realtime session are the ones a real call uses — so the benchmark
 * measures what ships, not a re-implementation of it.
 */

import 'reflect-metadata';
import { EventEmitter } from 'node:events';
import { ConversationState, type BusinessFacts } from '@towai/shared';

import { applyIntake, type IntakeOperation } from '../../../conversation/intake';
import { judgeForTraced } from '../../../conversation/judge-for';
import { reduce } from '../../../conversation/state-machine';
import { DEFAULT_FLOW_LIMITS, initialContext, type ConversationContext, type Effect, type FlowConfig, type TurnInput } from '../../../conversation/types';
import type { CallJudge } from '../../judgment/judgment.interface';
import { NoopJudge } from '../../judgment/noop.judge';
import { ANSWERED_FLOOR, MOVE_CONFIDENCE_FLOOR } from '../../judgment/typesafe-questions';
import { RealtimeVoiceGateway } from '../../telephony/twilio/realtime-voice.gateway';
import type { RealtimeFillerBank } from '../filler-bank';
import type { JournalSink } from '../journal/call-journal';
import { createLiveWordsProvider } from '../live-words';
import {
  OpenAiRealtimeConversation,
  type NoiseReduction,
  type RealtimeConversationCallbacks,
  type RealtimeConversationFactory,
  type ReasoningEffort,
  type TurnDetectionMode,
  type TurnEagerness,
} from '../openai-realtime-conversation';
import { addResponseUsage, addTranscriptionUsage, emptyUsage, type UsageTotals } from '../usage';

export const EVAL_FACTS: BusinessFacts = {
  name: 'Liberty Towing',
  phone: null,
  website: null,
  address: null,
  serviceAreas: ['Dallas', 'Fort Worth', 'Arlington'],
  services: ['Local towing', 'Heavy-duty towing', 'Jump starts', 'Lockouts'],
  businessHoursText: 'Open 24 hours, 7 days a week',
  isOpenNow: true,
  pricingInfo: null,
  emergencyContact: null,
  faq: [],
  tone: 'friendly',
  businessInstructions: null,
};
export const EVAL_CONFIG: FlowConfig = { facts: EVAL_FACTS, greeting: null, fallbackBehavior: 'callback', ...DEFAULT_FLOW_LIMITS };
export const EVAL_CALLER = '+18174098408';
export const EVAL_GREETING = 'Thanks for calling Liberty Towing. How can I help?';

type IntakeMeta = Parameters<typeof applyIntake>[3];

export interface OpRecord {
  turn: number;
  op: IntakeOperation;
  output: Record<string, unknown>;
}

export interface TurnRecord {
  caller: string;
  /**
   * What the caller heard of the receptionist, in order, from the gateway's
   * own record of each line: a reply dropped before its first audio is left
   * out, a stopped one is cut to what played, and fillers and the greeting
   * are not replies. This is what is scored. On the first live check of the
   * caller-words hook, the reply it replaced was scored as a repeat of the
   * one that replaced it, though the caller never heard it.
   */
  replies: string[];
  /** Everything the model generated in reply, heard or not, in order: the trail. */
  generated?: string[];
  /** Backend state once the receptionist had finished replying. */
  stateAfter: ConversationContext;
}

export interface RunRecord {
  turns: TurnRecord[];
  ops: OpRecord[];
  events: Array<{ type: string; payload?: unknown; turn: number }>;
  finalContext: ConversationContext;
  /** The caller turn during which the lead was created, or null. */
  leadCreatedAtTurn: number | null;
  usage: UsageTotals;
  errors: string[];
  /** OpenAI's rate limit cut the session short: a fact about the account, not the receptionist. */
  rateLimited: boolean;
  durationMs: number;
  /** Caller turn end (audio committed) to the first audio of the reply, per turn. */
  replyLatencyMs: number[];
  /**
   * The end of the caller's line to the end of their turn: the turn detector's
   * share of the wait. Only for turns ended after the whole line was sent. The
   * detector works in audio time, so at a playback speed above 1 this is
   * shorter than on a real call.
   */
  endpointMs: number[];
  /** The end of the caller's line to the first audio of the reply: what the caller waits. */
  lastWordToReplyMs: number[];
}

/** CallSessionService for one call, in memory, running the real intake rules. */
export class InMemoryCallSession {
  context: ConversationContext = initialContext({ customerPhone: EVAL_CALLER });
  readonly ops: OpRecord[] = [];
  readonly events: RunRecord['events'] = [];
  ended = false;
  leadCreatedAtTurn: number | null = null;

  constructor(
    private readonly turn: () => number,
    private readonly judge: CallJudge,
    /** The business's flow settings. Default: the eval's. A simulated call gives its own to reach a limit sooner. */
    private readonly config: FlowConfig = EVAL_CONFIG,
  ) {}

  private async apply(op: IntakeOperation, meta: IntakeMeta & { judge?: boolean } = {}) {
    const { judge, ...options } = meta;
    // The same judgment step CallSessionService takes, so the eval measures what ships.
    const { judgments, asked } =
      judge === false
        ? { judgments: {}, asked: [] }
        : await judgeForTraced(this.judge, this.context, op, { knownAreas: EVAL_FACTS.serviceAreas, defaultRegionPrefix: '+1', ...(options.cascade ? { cascade: true } : {}) });
    const result = applyIntake(this.context, op, this.config, {
      defaultRegionPrefix: '+1',
      emergencyNumber: '911',
      knownAreas: EVAL_FACTS.serviceAreas,
      judgments,
      judged: asked,
      ...options,
    });
    this.context = result.context;
    this.record(result.effects);
    if (result.ended) this.ended = true;
    return result;
  }

  private record(effects: readonly Effect[]): void {
    for (const effect of effects) {
      if (effect.type === 'LOG_EVENT') this.events.push({ type: effect.event, payload: effect.payload, turn: this.turn() });
      if (effect.type === 'CREATE_LEAD' && this.leadCreatedAtTurn === null) this.leadCreatedAtTurn = this.turn();
    }
  }

  /** As CallSessionService does: a caller line is judged beside the call and folded in when ready. */
  async judgeCallerLine(_businessId: string, _callId: string, text: string): Promise<IntakeOperation | null> {
    if (this.ended) return null;
    const { judgments, asked } = await judgeForTraced(this.judge, this.context, { kind: 'caller_speech', text }, { knownAreas: EVAL_FACTS.serviceAreas });
    return Object.keys(judgments).length > 0 || asked.length > 0 ? { kind: 'judgment', text, judgments, asked } : null;
  }

  /** As CallSessionService does: a reply to a question or complaint is judged for whether it answered it. */
  async judgeReply(_businessId: string, _callId: string, reply: string, callerTurn: number): Promise<IntakeOperation | null> {
    const said = this.context.judgments?.move;
    if (this.ended || !said || said.callerTurn !== callerTurn || said.confidence < MOVE_CONFIDENCE_FLOOR) return null;
    if (said.move !== 'question' && said.move !== 'complaint' && said.move !== 'line_check') return null;
    if (said.answered !== undefined && said.answered >= ANSWERED_FLOOR) return null;
    const judgments = await this.judge.judgeReply(said.text, reply).catch(() => null);
    return judgments ? { kind: 'judgment', text: said.text, judgments } : null;
  }

  async applyIntakeOperation(_businessId: string, _callId: string, op: IntakeOperation, meta?: IntakeMeta & { judge?: boolean }) {
    if (this.ended) return { output: { callEnded: true }, ended: true, outcome: null, plan: null };
    const result = await this.apply(op, meta);
    this.ops.push({ turn: this.turn(), op, output: result.output });
    return { output: result.output, ended: result.ended, outcome: null, plan: result.plan };
  }

  async appendAiTranscriptLine(): Promise<void> {}

  /** As CallSessionService does: a detail given after the call's record was made is kept with it (here, on the context). */
  async recordLateDetail(_businessId: string, _callId: string, words: string, slots: Record<string, string>): Promise<boolean> {
    if (!this.ended) {
      const result = await this.applyIntakeOperation('', '', { kind: 'update', slots } as IntakeOperation, { callerSaid: words, cascade: true } as never);
      return Object.keys((result.output as { saved?: object }).saved ?? {}).length > 0;
    }
    this.context = { ...this.context, values: { ...this.context.values, ...slots } };
    this.events.push({ type: 'FIELD_EXTRACTED', payload: { ...slots, source: 'said after the call was closed', words }, turn: this.turn() });
    return true;
  }

  async logCallEvent(_b: string, _c: string, type: string, payload?: unknown): Promise<void> {
    this.events.push({ type, payload, turn: this.turn() });
  }

  /**
   * As CallSessionService does: a hang-up, an error or a time limit goes
   * through the state machine's `reduce`, not through the intake. This went
   * through the intake's own ending (`{ kind: 'end' }`) once, and a net that
   * only that ending had (a name heard and saved by nobody) made leads on
   * simulated calls and none on real ones (be577e89).
   */
  async handleEvent(_businessId: string, _callId: string, input: Exclude<TurnInput, { kind: 'UTTERANCE' }>) {
    if (!this.ended) {
      const decision = reduce(this.context, input, this.config);
      this.context = decision.context;
      this.record(decision.effects);
      if (decision.context.state === ConversationState.ENDED) this.ended = true;
    }
    return { callId: 'eval', reply: '', ended: true, state: 'ENDED', outcome: null };
  }
}

/** What the caller heard of the receptionist on `turn`, from the gateway's AI_RESPONSE record of each line (see `TurnRecord.replies`). */
export function heardReplies(events: RunRecord['events'], turn: number): string[] {
  const replies: string[] = [];
  for (const event of events) {
    if (event.type !== 'AI_RESPONSE' || event.turn !== turn) continue;
    const line = event.payload as { text?: string; stopped?: string | null; heard?: string; filler?: boolean; ack?: boolean; greeting?: boolean };
    // A filler covers a late reply and is no part of it. The recorded ack for
    // a silent save is: the model is told it was said, and does not say another.
    if ((line.filler && !line.ack) || line.greeting || line.stopped === 'stale') continue;
    const text = (line.stopped ? line.heard : line.text)?.trim();
    if (text) replies.push(text);
  }
  return replies;
}

/**
 * Twilio's side of the media stream: plays audio at `speed`× real time.
 *
 * As Twilio's Media Streams do (twilio.com/docs/voice/media-streams/websocket-messages):
 * media is buffered and played in the order received; a `mark` is sent back
 * "when the audio ends (or if there is no audio buffered)"; a `clear` "empties
 * all buffered audio and causes any mark messages to be sent back".
 *
 * Those echoes come back over the socket, so they reach the gateway after
 * its own `send` has returned, never from inside it. They used to be sent
 * from inside `send`: the gateway forgets the marks of cleared audio straight
 * after sending the `clear`, so here it was handed them before it had, and
 * counted everything it had buffered as heard on every pause.
 */
export class PlaybackSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  closed = false;
  private playhead = 0;
  private readonly pending = new Map<string, NodeJS.Timeout>();
  /** Echoes of marks whose audio a `clear` dropped, on their way back. */
  private readonly clearedEchoes = new Set<NodeJS.Timeout>();

  constructor(private readonly speed: number) {
    super();
  }

  /** Audio sent and not yet played. Nothing, once the line has been cleared. */
  get playing(): boolean {
    return this.pending.size > 0;
  }

  send(data: string): void {
    const message = JSON.parse(data) as { event: string; media?: { payload: string }; mark?: { name: string } };
    if (message.event === 'media' && message.media) {
      const bytes = Buffer.from(message.media.payload, 'base64').length;
      this.playhead = Math.max(this.playhead, Date.now()) + bytes / 8 / this.speed;
    } else if (message.event === 'mark' && message.mark) {
      const name = message.mark.name;
      const delay = Math.max(0, this.playhead - Date.now());
      this.pending.set(
        name,
        setTimeout(() => {
          this.pending.delete(name);
          this.fromTwilio({ event: 'mark', mark: { name } });
        }, delay),
      );
    } else if (message.event === 'clear') {
      this.playhead = Date.now();
      const cleared = [...this.pending.entries()];
      this.pending.clear();
      for (const [, timer] of cleared) clearTimeout(timer);
      if (cleared.length === 0) return;
      // In the order they were sent, once this `send` has returned.
      const echo = setTimeout(() => {
        this.clearedEchoes.delete(echo);
        for (const [name] of cleared) this.fromTwilio({ event: 'mark', mark: { name } });
      }, 0);
      this.clearedEchoes.add(echo);
    }
  }

  fromTwilio(message: unknown): void {
    if (!this.closed) this.emit('message', Buffer.from(JSON.stringify(message)));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    for (const timer of this.pending.values()) clearTimeout(timer);
    this.pending.clear();
    for (const timer of this.clearedEchoes) clearTimeout(timer);
    this.clearedEchoes.clear();
    this.emit('close');
  }
}

export interface HarnessOptions {
  apiKey: string;
  model: string;
  voice: string;
  silenceMs: number;
  turnDetection: TurnDetectionMode;
  eagerness: TurnEagerness;
  noiseReduction: NoiseReduction;
  /** As on a live call: sent only to a reasoning model. Default: none, which leaves OpenAI's own. */
  reasoningEffort?: ReasoningEffort;
  transcriptionModel: string;
  /** Playback and caller-audio speed; 1 is real time. */
  speed: number;
  callerAudio: (line: string) => Promise<Buffer>;
  /** Judges locations and caller lines as on a live call. Default: rules only. */
  judge?: CallJudge;
  /** Filler lines played while a reply is slow, as on a live call. Default: none. */
  fillers?: Pick<RealtimeFillerBank, 'next' | 'forCall'>;
  /**
   * Where the gateway's journal of this call goes once the call is over: what
   * it received and did, which replays for nothing. Default: none is kept.
   */
  journalSink?: JournalSink | null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(condition: () => boolean, limitMs: number): Promise<boolean> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > limitMs) return false;
    await sleep(50);
  }
  return true;
}

const SILENCE = Buffer.alloc(160, 0xff);

export async function runCall(options: HarnessOptions, callerLines: string[]): Promise<RunRecord> {
  const started = Date.now();
  let turn = 0;
  const judge = options.judge ?? new NoopJudge();
  const session = new InMemoryCallSession(() => turn, judge);
  const usage = emptyUsage();
  const errors: string[] = [];
  const itemTurn = new Map<string, number>();
  const itemText = new Map<string, string>();
  let active = 0;
  let responsesDone = 0;
  let callerCommits = 0;
  let lastEvent = Date.now();
  let turnEndedAt: number | null = null;
  const replyLatencyMs: number[] = [];
  /** When the whole of the caller's current line had been sent; null while it is still being sent. */
  let lineSentAt: number | null = null;
  /** The same, for the turn whose reply is awaited. */
  let answeringLineSentAt: number | null = null;
  const endpointMs: number[] = [];
  const lastWordToReplyMs: number[] = [];
  const touch = () => (lastEvent = Date.now());

  const tap = (cb: RealtimeConversationCallbacks): RealtimeConversationCallbacks => ({
    ...cb,
    onSpeechStarted: () => (touch(), cb.onSpeechStarted()),
    onCallerTurn: (id) => {
      touch();
      callerCommits += 1;
      turnEndedAt = Date.now();
      answeringLineSentAt = lineSentAt;
      if (lineSentAt !== null) endpointMs.push(turnEndedAt - lineSentAt);
      // Once per line: a later turn made of line noise is not this line's end.
      lineSentAt = null;
      cb.onCallerTurn(id);
    },
    onCallerTranscript: (id, text) => (touch(), cb.onCallerTranscript(id, text)),
    onResponseStarted: (id, requested, reason, tag) => (touch(), (active += 1), cb.onResponseStarted(id, requested, reason, tag)),
    onAudio: (id, chunk) => {
      touch();
      if (turnEndedAt !== null) {
        const now = Date.now();
        replyLatencyMs.push(now - turnEndedAt);
        if (answeringLineSentAt !== null) lastWordToReplyMs.push(now - answeringLineSentAt);
        turnEndedAt = null;
      }
      cb.onAudio(id, chunk);
    },
    onSpokenText: (id, text) => {
      touch();
      if (!itemTurn.has(id)) itemTurn.set(id, turn);
      itemText.set(id, text);
      cb.onSpokenText(id, text);
    },
    onResponseDone: (response) => {
      touch();
      active = Math.max(0, active - 1);
      responsesDone += 1;
      cb.onResponseDone(response);
    },
    onUsage: (u) => {
      if (u.kind === 'response') addResponseUsage(usage, u.usage);
      else addTranscriptionUsage(usage, u.usage);
      cb.onUsage?.(u);
    },
    onError: (error) => (errors.push(error.message), cb.onError(error)),
  });

  const businessConfig = { load: async () => ({ flow: EVAL_CONFIG, defaultRegionPrefix: '+1' }) };
  const factory = ({ instructions, callbacks, label, transcriptionPrompt }: Parameters<RealtimeConversationFactory>[0]) =>
    new OpenAiRealtimeConversation({
      apiKey: options.apiKey,
      model: options.model,
      voice: options.voice,
      silenceMs: options.silenceMs,
      turnDetection: options.turnDetection,
      eagerness: options.eagerness,
      noiseReduction: options.noiseReduction,
      reasoningEffort: options.reasoningEffort,
      transcriptionModel: options.transcriptionModel,
      transcriptionPrompt,
      instructions,
      callbacks: tap(callbacks),
      label,
    });

  // The live transcriber, as on a call, when AI_REALTIME_LIVE_WORDS names one:
  // the eval then measures replies that do not wait for the transcript.
  const liveWords = createLiveWordsProvider({
    setting: process.env.AI_REALTIME_LIVE_WORDS,
    deepgramApiKey: process.env.DEEPGRAM_API_KEY,
    deepgramModel: process.env.DEEPGRAM_MODEL,
  });
  const gateway = new RealtimeVoiceGateway(
    session as never,
    businessConfig as never,
    factory as never,
    options.fillers,
    judge,
    undefined,
    undefined,
    undefined,
    liveWords,
    undefined,
    options.journalSink,
  );
  const socket = new PlaybackSocket(options.speed);
  gateway.handleConnection(socket as never);

  /** Nothing generating, nothing still playing, and a moment of quiet. */
  const quiet = () => waitFor(() => active === 0 && !socket.playing && Date.now() - lastEvent > 1_200, 30_000);
  /** Streams audio as Twilio would, `speed` frames per 20ms tick. */
  const stream = async (audio: Buffer) => {
    const perTick = Math.max(1, Math.round(options.speed));
    for (let offset = 0; offset < audio.length; ) {
      for (let i = 0; i < perTick && offset < audio.length; i += 1, offset += 160) {
        socket.fromTwilio({ event: 'media', media: { payload: audio.subarray(offset, offset + 160).toString('base64') } });
      }
      await sleep(20);
    }
  };

  const turns: TurnRecord[] = [];
  try {
    socket.fromTwilio({
      event: 'start',
      streamSid: 'MZeval',
      start: {
        callSid: 'CAeval',
        customParameters: { businessId: 'eval', callId: 'eval', greeting: EVAL_GREETING, callerNumber: EVAL_CALLER },
      },
    });
    await waitFor(() => responsesDone >= 1, 20_000);
    await quiet();

    for (const [index, line] of callerLines.entries()) {
      if (socket.closed) break;
      turn = index + 1;
      const audio = await options.callerAudio(line);
      const commitsBefore = callerCommits;
      const doneBefore = responsesDone;

      lineSentAt = null;
      await stream(audio);
      const stoppedAt = Date.now();
      lineSentAt = stoppedAt;
      while (callerCommits === commitsBefore && Date.now() - stoppedAt < 5_000 && !socket.closed) {
        await stream(Buffer.concat(Array.from({ length: 5 }, () => SILENCE)));
      }
      await waitFor(() => responsesDone > doneBefore || socket.closed, 20_000);
      await quiet();

      turns.push({
        caller: line,
        replies: heardReplies(session.events, turn),
        generated: [...itemTurn.entries()]
          .filter(([, t]) => t === turn)
          .map(([id]) => itemText.get(id) ?? '')
          .filter(Boolean),
        stateAfter: structuredClone(session.context),
      });
    }
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }

  const finalContext = structuredClone(session.context);
  socket.close();
  await sleep(100);

  return {
    turns,
    ops: session.ops,
    events: session.events,
    finalContext,
    leadCreatedAtTurn: session.leadCreatedAtTurn,
    usage,
    errors,
    rateLimited: errors.some((e) => /rate.?limit/i.test(e)),
    durationMs: Date.now() - started,
    replyLatencyMs,
    endpointMs,
    lastWordToReplyMs,
  };
}
