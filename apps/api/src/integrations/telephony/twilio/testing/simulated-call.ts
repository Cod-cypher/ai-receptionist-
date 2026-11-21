/**
 * A whole phone call, simulated: the real voice gateway and the real intake
 * rules, with a scripted caller on Twilio's side and a scripted model on
 * OpenAI's, in virtual time, at no cost.
 *
 *   scripted caller ⇄ PlaybackSocket ⇄ RealtimeVoiceGateway ⇄ ScriptedModel
 *                                            │
 *                                            ▼
 *                                   InMemoryCallSession (the real intake)
 *
 * Every delay is drawn from one seeded generator, within the ranges of a
 * `Timings` object: how long OpenAI takes to notice speech, to end a turn, to
 * transcribe it, to start a reply and to deliver its audio; how long the
 * backend takes; how long the caller takes to answer. The same seed gives the
 * same call, entry for entry, so a race found on one seed can be run again.
 * This is the base of the schedule fuzzer.
 *
 * The clock is vitest's fake one (setTimeout, clearTimeout and Date), moved on
 * 20 ms at a time, the cadence of Twilio's frames, so this file only runs
 * under vitest. Within a step the clock stops at each instant a timer is due,
 * and the promises those timers leave run before it moves on, as they would
 * between two events on a live call. A minute of call takes well under a
 * tenth of a second.
 *
 * The scripted model is an obedient one: it reads the note pinned before each
 * reply, the instructions sent with a reply and the tool results, as the real
 * model does, and does what they say. What the real model has done wrong on
 * real calls is here too, as switches with a probability (`Misbehaviour`).
 */

import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { vi } from 'vitest';

import { ASK_PHRASINGS } from '../../../../conversation/next-action';
import type { ConversationContext } from '../../../../conversation/types';
import { NoopJudge } from '../../../judgment/noop.judge';
import { EVAL_CALLER, EVAL_CONFIG, EVAL_GREETING, InMemoryCallSession, PlaybackSocket, type OpRecord } from '../../../realtime/eval/harness';
import { FILLER_LINES, type Filler, type FillerKind, type FillerPicker } from '../../../realtime/filler-bank';
import { MemoryJournalSink, type CallJournal } from '../../../realtime/journal/call-journal';
import type {
  RealtimeConversation,
  RealtimeConversationCallbacks,
  RealtimeConversationFactory,
  RealtimeToolCall,
  ResponseRequest,
} from '../../../realtime/openai-realtime-conversation';
import {
  NO_SECOND_ACK_INSTRUCTIONS,
  SILENCE_GOODBYE_INSTRUCTIONS,
  TURN_LIMIT_GOODBYE_INSTRUCTIONS,
  UNCONFIRMED_GOODBYE_INSTRUCTIONS,
} from '../../../realtime/realtime-instructions';
import { TOOL } from '../../../realtime/realtime-tools';
import { RealtimeVoiceGateway, WORDS_WAIT_MS } from '../realtime-voice.gateway';
import { Seeded, type Range } from './seeded';

/* -------------------------------------------------------------------------- */
/*  Timings                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Every delay of a simulated call, as the range it is drawn from, in
 * milliseconds. The defaults are what real calls and live runs showed (see
 * the gateway's own constants and comments); a fuzz run widens them.
 */
export interface Timings {
  /** From the session being opened to it being usable: nothing asked of it is answered before. */
  sessionReadyMs: Range;
  /** From the caller's first sound to OpenAI reporting speech. A sound shorter than this is never reported. */
  speechStartMs: Range;
  /** The turn detector's silence: quiet after the caller's last sound that ends their turn (450 in `.env`). */
  turnSilenceMs: number;
  /** What the detector adds to that silence from one turn to the next. */
  turnSilenceJitterMs: Range;
  /** The padding OpenAI counts before speech when it measures how long the caller spoke. */
  vadPrefixPaddingMs: number;
  /** From the end of speech being reported to the turn being committed. */
  commitMs: Range;
  /** From the turn being committed to its transcript: 400 to 560 ms on real calls. */
  transcriptMs: Range;
  /** The same, for a transcript that comes very late (`Misbehaviour.lateTranscript`). */
  lateTranscriptMs: Range;
  /** From a reply being asked for to OpenAI reporting it started. */
  responseCreatedMs: Range;
  /** From a reply starting to its first audio. With the range above: 0.3 to 2 s, as on live runs. */
  firstAudioMs: Range;
  /** How long the receptionist takes over a word: the length of a reply's audio. */
  msPerWord: Range;
  /** The audio in one piece of a reply, as it arrives. */
  audioChunkMs: Range;
  /** How many times faster than it plays a reply's audio arrives. */
  audioSpeed: Range;
  /** From the last piece of a reply to it being reported done. */
  responseDoneMs: Range;
  /** From a reply starting (or its words ending) to its tool call being begun. */
  toolCallStartMs: Range;
  /** From a tool call being begun to the reply that holds it being done: some 600 ms on a live run. */
  toolCallDoneMs: Range;
  /** The same, for a tool call that comes late (`Misbehaviour.lateToolCall`). */
  lateToolCallMs: Range;
  /** From a reply starting to it failing (`Misbehaviour.failedResponse`). */
  failAfterMs: Range;
  /** From a cancel to the reply being reported cancelled. */
  cancelMs: Range;
  /** The same, when pieces of the reply keep arriving meanwhile (`Misbehaviour.deltasAfterCancel`). */
  lateCancelMs: Range;
  /** From the session being closed to nothing more arriving from it. */
  closeMs: Range;
  /** After a caller turn, when the model starts a reply nobody asked for (`Misbehaviour.speaksUnasked`). */
  unaskedAfterMs: Range;
  /** How long one backend operation takes: on a live call each is a round trip to the database. */
  backendMs: Range;
  /** How long Twilio's echo of a playback mark takes to come back; one figure for the whole call, so echoes keep their order. */
  markEchoMs: Range;
  /** The length of a recorded filler line. */
  fillerMs: Range;
  /** How long the caller takes over a word, for a line given without a length. */
  callerMsPerWord: Range;
  /** The pause between the receptionist finishing and the caller answering. */
  callerReactionMs: Range;
  /** How long the caller waits for a reply before going on without one. */
  callerPatienceMs: Range;
  /** With nothing left to say, how long the caller stays on a line that has gone quiet and that the receptionist has not closed. */
  callerGivesUpMs: Range;
}

export const DEFAULT_TIMINGS: Timings = {
  sessionReadyMs: { min: 150, max: 700 },
  speechStartMs: { min: 100, max: 280 },
  turnSilenceMs: 450,
  turnSilenceJitterMs: { min: 0, max: 120 },
  vadPrefixPaddingMs: 300,
  commitMs: { min: 0, max: 4 },
  transcriptMs: { min: 400, max: 560 },
  lateTranscriptMs: { min: 2_000, max: 9_500 },
  responseCreatedMs: { min: 60, max: 400 },
  firstAudioMs: { min: 240, max: 1_600 },
  msPerWord: { min: 260, max: 380 },
  audioChunkMs: { min: 100, max: 400 },
  audioSpeed: { min: 2, max: 6 },
  responseDoneMs: { min: 10, max: 120 },
  toolCallStartMs: { min: 150, max: 600 },
  toolCallDoneMs: { min: 150, max: 700 },
  lateToolCallMs: { min: 1_500, max: 4_000 },
  failAfterMs: { min: 50, max: 1_500 },
  cancelMs: { min: 5, max: 60 },
  lateCancelMs: { min: 100, max: 500 },
  closeMs: { min: 1, max: 30 },
  unaskedAfterMs: { min: 50, max: 600 },
  backendMs: { min: 0, max: 6 },
  markEchoMs: { min: 0, max: 40 },
  fillerMs: { min: 300, max: 500 },
  callerMsPerWord: { min: 300, max: 420 },
  callerReactionMs: { min: 250, max: 900 },
  callerPatienceMs: { min: 9_000, max: 13_000 },
  callerGivesUpMs: { min: 30_000, max: 40_000 },
};

/**
 * The same delays, as wide as they can physically be: a transcript anywhere
 * from 200 to 900 ms after its turn, a reply that starts at once or after
 * three seconds, a slow backend, a caller who answers at once.
 */
export const WIDE_TIMINGS: Timings = {
  ...DEFAULT_TIMINGS,
  speechStartMs: { min: 60, max: 400 },
  turnSilenceJitterMs: { min: 0, max: 350 },
  commitMs: { min: 0, max: 20 },
  transcriptMs: { min: 200, max: 900 },
  responseCreatedMs: { min: 20, max: 900 },
  firstAudioMs: { min: 100, max: 2_500 },
  audioChunkMs: { min: 40, max: 800 },
  audioSpeed: { min: 1, max: 10 },
  responseDoneMs: { min: 0, max: 400 },
  toolCallStartMs: { min: 50, max: 1_200 },
  toolCallDoneMs: { min: 50, max: 1_500 },
  cancelMs: { min: 0, max: 150 },
  backendMs: { min: 0, max: 40 },
  markEchoMs: { min: 0, max: 150 },
  callerReactionMs: { min: 0, max: 2_000 },
};

