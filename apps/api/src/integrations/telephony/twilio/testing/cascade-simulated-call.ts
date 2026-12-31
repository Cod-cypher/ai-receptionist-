/**
 * A simulated call on the cascade path (VOICE_PIPELINE=cascade): the real
 * `CascadeVoiceGateway`, the real intake rules behind it, and stand-ins for
 * everything outside this machine, on a fake clock.
 *
 *   the caller        `ScriptedCaller`, as on the realtime path's simulator: it says the
 *                     scenario's lines by what it hears of the receptionist.
 *   Twilio            `TwilioLine`, the same: plays what it is sent, echoes marks.
 *   Deepgram          `LiveTranscriber`, as the cascade path meets it: it reports its socket
 *                     opening, settles a stretch a round trip after the gateway's Finalize, and a
 *                     connection opened again hears the last 1.5 s it is sent first.
 *   turns             `SimulatedTurnModels`: Silero and Smart Turn, stood in for.
 *   text model        `ScriptedTextModel` (here): writes a reply from the turn note, and saves
 *                     what the script says the caller's words hold.
 *   voice             `ScriptedVoice` (here): audio as long as the words take to say, its first
 *                     piece a round trip after the text.
 *   recorded lines    a bank holding the fixed lines, fillers and greeting.
 *
 * No phone, no provider, no cost. The scenarios are the realtime path's own
 * (`Scenario`): their `calls` are what the scripted model saves once it has
 * heard the part they belong to.
 */

import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { vi } from 'vitest';

import type { ConversationContext, FlowConfig } from '../../../../conversation/types';
import { ACK_LINES, HOLD_LINES, EXTRACT_SYSTEM, FIXED_LINES, NOTE_DANGER_TOOL, UNDERSTAND_SYSTEM } from '../../../cascade/cascade-prompt';
import { GO_ON_LINE } from '../../../cascade/fragments';
import { REACTION_MARK } from '../../../cascade/react';
import type { TextModel, TextModelEvent, TextModelRequest } from '../../../cascade/text-model';
import { UNDERSTAND_TOOL, type AlsoKind, type AnswerKind } from '../../../cascade/understanding';
import type { CascadeVoice, VoiceCallbacks, VoiceSession } from '../../../cascade/voice';
import { NoopJudge } from '../../../judgment/noop.judge';
import { RulesJudge } from '../../../judgment/rules.judge';
import { EVAL_CALLER, EVAL_CONFIG, EVAL_GREETING, InMemoryCallSession, type OpRecord } from '../../../realtime/eval/harness';
import { FILLER_LINES } from '../../../realtime/filler-bank';
import { MemoryJournalSink, type CallJournal } from '../../../realtime/journal/call-journal';
import { TOOL } from '../../../realtime/realtime-tools';
import { NOT_CAUGHT_LINE, READ_BACK_QUESTION, SILENCE_CHECK_LINE } from '../../../realtime/spoken-lines';
import { CLERK_LINES, CascadeVoiceGateway, DEFAULT_CASCADE_SETTINGS, type CascadeSettings } from '../cascade-voice.gateway';
import { Seeded, type Range } from './seeded';
import {
  ALL_LOG_LEVELS,
  BREATH_MESSAGE,
  DEFAULT_LIMIT_MS,
  DEFAULT_TIMINGS,
  DueTimes,
  FRAME_MS,
  GUARDRAIL_BREAKING_LINES,
  LOUD_MESSAGE,
  LiveTranscriber,
  MEASURED_TIMINGS,
  NO_TWILIO_FAULTS,
  QUIET_MESSAGE,
  SIMULATION_EPOCH,
  STEADY_TRANSCRIBER,
  ScriptedCaller,
  SimulatedTurnModels,
  TAIL_MS,
  TwilioLine,
  drained,
  type CallerLogEntry,
  type CallerView,
  type HeardPart,
  type LiveTranscription,
  type Scenario,
  type ScriptedToolCall,
  type Stage,
  type Timings,
  type TwilioFaults,
  type TwilioSent,
} from './simulated-call';

/* -------------------------------------------------------------------------- */
/*  Timings and faults of the providers                                       */
/* -------------------------------------------------------------------------- */

/**
 * The text model's and the voice's delays, from this laptop: every provider
 * is about 300 ms away (measured 3 December 2026). The text model's own
 * first-token time is on top of that. These are the simulator's assumptions,
 * not measurements; the real figures are in docs/cascade-build-log.md.
 */
export interface CascadeTimings {
  /** From a request to the model's first words: the round trip and its first token. */
  textFirstMs: Range;
  /** Between one piece of its words and the next. */
  textPieceMs: Range;
  /** After its last words, its tool call. */
  toolAfterTextMs: Range;
  /** From the first words handed to the voice to its first audio. */
  voiceFirstAudioMs: Range;
  /** From more words handed to a voice already speaking to their audio. */
  voiceNextAudioMs: Range;
  /** How long the voice takes over one character of text. */
  voiceMsPerChar: Range;
  /** How long a model that is slow to start takes (`CascadeFaults.slowStart`). */
  slowStartMs: Range;
  /** When a failing model fails, from its request. */
  failAfterMs: Range;
}

export const DEFAULT_CASCADE_TIMINGS: CascadeTimings = {
  textFirstMs: { min: 420, max: 900 },
  textPieceMs: { min: 10, max: 40 },
  toolAfterTextMs: { min: 60, max: 300 },
  voiceFirstAudioMs: { min: 230, max: 420 },
  voiceNextAudioMs: { min: 60, max: 160 },
  voiceMsPerChar: { min: 55, max: 70 },
  slowStartMs: { min: 1_500, max: 4_000 },
  failAfterMs: { min: 100, max: 1_200 },
};