/* -------------------------------------------------------------------------- */
/*  Misbehaviour                                                              */
/* -------------------------------------------------------------------------- */

/**
 * What the real model has done on real calls and live runs, each as the
 * probability that it happens when it can. All zero is the obedient model.
 */
export interface Misbehaviour {
  /** After a caller turn, starts a reply nobody asked for. */
  speaksUnasked: number;
  /** In place of the required question, asks one for a different action. */
  strayQuestion: number;
  /** Takes seconds over a tool call (`Timings.lateToolCallMs`). */
  lateToolCall: number;
  /** A reply fails (`status: 'failed'`) before it says anything. */
  failedResponse: number;
  /** Audio and words of a reply keep arriving after it was cancelled. */
  deltasAfterCancel: number;
  /** A caller turn's transcript comes seconds late (`Timings.lateTranscriptMs`). */
  lateTranscript: number;
  /** A caller turn's transcription fails. */
  failedTranscript: number;
  /** Opens a reply with a line that breaks a rule: a price, or an arrival time. */
  guardrailLine: number;
  /** Given a detail to save, says a bare ack and saves nothing; the save comes with a later reply. */
  bareAck: number;
  /** Saves and asks the next question in one reply, where the note names that question. */
  speaksWithSave: number;
}

export const OBEDIENT: Misbehaviour = {
  speaksUnasked: 0,
  strayQuestion: 0,
  lateToolCall: 0,
  failedResponse: 0,
  deltasAfterCancel: 0,
  lateTranscript: 0,
  failedTranscript: 0,
  guardrailLine: 0,
  bareAck: 0,
  speaksWithSave: 0,
};

/** Everything switched on, often enough that a call of a dozen turns meets most of it. */
export const UNRULY: Misbehaviour = {
  speaksUnasked: 0.08,
  strayQuestion: 0.12,
  lateToolCall: 0.12,
  failedResponse: 0.06,
  deltasAfterCancel: 0.5,
  lateTranscript: 0.1,
  failedTranscript: 0.08,
  guardrailLine: 0.06,
  bareAck: 0.1,
  speaksWithSave: 0.3,
};

/** The lines the misbehaving model opens a reply with: each breaks a rule of `checkReply`. */
export const GUARDRAIL_BREAKING_LINES: readonly string[] = ["That'll be about $95 for the tow.", 'A driver will be there in 20 minutes.'];

/* -------------------------------------------------------------------------- */
/*  Scenarios                                                                 */
/* -------------------------------------------------------------------------- */

/** A tool call a caller line should lead to, by the tool's real name and with its real argument shape (`realtime-tools.ts`). */
export interface ScriptedToolCall {
  tool: string;
  args: Record<string, unknown>;
}

/** When a step of the caller's starts, relative to the receptionist. */
export type When =
  /** Once the receptionist's reply has been heard in full, a pause later (`Timings.callerReactionMs` unless given). */
  | { at: 'after-reply'; pauseMs?: Range }
  /** A pause after the caller's own last line, whatever the receptionist is doing. */
  | { at: 'after-pause'; pauseMs: Range }
  /** Over the receptionist's next reply, this far into it: a barge-in when the line is long, an "uh-huh" when it is short. */
  | { at: 'over-reply'; intoMs: Range };

export interface SayStep {
  kind: 'say';
  text: string;
  /** How long the line takes to say. Left out: from its words (`Timings.callerMsPerWord`). */
  ms?: number;
  /** Default: after the reply, a pause later. */
  when?: When;
  /** What the model should save on hearing it. */
  calls?: ScriptedToolCall[];
  /** What the transcriber writes, when not the line itself; null for a line it makes nothing of. */
  transcript?: string | null;
  /**
   * Breaks in the sound, `atMs` into it. Keep each shorter than the turn
   * detector's silence: a longer one ends the turn there, with no words in it,
   * and the line's words come with the turn that finishes it.
   */
  pauses?: Array<{ atMs: number; ms: number }>;
}

export type CallerStep =
  | SayStep
  /** Says nothing for this long once the receptionist's reply has been heard; the next step's own timing starts after it. */
  | { kind: 'silent'; ms: number }
  | { kind: 'hangup'; when?: When };

export interface Scenario {
  name: string;
  /** The greeting the voice webhook chose. Default: the eval's. */
  greeting?: string;
  steps: CallerStep[];
}

const say = (text: string, extra: Partial<Omit<SayStep, 'kind' | 'text'>> = {}): SayStep => ({ kind: 'say', text, ...extra });
const save = (args: Record<string, unknown>): ScriptedToolCall[] => [{ tool: TOOL.UPDATE, args }];
const confirm: ScriptedToolCall[] = [{ tool: TOOL.COMPLETE, args: { callerConfirmed: true } }];

/** A plain tow call, from the greeting to a confirmed lead. */
export const PLAIN_TOW: Scenario = {
  name: 'plain-tow',
  steps: [
    say("Hi, I need a tow. My car won't start.", { calls: save({ serviceType: 'tow', vehicleCondition: "won't start" }) }),
    say("I'm at 3114 Holloway Street.", { calls: save({ location: '3114 Holloway Street' }) }),
    say("It's a Honda Civic.", { calls: save({ vehicleMake: 'Honda', vehicleModel: 'Civic' }) }),
    say('My name is Ali.', { calls: save({ customerName: 'Ali' }) }),
    say('Yes, it is.', { calls: save({ callerIdConfirmed: true }) }),
    say("Yes, that's right.", { calls: confirm }),
  ],
};

/** The caller hears the read-back get the car wrong, and says so over it. */
export const CORRECTION_OVER_READ_BACK: Scenario = {
  name: 'correction-over-read-back',
  steps: [
    say("Hi, I need a tow. My car won't start.", { calls: save({ serviceType: 'tow', vehicleCondition: "won't start" }) }),
    say("I'm at 3114 Holloway Street.", { calls: save({ location: '3114 Holloway Street' }) }),
    say("It's a Honda Civic.", { calls: save({ vehicleMake: 'Honda', vehicleModel: 'Civic' }) }),
    say('My name is Ali.', { calls: save({ customerName: 'Ali' }) }),
    say('Yes, it is.', { calls: save({ callerIdConfirmed: true }) }),
    say("No, wait, it's a Honda Accord, not a Civic.", {
      when: { at: 'over-reply', intoMs: { min: 2_500, max: 5_000 } },
      calls: save({ vehicleModel: 'Accord' }),
    }),
    say("Yes, that's right.", { calls: confirm }),
  ],
};

/**
 * A caller who is slow to get going: goes quiet once and is checked on,
 * breaks off mid-sentence, and gives the location in two parts (the road,
 * then where on it).
 */
export const HESITANT_CALLER: Scenario = {
  name: 'hesitant-caller',
  steps: [
    say('Hi, um, my truck broke down.', { calls: save({ serviceType: 'tow', vehicleType: 'truck', vehicleCondition: 'broke down' }) }),
    { kind: 'silent', ms: 8_500 },
    say("Sorry, I'm on the"),
    say('Highway 10.', { when: { at: 'after-pause', pauseMs: { min: 700, max: 1_500 } }, calls: save({ location: 'Highway 10' }) }),
    say("Yes, I'm on the shoulder."),
    say('Near exit 42, by the Shell station.', { calls: save({ location: 'Highway 10, near exit 42, by the Shell station' }) }),
    say("No, it's stuck.", { calls: save({ vehicleMovable: false }) }),
    say("It's Dana.", { calls: save({ customerName: 'Dana' }) }),
    say('Yes.', { calls: save({ callerIdConfirmed: true }) }),
    say("Yes, that's all correct.", { calls: confirm }),
  ],
};

/** The caller gives up half-way and hangs up while the receptionist is asking the next question. */
export const HANG_UP_HALF_WAY: Scenario = {
  name: 'hang-up-half-way',
  steps: [
    say("Hi, I need a tow. My car won't start.", { calls: save({ serviceType: 'tow', vehicleCondition: "won't start" }) }),
    say("I'm at 3114 Holloway Street.", { calls: save({ location: '3114 Holloway Street' }) }),
    say("It's a Honda Civic.", { calls: save({ vehicleMake: 'Honda', vehicleModel: 'Civic' }) }),
    { kind: 'hangup', when: { at: 'over-reply', intoMs: { min: 100, max: 1_200 } } },
  ],
};

export const SCENARIOS: readonly Scenario[] = [PLAIN_TOW, CORRECTION_OVER_READ_BACK, HESITANT_CALLER, HANG_UP_HALF_WAY];