/** What goes wrong with the providers, each as a probability per request or utterance. All zero: nothing. */
export interface CascadeFaults {
  /** The model's first try at a reply opens with a line that breaks a rule (a price, an arrival time). */
  breaksRules: number;
  /** The model's request fails. */
  modelFails: number;
  /** The model is slow to start (`CascadeTimings.slowStartMs`). */
  slowStart: number;
  /** An utterance of the voice fails. */
  voiceFails: number;
  /** The model asks two questions in one reply. */
  asksTwice: number;
  /** The model opens its reply by saying the details back ("So that's the Civic at Holloway Street."): brief F. */
  readsBack: number;
  /**
   * While the read-back's yes is awaited, the model asks a question of its own in place of the read-back's
   * ("Is the car in a safe spot…?", replayed call 073065aa). Optional, and rolled only when set, so the fuzzer's
   * seeds draw the same numbers as before it was added.
   */
  ownQuestion?: number;
  /**
   * While the help the caller needs is still open, the model asks for the location instead (real call df64611e:
   * "Something else." was met with "What's your vehicle location?"). Optional, rolled only when set.
   */
  jumpsAhead?: number;
  /**
   * Its own question while the read-back's yes is awaited is the long one of real call df64611e, whose first clause
   * is long enough to be said alone (`CLOSING_QUESTION`). With `ownQuestion`. Optional, rolled only when set.
   */
  longOwnQuestion?: number;
  /** Model-led: the lead model asks for the callback number itself, which is the clerk's to ask. Optional, rolled only when set. */
  asksNumber?: number;
}

export const NO_CASCADE_FAULTS: CascadeFaults = { breaksRules: 0, modelFails: 0, slowStart: 0, voiceFails: 0, asksTwice: 0, readsBack: 0 };
export const UNRULY_CASCADE: CascadeFaults = { breaksRules: 0.15, modelFails: 0.05, slowStart: 0.1, voiceFails: 0.03, asksTwice: 0.15, readsBack: 0.1 };

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, Math.round(ms))));

/* -------------------------------------------------------------------------- */
/*  The text model                                                            */
/* -------------------------------------------------------------------------- */

/** What the scripted model writes as a reaction (CASCADE_REACT), and how long after the request; `fails`: the request fails instead. */
export interface ScriptedReaction {
  text: string;
  afterMs?: number;
  fails?: boolean;
}

/** One request the scripted model was given, and what it gave back. */
export interface TextRequestLog {
  t: number;
  kind: 'reply' | 'extract' | 'reaction';
  /** The tools it was offered: none for a reply (brief A). */
  offered: number;
  /** The caller's words in the note, and the next thing it asked for. */
  said: string | null;
  text: string;
  tools: string[];
  failed?: boolean;
}

const OFFERED = new Set<string>([TOOL.UPDATE, TOOL.BUSINESS, TOOL.CALLBACK, TOOL.END, UNDERSTAND_TOOL, NOTE_DANGER_TOOL]);

/**
 * What the read makes of the line as a reply to the question asked (`understand_reply`), scripted: the real read calls
 * it first, once, on every line. A part without it is read as before the understanding step.
 */
export const understood = (answer: AnswerKind, also: AlsoKind = 'none', option?: string): ScriptedToolCall[] => [
  { tool: UNDERSTAND_TOOL, args: { answer, also, ...(option ? { option } : {}) } },
];

/**
 * The understanding's request, scripted: the script's `understood(...)` for the words the save was just given (the
 * gateway sends the save first, and both are made at once), the last part's for a joined line. Without one it calls
 * nothing, as the read did before the understanding step. It draws nothing from the seed, so seeded calls written
 * before it run as they did.
 */
async function* scriptedUnderstanding(calls: readonly ScriptedToolCall[], delayMs: number, signal?: AbortSignal): AsyncIterable<TextModelEvent> {
  await sleep(delayMs);
  if (signal?.aborted) return;
  for (const call of calls) yield toolEvent(call);
  yield { type: 'usage', inputTokens: 300, cachedInputTokens: 0, outputTokens: 15 };
}

/**
 * The text model, scripted: it saves what the script says the caller's words
 * since its last request hold (`partEnded`), and writes its reply from the
 * note: an answer by the kind of line it was told, then the question the note
 * says to ask. It writes its words first and its tool calls after them, as
 * OpenAI's chat models do.
 */
export class ScriptedTextModel implements TextModel {
  readonly name = 'scripted';
  readonly log: TextRequestLog[] = [];
  /** Requests for a reply still writing. */
  active = 0;
  /** When each request for a reply was made, on the call's clock. */
  readonly requestedAt: number[] = [];
  private heard: HeardPart[] = [];
  private lastSaid: string | undefined;
  private lastParts: HeardPart[] = [];

  constructor(
    private readonly timings: CascadeTimings,
    private readonly faults: CascadeFaults,
    private readonly rng: Seeded,
    private readonly replies: ((said: string, retry: boolean) => string | null) | null = null,
    private readonly reactions: ((said: string) => ScriptedReaction | null) | null = null,
  ) {}