/* -------------------------------------------------------------------------- */
/*  The scripted model                                                        */
/* -------------------------------------------------------------------------- */

/** One thing that passed between the gateway and the scripted model, `t` milliseconds into the call. */
export interface ModelLogEntry {
  t: number;
  /** Who did it: the gateway asking something of the model, or the model reporting to the gateway. */
  from: 'gateway' | 'model';
  /** The `RealtimeConversation` method, or the callback. */
  name: string;
  data: unknown;
}

/** A reply the scripted model spoke, as it left the model. */
export interface SpokenReply {
  responseId: string;
  itemId: string;
  /** Everything it meant to say. */
  text: string;
  /** As much as had arrived when the reply ended. */
  delivered: string;
  status: string;
  /** False for a reply nobody asked for. */
  requested: boolean;
  reason?: string;
}

/** What a reply will hold, decided when it is asked for. */
interface Content {
  say?: string;
  tools?: RealtimeToolCall[];
}

/** A reply under way. */
interface LiveResponse {
  id: string;
  requested: boolean;
  reason?: string;
  content: Content;
  timers: Array<ReturnType<typeof setTimeout>>;
  itemId: string | null;
  /** The words delivered so far. */
  text: string;
  /** Pieces of audio still to arrive. */
  chunksLeft: number;
  cancelRequested: boolean;
  /** Cancelled, and what was on its way keeps arriving until the cancel is confirmed. */
  lateCancel: boolean;
  done: boolean;
}