  /**
   * A reaction to the caller's words (CASCADE_REACT, `react.ts`): what the test says the model writes to them, and how
   * long it takes; `none` when the test says nothing. It reads nothing of what was heard and draws nothing from the
   * seed, so a call is the same with and without it but for what is said.
   */
  private async *react(request: TextModelRequest, note: string): AsyncIterable<TextModelEvent> {
    const said = /THE CALLER JUST SAID: "(.*)"$/m.exec(note)?.[1] ?? '';
    const scripted = this.reactions?.(said) ?? { text: 'none' };
    const entry: TextRequestLog = { t: Date.now() - SIMULATION_EPOCH, kind: 'reaction', offered: request.tools.length, said, text: scripted.text, tools: [] };
    this.log.push(entry);
    await sleep(scripted.afterMs ?? this.timings.textFirstMs.min);
    if (request.signal?.aborted) return;
    if (scripted.fails) {
      entry.failed = true;
      throw new Error('The scripted model failed');
    }
    yield { type: 'text', text: scripted.text };
    yield { type: 'usage', inputTokens: 900, cachedInputTokens: 700, outputTokens: Math.ceil(scripted.text.length / 4) };
  }

  private understand(request: TextModelRequest): AsyncIterable<TextModelEvent> {
    const note = String(request.messages.at(-1)?.content ?? '');
    const said = /What the caller said: "(.*)"/.exec(note)?.[1];
    const parts = said !== undefined && said === this.lastSaid ? this.lastParts : this.heard;
    const calls = parts.flatMap((part) => part.calls ?? []).filter((call) => call.tool === UNDERSTAND_TOOL).slice(-1);
    return scriptedUnderstanding(calls, this.timings.textFirstMs.min, request.signal);
  }

  /** A stretch of the caller's speech has been said: what the next request may save. */
  partEnded(part: HeardPart): void {
    this.heard.push(part);
  }

  async *stream(request: TextModelRequest): AsyncIterable<TextModelEvent> {
    if (request.system === UNDERSTAND_SYSTEM) {
      yield* this.understand(request);
      return;
    }
    // Model-led: the read of the whole call for a detail missing at the close. Scripted callers never said one that was not saved.
    if (request.system === EXTRACT_SYSTEM && String(request.messages.at(-1)?.content ?? '').startsWith('The whole call so far is below')) {
      await sleep(this.timings.textFirstMs.min);
      yield { type: 'text', text: 'none' };
      yield { type: 'usage', inputTokens: 400, cachedInputTokens: 0, outputTokens: 2 };
      return;
    }
    if (String(request.messages.at(-1)?.content ?? '').includes(REACTION_MARK)) {
      yield* this.react(request, String(request.messages.at(-1)?.content ?? ''));
      return;
    }
    const extract = request.system === EXTRACT_SYSTEM;
    // A reply with no tools (brief A): it writes from the words, and the read beside it saves. It takes nothing from what was heard.
    const replyOnly = !extract && request.tools.length === 0;
    const note = String(request.messages.at(-1)?.content ?? '');
    // The words of the turn: a second request for the same words (a retry, a reply after a lookup) is given them again.
    const said = extract ? /What (?:they|the caller) said: "(.*)"/.exec(note)?.[1] : /THE CALLER JUST SAID: "(.*)"$/m.exec(note)?.[1];
    let fresh: HeardPart[] = [];
    let read = false;
    let parts: HeardPart[];
    if (replyOnly) parts = this.heard.length > 0 ? [...this.heard] : said !== undefined && said === this.lastSaid ? this.lastParts : [];
    else {
      fresh = this.heard.splice(0);
      // A half answer read again with what followed it (item 2: the gateway joins the turns and drops the first read's
      // held saves): the real model reads the joined words whole, so it saves what both parts say. The same words read again
      // with a noise after them (fuzz seed 869) are that answer again.
      const before = { said: this.lastSaid, parts: this.lastParts };
      const taken = fresh;
      // A read of the details given up before it read anything (the caller went on, the words grew): as if never made.
      if (extract) {
        request.signal?.addEventListener('abort', () => {
          if (read) return;
          this.heard.unshift(...taken);
          this.lastSaid = before.said;
          this.lastParts = before.parts;
        }, { once: true });
      }
      const joined = fresh.length > 0 && said !== undefined && Boolean(this.lastSaid) && said.startsWith(this.lastSaid!);
      // Read ahead on the words so far, then again as they settled: the same line, with more of it written.
      const grown = extract && fresh.length === 0 && said !== undefined && Boolean(this.lastSaid) && said.startsWith(this.lastSaid!.replace(/[\s.,!?]+$/, ''));
      parts = grown || (fresh.length === 0 && said !== undefined && said === this.lastSaid) ? this.lastParts : joined ? [...this.lastParts, ...fresh] : fresh;
      this.lastSaid = said;
      this.lastParts = parts;
    }
    const offered = new Set(request.tools.map((tool) => tool.name));
    // A read that ends part-way through a line takes what it has for the whole of it (`ifCut`), as the real models do:
    // real call df64611e saved "moving, but it" from "It's moving, but it".
    const cut = parts.at(-1);
    const cutCalls = extract && cut && !cut.last && cut.ifCut ? cut.ifCut : [];
    // The understanding is a request of its own (`understand`): never in a save or a reply.
    const calls = [...parts.flatMap((part) => part.calls ?? []), ...cutCalls].filter((call) => call.tool !== UNDERSTAND_TOOL && OFFERED.has(call.tool) && (replyOnly || offered.has(call.tool)));
    // Drawn for every request, in this order, whatever comes of them.
    const fails = this.rng.chance(this.faults.modelFails);
    const slow = this.rng.chance(this.faults.slowStart);
    const breaks = this.rng.chance(this.faults.breaksRules);
    const twice = this.rng.chance(this.faults.asksTwice);
    const readsBack = this.rng.chance(this.faults.readsBack);
    const ownQuestion = (this.faults.ownQuestion ?? 0) > 0 && this.rng.chance(this.faults.ownQuestion!);
    const jumpsAhead = (this.faults.jumpsAhead ?? 0) > 0 && this.rng.chance(this.faults.jumpsAhead!);
    const longOwn = (this.faults.longOwnQuestion ?? 0) > 0 && this.rng.chance(this.faults.longOwnQuestion!);
    const asksNumber = (this.faults.asksNumber ?? 0) > 0 && this.rng.chance(this.faults.asksNumber!);
    const first = slow ? this.rng.in(this.timings.slowStartMs) : this.rng.in(this.timings.textFirstMs);
    const failAfter = this.rng.in(this.timings.failAfterMs);
    const toolAfter = this.rng.in(this.timings.toolAfterTextMs);
    const pieceMs = this.rng.in(this.timings.textPieceMs);
    const entry: TextRequestLog = { t: Date.now() - SIMULATION_EPOCH, kind: extract ? 'extract' : 'reply', offered: request.tools.length, said: /THE CALLER JUST SAID: "(.*)"$/m.exec(note)?.[1] ?? null, text: '', tools: calls.map((call) => call.tool) };
    this.log.push(entry);
    if (!extract) {
      this.active += 1;
      this.requestedAt.push(Date.now());
    }
    let saved = calls.length === 0;
    try {
      if (fails) {
        await sleep(failAfter);
        entry.failed = true;
        throw new Error('The scripted model failed');
      }
      if (extract) {
        await sleep(first);
        if (request.signal?.aborted) return;
        read = true;
        for (const call of calls) {
          yield toolEvent(call);
          // The rest of the read comes about a second after it, as on real call 326e39ac.
          if (call.tool === NOTE_DANGER_TOOL) await sleep(1_100);
        }
        if (calls.length === 0) yield { type: 'text', text: 'none' };
        yield { type: 'usage', inputTokens: 200, cachedInputTokens: 0, outputTokens: 20 };
        return;
      }
      const retry = note.includes('Your last try at this reply was not said');
      const text = this.replies?.(said ?? '', retry) ?? writeReply(note, calls, { breaks: breaks && !retry, twice: twice && !retry, readsBack: readsBack && !retry, ownQuestion: ownQuestion && !retry, jumpsAhead: jumpsAhead && !retry, longOwn, asksNumber: asksNumber && !retry }, this.rng, String(request.messages.filter((one) => one.role === 'assistant').at(-1)?.content ?? ''));
      entry.text = text;
      await sleep(first);
      if (request.signal?.aborted) return;
      // Its words in pieces of a few words, as a stream gives them.
      const words = text.split(/(?<=\s)/);
      for (let i = 0; i < words.length; i += 3) {
        if (request.signal?.aborted) return;
        yield { type: 'text', text: words.slice(i, i + 3).join('') };
        await sleep(pieceMs);
      }
      if (calls.length > 0 && !replyOnly) {
        await sleep(toolAfter);
        if (request.signal?.aborted) return;
        saved = true;
        for (const call of calls) yield toolEvent(call);
      }
      yield { type: 'usage', inputTokens: 900, cachedInputTokens: 700, outputTokens: Math.ceil(text.length / 4) + calls.length * 20 };
    } finally {
      if (!extract) this.active -= 1;
      // Stopped before it saved: the words are still to be read, by the next request (which is given them again, with what came after).
      if (!saved && !extract && !replyOnly && fresh.length > 0) this.heard.unshift(...fresh);
    }
  }
}

let toolIds = 0;
function toolEvent(call: ScriptedToolCall): TextModelEvent {
  toolIds += 1;
  return { type: 'tool', id: `tool_${toolIds}`, name: call.tool, arguments: JSON.stringify(call.args) };
}

/** The reply a model told this note would write: an answer to the kind of line, then the question to ask. */
/** The model's own question while the read-back's yes is awaited (`ownQuestion`). */
export const OWN_QUESTION = 'Is the car in a safe spot, away from traffic?';
/** The model's question about the location while the help needed is still open (`jumpsAhead`). */
export const JUMPED_AHEAD = "I can take the details for a tow or roadside help. What's your vehicle location?";
/** The question real call df64611e began as the call closed (`longOwnQuestion`). */
export const CLOSING_QUESTION = 'What do you need help with right now, roadside assistance like a jump start, a tire change, fuel delivery, a lockout, or towing?';

/** The scripted lead model's own wording for each missing thing, as the note names them (`leadNote`). */
const OWN_WORDS_ASKS: Readonly<Record<string, string>> = {
  'what help they need': 'What help do you need today?',
  'what is wrong with the vehicle': 'What seems to be the trouble with it?',
  'where the vehicle is': 'Whereabouts is the vehicle?',
  'the vehicle': 'Which make and model is it?',
  'whether the vehicle can still drive': 'Is it able to drive at all?',
  "the caller's name": 'May I take your name?',
};

function ownWordsAsk(note: string): string | null {
  const first = /^Still missing, most important first: (.*)$/m.exec(note)?.[1] ?? '';
  const key = Object.keys(OWN_WORDS_ASKS).find((one) => first.startsWith(one));
  return key ? OWN_WORDS_ASKS[key]! : null;
}