/** What a word-for-word line looks like in instructions sent with a reply (`exactLineInstructions`, `greetingInstructions`). */
const EXACT_LINE = /Say exactly this and nothing else: "([\s\S]*)"$/;
/** The read-back, or what is left of it, as the note gives it (`buildActionNote`, `redirectNote`). */
const READ_BACK_LINE = /^To (?:read the details back|finish the read-back), say exactly: "(.*)"$/m;
/** The line an ask is said with (`sayLine` in next-action.ts). */
const SAMPLE_LINE = /Say it like: "(.*)"$/m;
/** The question to ask in the same reply as the save (`saveAndAsk` in action-note.ts). */
const FOLLOW_UP_LINE = /in the same reply, [^"\n]*ask: "(.*)"$/m;
/** What to say to a caller cut off mid-sentence (`callerJustSaidRule`). */
const FINISH_LINE = /Ask them to finish, like: "(.*)" Say only that/;
/** The question asked before the answer is saved (`speakFirstInstructions`). */
const SPEAK_FIRST_LINE = /ask exactly: "(.*)"$/m;
const REQUIRED_ACTION = /REQUIRED ACTION: (\w+)/;
/** The gateway sends one-off instructions after the receptionist's own, under this heading (`rightNow`). */
const RIGHT_NOW = '\n\nRIGHT NOW\n';

/** The kinds of caller line that are answered first, by how the rule for them opens, and an answer that breaks no rule. */
const ANSWERS: ReadonlyArray<readonly [string, string]> = [
  ["That's a question.", 'The team will go over that with you when they call.'],
  ["That's a complaint.", "Sorry about that, I'm listening."],
  ["They're checking the line.", 'Yes, I can hear you.'],
  ["That's small talk.", 'Doing well, thanks.'],
];

/** The goodbyes the model phrases itself, by the instructions that ask for each. */
const GOODBYES = new Map<string, string>([
  [SILENCE_GOODBYE_INSTRUCTIONS, 'The towing team will give you a call. Goodbye.'],
  [UNCONFIRMED_GOODBYE_INSTRUCTIONS, "I've passed the details to the towing team, and they'll call to confirm them. Goodbye."],
  [TURN_LIMIT_GOODBYE_INSTRUCTIONS, 'The towing team has what they need and will give you a call. Goodbye.'],
]);

const ACKS: readonly string[] = ['Okay.', 'Got it.', 'Alright.'];
/** How often a question is opened with a short ack, where nothing says not to. */
const ACK_CHANCE = 0.5;
const CLOSING_LINE = 'Thanks for calling. The towing team will give you a call. Take care.';

/** First asks for other actions, for the model that asks the wrong thing. */
const STRAY_QUESTIONS: readonly string[] = ['ASK_LOCATION', 'ASK_VEHICLE', 'ASK_VEHICLE_CONDITION', 'ASK_CUSTOMER_NAME', 'CONFIRM_CALLBACK_NUMBER'].map(
  (action) => ASK_PHRASINGS[action]![0]!,
);

const join = (...parts: string[]) => parts.filter(Boolean).join(' ');

/** The numbers a decision may need, drawn together so that no switch moves another's draw. */
interface Rolls {
  ack: number;
  whichAck: number;
  bareAck: number;
  withSave: number;
  guardrail: number;
  stray: number;
  which: number;
}

/**
 * What the scripted model makes of what it is told: the stand-in for the
 * model's own reading of its conversation. It knows what the real model
 * knows: the notes, the instructions sent with a reply, the tool results,
 * and what it heard the caller say.
 */
class Brain {
  /** The latest note that names a required action: the model does the last thing it reads. */
  private directive: string | null = null;
  /** Details heard from the caller and not yet known to be saved. */
  private pending: ScriptedToolCall[] = [];
  /** Tool calls made whose results are not back, and the details each carries. */
  private readonly sent = new Map<string, ScriptedToolCall[]>();
  private calls = 0;

  constructor(
    private readonly rng: Seeded,
    private readonly misbehaviour: Misbehaviour,
    private readonly unread: (what: string) => void,
  ) {}

  note(text: string): void {
    if (REQUIRED_ACTION.test(text)) this.directive = text;
  }

  /** The caller's turn is in the conversation: the model has heard these lines. */
  heard(lines: readonly SayStep[]): void {
    for (const line of lines) this.pending.push(...(line.calls ?? []));
  }

  /** A tool call's result is back: what it carried is saved, or refused, and either way not to be sent again. */
  result(callId: string): void {
    const carried = this.sent.get(callId);
    if (!carried) return;
    this.sent.delete(callId);
    this.pending = this.pending.filter((call) => !carried.includes(call));
  }

  /** What the reply to `request` holds, from the conversation as it stands now. */
  decide(request: ResponseRequest, unasked = false): Content {
    const roll: Rolls = {
      ack: this.rng.next(),
      whichAck: this.rng.next(),
      bareAck: this.rng.next(),
      withSave: this.rng.next(),
      guardrail: this.rng.next(),
      stray: this.rng.next(),
      which: this.rng.next(),
    };
    const m = this.misbehaviour;
    const ack = ACKS[Math.floor(roll.whichAck * ACKS.length)]!;
    const toolChoice = request.toolChoice ?? 'auto';
    const instructions = request.instructions ?? '';
    const oneOff = instructions.includes(RIGHT_NOW) ? instructions.slice(instructions.lastIndexOf(RIGHT_NOW) + RIGHT_NOW.length) : instructions || null;

    if (oneOff) {
      const exact = EXACT_LINE.exec(oneOff)?.[1];
      if (exact !== undefined) return { say: exact };
      const goodbye = GOODBYES.get(oneOff);
      if (goodbye) return { say: goodbye };
      const first = SPEAK_FIRST_LINE.exec(oneOff)?.[1];
      if (first !== undefined && oneOff.startsWith('The caller just answered your question:')) return { say: join(ack, first) };
    }

    const action = REQUIRED_ACTION.exec(this.directive ?? '')?.[1] ?? null;
    const mayCall = toolChoice !== 'none' && !unasked && action !== 'CLOSE';
    const required = toolChoice === 'required';
    if (mayCall && (this.pending.length > 0 || required)) {
      // Told to save, the real model has also said "Got it." and saved nothing.
      if (!required && roll.bareAck < m.bareAck) return { say: ack };
      const tools = this.toolCalls();
      const followUp = FOLLOW_UP_LINE.exec(this.directive ?? '')?.[1];
      if (!required && followUp !== undefined && roll.withSave < m.speaksWithSave) return { say: join(ack, followUp), tools };
      return { tools };
    }

    const line = this.line(oneOff, action, roll.ack < ACK_CHANCE ? ack : '');
    if (!line.scripted) {
      if (roll.guardrail < m.guardrailLine) {
        return { say: join(GUARDRAIL_BREAKING_LINES[Math.floor(roll.which * GUARDRAIL_BREAKING_LINES.length)]!, line.text) };
      }
      if (roll.stray < m.strayQuestion) {
        const others = STRAY_QUESTIONS.filter((question) => !line.text.includes(question));
        return { say: join(ack, others[Math.floor(roll.which * others.length)]!) };
      }
    }
    return { say: line.text };
  }

  /** One call per tool for everything heard and not saved, as the prompt asks: every detail in one update. */
  private toolCalls(): RealtimeToolCall[] {
    const merged: Array<{ name: string; args: Record<string, unknown>; carried: ScriptedToolCall[] }> = [];
    for (const call of this.pending) {
      const same = call.tool === TOOL.UPDATE ? merged.find((made) => made.name === TOOL.UPDATE) : undefined;
      if (same) {
        Object.assign(same.args, call.args);
        same.carried.push(call);
      } else {
        merged.push({ name: call.tool, args: { ...call.args }, carried: [call] });
      }
    }
    // Told it must call a tool with nothing to save, it saves nothing.
    if (merged.length === 0) merged.push({ name: TOOL.UPDATE, args: {}, carried: [] });
    return merged.map((made) => {
      const callId = `call_${++this.calls}`;
      this.sent.set(callId, made.carried);
      return { callId, name: made.name, arguments: JSON.stringify(made.args) };
    });
  }

  /**
   * The words of a reply that speaks. `scripted`: given word for word, so
   * not where a misbehaving model puts words of its own.
   */
  private line(oneOff: string | null, action: string | null, ack: string): { text: string; scripted: boolean } {
    const note = this.directive ?? '';
    // Instructions about the caller's own words (`replyInstructions`, `remarkInstructions`) carry the rule and the ask themselves.
    const told = oneOff !== null && oneOff.startsWith('The caller just said: "') ? oneOff : null;
    if (oneOff !== null && told === null && oneOff !== NO_SECOND_ACK_INSTRUCTIONS && !oneOff.startsWith('Now save what the caller said')) {
      this.unread(`instructions the scripted model does not know: "${oneOff.slice(0, 80)}"`);
    }
    // In the note the rule for the caller's words is the last line: the model does the last thing it reads.
    const rule = told ?? note.split('\n').at(-1) ?? '';
    const finish = FINISH_LINE.exec(rule)?.[1];
    if (finish !== undefined) return { text: finish, scripted: false };
    if (rule.includes('They asked for a moment.')) return { text: 'Sure, take your time.', scripted: false };
    const answer = ANSWERS.find(([opening]) => rule.includes(opening))?.[1] ?? '';

    const readBack = told ? undefined : READ_BACK_LINE.exec(note)?.[1];
    if (readBack !== undefined) return { text: join(answer, readBack), scripted: true };
    if (action === 'CLOSE') return { text: CLOSING_LINE, scripted: true };

    const sample = SAMPLE_LINE.exec(told ?? note)?.[1];
    // An ack is not said twice, nor ahead of an answer or the safety line.
    const noAck =
      Boolean(answer) || oneOff === NO_SECOND_ACK_INSTRUCTIONS || note.includes('has just heard a short ack') || note.includes('You ALREADY SAID:') || action === 'HANDLE_SAFETY';
    return { text: join(answer || (noAck ? '' : ack), sample ?? this.unsampled(action, note)), scripted: false };
  }

  /** What to say for an ask that comes with no line to say it with. */
  private unsampled(action: string | null, note: string): string {
    if (action === 'ASK_SERVICE_TYPE' && note.includes("They haven't said they need help")) {
      return 'No problem. I can take the details whenever you need a tow or roadside help.';
    }
    if (action === 'AWAIT_CONFIRMATION') return 'Sorry about that. Which part should I fix?';
    // Asked to speak before any note has said what to do (a failed greeting asked for again, a reply nobody asked for): it offers its help.
    if (action === null) return 'Hello, how can I help?';
    this.unread(`no line to say ${action} with`);
    return 'Go ahead.';
  }
}

/**
 * OpenAI's side of a call, scripted: it hears the caller, ends their turns,
 * transcribes them, and answers each request for a reply after a delay, in
 * words or with a tool call.
 *
 * Towards the gateway it keeps the books `OpenAiRealtimeConversation` keeps:
 * one reply at a time, one request held behind it and replaced by the next,
 * a cancel that only reaches a reply already reported started, a pinned note
 * that replaces the last.
 */
export class ScriptedModel implements RealtimeConversation {
  readonly log: ModelLogEntry[] = [];
  /** What the gateway threw into a callback, and what the model could not make sense of. */
  readonly errors: string[] = [];
  readonly spoken: SpokenReply[] = [];
  /** Caller turns committed so far: the gateway's own count. */
  callerTurns = 0;

  private readonly brain: Brain;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private readonly readyAt: number;
  /** The gateway has closed the session. */
  private closed = false;
  /** The session's socket is down: nothing more arrives from it. */
  private gone = false;

  // The request bookkeeping of OpenAiRealtimeConversation, field for field.
  private activeResponseId: string | null = null;
  private awaitingRequest: string | null = null;
  private awaitingPayload: ResponseRequest | null = null;
  private queued: ResponseRequest | null = null;
  private sequence = 0;

  private awaitingTimer: ReturnType<typeof setTimeout> | null = null;
  private active: LiveResponse | null = null;
  private responses = 0;
  private assistantItems = 0;
  /** When each spoken reply's first audio left the model. */
  private readonly audioStarts: number[] = [];

  // Voice activity.
  private sounding = false;
  private speaking = false;
  private stretchBeganAt: number | null = null;
  private lastSoundAt = 0;
  private onsetTimer: ReturnType<typeof setTimeout> | null = null;
  private silenceTimer: ReturnType<typeof setTimeout> | null = null;
  /** Lines said in full in the speech now being heard: they go with the turn that ends it. */
  private stretch: SayStep[] = [];
  private callerItems = 0;

  constructor(
    private readonly callbacks: RealtimeConversationCallbacks,
    private readonly timings: Timings,
    private readonly misbehaviour: Misbehaviour,
    /** The model's own delays. */
    private readonly rng: Seeded,
    /** What it does wrong, and when. */
    private readonly unruly: Seeded,
    /** The start of the call, for the times in the log. */
    private readonly epoch: number,
  ) {
    this.brain = new Brain(unruly.fork('words'), misbehaviour, (what) => this.errors.push(what));
    this.readyAt = Date.now() + rng.in(timings.sessionReadyMs);
  }

  /* ---- What the gateway asks of it: RealtimeConversation ---------------- */

  appendAudio(_chunk: Buffer): void {
    // The driver says when the caller is making sound (`hear`): the frames are not listened to here.
  }

  requestResponse(request: ResponseRequest = {}): void {
    this.record('gateway', 'requestResponse', { reason: request.reason, tag: request.tag, toolChoice: request.toolChoice, oneOff: Boolean(request.instructions) });
    this.ask(request);
  }

  submitToolResults(results: Array<{ callId: string; output: unknown }>, note?: string, request?: ResponseRequest | null): void {
    this.record('gateway', 'submitToolResults', { results, note, request: request === null ? null : { reason: request?.reason, tag: request?.tag, toolChoice: request?.toolChoice } });
    for (const result of results) this.brain.result(result.callId);
    if (note) this.brain.note(note);
    if (request === null) return;
    this.ask({ ...request, reason: request?.reason ?? 'tool-results' });
  }

  addNote(text: string, options: { pinned?: boolean } = {}): void {
    this.record('gateway', 'addNote', { text, pinned: Boolean(options.pinned) });
    this.brain.note(text);
  }

  addAssistantMessage(text: string): void {
    this.record('gateway', 'addAssistantMessage', { text });
  }

  cancelResponse(options: { keepQueued?: boolean } = {}): void {
    this.record('gateway', 'cancelResponse', { keepQueued: Boolean(options.keepQueued), active: this.activeResponseId });
    if (!options.keepQueued) this.queued = null;
    // As the real session: only a reply reported started can be cancelled.
    const live = this.active;
    if (!this.activeResponseId || !live || this.closed || live.cancelRequested) return;
    live.cancelRequested = true;
    live.lateCancel = this.unruly.chance(this.misbehaviour.deltasAfterCancel);
    // What was already on its way keeps arriving until the cancel is confirmed; otherwise nothing more comes.
    if (!live.lateCancel) this.drop(live);
    this.later(this.rng.in(live.lateCancel ? this.timings.lateCancelMs : this.timings.cancelMs), () => this.finish(live, 'cancelled'));
  }

  truncate(itemId: string, audioEndMs: number): void {
    this.record('gateway', 'truncate', { itemId, audioEndMs });
  }

  close(): void {
    this.record('gateway', 'close', {});
    if (this.closed) return;
    this.closed = true;
    // What was on its way still arrives until the socket is down; then the close is reported, and nothing follows it.
    setTimeout(() => {
      this.gone = true;
      for (const timer of this.timers) clearTimeout(timer);
      this.timers.clear();
      this.emit('onClose');
    }, this.rng.in(this.timings.closeMs));
  }

  /* ---- Requests and replies --------------------------------------------- */

  /** `requestResponse` of the real session: asked now, or held behind the reply under way. */
  private ask(request: ResponseRequest): void {
    if (this.activeResponseId || this.awaitingRequest) {
      this.queued = request;
      return;
    }
    this.sendRequest(request);
  }

  private flushQueued(): void {
    if (!this.queued || this.activeResponseId || this.awaitingRequest) return;
    const request = this.queued;
    this.queued = null;
    this.sendRequest(request);
  }

  private sendRequest(request: ResponseRequest): void {
    this.awaitingRequest = `req-${++this.sequence}`;
    this.awaitingPayload = request;
    // Nothing sent after the close reaches OpenAI.
    if (this.closed) return;
    // The model reads the conversation as it stands when the request reaches it; notes added later are not in this reply.
    const content = this.brain.decide(request);
    this.awaitingTimer = this.later(this.whenReady(this.rng.in(this.timings.responseCreatedMs)), () => {
      this.awaitingTimer = null;
      this.begin(content, request, true);
    });
  }

  private begin(content: Content, request: ResponseRequest, requested: boolean): void {
    const live: LiveResponse = {
      id: `resp_${++this.responses}`,
      requested,
      reason: requested ? request.reason : undefined,
      content,
      timers: [],
      itemId: null,
      text: '',
      chunksLeft: 0,
      cancelRequested: false,
      lateCancel: false,
      done: false,
    };
    this.active = live;
    this.activeResponseId = live.id;
    if (requested) this.awaitingRequest = null;
    // A reply the model started itself drops a request held for later (`response.created` in the real session).
    else if (this.queued) this.queued = null;
    this.emit('onResponseStarted', live.id, requested, requested ? request.reason : undefined, requested ? request.tag : undefined);
    // The gateway may have cancelled it as it started: a reply asked for under a plan that has changed.
    if (live.done || (live.cancelRequested && !live.lateCancel)) return;
    this.perform(live);
  }

  /** Schedules everything the reply holds: its words and audio, its tool call, its end. */
  private perform(live: LiveResponse): void {
    const { content } = live;
    if (this.unruly.chance(this.misbehaviour.failedResponse)) {
      live.timers.push(this.later(this.rng.in(this.timings.failAfterMs), () => this.finish(live, 'failed')));
      return;
    }
    let at = 0;
    if (content.say) at = this.speak(live, content.say);
    if (content.tools && content.tools.length > 0) {
      const tools = content.tools;
      const late = this.unruly.chance(this.misbehaviour.lateToolCall);
      const begun = at + this.rng.in(this.timings.toolCallStartMs);
      const done = begun + this.rng.in(late ? this.timings.lateToolCallMs : this.timings.toolCallDoneMs);
      live.timers.push(this.later(begun, () => this.emit('onToolCallStarted', live.id, tools[0]!.name)));
      live.timers.push(this.later(done, () => this.finish(live, 'completed', tools)));
    } else {
      live.timers.push(this.later(at + this.rng.in(this.timings.responseDoneMs), () => this.finish(live, 'completed')));
    }
  }

  /**
   * The words and audio of a reply, as OpenAI sends them: the audio in
   * pieces, faster than it plays, and the words running a little ahead of
   * it. Returns how long after the reply started the last piece arrives.
   */
  private speak(live: LiveResponse, text: string): number {
    const itemId = `item_a${++this.assistantItems}`;
    live.itemId = itemId;
    const words = text.split(/\s+/).filter(Boolean);
    let left = Math.max(300, words.length * this.rng.in(this.timings.msPerWord));
    const speed = Math.max(0.1, this.rng.float(this.timings.audioSpeed));
    const chunks: number[] = [];
    while (left > 0) {
      const ms = Math.min(left, Math.max(20, this.rng.in(this.timings.audioChunkMs)));
      chunks.push(ms);
      left -= ms;
    }
    live.chunksLeft = chunks.length;
    // All the words are out by about three fifths of the way through the audio.
    const wordsBy = Math.max(1, Math.ceil(chunks.length * 0.6));
    const first = this.rng.in(this.timings.firstAudioMs);
    // When each piece arrives, counted from the start of the reply.
    const due: number[] = [];
    let at = first;
    for (const ms of chunks) {
      due.push(Math.round(at));
      at += ms / speed;
    }
    // One timer at a time, each piece arming the next: a long reply is dozens of pieces.
    const deliver = (i: number): void => {
      const ms = chunks[i]!;
      const soFar = words.slice(0, Math.min(words.length, Math.ceil((words.length * (i + 1)) / wordsBy))).join(' ');
      if (soFar.length > live.text.length) {
        live.text = soFar;
        this.emit('onSpokenText', itemId, soFar);
      }
      // The gateway stopped the reply on those words, and nothing more of it was on its way.
      if (live.done || (live.cancelRequested && !live.lateCancel)) return;
      live.chunksLeft -= 1;
      if (i === 0) this.audioStarts.push(Date.now());
      this.emit('onAudio', itemId, Buffer.alloc(ms * 8, 0xff));
      if (i + 1 < chunks.length && !live.done) live.timers.push(this.later(due[i + 1]! - due[i]!, () => deliver(i + 1)));
    };
    live.timers.push(this.later(first, () => deliver(0)));
    return due[due.length - 1]!;
  }

  /** Nothing more of this reply arrives. */
  private drop(live: LiveResponse): void {
    for (const timer of live.timers) this.forget(timer);
    live.timers.length = 0;
  }

  private finish(live: LiveResponse, status: 'completed' | 'cancelled' | 'failed', tools: RealtimeToolCall[] = []): void {
    if (live.done) return;
    live.done = true;
    this.drop(live);
    if (this.active === live) this.active = null;
    if (this.activeResponseId === live.id) this.activeResponseId = null;
    if (live.itemId && live.content.say !== undefined) {
      this.spoken.push({
        responseId: live.id,
        itemId: live.itemId,
        text: live.content.say,
        delivered: live.text,
        status,
        requested: live.requested,
        ...(live.reason ? { reason: live.reason } : {}),
      });
    }
    this.emit('onUsage', { kind: 'response', usage: { output_token_details: { text_tokens: live.text.split(' ').length, audio_tokens: 0 } } });
    this.emit('onResponseDone', {
      id: live.id,
      status,
      // A tool call cut short is not a tool call: its arguments never finished.
      toolCalls: status === 'completed' ? tools : [],
      ...(status === 'failed' ? { failure: 'server_error: The server had an error while processing your request.' } : {}),
    });
    this.flushQueued();
  }

  /**
   * A reply nobody asked for. If a request was on its way, OpenAI refuses it
   * (`conversation_already_has_active_response`) and the real session holds
   * it for after this reply, in place of whatever it held before.
   */
  private speakUnasked(): void {
    if (this.closed || this.activeResponseId) return;
    const lost = this.awaitingRequest ? this.awaitingPayload : null;
    if (this.awaitingTimer) {
      this.forget(this.awaitingTimer);
      this.awaitingTimer = null;
    }
    this.begin(this.brain.decide({ toolChoice: 'none' }, true), {}, false);
    if (lost) {
      this.awaitingRequest = null;
      this.queued = lost;
      this.flushQueued();
    }
  }

  /* ---- Voice activity ---------------------------------------------------- */

  /** A caller line has been said in full: it goes with the turn that ends the speech it is part of. */
  lineEnded(line: SayStep): void {
    if (this.onsetTimer || this.speaking) this.stretch.push(line);
  }

  /** One 20 ms frame of the caller's line: are they making sound? */
  hear(loud: boolean): void {
    const now = Date.now();
    if (loud) {
      this.lastSoundAt = now;
      if (this.sounding) return;
      this.sounding = true;
      // They went on: the turn is not over.
      if (this.silenceTimer) {
        this.forget(this.silenceTimer);
        this.silenceTimer = null;
      }
      if (!this.speaking && !this.onsetTimer) {
        this.stretchBeganAt = now;
        this.onsetTimer = this.later(this.whenReady(this.rng.in(this.timings.speechStartMs)), () => {
          this.onsetTimer = null;
          this.speaking = true;
          this.emit('onSpeechStarted');
        });
      }
      return;
    }
    if (!this.sounding) return;
    this.sounding = false;
    if (this.speaking) {
      const silence = this.timings.turnSilenceMs + this.rng.in(this.timings.turnSilenceJitterMs);
      this.silenceTimer = this.later(silence, () => {
        this.silenceTimer = null;
        this.speechEnded(silence);
      });
    } else if (this.onsetTimer) {
      // Over before the detector made anything of it: no speech, no turn, and its words were never heard.
      this.forget(this.onsetTimer);
      this.onsetTimer = null;
      this.stretchBeganAt = null;
      this.stretch = [];
    }
  }

  private speechEnded(silence: number): void {
    this.speaking = false;
    // OpenAI's measure: the sound, the padding before it and the silence that ended it.
    const duration = this.lastSoundAt - (this.stretchBeganAt ?? this.lastSoundAt) + this.timings.vadPrefixPaddingMs + silence;
    this.stretchBeganAt = null;
    const lines = this.stretch;
    this.stretch = [];
    this.emit('onSpeechStopped', duration);
    this.later(this.rng.in(this.timings.commitMs), () => this.commit(lines));
  }

  /** The turn is in the conversation; its transcript follows. */
  private commit(lines: SayStep[]): void {
    const itemId = `item_c${++this.callerItems}`;
    this.callerTurns += 1;
    this.brain.heard(lines);
    const text =
      lines
        .map((line) => (line.transcript === undefined ? line.text : line.transcript))
        .filter(Boolean)
        .join(' ')
        .trim() || null;
    const failed = this.unruly.chance(this.misbehaviour.failedTranscript);
    const late = this.unruly.chance(this.misbehaviour.lateTranscript);
    const unasked = this.unruly.chance(this.misbehaviour.speaksUnasked);
    const transcriptIn = this.rng.in(late ? this.timings.lateTranscriptMs : this.timings.transcriptMs);
    const unaskedIn = this.rng.in(this.timings.unaskedAfterMs);
    this.emit('onCallerTurn', itemId);
    this.later(transcriptIn, () => this.emit('onCallerTranscript', itemId, failed ? null : text));
    if (unasked) this.later(unaskedIn, () => this.speakUnasked());
  }

  /* ---- For the scripted caller ------------------------------------------- */

  /** When the first audio of a reply left the model at or after `since`; null if none has. */
  firstAudioSince(since: number): number | null {
    for (const at of this.audioStarts) if (at >= since) return at;
    return null;
  }

  /** A reply is on its way or still arriving: the receptionist has not finished. */
  get busy(): boolean {
    return this.active !== null || this.awaitingRequest !== null;
  }

  /* ---- Plumbing ----------------------------------------------------------- */

  /** `ms` from now, or from when the session is ready if that is later. */
  private whenReady(ms: number): number {
    return Math.max(0, this.readyAt - Date.now()) + ms;
  }

  private later(ms: number, work: () => void): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      work();
    }, Math.max(0, Math.round(ms)));
    // Once the socket is down nothing is on its way any more.
    if (this.gone) clearTimeout(timer);
    else this.timers.add(timer);
    return timer;
  }

  private forget(timer: ReturnType<typeof setTimeout>): void {
    clearTimeout(timer);
    this.timers.delete(timer);
  }

  private record(from: ModelLogEntry['from'], name: string, data: unknown): void {
    this.log.push({ t: Date.now() - this.epoch, from, name, data });
  }

  /** Reports to the gateway, as the real session's callbacks do. A throw in there is kept, and the call goes on. */
  private emit<K extends keyof RealtimeConversationCallbacks>(name: K, ...args: Parameters<NonNullable<RealtimeConversationCallbacks[K]>>): void {
    this.record(
      'model',
      name,
      args.map((arg) => (Buffer.isBuffer(arg) ? { bytes: arg.length } : arg)),
    );
    const callback = this.callbacks[name] as ((...given: unknown[]) => void) | undefined;
    if (!callback) return;
    try {
      callback(...args);
    } catch (error) {
      this.errors.push(`${name} threw: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/* -------------------------------------------------------------------------- */
/*  Twilio's side, and the caller                                             */
/* -------------------------------------------------------------------------- */

/** One thing the gateway sent to Twilio, `t` milliseconds into the call. */
export interface TwilioSent {
  t: number;
  event: string;
  /** For media: the audio in the frame. */
  bytes?: number;
  /** For a mark: its name. */
  name?: string;
}

/**
 * Twilio's side of the stream: `PlaybackSocket` at real time, keeping what it
 * was sent and when. It plays audio at 8 bytes a millisecond, one piece after
 * another, and echoes each mark when playback reaches it, as `PlaybackSocket`
 * does and by the same arithmetic. Two things differ, so `send` is its own:
 *
 * - An echo reaches the gateway a moment after playback reaches the mark
 *   (`Timings.markEchoMs`), never from inside `send`. `PlaybackSocket` echoes
 *   the marks of cleared audio while the gateway is still sending the `clear`:
 *   before it has forgotten those marks, so everything it had sent counts as
 *   heard. Twilio's echoes come over the network, after the fact.
 * - The marks wait in one queue behind one timer, not a timer each. A reply
 *   arrives several times faster than it plays, so a long one left over a
 *   hundred timers armed, and the fake clock looks at every one each frame.
 */
class TwilioLine extends PlaybackSocket {
  readonly sent: TwilioSent[] = [];
  /** When audio last reached Twilio. */
  lastMediaAt: number | null = null;

  /** When playback will have reached the end of everything sent. */
  private playedUntil = 0;
  /** Marks not yet echoed, in the order they were sent, each with when playback reaches it. */
  private readonly marks: Array<{ name: string; at: number }> = [];
  private echo: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly epoch: number,
    /** How long an echo of a mark takes to come back. */
    private readonly markEchoMs: number,
  ) {
    super(1);
  }

  /** Audio sent and not yet played. */
  override get playing(): boolean {
    return this.playedUntil > Date.now();
  }

  override send(data: string): void {
    const message = JSON.parse(data) as { event: string; media?: { payload: string }; mark?: { name: string } };
    const now = Date.now();
    const t = now - this.epoch;
    if (message.event === 'media' && message.media) {
      const payload = message.media.payload;
      const bytes = (payload.length / 4) * 3 - (payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0);
      this.sent.push({ t, event: 'media', bytes });
      this.lastMediaAt = now;
      this.playedUntil = Math.max(this.playedUntil, now) + bytes / 8;
    } else if (message.event === 'mark' && message.mark) {
      this.sent.push({ t, event: 'mark', name: message.mark.name });
      this.marks.push({ name: message.mark.name, at: Math.max(this.playedUntil, now) });
      this.armEcho();
    } else if (message.event === 'clear') {
      this.sent.push({ t, event: 'clear' });
      // What was waiting to play is dropped, and Twilio echoes its marks at once.
      this.playedUntil = now;
      for (const mark of this.marks) mark.at = Math.min(mark.at, now);
      if (this.echo) clearTimeout(this.echo);
      this.echo = null;
      this.armEcho();
    } else {
      this.sent.push({ t, event: message.event });
    }
  }

  override close(): void {
    if (this.echo) clearTimeout(this.echo);
    this.echo = null;
    this.marks.length = 0;
    super.close();
  }

  /** One timer, for the mark at the head of the queue: playback reaches the marks in the order they were sent. */
  private armEcho(): void {
    const head = this.marks[0];
    if (this.echo || !head || this.closed) return;
    this.echo = setTimeout(
      () => {
        this.echo = null;
        const now = Date.now();
        while (this.marks[0] && this.marks[0].at + this.markEchoMs <= now) {
          const { name } = this.marks.shift()!;
          this.fromTwilio({ event: 'mark', mark: { name } });
        }
        this.armEcho();
      },
      Math.max(0, Math.ceil(head.at + this.markEchoMs - Date.now())),
    );
  }
}


/** What the scripted caller did, `t` milliseconds into the call. */
export interface CallerLogEntry {
  t: number;
  what: 'began' | 'finished' | 'silent' | 'hung up' | 'gave up';
  text?: string;
}

const FRAME_MS = 20;
/** A frame of sound at full level, and one of digital silence, as μ-law: what the gateway's gauge calls voiced and not. */
const LOUD = Buffer.alloc(160, 0x00);
const QUIET = Buffer.alloc(160, 0xff);
const mediaMessage = (frame: Buffer) => Buffer.from(JSON.stringify({ event: 'media', media: { payload: frame.toString('base64') } }));
const LOUD_MESSAGE = mediaMessage(LOUD);
const QUIET_MESSAGE = mediaMessage(QUIET);

/**
 * The caller: says the scenario's lines one after another, each when its
 * step says to, by what they can hear of the receptionist.
 */
class ScriptedCaller {
  readonly log: CallerLogEntry[] = [];

  private index = 0;
  /** The end of the caller's last line: a reply that starts after it is a reply to it. */
  private anchorAt: number;
  /** When the caller began waiting to take this step. */
  private waitingSince: number;
  private quietSince: number;
  /** The pauses drawn for the step being waited on. */
  private drawn: { pause: number; into: number; patience: number } | null = null;
  /** The line being said, and when it began. */
  private saying: { step: SayStep; began: number; ms: number } | null = null;
  /** For a silent step: when the silence is over, once it has begun. */
  private silentUntil: number | null = null;
  private readonly givesUpAfter: number;

  constructor(
    private readonly steps: readonly CallerStep[],
    private readonly line: TwilioLine,
    private readonly model: () => ScriptedModel | null,
    private readonly timings: Timings,
    private readonly rng: Seeded,
    private readonly epoch: number,
  ) {
    this.anchorAt = this.waitingSince = this.quietSince = Date.now();
    this.givesUpAfter = rng.in(timings.callerGivesUpMs);
  }

  /** The caller's next 20 ms: sound, quiet, or the end of the call. */
  frame(now: number): 'loud' | 'quiet' | 'hangup' {
    const playing = this.line.playing;
    if (playing) this.quietSince = now + FRAME_MS;

    if (this.saying) {
      const { step, began, ms } = this.saying;
      const at = now - began;
      const pauses = step.pauses ?? [];
      const length = ms + pauses.reduce((sum, pause) => sum + pause.ms, 0);
      if (at < length) return pauses.some((pause) => at >= pause.atMs && at < pause.atMs + pause.ms) ? 'quiet' : 'loud';
      this.saying = null;
      this.model()?.lineEnded(step);
      this.note(now, 'finished', step.text);
      this.next(now, true);
      return 'quiet';
    }

    const step = this.steps[this.index];
    if (!step) {
      // Nothing left to say: the receptionist should close the call. A person does not hold a silent line for ever.
      if (playing || now - Math.max(this.waitingSince, this.quietSince) < this.givesUpAfter) return 'quiet';
      this.note(now, 'gave up');
      return 'hangup';
    }

    if (step.kind === 'silent') {
      // Counted once, from the end of the reply: a check-in played meanwhile ("Still there?") does not start it again.
      if (this.silentUntil === null) {
        if (this.due({ at: 'after-reply', pauseMs: { min: 0, max: 0 } }, now, playing)) this.silentUntil = now + step.ms;
        return 'quiet';
      }
      if (now < this.silentUntil) return 'quiet';
      this.silentUntil = null;
      this.note(now, 'silent');
      this.next(now, false);
      return 'quiet';
    }

    if (!this.due(step.when ?? { at: 'after-reply' }, now, playing)) return 'quiet';
    if (step.kind === 'hangup') {
      this.note(now, 'hung up');
      return 'hangup';
    }
    const words = step.text.split(/\s+/).filter(Boolean).length;
    const ms = Math.max(FRAME_MS, Math.round((step.ms ?? words * this.rng.in(this.timings.callerMsPerWord)) / FRAME_MS) * FRAME_MS);
    this.saying = { step, began: now, ms };
    this.note(now, 'began', step.text);
    return 'loud';
  }

  private due(when: When, now: number, playing: boolean): boolean {
    this.drawn ??= {
      pause: this.rng.in(when.at === 'over-reply' ? this.timings.callerReactionMs : (when.pauseMs ?? this.timings.callerReactionMs)),
      into: when.at === 'over-reply' ? this.rng.in(when.intoMs) : 0,
      patience: this.rng.in(this.timings.callerPatienceMs),
    };
    const { pause, into, patience } = this.drawn;
    if (when.at === 'after-pause') return now - this.waitingSince >= pause;

    const model = this.model();
    const replyAt = model?.firstAudioSince(this.anchorAt) ?? null;
    // The reply left the model, reached the line, and nothing of it is still to come or to play.
    const heard = replyAt !== null && this.line.lastMediaAt !== null && this.line.lastMediaAt >= replyAt && !playing && !model?.busy;
    // No reply at all: they go on without one.
    const tired = !playing && now - this.waitingSince >= patience;
    if (when.at === 'over-reply') {
      if (replyAt !== null && playing && now - replyAt >= into) return true;
      // The reply was over before they got a word in: they answer it instead.
      return heard || tired;
    }
    return (heard && now - this.quietSince >= pause) || tired;
  }

  private next(now: number, spoke: boolean): void {
    this.index += 1;
    this.drawn = null;
    this.waitingSince = now;
    if (spoke) this.anchorAt = now;
  }

  private note(now: number, what: CallerLogEntry['what'], text?: string): void {
    this.log.push({ t: now - this.epoch, what, ...(text ? { text } : {}) });
  }
}

/** Short recorded lines, as the filler bank holds them: one clip per line, a rotation per call. */
function fakeFillers(rng: Seeded, lengthMs: Range): { next(kind?: FillerKind): Filler | null; forCall(): FillerPicker } {
  const clips = new Map<string, Filler>();
  const clip = (text: string): Filler => {
    let filler = clips.get(text);
    if (!filler) {
      filler = { text, audio: Buffer.alloc(Math.max(1, Math.round(rng.in(lengthMs) / FRAME_MS)) * 160, 0xff) };
      clips.set(text, filler);
    }
    return filler;
  };
  const rotation = (): FillerPicker => {
    const cursor: Record<FillerKind, number> = { turn: 0, question: 0, detail: 0, stall: 0 };
    return { next: (kind: FillerKind = 'turn') => clip(FILLER_LINES[kind][cursor[kind]++ % FILLER_LINES[kind].length]!) };
  };
  const shared = rotation();
  return { next: (kind) => shared.next(kind), forCall: rotation };
}

/* -------------------------------------------------------------------------- */
/*  The call                                                                  */
/* -------------------------------------------------------------------------- */

export interface SimulationOptions {
  /** Every delay and every choice of the call comes from this. */
  seed: number;
  /** Default: none, the obedient model. */
  misbehaviour?: Partial<Misbehaviour>;
  /** Ranges to use in place of the defaults. */
  timings?: Partial<Timings>;
  /** Recorded filler lines, as on a live call. Default: on. */
  fillers?: boolean;
  /** How long the first reply to a turn may wait for the caller's words. Default: the gateway's own (500). */
  wordsWaitMs?: number;
  /** Whether the next question may be asked before the answer is saved. Default: off. */
  speakFirst?: boolean;
  /** Simulated time after which a call still up is cut off, and `endedBy` says so. Default: five minutes. */
  limitMs?: number;
  /** Have the gateway keep its journal of the call. Default: yes. */
  journal?: boolean;
  /** Print the gateway's own log lines. Default: not, as a fuzz run is hundreds of calls. */
  logs?: boolean;
}

/** A line the receptionist said, from the gateway's own record of it (its AI_RESPONSE event). */
export interface ReceptionistLine {
  text: string;
  /** What the caller heard of it: all of it, unless it was stopped. */
  heard: string;
  stopped: string | null;
  /** A recorded filler line, not a reply of the model. */
  filler: boolean;
  greeting: boolean;
  /** Why the reply was asked for. */
  inReplyTo: string | null;
  turn: number;
}

export interface SimulatedCall {
  scenario: string;
  seed: number;
  /** Everything the gateway received and did, from its own journal; null if the gateway kept none. */
  journal: CallJournal | null;
  /** The backend's events and operations, as the eval harness keeps them. */
  events: InMemoryCallSession['events'];
  ops: OpRecord[];
  /** When the lead was created, in milliseconds into the call, and on which caller turn; null if none was. */
  lead: { atMs: number; callerTurn: number } | null;
  finalContext: ConversationContext;
  /** Everything Twilio was sent, in order. */
  twilio: TwilioSent[];
  /** Everything that passed between the gateway and the scripted model, in order. */
  model: ModelLogEntry[];
  /** The replies the scripted model spoke, as they left it. */
  spoken: SpokenReply[];
  /** The receptionist's lines as the gateway recorded them, in order. */
  receptionist: ReceptionistLine[];
  caller: CallerLogEntry[];
  /** `limit`: still up at the simulated-time limit, and cut off there. `failure`: the gateway gave up on the model. */
  endedBy: 'receptionist' | 'caller' | 'failure' | 'limit';
  /** The gateway's teardown ran to its end: the call was finalised with the backend. */
  tornDown: boolean;
  /** Timers still armed half a minute after the call ended: none should be. */
  timersLeft: number;
  /** Throws the gateway let out, and anything the scripted model could not make sense of. */
  errors: string[];
  /** The start of the call on the simulated clock, in milliseconds since the epoch. */
  startedAt: number;
  /** How long the call lasted, in simulated time. */
  simulatedMs: number;
  /** How long simulating it took. */
  realMs: number;
}

/** When every simulated call starts, on the fake clock. */
export const SIMULATION_EPOCH = Date.UTC(2026, 0, 5, 15, 0, 0);

/** How long the clock runs on after the call has ended, so that anything left armed fires and is seen. */
const TAIL_MS = 30_000;
const DEFAULT_LIMIT_MS = 300_000;
const ALL_LOG_LEVELS = ['log', 'error', 'warn', 'debug', 'verbose', 'fatal'] as const;

/** Lets every promise that is ready run: promises only, since every timer in a simulated call is a fake one. */
const drained = () => new Promise<void>((resolve) => setImmediate(resolve));

/** The times at which timers are due, soonest first: a heap of numbers. */
class DueTimes {
  private readonly heap: number[] = [];

  add(time: number): void {
    const heap = this.heap;
    let i = heap.push(time) - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (heap[parent]! <= time) break;
      heap[i] = heap[parent]!;
      i = parent;
    }
    heap[i] = time;
  }

  /** The soonest time, taken out with every other entry for the same instant; undefined if it is after `limit`, or there is none. */
  take(limit: number): number | undefined {
    const soonest = this.heap[0];
    if (soonest === undefined || soonest > limit) return undefined;
    while (this.heap[0] === soonest) this.pop();
    return soonest;
  }

  private pop(): void {
    const heap = this.heap;
    const last = heap.pop()!;
    if (heap.length === 0) return;
    let i = 0;
    for (;;) {
      let child = 2 * i + 1;
      if (child >= heap.length) break;
      if (child + 1 < heap.length && heap[child + 1]! < heap[child]!) child += 1;
      if (heap[child]! >= last) break;
      heap[i] = heap[child]!;
      i = child;
    }
    heap[i] = last;
  }
}

/**
 * Runs `scenario` as one call through the real gateway and returns
 * everything that happened. The clock is faked for as long as it runs and
 * given back at the end, also when the call throws.
 */
export async function runSimulatedCall(scenario: Scenario, options: SimulationOptions): Promise<SimulatedCall> {
  const realStart = performance.now();
  const timings: Timings = { ...DEFAULT_TIMINGS, ...options.timings };
  const misbehaviour: Misbehaviour = { ...OBEDIENT, ...options.misbehaviour };
  const limitMs = options.limitMs ?? DEFAULT_LIMIT_MS;
  const seeded = new Seeded(options.seed);
  const errors: string[] = [];

  if (!options.logs) Logger.overrideLogger(['fatal']);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: SIMULATION_EPOCH });
  const fakeSetTimeout = globalThis.setTimeout;
  try {
    // The fake clock does not say when its next timer is due, and finds it by
    // looking at every timer it holds. Asked that several times a frame, it was
    // half the cost of a call. So each timer's time is noted here as it is
    // armed, and the clock is moved straight to it.
    const due = new DueTimes();
    let firing = false;
    globalThis.setTimeout = ((handler: () => void, ms?: number, ...args: unknown[]) => {
      const delay = Math.max(0, Math.trunc(Number(ms) || 0));
      // As the fake clock counts it: armed with no delay while another timer fires, it is due a millisecond on.
      due.add(Date.now() + (delay || (firing ? 1 : 0)));
      return (fakeSetTimeout as (...given: unknown[]) => unknown)(handler, ms, ...args);
    }) as unknown as typeof setTimeout;

    /** Moves the clock on, firing whatever is due on the way. A throw in a timer is kept, and the call goes on. */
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
    /**
     * Moves the clock on by `ms`, one instant with a timer at a time, letting
     * what each leaves behind run before the next. `untilIdle`: stops early
     * once no timer is left, since nothing more can happen.
     */
    const advance = async (ms: number, untilIdle = false): Promise<void> => {
      const end = Date.now() + ms;
      await drained();
      for (;;) {
        if (untilIdle && vi.getTimerCount() === 0) return;
        const next = due.take(end);
        if (next === undefined) break;
        // A time noted for a timer since cleared fires nothing, and costs only the look.
        fire(next - Date.now());
        await drained();
      }
      fire(end - Date.now());
    };

    let model: ScriptedModel | null = null;
    const judge = new NoopJudge();
    const session = new InMemoryCallSession(() => model?.callerTurns ?? 0, judge);
    let lead: SimulatedCall['lead'] = null;
    let tornDown = false;
    let failure = false;

    // The backend, a few milliseconds away, as the database is on a live call.
    const backendDelays = seeded.fork('backend');
    const slow = async <T>(work: () => Promise<T>): Promise<T> => {
      const ms = backendDelays.in(timings.backendMs);
      if (ms > 0) await new Promise<void>((resolve) => setTimeout(resolve, ms));
      const result = await work();
      if (lead === null && session.leadCreatedAtTurn !== null) lead = { atMs: Date.now() - SIMULATION_EPOCH, callerTurn: session.leadCreatedAtTurn };
      return result;
    };
    const backend = {
      applyIntakeOperation: (...args: Parameters<InMemoryCallSession['applyIntakeOperation']>) => slow(() => session.applyIntakeOperation(...args)),
      judgeCallerLine: (...args: Parameters<InMemoryCallSession['judgeCallerLine']>) => slow(() => session.judgeCallerLine(...args)),
      judgeReply: (...args: Parameters<InMemoryCallSession['judgeReply']>) => slow(() => session.judgeReply(...args)),
      appendAiTranscriptLine: () => slow(() => session.appendAiTranscriptLine()),
      logCallEvent: (...args: Parameters<InMemoryCallSession['logCallEvent']>) => slow(() => session.logCallEvent(...args)),
      handleEvent: (_businessId: string, _callId: string, input?: { kind?: string }) =>
        slow(async () => {
          if (input?.kind === 'PROVIDER_ERROR') failure = true;
          const result = await session.handleEvent();
          tornDown = true;
          return result;
        }),
    };
    const businessConfig = { load: () => slow(async () => ({ flow: EVAL_CONFIG, defaultRegionPrefix: '+1' })) };

    const modelDelays = seeded.fork('model');
    const unruly = seeded.fork('misbehaviour');
    const factory: RealtimeConversationFactory = ({ callbacks }) => {
      model = new ScriptedModel(callbacks, timings, misbehaviour, modelDelays, unruly, SIMULATION_EPOCH);
      return model;
    };
    const fillers = options.fillers === false ? undefined : fakeFillers(seeded.fork('fillers'), timings.fillerMs);
    const sink = new MemoryJournalSink();
    // No gate, no greeting bank, no live transcriber: Twilio's side is ours, and the model speaks the greeting.
    const gateway = new RealtimeVoiceGateway(
      backend as never,
      businessConfig as never,
      factory as never,
      fillers,
      judge,
      undefined,
      undefined,
      options.wordsWaitMs ?? WORDS_WAIT_MS,
      null,
      options.speakFirst ?? false,
      options.journal === false ? null : sink,
    );
    const line = new TwilioLine(SIMULATION_EPOCH, seeded.fork('twilio').in(timings.markEchoMs));
    gateway.handleConnection(line as never);

    const caller = new ScriptedCaller(scenario.steps, line, () => model, timings, seeded.fork('caller'), SIMULATION_EPOCH);
    const hangUp = () => {
      // As Twilio does when the caller hangs up: the stream is stopped, then its socket closes.
      line.fromTwilio({ event: 'stop' });
      line.close();
    };

    line.fromTwilio({
      event: 'start',
      streamSid: 'MZsimulated',
      start: {
        callSid: 'CAsimulated',
        customParameters: { businessId: 'simulated', callId: `${scenario.name}-${options.seed}`, greeting: scenario.greeting ?? EVAL_GREETING, callerNumber: EVAL_CALLER },
      },
    });

    let endedBy: SimulatedCall['endedBy'] | null = null;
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
          // One frame from Twilio, heard by OpenAI and by the gateway, then the 20 ms it stands for.
          (model as ScriptedModel | null)?.hear(move === 'loud');
          line.emit('message', move === 'loud' ? LOUD_MESSAGE : QUIET_MESSAGE);
          await advance(FRAME_MS);
        }
      }
    }
    const simulatedMs = Date.now() - SIMULATION_EPOCH;

    // The call is over. Whatever is still to arrive arrives, and a timer left armed fires where the journal sees it.
    await advance(TAIL_MS, true);
    const timersLeft = vi.getTimerCount();
    const scripted = model as ScriptedModel | null;

    return {
      scenario: scenario.name,
      seed: options.seed,
      journal: sink.last ?? null,
      events: session.events,
      ops: session.ops,
      lead,
      finalContext: structuredClone(session.context),
      twilio: line.sent,
      model: scripted?.log ?? [],
      spoken: scripted?.spoken ?? [],
      receptionist: receptionistLines(session.events),
      caller: caller.log,
      endedBy: endedBy === 'receptionist' && failure ? 'failure' : endedBy,
      tornDown,
      timersLeft,
      errors: [...errors, ...(scripted?.errors ?? [])],
      startedAt: SIMULATION_EPOCH,
      simulatedMs,
      realMs: performance.now() - realStart,
    };
  } finally {
    globalThis.setTimeout = fakeSetTimeout;
    vi.useRealTimers();
    if (!options.logs) Logger.overrideLogger([...ALL_LOG_LEVELS]);
  }
}

/** The receptionist's lines, in the order the gateway settled them. */
function receptionistLines(events: InMemoryCallSession['events']): ReceptionistLine[] {
  const lines: ReceptionistLine[] = [];
  for (const event of events) {
    if (event.type !== 'AI_RESPONSE') continue;
    const said = event.payload as { text?: string; stopped?: string | null; heard?: string; filler?: boolean; greeting?: boolean; inReplyTo?: string | null; turn?: number };
    const text = said.text ?? '';
    lines.push({
      text,
      heard: said.stopped ? (said.heard ?? '') : text,
      stopped: said.stopped ?? null,
      filler: Boolean(said.filler),
      greeting: Boolean(said.greeting),
      inReplyTo: said.inReplyTo ?? null,
      turn: said.turn ?? event.turn,
    });
  }
  return lines;
}