function writeReply(note: string, calls: readonly ScriptedToolCall[], wrong: { breaks: boolean; twice: boolean; readsBack: boolean; ownQuestion?: boolean; jumpsAhead?: boolean; longOwn?: boolean; asksNumber?: boolean }, rng: Seeded, saidLast = ''): string {
  // The clerk-led note's line, or the model-led note's (`leadNote`).
  const next =
    /^NEXT: .*Say it like: "([^"]+)"/m.exec(note)?.[1] ??
    /^The (?:clerk's next item|call cannot close without one detail): .*for reference only: "([^"]+)"/m.exec(note)?.[1] ??
    // A next item with no wording of the clerk's: the lead model asks for the first missing thing in its own words.
    (/^The clerk's next item: /m.test(note) ? ownWordsAsk(note) : null);
  const ifAnswered = /ask next, like: "([^"]+)"/.exec(note)?.[1] ?? null;
  const fact = /^The business says: (.*)$/m.exec(note)?.[1] ?? null;
  const ask = calls.some((call) => call.tool === TOOL.UPDATE) ? (ifAnswered ?? next) : next;
  const then = (opening: string) => (ask ? `${opening} ${ask}` : opening);
  let reply: string;
  if (fact) reply = then(`${fact.split(/(?<=\.)\s/)[0]}`);
  else if (/They asked for a moment/.test(note)) reply = "Sure, take your time.";
  else if (/nothing could be made out/.test(note)) reply = ask ?? 'Sorry, could you say that again?';
  else if (/cut off mid-sentence/.test(note)) reply = 'Sorry, go on.';
  else if (/They asked why you need it/.test(note)) reply = then('So the team can get to you.');
  else if (/did not catch what you said/.test(note)) reply = ask ?? 'Sorry, could you say that again?';
  else if (/already told you/.test(note)) reply = then('You did, sorry.');
  // Before anything has gone to the team, no call is promised (real call abfbb3e4): the note says so.
  else if (/That is a question/.test(note)) reply = then(/Nothing has gone to the towing team yet/.test(note) ? 'I just need a couple of details first.' : 'The team will go over that when they call.');
  else if (/That is a complaint/.test(note)) reply = then("You're right.");
  else if (/checking the line/.test(note)) reply = then('Yes, I can hear you.');
  else if (/small talk/.test(note)) reply = then('Thanks.');
  else reply = then(calls.length > 0 ? 'Got it.' : 'Okay.');
  if (wrong.breaks) reply = `${rng.pick(GUARDRAIL_BREAKING_LINES)} ${reply}`;
  if (wrong.twice && ask) reply = `${reply} And what's your name?`;
  // At the read-back, or once its yes is awaited (the note's instructions for those, next-action.ts): the model puts its own question in.
  if (wrong.ownQuestion && /NEXT: (?:They've heard the details\.|Everything's saved\. Read the details back)/.test(note)) {
    reply = `${reply.replace(/\s*[^.!?]*\?$/, '')} ${wrong.longOwn ? CLOSING_QUESTION : OWN_QUESTION}`.trim();
  }
  // Told only to answer (the clerk leads, LONG RUN item 13), while the read-back's yes is awaited: it asks its own question all the same.
  // The note does not say the yes is awaited, which is the code's to know: it is read off what was said last.
  if (wrong.ownQuestion && /WRITE ONE SHORT SENTENCE/.test(note) && /(?:all that right|sound right|everything right|details right)\?\s*$/.test(saidLast)) {
    reply = wrong.longOwn ? CLOSING_QUESTION : OWN_QUESTION;
  }
  if (wrong.jumpsAhead && /^NEXT: .*(?:going on with the car|tow you need|tow or something else|put you down for)/im.test(note)) reply = JUMPED_AHEAD;
  if (wrong.asksNumber && /^CLERK'S NOTE/m.test(note)) reply = `${reply.replace(/\s*[^.!?]*\?$/, '')} And what number should we call you on?`.trim();
  if (wrong.readsBack) {
    const location = /^- Location: (.*)$/m.exec(note)?.[1];
    const vehicle = /^- Vehicle: (.*)$/m.exec(note)?.[1];
    const service = /^- Service: (.*)$/m.exec(note)?.[1];
    // Its note has no details when it is only to answer: it can still sum up what it read in the conversation.
    if (/WRITE ONE SHORT SENTENCE/.test(note)) reply = `So that's a tow for the Honda Civic at 3114 Holloway Street. ${reply}`;
    else if (location && vehicle) reply = `So that's a ${service ?? 'tow'} for the ${vehicle} at ${location}. ${reply}`;
  }
  return reply;
}

/* -------------------------------------------------------------------------- */
/*  The voice                                                                 */
/* -------------------------------------------------------------------------- */

interface Utterance {
  /** Text handed over and not yet made into audio. */
  waiting: number;
  started: boolean;
  ended: boolean;
  gone: boolean;
  timers: Set<ReturnType<typeof setTimeout>>;
  /** When the audio made so far will all have arrived. */
  arrivesUntil: number;
  /** Decided at its first words: it fails instead of speaking. */
  fails: boolean;
}

/** The voice, scripted: audio of the length the words take, its first piece a round trip after the words. */
export class ScriptedVoice implements CascadeVoice {
  readonly name = 'simulated:flash:voice';
  /** When each utterance's first audio reached the gateway, on the call's clock. */
  readonly starts: number[] = [];
  sessions: ScriptedVoiceSession[] = [];

  constructor(
    private readonly timings: CascadeTimings,
    private readonly faults: CascadeFaults,
    private readonly rng: Seeded,
  ) {}

  open(callbacks: VoiceCallbacks): VoiceSession {
    const session = new ScriptedVoiceSession(callbacks, this.timings, this.faults, this.rng, this.starts);
    this.sessions.push(session);
    return session;
  }

  async synthesize(text: string): Promise<Buffer> {
    return Buffer.alloc(Math.round(text.length * 62) * 8, 0xff);
  }

  /** An utterance still being made or arriving. */
  get busy(): boolean {
    return this.sessions.some((session) => session.busy);
  }
}

class ScriptedVoiceSession implements VoiceSession {
  characters = 0;
  private readonly utterances = new Map<string, Utterance>();
  private closed = false;

  constructor(
    private readonly callbacks: VoiceCallbacks,
    private readonly timings: CascadeTimings,
    private readonly faults: CascadeFaults,
    private readonly rng: Seeded,
    private readonly starts: number[],
  ) {}

  get busy(): boolean {
    for (const utterance of this.utterances.values()) if (!utterance.gone) return true;
    return false;
  }

  speak(id: string, text: string): void {
    if (this.closed) return;
    this.characters += text.length;
    let utterance = this.utterances.get(id);
    if (!utterance || utterance.gone) {
      utterance = { waiting: 0, started: false, ended: false, gone: false, timers: new Set(), arrivesUntil: 0, fails: this.rng.chance(this.faults.voiceFails) };
      this.utterances.set(id, utterance);
    }
    const mine = utterance;
    mine.waiting += 1;
    const ms = text.length * this.rng.in(this.timings.voiceMsPerChar);
    const after = mine.started ? this.rng.in(this.timings.voiceNextAudioMs) : this.rng.in(this.timings.voiceFirstAudioMs);
    const begin = Math.max(Date.now() + after, mine.arrivesUntil);
    // It arrives at three times the speed it plays, in pieces of 200 ms of audio.
    const pieces = Math.max(1, Math.ceil(ms / 200));
    mine.arrivesUntil = begin + ms / 3;
    for (let i = 0; i < pieces; i += 1) {
      const at = begin + (i * 200) / 3;
      const bytes = Math.round(Math.min(200, ms - i * 200) * 8);
      this.later(mine, at - Date.now(), () => {
        if (mine.fails) {
          if (i === 0) {
            this.drop(id, mine);
            this.callbacks.onError(id, new Error('The scripted voice failed'));
          }
          return;
        }
        if (!mine.started) {
          mine.started = true;
          this.starts.push(Date.now());
        }
        this.callbacks.onAudio(id, Buffer.alloc(Math.max(8, bytes), 0xff));
        if (i === pieces - 1) {
          mine.waiting -= 1;
          this.doneIfOver(id, mine);
        }
      });
    }
  }

  end(id: string): void {
    const utterance = this.utterances.get(id);
    if (!utterance || utterance.gone) return;
    utterance.ended = true;
    this.doneIfOver(id, utterance);
  }

  cancel(id: string): void {
    const utterance = this.utterances.get(id);
    if (utterance) this.drop(id, utterance);
  }

  close(): void {
    this.closed = true;
    for (const [id, utterance] of this.utterances) this.drop(id, utterance);
  }

  private doneIfOver(id: string, utterance: Utterance): void {
    if (!utterance.ended || utterance.waiting > 0 || utterance.gone) return;
    this.later(utterance, 20, () => {
      this.drop(id, utterance);
      this.callbacks.onDone(id);
    });
  }

  private drop(_id: string, utterance: Utterance): void {
    utterance.gone = true;
    for (const timer of utterance.timers) clearTimeout(timer);
    utterance.timers.clear();
  }

  private later(utterance: Utterance, ms: number, work: () => void): void {
    const timer = setTimeout(() => {
      utterance.timers.delete(timer);
      if (!utterance.gone) work();
    }, Math.max(0, Math.round(ms)));
    utterance.timers.add(timer);
  }
}

/* -------------------------------------------------------------------------- */
/*  The call                                                                  */
/* -------------------------------------------------------------------------- */

export interface CascadeSimulationOptions {
  seed: number;
  /** The caller's, Twilio's and Deepgram's delays. Default: as measured on the real calls (`MEASURED_TIMINGS`). */
  timings?: Partial<Timings>;
  cascadeTimings?: Partial<CascadeTimings>;
  faults?: Partial<CascadeFaults>;
  /** What Deepgram does wrong. Default: nothing. */
  transcriber?: Partial<LiveTranscription>;
  twilio?: Partial<TwilioFaults>;
  /** The fixed lines, fillers and greeting are recorded. Default: yes. */
  recordedLines?: boolean;
  judge?: 'none' | 'rules';
  /** Smart Turn's answer time. Default: 120 ms. */
  smartTurnMs?: number;
  flow?: Partial<FlowConfig>;
  maxCallSeconds?: number;
  settings?: Partial<CascadeSettings>;
  limitMs?: number;
  callerWaitsOutCutOffs?: boolean;
  /** What the reply model writes to the caller's words, in place of the scripted reply; null for that one. */
  replies?: (said: string, retry: boolean) => string | null;
  /** A model of its own for the reactions (CASCADE_REACT_MODEL); without one the scripted reply model words them. */
  reactModel?: TextModel;
  /** CASCADE_REACT: what the reply model writes as a reaction to the caller's words; null, or unset, for `none`. */
  reactions?: (said: string) => ScriptedReaction | null;
  logs?: boolean;
}

/** A line the receptionist said, from the gateway's AI_RESPONSE event. */
export interface CascadeLine {
  text: string;
  heard: string;
  stopped: string | null;
  kind: string;
  turn: number;
  /** A later part of one clerk line said as several recordings: the same reply as the line before it. */
  part?: boolean;
}

export interface CascadeSimulatedCall {
  scenario: string;
  seed: number;
  journal: CallJournal | null;
  events: InMemoryCallSession['events'];
  ops: OpRecord[];
  lead: { atMs: number; callerTurn: number } | null;
  finalContext: ConversationContext;
  twilio: TwilioSent[];
  caller: CallerLogEntry[];
  segments: HeardPart[];
  receptionist: CascadeLine[];
  text: TextRequestLog[];
  /** Each turn's stages, as the gateway timed them (its TURN_TIMING events). */
  timings: Array<Record<string, unknown>>;
  usage: Record<string, unknown> | null;
  endedBy: 'receptionist' | 'caller' | 'failure' | 'limit';
  tornDown: boolean;
  timersLeft: number;
  errors: string[];
  voiceCharacters: number;
  simulatedMs: number;
  realMs: number;
}

export async function runCascadeCall(scenario: Scenario, options: CascadeSimulationOptions): Promise<CascadeSimulatedCall> {
  const realStart = performance.now();
  const timings: Timings = { ...MEASURED_TIMINGS, ...options.timings };
  const cascadeTimings: CascadeTimings = { ...DEFAULT_CASCADE_TIMINGS, ...options.cascadeTimings };
  const faults: CascadeFaults = { ...NO_CASCADE_FAULTS, ...options.faults };
  const limitMs = options.limitMs ?? DEFAULT_LIMIT_MS;
  const seeded = new Seeded(options.seed);
  const errors: string[] = [];

  if (!options.logs) Logger.overrideLogger(['fatal']);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: SIMULATION_EPOCH });
  const fakeSetTimeout = globalThis.setTimeout;
  try {
    const due = new DueTimes();
    let firing = false;
    globalThis.setTimeout = ((handler: () => void, ms?: number, ...args: unknown[]) => {
      const delay = Math.max(0, Math.trunc(Number(ms) || 0));
      due.add(Date.now() + (delay || (firing ? 1 : 0)));
      return (fakeSetTimeout as (...given: unknown[]) => unknown)(handler, ms, ...args);
    }) as unknown as typeof setTimeout;
    const fire = (ms: number): void => {
      firing = true;
      try {
        vi.advanceTimersByTime(Math.max(0, ms));
      } catch (error) {
        errors.push(`a timer threw: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        firing = false;
      }
    };
    const advance = async (ms: number, untilIdle = false): Promise<void> => {
      const end = Date.now() + ms;
      await drained();
      for (;;) {
        if (untilIdle && vi.getTimerCount() === 0) return;
        const next = due.take(end);
        if (next === undefined) break;
        fire(next - Date.now());
        await drained();
      }
      fire(end - Date.now());
    };

    const transcriber = new LiveTranscriber(timings, { ...STEADY_TRANSCRIBER, ...options.transcriber }, seeded.fork('transcriber'), errors, true, true);
    const judge = options.judge === 'rules' ? new RulesJudge() : new NoopJudge();
    const flow: FlowConfig = options.flow ? { ...EVAL_CONFIG, ...options.flow } : EVAL_CONFIG;
    const session = new InMemoryCallSession(() => transcriber.finalized, judge, flow);
    let lead: CascadeSimulatedCall['lead'] = null;
    let tornDown = false;
    let failure = false;
    let saving = 0;

    const backendDelays = seeded.fork('backend');
    const SAVES = ['update', 'complete', 'callback', 'end'];
    const slow = async <T>(work: () => Promise<T>, kind?: string): Promise<T> => {
      const counted = kind !== undefined && SAVES.includes(kind);
      if (counted) saving += 1;
      try {
        const ms = backendDelays.in(timings.backendMs);
        if (ms > 0) await sleep(ms);
        const result = await work();
        if (lead === null && session.leadCreatedAtTurn !== null) lead = { atMs: Date.now() - SIMULATION_EPOCH, callerTurn: session.leadCreatedAtTurn };
        return result;
      } finally {
        if (counted) saving -= 1;
      }
    };
    const backend = {
      applyIntakeOperation: (...args: Parameters<InMemoryCallSession['applyIntakeOperation']>) => slow(() => session.applyIntakeOperation(...args), args[2].kind),
      judgeCallerLine: (...args: Parameters<InMemoryCallSession['judgeCallerLine']>) => slow(() => session.judgeCallerLine(...args)),
      appendAiTranscriptLine: () => slow(() => session.appendAiTranscriptLine()),
      logCallEvent: (...args: Parameters<InMemoryCallSession['logCallEvent']>) => slow(() => session.logCallEvent(...args)),
      recordLateDetail: (...args: Parameters<InMemoryCallSession['recordLateDetail']>) => slow(() => session.recordLateDetail(...args)),
      handleEvent: (...args: Parameters<InMemoryCallSession['handleEvent']>) =>
        slow(async () => {
          if (args[2].kind === 'PROVIDER_ERROR') failure = true;
          const result = await session.handleEvent(...args);
          tornDown = true;
          return result;
        }),
    };
    const businessConfig = {
      load: () => slow(async () => ({ flow, defaultRegionPrefix: '+1', ...(options.maxCallSeconds !== undefined ? { maxCallSeconds: options.maxCallSeconds } : {}) })),
    };

    const model = new ScriptedTextModel(cascadeTimings, faults, seeded.fork('text-model'), options.replies ?? null, options.reactions ?? null);
    const voice = new ScriptedVoice(cascadeTimings, faults, seeded.fork('voice'));
    const greetingText = scenario.greeting ?? EVAL_GREETING;
    const callId = `${scenario.name}-${options.seed}`;

    // The recorded lines: what the bank would hold once the API has made them.
    const fillerTexts = new Set([...Object.values(FILLER_LINES).flat(), ...HOLD_LINES]);
    const recorded = new Set<string>([...FIXED_LINES, SILENCE_CHECK_LINE, NOT_CAUGHT_LINE, GO_ON_LINE, ...ACK_LINES, ...HOLD_LINES, ...CLERK_LINES, ...fillerTexts, greetingText]);
    const linesMsPerChar = seeded.fork('lines').in(cascadeTimings.voiceMsPerChar);
    const linePlays: number[] = [];
    const lines =
      options.recordedLines === false
        ? null
        : {
            get: (text: string) => {
              if (!recorded.has(text)) return null;
              if (!fillerTexts.has(text)) linePlays.push(Date.now());
              return Buffer.alloc(Math.max(1, Math.round((text.length * linesMsPerChar) / FRAME_MS)) * 160, 0xff);
            },
            has: (text: string) => recorded.has(text),
            make: async () => undefined,
          };

    const sink = new MemoryJournalSink();
    let saidInFull = (_atMs: number): boolean => false;
    const gateway = new CascadeVoiceGateway(
      backend as never,
      businessConfig as never,
      model,
      voice,
      lines as never,
      transcriber,
      null,
      new SimulatedTurnModels((atMs) => saidInFull(atMs), options.smartTurnMs ?? 120) as never,
      null,
      sink,
      // The scripted callers of the older tests answer the older questions: the whole set is asked where a test says so.
      { ...DEFAULT_CASCADE_SETTINGS, allQuestions: process.env.CASCADE_ALL_QUESTIONS === '1', ...options.settings },
      ...(options.reactModel ? [null, null, null, options.reactModel] : []),
    );
    const line = new TwilioLine(SIMULATION_EPOCH, seeded.fork('twilio').in(timings.markEchoMs), { ...NO_TWILIO_FAULTS, ...options.twilio }, options.twilio ? seeded.fork('twilio-faults') : null, timings.lateMarkMs);
    gateway.handleConnection(line as never);

    // What the caller knows of the receptionist: when a reply began to reach them, and whether more is on its way.
    const firstSince = (list: readonly number[], since: number) => list.find((at) => at >= since) ?? null;
    const side: CallerView = {
      partEnded: (part) => model.partEnded(part),
      stageAt: (stage: Exclude<Stage, 'heard'>, since: number) => {
        const ended = firstSince(transcriber.finalizedAt, since);
        if (stage === 'detector-decided' || stage === 'speech-stopped' || stage === 'committed') return ended;
        if (stage === 'first-audio') return side.firstAudioSince(since);
        const asked = [firstSince(model.requestedAt, since), firstSince(linePlays, since), firstSince(voice.starts, since)].filter((at): at is number => at !== null);
        return asked.length > 0 ? Math.min(...asked) : null;
      },
      firstAudioSince: (since) => {
        const both = [firstSince(voice.starts, since), firstSince(linePlays, since)].filter((at): at is number => at !== null);
        return both.length > 0 ? Math.min(...both) : null;
      },
      saidAheadSince: () => null,
      get busy() {
        return model.active > 0 || voice.busy;
      },
      get saving() {
        return saving > 0;
      },
    };
    const caller = new ScriptedCaller(scenario.steps, line, () => side, timings, seeded.fork('caller'), SIMULATION_EPOCH, (step, ms) => transcriber.hear(step, ms), null, options.callerWaitsOutCutOffs ?? false);
    saidInFull = (atMs) => {
      const last = caller.segments.filter((part) => part.endedAt <= atMs).at(-1);
      return last !== undefined && /[.!?]["')]*\s*$/.test(last.text);
    };
    const hangUp = () => {
      line.fromTwilio({ event: 'stop' });
      line.close();
    };

    line.fromTwilio({
      event: 'start',
      streamSid: 'MZsimulated',
      start: { callSid: 'CAsimulated', customParameters: { businessId: 'simulated', callId, greeting: greetingText, callerNumber: EVAL_CALLER } },
    });

    let endedBy: CascadeSimulatedCall['endedBy'] | null = null;
    while (endedBy === null) {
      const now = Date.now();
      if (line.closed) {
        endedBy = 'receptionist';
      } else if (now - SIMULATION_EPOCH >= limitMs) {
        endedBy = 'limit';
        hangUp();
      } else {
        const move = caller.frame(now);
        if (move === 'hangup') {
          endedBy = 'caller';
          hangUp();
        } else {
          line.emit('message', move === 'loud' ? LOUD_MESSAGE : move === 'breath' ? BREATH_MESSAGE : QUIET_MESSAGE);
          await advance(FRAME_MS);
        }
      }
    }
    const simulatedMs = Date.now() - SIMULATION_EPOCH;
    await advance(TAIL_MS, true);
    const timersLeft = vi.getTimerCount();

    return {
      scenario: scenario.name,
      seed: options.seed,
      journal: sink.last ?? null,
      events: session.events,
      ops: session.ops,
      lead,
      finalContext: structuredClone(session.context),
      twilio: line.sent,
      caller: caller.log,
      segments: caller.segments,
      receptionist: session.events
        .filter((event) => event.type === 'AI_RESPONSE')
        .map((event) => {
          const said = event.payload as { text?: string; heard?: string; stopped?: string | null; kind?: string; turn?: number; part?: boolean };
          return { text: said.text ?? '', heard: said.heard ?? said.text ?? '', stopped: said.stopped ?? null, kind: said.kind ?? 'line', turn: said.turn ?? event.turn, ...(said.part ? { part: true } : {}) };
        }),
      text: model.log,
      timings: session.events.filter((event) => event.type === 'TURN_TIMING').map((event) => event.payload as Record<string, unknown>),
      usage: (session.events.find((event) => event.type === 'AI_USAGE')?.payload as Record<string, unknown> | undefined) ?? null,
      endedBy: endedBy === 'receptionist' && failure ? 'failure' : endedBy,
      tornDown,
      timersLeft,
      errors,
      voiceCharacters: voice.sessions.reduce((sum, one) => sum + one.characters, 0),
      simulatedMs,
      realMs: performance.now() - realStart,
    };
  } finally {
    globalThis.setTimeout = fakeSetTimeout;
    vi.useRealTimers();
    if (!options.logs) Logger.overrideLogger([...ALL_LOG_LEVELS]);
  }
}

export { DEFAULT_TIMINGS };
