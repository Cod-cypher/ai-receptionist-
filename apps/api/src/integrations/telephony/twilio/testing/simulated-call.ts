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
 *
 * A call can be asked for more (`SimulationOptions`): a live transcriber
 * beside the session, a greeting played from a recording, a stream gate, the
 * tenant's limits, the rules as a judge, a session that is slow, errs or goes
 * down, marks that come back late or never, a backend that fails or is slow,
 * a second `start`. All of it is off unless asked for, and each part draws
 * from a generator of its own, so that a call which asks for none of it is
 * the call it was before any of it was written: the golden fingerprints
 * (`golden-calls.test.ts`) are kept for those calls, and must not move.
 */

import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { vi } from 'vitest';

import { ASK_PHRASINGS } from '../../../../conversation/next-action';
import type { ConversationContext, FlowConfig } from '../../../../conversation/types';
import { NoopJudge } from '../../../judgment/noop.judge';
import { RulesJudge } from '../../../judgment/rules.judge';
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
  SPELL_YOUR_NAME,
  TURN_LIMIT_GOODBYE_INSTRUCTIONS,
  UNCONFIRMED_GOODBYE_INSTRUCTIONS,
  classifyCallerWords,
} from '../../../realtime/realtime-instructions';
import { TOOL } from '../../../realtime/realtime-tools';
import type { SttProvider, SttResultMeta, SttSession, SttSessionCallbacks, SttSessionOptions } from '../../../stt/stt-provider.interface';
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

  // What follows is drawn only by what is off unless asked for (a live
  // transcriber, a stream gate, the newer kinds of misbehaviour), each from a
  // generator of its own: a call that uses none of it goes as it always did.

  /** From a reply being asked for to it starting, when it is slow to (`Misbehaviour.slowStart`): on a real call OpenAI took 16 s. */
  slowStartMs: Range;
  /** From a caller turn to the session reporting an error, or going down, when it does (`Misbehaviour.sessionError`, `sessionDrops`). */
  sessionFaultMs: Range;
  /** How far into the goodbye the session goes down, when it does (`Misbehaviour.dropsInGoodbye`). */
  goodbyeDropMs: Range;
  /** How long a save takes when the backend is slow over it (`SimulationOptions.slowSaves`): the judge is asked on the way. */
  backendSlowMs: Range;
  /**
   * How much longer an echo of a mark takes when it is held up
   * (`TwilioFaults.lateMark`). Kept short: the caller's audio comes over the
   * same socket and is not held up with it here, as it would be on a line
   * that really stalled.
   */
  lateMarkMs: Range;
  /** How long the stream gate takes to look the call up (`SimulationOptions.gate`). */
  gateMs: Range;
  /** How long the live transcriber's connection takes to open. */
  sttOpenMs: Range;
  /** From a word being said to the live transcriber's running text holding it. */
  sttInterimMs: Range;
  /** From the end of a caller line to the live transcriber settling it. */
  sttSettleMs: Range;
  /** The same, for a line it is slow to settle (`LiveTranscription.lateSettle`). */
  sttLateSettleMs: Range;
  /** The length of the greeting, when it is played from a recording (`SimulationOptions.recordedGreeting`). */
  greetingMs: Range;

  // The turn detector as the gateway meets it on a real call (see `MEASURED_TIMINGS`). Both are nothing by
  // default, and then drawn from no generator: a call that does not ask for them goes as it always did.

  /**
   * From the turn detector deciding something (speech has begun, speech has
   * ended) to the gateway hearing of it. On a real call OpenAI decides on the
   * audio it has been sent, and its word comes back over the network: by then
   * the caller may have done something else. Nothing: the gateway hears at
   * the instant of the decision, as the simulator always had it.
   */
  vadEventLagMs: Range;
  /**
   * The quiet after which the live transcriber takes a stretch of speech to
   * be over and settles it (Deepgram's `endpointing`, 400 in the provider).
   * A pause shorter than this does not settle anything: the running text goes
   * on growing across it. Nothing: each line is settled once it has been said
   * in full, whatever its pauses, as the simulator always had it.
   */
  sttEndpointMs: number;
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
  slowStartMs: { min: 5_200, max: 17_000 },
  sessionFaultMs: { min: 50, max: 2_500 },
  goodbyeDropMs: { min: 50, max: 3_000 },
  backendSlowMs: { min: 80, max: 900 },
  lateMarkMs: { min: 100, max: 500 },
  gateMs: { min: 5, max: 80 },
  sttOpenMs: { min: 120, max: 700 },
  sttInterimMs: { min: 120, max: 380 },
  sttSettleMs: { min: 60, max: 420 },
  sttLateSettleMs: { min: 600, max: 2_600 },
  greetingMs: { min: 2_400, max: 3_400 },
  vadEventLagMs: { min: 0, max: 0 },
  sttEndpointMs: 0,
};

/**
 * The delays of a real call, as its journal shows them: fitted to the seven
 * real calls journalled from 22 to 25 November 2026 with the turn detector at
 * its current setting (`server_vad`, `silence_duration_ms` 450), 80 caller
 * turns in all. `real-call-timing.ts` has the figures and what each was
 * measured from; `realistic-calls.test.ts` holds a simulated call to them.
 *
 * WHAT THE 450 IS, AND IS NOT. `turnSilenceMs` is the silence the detector
 * is told to wait for. It is not when the gateway learns a turn has ended.
 * On those calls the gateway heard of the end a median 925 ms after the
 * caller's last sound (791 to 993 for the middle four fifths), and of the
 * start of speech a median 405 ms after their first sound. Three things lie
 * between the caller going quiet and the gateway knowing:
 *
 *  - the silence itself, 450 ms;
 *  - what the detector adds to it (`turnSilenceJitterMs`). The journals show
 *    it as the pauses that did and did not end a turn: of the pauses inside
 *    one turn the longest were 489 to 701 ms, and the shortest that ended a
 *    turn were 552 and 561 ms. So a pause ends the turn somewhere from 490 to
 *    700 ms, not at 450: the detector hears speech a little longer than the
 *    gateway's own gauge does;
 *  - the way back to the gateway (`vadEventLagMs`).
 *
 * The journals give the two totals and the pauses. They do not say how the
 * rest divides between the detector and the network, since no journal of
 * those days kept where in its audio OpenAI placed each event (they do from
 * 25 November: `meta` in call-journal.ts). The division here is the one that
 * fits all four figures at once: with 260 to 370 ms for the way back, the end
 * of a turn arrives 750 to 1,070 ms after the last sound and the start of
 * speech 310 to 500 ms after the first. It is a fit, not a measurement.
 *
 * What follows from it is what the simulator had no way to show before: the
 * caller is often talking again when the gateway is told their turn has
 * ended. On those calls that was 7 turns of 80, by 24 to 363 ms.
 */
export const MEASURED_TIMINGS: Timings = {
  ...DEFAULT_TIMINGS,
  // The detector's own share of noticing speech; with the way back, 310 to 500 ms (measured: 354 to 469, median 405).
  speechStartMs: { min: 50, max: 130 },
  turnSilenceMs: 450,
  turnSilenceJitterMs: { min: 40, max: 250 },
  vadEventLagMs: { min: 260, max: 370 },
  // Measured: median 1 ms, nine in ten within 2.
  commitMs: { min: 0, max: 4 },
  // Measured: 340 to 559 for the middle four fifths, median 443 (least 244, most 707).
  transcriptMs: { min: 300, max: 600 },
  // Measured: 261 to 339, median 311.
  responseCreatedMs: { min: 250, max: 350 },
  // Measured: 290 to 466, median 373. With the line above: 530 to 830 from the request (measured 592 to 841, median 682).
  firstAudioMs: { min: 280, max: 480 },
  // Measured: 192 to 357, median 276; then 72 to 163, median 98.
  toolCallStartMs: { min: 190, max: 360 },
  toolCallDoneMs: { min: 70, max: 170 },
  // Measured for a state read: 20 to 65, median 38. A write of a trail event is quicker (6 to 27), a save slower.
  backendMs: { min: 10, max: 65 },
  // The live transcriber. Its last settled segment came a median 1,031 ms after the caller's last sound (834 for the
  // quickest tenth, 1,503 for three in four, 2,359 for nine in ten): its own 400 ms of quiet, then this.
  sttEndpointMs: 400,
  sttSettleMs: { min: 330, max: 700 },
  sttLateSettleMs: { min: 700, max: 2_900 },
  // Not measured: no journal of those days has where in the audio a running text had got to. The last running text
  // before a turn was committed came a median 489 ms before it, which with the 925 above puts it about 440 ms behind.
  sttInterimMs: { min: 250, max: 550 },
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

  // The session itself going wrong. Each is decided by a generator of its
  // own, so that switching one on moves none of the draws above.

  /** A reply asked for takes many seconds to start (`Timings.slowStartMs`). */
  slowStart: number;
  /** A reply asked for never starts, and nothing asked for after it does either: the session is stuck behind it. */
  neverStarts: number;
  /** After a caller turn, the session reports an error (`onError`) and carries on. */
  sessionError: number;
  /** After a caller turn, the session's socket goes down (`onClose`): nothing more comes from it. */
  sessionDrops: number;
  /** The session's socket goes down while the goodbye is being said. */
  dropsInGoodbye: number;
  /** A tool call's arguments arrive cut short, and cannot be read; the model sends the detail again with its next reply. */
  garbledToolCall: number;
  /** A detail the caller gave is never saved: the model does not take it for one. */
  skipsSave: number;
  /** A save cut short (its reply failed, or was cancelled) is taken as made, and not sent again. */
  forgetsCutSave: number;
  /**
   * A caller turn's words are reported before the turn itself. OpenAI does not
   * do this: a turn is transcribed once it is committed. Here only to show
   * what the gateway makes of it.
   */
  transcriptBeforeTurn: number;

  // What the session's transcriber does with its one event per turn. Decided
  // by a generator of their own, like the session's faults above.

  /** A caller turn's transcript is reported a second time, a moment after the first. */
  duplicateTranscript: number;
  /** A caller turn's transcript never comes at all: neither words nor a failure. */
  missingTranscript: number;
  /**
   * With our own turn ends: a commit of the gateway's is taken into the
   * conversation, and its acknowledgement never comes, nor its transcript.
   * Drawn only when asked for, so that every other call draws as before.
   */
  lostAck?: number;
  /** With our own turn ends: the session refuses a commit of the gateway's (`onCommitFailed`); the turn is not in the conversation. */
  refusedCommit?: number;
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
  slowStart: 0,
  neverStarts: 0,
  sessionError: 0,
  sessionDrops: 0,
  dropsInGoodbye: 0,
  garbledToolCall: 0,
  skipsSave: 0,
  forgetsCutSave: 0,
  transcriptBeforeTurn: 0,
  duplicateTranscript: 0,
  missingTranscript: 0,
};

/**
 * Everything the model itself does wrong switched on, often enough that a
 * call of a dozen turns meets most of it. The session stays up: what it does
 * when it does not is in `HARSH`. The golden calls are run with this, so its
 * figures are not to be changed.
 */
export const UNRULY: Misbehaviour = {
  ...OBEDIENT,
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

/**
 * A bad day: the model misbehaves about twice as often, and the session
 * under it is slow to start replies, reports errors, garbles a tool call
 * now and then, and sometimes goes down. Not the model losing what the
 * caller said (`skipsSave`, `forgetsCutSave`): the scripted caller says each
 * detail once and cannot be asked again, so those only measure the caller.
 */
export const HARSH: Misbehaviour = {
  ...OBEDIENT,
  speaksUnasked: 0.15,
  strayQuestion: 0.2,
  lateToolCall: 0.2,
  failedResponse: 0.14,
  deltasAfterCancel: 0.7,
  lateTranscript: 0.18,
  failedTranscript: 0.12,
  guardrailLine: 0.12,
  bareAck: 0.2,
  speaksWithSave: 0.4,
  slowStart: 0.04,
  neverStarts: 0.004,
  sessionError: 0.04,
  sessionDrops: 0.01,
  dropsInGoodbye: 0.08,
  garbledToolCall: 0.08,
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
  | { at: 'over-reply'; intoMs: Range }
  /**
   * Once the line has gone quiet, a pause later, whether or not anything new
   * was said to them: how a caller answers the question they said "uh-huh"
   * over, which gets no second reply.
   */
  | { at: 'when-quiet'; pauseMs?: Range }
  /**
   * Just as the receptionist's next reply ends: `aroundMs` before its last
   * sound when positive, after it when negative. The caller who starts to
   * answer on the last word of the question.
   */
  | { at: 'as-reply-ends'; aroundMs: Range }
  /** While the model's tool call is with the backend: a hang-up in the middle of a save. Needs a backend slow enough to be caught at it (`slowSaves`). */
  | { at: 'while-saving' };

/**
 * A point in what follows a pause of the caller's, for a caller who goes on
 * at that point and not after a set time (`SpeechPart.pause`). Each is a
 * separate moment of a real call, and on a real call they are far apart:
 *
 *   detector-decided   the turn detector has decided their speech is over. The gateway does not know yet.
 *   speech-stopped     the gateway has been told so (`onSpeechStopped`).
 *   committed          the gateway has been given the turn (`onCallerTurn`).
 *   transcript         the session's transcript of that turn has reached the gateway.
 *   requested          the gateway has asked the model for a reply since that turn.
 *   response-started   the model has reported that reply started.
 *   first-audio        the reply's first audio is due at the gateway. With a negative `plusMs`: that long before it.
 *   heard              the reply's first audio has reached the caller's line.
 */
export type Stage = 'detector-decided' | 'speech-stopped' | 'committed' | 'transcript' | 'requested' | 'response-started' | 'first-audio' | 'heard';

/** A pause that lasts until something has happened on the call, and `plusMs` after it. */
export interface PauseUntil {
  until: Stage;
  /** How long after that point they go on. Negative only for `first-audio`. Default: at once. */
  plusMs?: number;
  /** They go on after this long whatever has or has not happened: a stage that never comes must not hold the call. Default: 8 s. */
  atMostMs?: number;
}

/**
 * One stretch of a caller's line, said without a break. A line said in parts
 * is sound, quiet, sound: the turn detector hears each quiet for itself, and
 * a quiet long enough ends the turn there, with only the parts said so far
 * in it. Nothing joins them back up but what the gateway does.
 */
export interface SpeechPart {
  text: string;
  /** How long this part takes to say. Left out: from its words (`Timings.callerMsPerWord`). */
  ms?: number;
  /** The quiet before this part, after the one before it: a length, or until something has happened. Not on the first part. */
  pause?: number | PauseUntil;
  /** What the session's transcriber writes for this part, when not the part itself; null for nothing. */
  transcript?: string | null;
  /** What the live transcriber makes of it, when it differs from the session's own; null for nothing. */
  liveTranscript?: string | null;
  /** How sure the live transcriber says it is of this part, 0 to 1. Default 0.98. */
  liveConfidence?: number;
  /** What the model should save once it has heard this part, with everything before it. */
  calls?: ScriptedToolCall[];
  /**
   * What the model saves if their turn is ended after this part, with the
   * rest of the line still to come: half an address taken for the whole. On
   * a real call (be577e89) "I'm in the ninety first" was saved as where they
   * were while they went on to say the street.
   */
  ifCut?: ScriptedToolCall[];
}

export interface SayStep {
  kind: 'say';
  text: string;
  /**
   * The line as the stretches it is said in, with the pauses between them.
   * `text` is then all of them together, for the logs. Each part keeps its
   * own words, transcripts and saves: which turn a part ends up in is for
   * the turn detector to decide, not for the script.
   */
  parts?: SpeechPart[];
  /** How long the line takes to say. Left out: from its words (`Timings.callerMsPerWord`). */
  ms?: number;
  /** Default: after the reply, a pause later. */
  when?: When;
  /** What the model should save on hearing it. */
  calls?: ScriptedToolCall[];
  /** What the transcriber writes, when not the line itself; null for a line it makes nothing of. */
  transcript?: string | null;
  /** What the live transcriber makes of it, when one listens and it differs from the session's own; null for nothing. */
  liveTranscript?: string | null;
  /**
   * Breaks in the sound, `atMs` into it. Keep each shorter than the turn
   * detector's silence: a longer one ends the turn there, with no words in it,
   * and the line's words come with the turn that finishes it.
   */
  pauses?: Array<{ atMs: number; ms: number }>;
}

export type CallerStep =
  | SayStep
  /** A breath, a sigh, a rustle: sound on the line that is not speech, and that no transcriber makes words of. */
  | { kind: 'breath'; ms: number; when?: When }
  /** Says nothing for this long once the receptionist's reply has been heard; the next step's own timing starts after it. */
  | { kind: 'silent'; ms: number }
  | { kind: 'hangup'; when?: When };

export interface Scenario {
  name: string;
  /** The greeting the voice webhook chose. Default: the eval's. */
  greeting?: string;
  steps: CallerStep[];
  /**
   * What the lead must hold when the caller has said yes to the read-back:
   * the details as the caller last gave them, a correction in place of what
   * it corrected. Checked by `checkCall` (call-invariants.ts) on a call that
   * got that far, whatever the timing did to it on the way.
   */
  expect?: { values: Record<string, unknown> };
}

export const say = (text: string, extra: Partial<Omit<SayStep, 'kind' | 'text'>> = {}): SayStep => ({ kind: 'say', text, ...extra });

/**
 * A line said in parts, with a pause before each part after the first:
 * `sayInParts(["I'm at 5532", { text: 'Big River Drive.', pause: 500 }])`.
 * A string is a part with nothing else to it.
 */
export function sayInParts(parts: ReadonlyArray<string | SpeechPart>, extra: Partial<Omit<SayStep, 'kind' | 'text' | 'parts'>> = {}): SayStep {
  const made = parts.map((part) => (typeof part === 'string' ? { text: part } : part));
  return { kind: 'say', text: made.map((part) => part.text).join(' '), parts: made, ...extra };
}
export const save = (args: Record<string, unknown>): ScriptedToolCall[] => [{ tool: TOOL.UPDATE, args }];
export const confirm: ScriptedToolCall[] = [{ tool: TOOL.COMPLETE, args: { callerConfirmed: true } }];

/** The answer to "What year is the Civic?", asked after the name of a caller who gave a make and model without one. */
export const A_2016: SayStep = say("It's a 2016.", { calls: save({ vehicleYear: '2016' }) });

/** A plain tow call, from the greeting to a confirmed lead. */
export const PLAIN_TOW: Scenario = {
  name: 'plain-tow',
  steps: [
    say("Hi, I need a tow. My car won't start.", { calls: save({ serviceType: 'tow', vehicleCondition: "won't start" }) }),
    say("I'm at 3114 Holloway Street.", { calls: save({ location: '3114 Holloway Street' }) }),
    say("It's a Honda Civic.", { calls: save({ vehicleMake: 'Honda', vehicleModel: 'Civic' }) }),
    say('My name is Ali.', { calls: save({ customerName: 'Ali' }) }),
    A_2016,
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
    A_2016,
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
 * then where on it). They said only "my truck": asked once for its make and
 * model they give them, and asked its year, after their name, they do not
 * know it.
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
    say("It's a Ford F-150.", { calls: save({ vehicleMake: 'Ford', vehicleModel: 'F-150' }) }),
    say("No, it's stuck.", { calls: save({ vehicleMovable: false }) }),
    say("It's Dana.", { calls: save({ customerName: 'Dana' }) }),
    say("I don't know."),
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

/**
 * The four calls the golden fingerprints are kept for (`golden-calls.test.ts`
 * runs every one in this list): nothing is added here. The calls written
 * since are in `more-scenarios.ts`.
 */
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

/**
 * One stretch of the caller's speech, as it was said: a whole line, or one
 * part of a line said in parts. Kept as it was spoken, with when, whatever
 * turn the turn detector then puts it in.
 */
export interface HeardPart {
  /** The step of the scenario it is, or is part of, counted from 0. */
  step: number;
  /** Which part of that step, counted from 0: 0 for a line said whole. */
  part: number;
  /** Nothing of the line comes after it. */
  last: boolean;
  text: string;
  /** What the session's transcriber writes for it, when not `text`; null for nothing. */
  transcript?: string | null;
  /** What the live transcriber makes of it, when it differs; null for nothing. */
  liveTranscript?: string | null;
  liveConfidence?: number;
  calls?: ScriptedToolCall[];
  ifCut?: ScriptedToolCall[];
  /** When its first and its last sound were made, in milliseconds into the call. */
  beganAt: number;
  endedAt: number;
}

/**
 * One caller turn as the turn detector made it, with every moment of it
 * that a real call keeps apart, in milliseconds into the call. Null: it has
 * not happened (the call ended first, or the transcript never came).
 */
export interface SimulatedTurn {
  /** The audio item it was committed as. */
  item: string | null;
  /** The stretches of speech that are in it, in the order they were said: none for a sound with no words to it. */
  parts: HeardPart[];
  /** The caller's first and last sound in it. */
  firstSoundAt: number | null;
  lastSoundAt: number;
  /** The turn detector decided the speech was over. Nobody on the gateway's side knows yet. */
  decidedAt: number;
  /** The gateway was told the speech had stopped (`onSpeechStopped`). */
  stoppedAt: number | null;
  /** The gateway was given the turn (`onCallerTurn`). */
  committedAt: number | null;
  /** The session's transcript of it reached the gateway, the first time. */
  transcriptAt: number | null;
  /** What that transcript said: null for none, or for one that failed. */
  transcript: string | null;
  /** The gateway asked the model for a reply, the first time after the turn. */
  requestedAt: number | null;
  /** The model reported that reply started, and when its first audio was due at the gateway. */
  responseStartedAt: number | null;
  firstAudioDueAt: number | null;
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
/** That question, named only for an answer with a make and model in it: the vehicle question's (`nextQuestion` in action-note.ts). */
const FOR_A_MAKE_AND_MODEL = /[Ii]f it's a make and model: save it/;
/** What to say to a caller cut off mid-sentence (`callerJustSaidRule`). */
const FINISH_LINE = /Ask them to finish, like: "(.*)" Say only that/;
/** The question asked before the answer is saved (`speakFirstInstructions`). */
const SPEAK_FIRST_LINE = /ask exactly: "(.*)"$/m;
/** The thanks a name is said back in, ahead of that question (`nameSpeakFirstInstructions`). */
const NAME_THANKS_LINE = /^Say "([^"]*)" and then ask exactly/m;
const REQUIRED_ACTION = /REQUIRED ACTION: (\w+)/;
/** The gateway sends one-off instructions after the receptionist's own, under this heading (`rightNow`). */
const RIGHT_NOW = '\n\nRIGHT NOW\n';

/** The kinds of caller line that are answered first, by how the rule for them opens, and an answer that breaks no rule. */
const ANSWERS: ReadonlyArray<readonly [string, string]> = [
  ["That's a question.", 'The team will go over that with you when they call.'],
  ["That's a complaint.", "You're right, I'm listening."],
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
  /** The caller's latest turn as they said it. Used only where a reply is asked for with no transcript: a real model answers what it heard. */
  private heardText = '';
  /** Tool calls made whose results are not back, and the details each carries. */
  private readonly sent = new Map<string, ScriptedToolCall[]>();
  /** Tool calls whose arguments went out cut short: what they carried is sent again. */
  private readonly garbled = new Set<string>();
  private calls = 0;

  constructor(
    private readonly rng: Seeded,
    private readonly misbehaviour: Misbehaviour,
    private readonly unread: (what: string) => void,
    /** Decides the newer kinds of misbehaviour, so that they move none of the draws of `rng`. */
    private readonly more: Seeded,
    /** Set before the ids of a second session's tool calls, which are not the first's. */
    private readonly idPrefix = '',
  ) {}

  note(text: string): void {
    if (REQUIRED_ACTION.test(text)) this.directive = text;
  }

  /** The caller's turn is in the conversation: the model has heard these lines, or these parts of lines. */
  heard(lines: readonly HeardPart[]): void {
    // What it heard, whatever any transcriber writes of it: the model has the audio.
    this.heardText = lines.map((line) => line.text).join(' ');
    for (const line of lines) {
      const calls = line.calls ?? [];
      // Heard, and not taken for a detail: it is never saved.
      if (calls.length > 0 && this.more.chance(this.misbehaviour.skipsSave)) continue;
      this.pending.push(...calls);
    }
    // The turn was ended part-way through a line: the model takes what it has for the whole of it.
    const cut = lines.at(-1);
    if (cut && !cut.last && cut.ifCut) this.pending.push(...cut.ifCut);
  }

  /**
   * A tool call's result is back: what it carried is saved, or refused, and
   * either way not to be sent again. Unless its arguments could not be read:
   * the model is told so, and sends them again.
   */
  result(callId: string): void {
    const carried = this.sent.get(callId);
    if (!carried) return;
    this.sent.delete(callId);
    if (this.garbled.delete(callId)) return;
    this.pending = this.pending.filter((call) => !carried.includes(call));
  }

  /** A save that never finished is taken as made: what it carried is not sent again. */
  forget(callId: string): void {
    this.garbled.delete(callId);
    this.result(callId);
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
      // Thanked by name, then the question (`nameSpeakFirstInstructions`).
      const thanks = NAME_THANKS_LINE.exec(oneOff)?.[1];
      if (first !== undefined && thanks !== undefined && oneOff.startsWith('The caller just told you their name:')) return { say: join(thanks, first) };
      if (oneOff.includes(SPELL_YOUR_NAME)) return { say: SPELL_YOUR_NAME };
    }

    const action = REQUIRED_ACTION.exec(this.directive ?? '')?.[1] ?? null;
    const mayCall = toolChoice !== 'none' && !unasked && action !== 'CLOSE';
    const required = toolChoice === 'required';
    if (mayCall && (this.pending.length > 0 || required)) {
      // Told to save, the real model has also said "Got it." and saved nothing.
      if (!required && roll.bareAck < m.bareAck) return { say: ack };
      // The question named for a make and model is not asked of a caller who gave only a kind of vehicle.
      const answersIt = !FOR_A_MAKE_AND_MODEL.test(this.directive ?? '') || this.pending.some((call) => Boolean(call.args.vehicleMake && call.args.vehicleModel));
      const tools = this.toolCalls();
      const followUp = FOLLOW_UP_LINE.exec(this.directive ?? '')?.[1];
      if (!required && followUp !== undefined && answersIt && roll.withSave < m.speaksWithSave) return { say: join(ack, followUp), tools };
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
      const callId = `call_${this.idPrefix}${++this.calls}`;
      this.sent.set(callId, made.carried);
      const args = JSON.stringify(made.args);
      // Realtime function arguments are not checked against the schema: now and then they are not even whole.
      if (!this.more.chance(this.misbehaviour.garbledToolCall)) return { callId, name: made.name, arguments: args };
      this.garbled.add(callId);
      return { callId, name: made.name, arguments: args.slice(0, Math.max(1, args.length - 2)) };
    });
  }

  /**
   * The words of a reply that speaks. `scripted`: given word for word, so
   * not where a misbehaving model puts words of its own.
   */
  private line(oneOff: string | null, action: string | null, ack: string): { text: string; scripted: boolean } {
    const note = this.directive ?? '';
    // Told to speak now and save after, with what is still needed (`speakThenSaveInstructions`).
    if (oneOff?.includes('Do not call a tool in this reply: what they said is saved straight after it.')) {
      return { text: this.speakThenSave(oneOff, ack), scripted: false };
    }
    // Instructions about the caller's own words (`replyInstructions`, `remarkInstructions`) carry the rule and the ask themselves.
    const told = oneOff !== null && oneOff.startsWith('The caller just said: "') ? oneOff : null;
    const saving = ['Now save what the caller said', "Now save the caller's name", 'The caller just spelled their name', 'The caller says they have already told you'].some((start) =>
      oneOff?.startsWith(start),
    );
    // A yes that was not taken: it says what the refusal says to say, the line in quotes at its end.
    if (oneOff?.startsWith('Do not call a tool in this reply: speak.')) {
      const close = oneOff.lastIndexOf('"');
      const open = close > 0 ? oneOff.lastIndexOf('"', close - 1) : -1;
      return { text: open >= 0 ? oneOff.slice(open + 1, close) : 'Is that all correct?', scripted: false };
    }
    if (oneOff !== null && told === null && oneOff !== NO_SECOND_ACK_INSTRUCTIONS && !saving) {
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
      Boolean(answer) || oneOff === NO_SECOND_ACK_INSTRUCTIONS || Boolean(oneOff?.includes('Do not open with an acknowledgement word')) || note.includes('has just heard a short ack') || note.includes('You ALREADY SAID:') || action === 'HANDLE_SAFETY';
    return { text: join(answer || (noAck ? '' : ack), sample ?? this.unsampled(action, note)), scripted: false };
  }

  /**
   * The reply to `speakThenSaveInstructions`, as a model that follows them
   * would make it. It knows what it heard and has not saved (`pending`): if
   * that gives the first thing still needed, it asks for the next thing
   * needed that it does not give; if not, it asks for the first, with the
   * line the instructions carry. With nothing left to ask, an ack alone.
   */
  private speakThenSave(told: string, ack: string): string {
    const listed = /^Still needed, in order: (.*)\.$/m.exec(told)?.[1] ?? '';
    const needed = listed
      .split('; ')
      .map((item) => item.replace(/ \(asked [^)]*\)$/, ''))
      .filter(Boolean);
    const heard: Record<string, unknown> = {};
    for (const call of this.pending) if (call.tool === TOOL.UPDATE) Object.assign(heard, call.args);
    const given = (label: string) => (NEEDED_SLOTS[label] ?? []).some((key) => heard[key] !== undefined);
    const acked = told.includes('do not say another') || told.includes('Do not open with an acknowledgement word');
    const open = acked ? '' : ack;
    const first = needed[0];
    if (first === undefined || !given(first)) {
      const fallback = told.split('\n').find((line) => line.startsWith('If it does not:')) ?? '';
      // With no transcript it goes by what it heard: a question, a complaint or small talk is answered first.
      const blind = told.startsWith('The caller has just spoken.') ? BLIND_ANSWERS[classifyCallerWords(this.heardText)] : undefined;
      return join(blind ?? open, SAMPLE_LINE.exec(fallback)?.[1] ?? (first ? NEEDED_LINE[first] : undefined) ?? 'Go ahead.');
    }
    const next = needed.find((label) => !given(label));
    return next ? join(acked ? '' : open || 'Okay.', NEEDED_LINE[next] ?? 'Go ahead.') : open || 'Got it.';
  }

  /** What to say for an ask that comes with no line to say it with. */
  private unsampled(action: string | null, note: string): string {
    if (action === 'ASK_SERVICE_TYPE' && note.includes("They haven't said they need help")) {
      return 'No problem. I can take the details whenever you need a tow or roadside help.';
    }
    if (action === 'AWAIT_CONFIRMATION') return 'Okay. Which part should I fix?';
    // Asked to speak before any note has said what to do (a failed greeting asked for again, a reply nobody asked for): it offers its help.
    if (action === null) return 'Hello, how can I help?';
    // Every sample for the question has been said to this caller: the model is told to word it itself (`OWN_WORDS` in next-action.ts).
    const own = action ? OWN_WORDS_LINE[action] : undefined;
    if (own && note.includes('new, shorter words of your own')) return own;
    this.unread(`no line to say ${action} with`);
    return 'Go ahead.';
  }
}

/** What the scripted model says first to a line it heard and was given no transcript of, by the kind of line. */
const BLIND_ANSWERS: Partial<Record<string, string>> = {
  question: 'The team will go over that with you when they call.',
  complaint: "You're right, I'm listening.",
  line_check: 'Yes, I can hear you.',
  small_talk: 'Doing well, thanks.',
};

/** The details the note lists as still needed (`TOPIC_LABEL`), by the fields of a save that give each. */
const NEEDED_SLOTS: Readonly<Record<string, readonly string[]>> = {
  'what help they need': ['serviceType'],
  'the location': ['location'],
  'the vehicle': ['vehicleMake', 'vehicleModel', 'vehicleType'],
  'what is wrong with the vehicle': ['vehicleCondition'],
  'whether it can move': ['vehicleMovable'],
  'their name': ['customerName'],
  'the callback number': ['callerIdConfirmed', 'customerPhone'],
};

/** A question of the scripted model's own for each of them: each is a question about that topic (`questionsIn`). */
const NEEDED_LINE: Readonly<Record<string, string>> = {
  'what help they need': 'So is it a tow you need?',
  'the location': 'And where are you now?',
  'the vehicle': "And the vehicle, what's the make?",
  'what is wrong with the vehicle': "And what's wrong with it?",
  'whether it can move': 'Can it move at all?',
  'their name': 'And your name?',
  'the callback number': 'Is this number okay to call you on?',
};

/** What the scripted model says for a question it is told to put in words of its own, by the action. Each is a question about that action's topic (`questionsIn`). */
const OWN_WORDS_LINE: Readonly<Record<string, string>> = {
  ASK_SERVICE_TYPE: 'So is it a tow you need?',
  ASK_LOCATION: 'And where are you now?',
  ASK_LOCATION_DETAIL: 'Whereabouts exactly, any landmark?',
  ASK_VEHICLE: "And the vehicle, what's the make?",
  ASK_VEHICLE_CONDITION: "And what's wrong with it?",
  ASK_VEHICLE_MOVABLE: 'Can it move at all?',
  ASK_CUSTOMER_NAME: 'And your name?',
  CONFIRM_CALLBACK_NUMBER: 'Is this number okay to call you on?',
  ASK_CALLBACK_NUMBER: "What's the best number to call?",
};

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
  private predictions = 0;
  /** Replies being made ahead of time, by tag: what is still to come of each. */
  private readonly predicting = new Map<string, Array<ReturnType<typeof setTimeout>>>();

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
  /** When each reply made ahead of time was reported as said. */
  private readonly saidAhead: number[] = [];

  // Voice activity.
  private sounding = false;
  private speaking = false;
  private stretchBeganAt: number | null = null;
  private lastSoundAt = 0;
  private onsetTimer: ReturnType<typeof setTimeout> | null = null;
  private silenceTimer: ReturnType<typeof setTimeout> | null = null;
  /** Lines, or parts of lines, said in full in the speech now being heard: they go with the turn that ends it. */
  private stretch: HeardPart[] = [];
  private callerItems = 0;
  /** Decides the newer kinds of misbehaviour, and their delays: nothing above draws from it. */
  private readonly more: Seeded;
  /** Tool calls handed to the gateway whose results are not back. */
  private readonly outstanding = new Set<string>();

  /** Every caller turn the turn detector has made, in order, with when each moment of it came (`SimulatedTurn`). */
  readonly turns: SimulatedTurn[] = [];
  /** How long the turn detector's word takes to reach the gateway, and what the transcriber does with its event: generators of their own. */
  private readonly lagRng: Seeded;
  private readonly providers: Seeded;
  /** No word of the turn detector reaches the gateway before this: they arrive in the order they were decided. */
  private deliverAfter = 0;
  /** The caller turn the reply now starting is the first reply to, if it is one. */
  private replyOf: SimulatedTurn | null = null;
  /** The caller audio the gateway has passed on, in bytes: the session's own count of it, which its events are placed by. */
  private audioBytes = 0;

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
    /** Set before every id of a second session on one call: OpenAI's ids are never the same twice. */
    private readonly idPrefix = '',
    /**
     * Whether each report of the caller's speech comes with what OpenAI says
     * beside it (`CallerSpeechTiming`, `CallerTranscriptMeta`): where it
     * places the speech in the audio it was sent, how the transcription
     * ended. Off unless asked for: the gateway writes it in its journal, and
     * the journals of the calls kept as fingerprints have none.
     */
    private readonly withMeta = false,
    /**
     * The gateway ends the caller's turns itself (AI_REALTIME_ENDPOINT=own):
     * this session detects nothing, sends no speech events, and makes a turn
     * of what was said only when the gateway commits it (`commit`).
     */
    private readonly ownTurns = false,
  ) {
    this.more = unruly.fork('more');
    this.lagRng = rng.fork('vad-lag');
    this.providers = unruly.fork('providers');
    this.brain = new Brain(unruly.fork('words'), misbehaviour, (what) => this.errors.push(what), this.more.fork('words'), idPrefix);
    this.readyAt = Date.now() + rng.in(timings.sessionReadyMs);
  }

  /* ---- What the gateway asks of it: RealtimeConversation ---------------- */

  appendAudio(chunk: Buffer): void {
    // The driver says when the caller is making sound (`hear`): the frames are not listened to here.
    // They are counted: where the session places its events is a position in the audio it was sent.
    this.audioBytes += chunk.length;
  }

  requestResponse(request: ResponseRequest = {}): void {
    this.record('gateway', 'requestResponse', { reason: request.reason, tag: request.tag, toolChoice: request.toolChoice, oneOff: Boolean(request.instructions) });
    this.requested();
    this.ask(request);
  }

  submitToolResults(results: Array<{ callId: string; output: unknown }>, note?: string, request?: ResponseRequest | null): void {
    this.record('gateway', 'submitToolResults', { results, note, request: request === null ? null : { reason: request?.reason, tag: request?.tag, toolChoice: request?.toolChoice } });
    for (const result of results) {
      this.brain.result(result.callId);
      this.outstanding.delete(result.callId);
    }
    if (note) this.brain.note(note);
    if (request === null) return;
    this.requested();
    this.ask({ ...request, reason: request?.reason ?? 'tool-results' });
  }

  /** The gateway has asked for a reply: the first one since the latest turn it was given is that turn's. */
  private requested(): void {
    const turn = this.turns.at(-1);
    if (turn && turn.committedAt !== null && turn.requestedAt === null) turn.requestedAt = Date.now() - this.epoch;
  }

  addNote(text: string, options: { pinned?: boolean } = {}): void {
    this.record('gateway', 'addNote', { text, pinned: Boolean(options.pinned) });
    this.brain.note(text);
  }

  addAssistantMessage(text: string): void {
    this.record('gateway', 'addAssistantMessage', { text });
    // A reply made ahead of time never passes through here as a reply: the gateway says it, and tells the
    // conversation afterwards what the caller heard. That is how this side knows one was said.
    if (this.predictions > 0) this.saidAhead.push(Date.now());
  }

  /** When a reply made ahead of time was first reported as said, at or after `since`; null if none was. */
  saidAheadSince(since: number): number | null {
    for (const at of this.saidAhead) if (at >= since) return at;
    return null;
  }

  /**
   * A reply asked for ahead of time, outside the conversation (the real
   * session's `predict`). Made from its instructions alone: the model has
   * not heard the turn it is for. It comes as any reply does, its words and
   * then its audio in pieces, under its own tag, and is nobody's until the
   * gateway says so.
   */
  predict(request: { instructions: string; input: ReadonlyArray<{ role: string; text: string }> }): string {
    const tag = `pred-${++this.predictions}`;
    this.record('gateway', 'predict', { tag, said: request.input.at(-1)?.text });
    if (this.closed || this.gone) return tag;
    const oneOff = request.instructions.includes(RIGHT_NOW) ? request.instructions.slice(request.instructions.lastIndexOf(RIGHT_NOW) + RIGHT_NOW.length) : request.instructions;
    const first = SPEAK_FIRST_LINE.exec(oneOff)?.[1];
    if (first === undefined) this.unreadable(`a prediction with instructions the scripted model does not know: "${oneOff.slice(0, 80)}"`);
    const text = `Okay. ${first ?? 'Go ahead.'}`;
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    this.predicting.set(tag, timers);
    const started = this.rng.in(this.timings.responseCreatedMs) + this.rng.in(this.timings.firstAudioMs);
    const pieces = 3;
    for (let i = 0; i < pieces; i += 1) {
      timers.push(
        this.later(started + i * 120, () => {
          if (i === 0) this.emit('onPredictionText', tag, text);
          this.emit('onPredictionAudio', tag, Buffer.alloc(400 * 8, 0xff));
        }),
      );
    }
    timers.push(
      this.later(started + pieces * 120 + 60, () => {
        this.predicting.delete(tag);
        this.emit('onPredictionDone', tag, 'completed');
      }),
    );
    return tag;
  }

  cancelPrediction(tag: string): void {
    this.record('gateway', 'cancelPrediction', { tag });
    for (const timer of this.predicting.get(tag) ?? []) this.unset(timer);
    this.predicting.delete(tag);
  }

  private unreadable(what: string): void {
    this.errors.push(what);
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

  forget(itemId: string): void {
    this.record('gateway', 'forget', { itemId });
  }

  close(): void {
    this.record('gateway', 'close', {});
    if (this.closed) return;
    this.closed = true;
    // Down already, and reported so: a socket closes once.
    if (this.gone) return;
    // What was on its way still arrives until the socket is down; then the close is reported, and nothing follows it.
    setTimeout(() => {
      this.gone = true;
      for (const timer of this.timers) clearTimeout(timer);
      this.timers.clear();
      this.emit('onClose');
    }, this.rng.in(this.timings.closeMs));
  }

  /** The session's socket goes down by itself: nothing more comes from it, and nothing asked of it is heard. */
  private goDown(): void {
    if (this.gone) return;
    this.gone = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.emit('onClose');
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
    const usual = this.rng.in(this.timings.responseCreatedMs);
    // Asked for and never started: the request stays the one awaited, so whatever is asked for next waits behind it.
    if (this.more.chance(this.misbehaviour.neverStarts)) return;
    const slow = this.more.chance(this.misbehaviour.slowStart) ? this.more.in(this.timings.slowStartMs) : 0;
    this.awaitingTimer = this.later(this.whenReady(usual) + slow, () => {
      this.awaitingTimer = null;
      this.begin(content, request, true);
    });
  }

  private begin(content: Content, request: ResponseRequest, requested: boolean): void {
    const live: LiveResponse = {
      id: `resp_${this.idPrefix}${++this.responses}`,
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
    const turn = this.turns.at(-1);
    const forTurn = requested && turn !== undefined && turn.requestedAt !== null && turn.responseStartedAt === null ? turn : null;
    if (forTurn) forTurn.responseStartedAt = Date.now() - this.epoch;
    this.replyOf = forTurn;
    this.emit('onResponseStarted', live.id, requested, requested ? request.reason : undefined, requested ? request.tag : undefined);
    // The gateway may have cancelled it as it started: a reply asked for under a plan that has changed.
    if (live.done || (live.cancelRequested && !live.lateCancel)) return;
    if (requested && request.reason?.endsWith('goodbye') && this.more.chance(this.misbehaviour.dropsInGoodbye)) {
      this.later(this.more.in(this.timings.goodbyeDropMs), () => this.goDown());
    }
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
    const itemId = `item_${this.idPrefix}a${++this.assistantItems}`;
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
    // When the caller's turn can first be answered in sound: known from here, though nothing has arrived yet.
    if (this.replyOf && this.replyOf.firstAudioDueAt === null) this.replyOf.firstAudioDueAt = Date.now() - this.epoch + first;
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
    for (const timer of live.timers) this.unset(timer);
    live.timers.length = 0;
  }

  private finish(live: LiveResponse, status: 'completed' | 'cancelled' | 'failed', tools: RealtimeToolCall[] = []): void {
    if (live.done) return;
    live.done = true;
    this.drop(live);
    if (this.active === live) this.active = null;
    if (this.activeResponseId === live.id) this.activeResponseId = null;
    if (status === 'completed') for (const tool of tools) this.outstanding.add(tool.callId);
    else if (this.misbehaviour.forgetsCutSave > 0) {
      for (const tool of live.content.tools ?? []) if (this.more.chance(this.misbehaviour.forgetsCutSave)) this.brain.forget(tool.callId);
    }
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
      this.unset(this.awaitingTimer);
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

  /**
   * A caller line, or one part of a line said in parts, has been said in
   * full: it goes with the turn that ends the speech it is part of. Which
   * turn that is, the turn detector decides: a part said before a pause long
   * enough to end the turn is in that turn, and the rest of its line in the
   * next.
   */
  partEnded(part: HeardPart): void {
    if (this.ownTurns || this.onsetTimer || this.speaking) this.stretch.push(part);
  }

  /**
   * One 20 ms frame of the caller's line: are they making sound?
   *
   * THE TURN DETECTOR, AS IT IS STOOD IN FOR. This is not OpenAI's voice
   * activity detection. It is told whether each frame is sound or quiet (the
   * script's word for it, the same one the frame's bytes are made from) and
   * keeps OpenAI's two clocks: speech is reported once sound has gone on for
   * `speechStartMs`, and a turn is ended once quiet has gone on for
   * `turnSilenceMs` and what the detector adds to it. What it decides
   * (`speaking`) changes at that instant. The gateway hears of it
   * `vadEventLagMs` later (`lagged`), by which time the caller may already be
   * doing something else: on a real call the gateway is told a turn has ended
   * some 925 ms after the caller's last sound, 450 of it the silence asked
   * for. Nothing here knows how OpenAI's detector tells speech from a
   * cough, a breath or a noisy line: for that there is only real audio.
   */
  hear(loud: boolean): void {
    const now = Date.now();
    if (this.ownTurns) {
      // No turn detection on this session: the sound is only noted, for the turn the gateway commits.
      if (loud) this.lastSoundAt = now;
      return;
    }
    if (loud) {
      this.lastSoundAt = now;
      if (this.sounding) return;
      this.sounding = true;
      // They went on: the turn is not over.
      if (this.silenceTimer) {
        this.unset(this.silenceTimer);
        this.silenceTimer = null;
      }
      if (!this.speaking && !this.onsetTimer) {
        this.stretchBeganAt = now;
        this.onsetTimer = this.later(this.whenReady(this.rng.in(this.timings.speechStartMs)), () => {
          this.onsetTimer = null;
          this.speaking = true;
          const heard = this.withMeta && this.stretchBeganAt !== null ? { audioStartMs: Math.max(0, this.audioAt(this.stretchBeganAt) - this.timings.vadPrefixPaddingMs) } : null;
          this.lagged(() => (heard ? this.emit('onSpeechStarted', heard) : this.emit('onSpeechStarted')));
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
      this.unset(this.onsetTimer);
      this.onsetTimer = null;
      this.stretchBeganAt = null;
      this.stretch = [];
    }
  }

  /**
   * The gateway has ended the caller's turn itself (AI_REALTIME_ENDPOINT=own)
   * and commits what it appended: the parts said in full since the last
   * commit are the turn's. A part still being said is the next turn's.
   */
  commit(): void {
    this.record('gateway', 'commit', {});
    if (!this.ownTurns || this.closed || this.gone) return;
    const now = Date.now();
    const lines = this.stretch;
    this.stretch = [];
    const turn: SimulatedTurn = {
      item: null,
      parts: lines,
      firstSoundAt: lines[0]?.beganAt ?? null,
      lastSoundAt: lines.at(-1)?.endedAt ?? this.lastSoundAt - this.epoch,
      decidedAt: now - this.epoch,
      stoppedAt: now - this.epoch,
      // The gateway takes the turn as its own commit goes out, not when the session acknowledges it.
      committedAt: now - this.epoch,
      transcriptAt: null,
      transcript: null,
      requestedAt: null,
      responseStartedAt: null,
      firstAudioDueAt: null,
    };
    this.turns.push(turn);
    // Counted as the gateway counts it: at the commit, acknowledged or not.
    this.callerTurns += 1;
    const m = this.misbehaviour;
    if ((m.refusedCommit ?? 0) > 0 && this.providers.chance(m.refusedCommit!)) {
      this.later(this.rng.in(this.timings.commitMs), () => this.emit('onCommitFailed', 'Error committing input audio buffer: buffer too small (input_audio_buffer_commit_empty)'));
      return;
    }
    // The session takes its messages in order: a reply asked for after the commit, before it is acknowledged,
    // is made with the turn in the conversation. The acknowledgement comes after the session's own delay.
    this.brain.heard(lines);
    if ((m.lostAck ?? 0) > 0 && this.providers.chance(m.lostAck!)) return;
    this.later(this.rng.in(this.timings.commitMs), () => this.commitTurn(lines, turn, true));
  }

  /** Where a moment of the call lies in the audio the session has been sent, in milliseconds of that audio: its own clock. */
  private audioAt(time: number): number {
    return Math.max(0, Math.round(this.audioBytes / 8 - (Date.now() - time)));
  }

  /**
   * The turn detector has decided something: the gateway is told
   * `vadEventLagMs` later, and never before what was decided before it. With
   * no lag asked for it is told on the instant, in the same step, and no
   * number is drawn: the call is the one it was before there was any lag.
   */
  private lagged(tell: () => void): void {
    const range = this.timings.vadEventLagMs;
    if (range.max <= 0) {
      tell();
      return;
    }
    const at = Math.max(this.deliverAfter, Date.now() + this.lagRng.in(range));
    this.deliverAfter = at;
    this.later(at - Date.now(), tell);
  }

  private speechEnded(silence: number): void {
    this.speaking = false;
    // OpenAI's measure: the sound, the padding before it and the silence that ended it.
    const duration = this.lastSoundAt - (this.stretchBeganAt ?? this.lastSoundAt) + this.timings.vadPrefixPaddingMs + silence;
    const turn: SimulatedTurn = {
      item: null,
      parts: this.stretch,
      firstSoundAt: this.stretchBeganAt === null ? null : this.stretchBeganAt - this.epoch,
      lastSoundAt: this.lastSoundAt - this.epoch,
      decidedAt: Date.now() - this.epoch,
      stoppedAt: null,
      committedAt: null,
      transcriptAt: null,
      transcript: null,
      requestedAt: null,
      responseStartedAt: null,
      firstAudioDueAt: null,
    };
    const heard =
      this.withMeta && this.stretchBeganAt !== null
        ? { audioStartMs: Math.max(0, this.audioAt(this.stretchBeganAt) - this.timings.vadPrefixPaddingMs), audioEndMs: this.audioAt(Date.now()) }
        : null;
    this.stretchBeganAt = null;
    const lines = this.stretch;
    this.stretch = [];
    this.turns.push(turn);
    this.lagged(() => {
      turn.stoppedAt = Date.now() - this.epoch;
      if (heard) this.emit('onSpeechStopped', duration, heard);
      else this.emit('onSpeechStopped', duration);
      const commitIn = this.rng.in(this.timings.commitMs);
      // The turn follows the end of its speech, and the start of whatever they say next follows the turn.
      if (this.timings.vadEventLagMs.max > 0) this.deliverAfter = Math.max(this.deliverAfter, Date.now() + commitIn + 1);
      this.later(commitIn, () => this.commitTurn(lines, turn));
    });
  }

  /** The turn is in the conversation; its transcript follows. */
  private commitTurn(lines: HeardPart[], turn: SimulatedTurn, heard = false): void {
    const itemId = `item_${this.idPrefix}c${++this.callerItems}`;
    // A turn the gateway committed itself was counted as it did (`commit`).
    if (!heard) this.callerTurns += 1;
    turn.item = itemId;
    turn.committedAt ??= Date.now() - this.epoch;
    if (!heard) this.brain.heard(lines);
    const m = this.misbehaviour;
    const early = this.more.chance(m.transcriptBeforeTurn);
    if (this.more.chance(m.sessionError)) {
      this.later(this.more.in(this.timings.sessionFaultMs), () =>
        this.emit('onError', new Error('OpenAI realtime: The server had an error while processing your request. (server_error)')),
      );
    }
    if (this.more.chance(m.sessionDrops)) this.later(this.more.in(this.timings.sessionFaultMs), () => this.goDown());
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
    // What the transcriber does with its one event: from a generator of its own, drawn whether or not it is asked for.
    const missing = this.providers.chance(m.missingTranscript);
    const twice = this.providers.chance(m.duplicateTranscript);
    const againIn = this.providers.between(5, 400);
    const report = (): void => {
      const words = failed ? null : text;
      if (turn.transcriptAt === null) {
        turn.transcriptAt = Date.now() - this.epoch;
        turn.transcript = words;
      }
      if (this.withMeta) this.emit('onCallerTranscript', itemId, words, { status: failed ? 'failed' : 'completed' });
      else this.emit('onCallerTranscript', itemId, words);
    };
    if (early) {
      // The words first, and the turn they belong to a moment after.
      report();
      this.later(this.more.between(1, 40), () => this.emit('onCallerTurn', itemId));
    } else {
      this.emit('onCallerTurn', itemId);
      if (!missing) {
        this.later(transcriptIn, report);
        // The same event a second time: a session that sends it twice.
        if (twice) this.later(transcriptIn + againIn, report);
      }
    }
    if (unasked) this.later(unaskedIn, () => this.speakUnasked());
  }

  /* ---- For the scripted caller ------------------------------------------- */

  /** When the first audio of a reply left the model at or after `since`; null if none has. */
  firstAudioSince(since: number): number | null {
    for (const at of this.audioStarts) if (at >= since) return at;
    return null;
  }

  /**
   * When the turn that a pause begun at `since` caused reached `stage`, on
   * the call's clock; null while it has not, or if that pause ended no turn.
   * For a caller who goes on at that point (`PauseUntil`).
   */
  stageAt(stage: Exclude<Stage, 'heard'>, since: number): number | null {
    const turn = this.turns.find((made) => made.decidedAt >= since - this.epoch);
    if (!turn) return null;
    const at =
      stage === 'detector-decided'
        ? turn.decidedAt
        : stage === 'speech-stopped'
          ? turn.stoppedAt
          : stage === 'committed'
            ? turn.committedAt
            : stage === 'transcript'
              ? turn.transcriptAt
              : stage === 'requested'
                ? turn.requestedAt
                : stage === 'response-started'
                  ? turn.responseStartedAt
                  : turn.firstAudioDueAt;
    return at === null ? null : at + this.epoch;
  }

  /** A reply is on its way or still arriving: the receptionist has not finished. */
  get busy(): boolean {
    // A session that has gone down has nothing on its way, whatever it was last asked for.
    if (this.gone) return false;
    return this.active !== null || this.awaitingRequest !== null;
  }

  /** A tool call is with the backend: its results are not back. */
  get saving(): boolean {
    return this.outstanding.size > 0;
  }

  /** The gateway closed the session, as it must for every one it opens. */
  get closedByGateway(): boolean {
    return this.closed;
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

  private unset(timer: ReturnType<typeof setTimeout>): void {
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
 *   (`Timings.markEchoMs`), as over a network, and the marks of cleared audio
 *   come back that moment after the `clear`. `PlaybackSocket` sends each back
 *   on the instant, the cleared ones as soon as its `send` has returned. (It
 *   used to send those from inside `send`, before the gateway had forgotten
 *   them, so that everything buffered counted as heard: what this class was
 *   first written to get away from.)
 * - The marks wait in one queue behind one timer, not a timer each. A reply
 *   arrives several times faster than it plays, so a long one left over a
 *   hundred timers armed, and the fake clock looks at every one each frame.
 */
export class TwilioLine extends PlaybackSocket {
  readonly sent: TwilioSent[] = [];
  /** When audio last reached Twilio. */
  lastMediaAt: number | null = null;
  /** Marks whose echo was lost, by name: what a test of a lost mark looks for. */
  readonly lostMarks: string[] = [];
  /** When the line was last cleared with audio still to play: what the caller was hearing stopped mid-sentence. */
  cutAt: number | null = null;

  /** When playback will have reached the end of everything sent. */
  private playedUntil = 0;
  /** Marks not yet echoed, in the order they were sent, each with when playback reaches it and how long its echo is held up. */
  private readonly marks: Array<{ name: string; at: number; late: number }> = [];
  private echo: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly epoch: number,
    /** How long an echo of a mark takes to come back. */
    private readonly markEchoMs: number,
    /** What goes wrong with the echoes, and the generator that decides when: nothing, unless asked for. */
    private readonly faults: TwilioFaults = NO_TWILIO_FAULTS,
    private readonly faultRng: Seeded | null = null,
    private readonly lateMarkMs: Range = { min: 0, max: 0 },
  ) {
    super(1);
  }

  /** Audio sent and not yet played. */
  override get playing(): boolean {
    return this.playedUntil > Date.now();
  }

  /** How much of what was sent is still to play, in milliseconds; below zero, how long ago it ended. */
  get leftToPlayMs(): number {
    return this.playedUntil - Date.now();
  }

  /** When audio first reached the line at or after `since`, on the call's clock; null if none has. */
  firstMediaSince(since: number): number | null {
    let found: number | null = null;
    for (let i = this.sent.length - 1; i >= 0; i -= 1) {
      const sent = this.sent[i]!;
      if (sent.t + this.epoch < since) break;
      if (sent.event === 'media') found = sent.t + this.epoch;
    }
    return found;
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
      const rng = this.faultRng;
      if (rng && rng.chance(this.faults.lostMark)) {
        // Never echoed. Twilio is not known to lose one; a stream that breaks without closing would.
        this.lostMarks.push(message.mark.name);
        return;
      }
      // Held up, and every echo behind it with it: they come over one socket, in order.
      const late = rng && rng.chance(this.faults.lateMark) ? rng.in(this.lateMarkMs) : 0;
      this.marks.push({ name: message.mark.name, at: Math.max(this.playedUntil, now), late });
      this.armEcho();
    } else if (message.event === 'clear') {
      this.sent.push({ t, event: 'clear' });
      // What was waiting to play is dropped, and Twilio echoes its marks at once.
      if (this.playedUntil > now) this.cutAt = now;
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
        while (this.marks[0] && this.marks[0].at + this.markEchoMs + this.marks[0].late <= now) {
          const { name } = this.marks.shift()!;
          this.fromTwilio({ event: 'mark', mark: { name } });
        }
        this.armEcho();
      },
      Math.max(0, Math.ceil(head.at + this.markEchoMs + head.late - Date.now())),
    );
  }
}

/**
 * What goes wrong on Twilio's side of the stream, each as the probability
 * that it happens to one mark. All zero is the line as Twilio documents it.
 */
export interface TwilioFaults {
  /** The echo of a mark never comes. */
  lostMark: number;
  /** The echo of a mark is held up (`Timings.lateMarkMs`), and those sent after it wait behind it. */
  lateMark: number;
}

export const NO_TWILIO_FAULTS: TwilioFaults = { lostMark: 0, lateMark: 0 };


/** What the scripted caller did, `t` milliseconds into the call. */
export interface CallerLogEntry {
  t: number;
  /** `paused` and `resumed`: between the parts of a line said in parts, with the part just said or about to be. */
  what: 'began' | 'finished' | 'silent' | 'hung up' | 'gave up' | 'paused' | 'resumed';
  text?: string;
}

export const FRAME_MS = 20;
/** A frame of sound at full level, and one of digital silence, as μ-law: what the gateway's gauge calls voiced and not. */
const LOUD = Buffer.alloc(160, 0x00);
const QUIET = Buffer.alloc(160, 0xff);
const mediaMessage = (frame: Buffer) => Buffer.from(JSON.stringify({ event: 'media', media: { payload: frame.toString('base64') } }));
export const LOUD_MESSAGE = mediaMessage(LOUD);
export const QUIET_MESSAGE = mediaMessage(QUIET);
/** A breath: faint sound, far below a voice. */
const BREATH = Buffer.alloc(160, 0x70);
export const BREATH_MESSAGE = mediaMessage(BREATH);

/**
 * What the caller knows of the receptionist's side: the scripted realtime
 * model (`ScriptedModel`), or the cascade simulator's stand-in for it.
 */
export interface CallerView {
  partEnded(part: HeardPart): void;
  stageAt(stage: Exclude<Stage, 'heard'>, since: number): number | null;
  firstAudioSince(since: number): number | null;
  saidAheadSince(since: number): number | null;
  readonly busy: boolean;
  readonly saving: boolean;
}

/**
 * The caller: says the scenario's lines one after another, each when its
 * step says to, by what they can hear of the receptionist.
 */
export class ScriptedCaller {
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
  /** A line being said in parts: the part being said, or the pause before it. */
  private inParts: { step: SayStep; at: number; pausing: boolean; began: number; ms: number; pauseBegan: number } | null = null;
  /** Every stretch of speech said so far, as it was said and when: what was said, whatever anyone made of it. */
  readonly segments: HeardPart[] = [];
  /** For a silent step: when the silence is over, once it has begun. */
  private silentUntil: number | null = null;
  /** For a breath: when it is over, once it has begun. */
  private breathingUntil: number | null = null;
  private readonly givesUpAfter: number;

  constructor(
    private readonly steps: readonly CallerStep[],
    private readonly line: TwilioLine,
    private readonly model: () => CallerView | null,
    private readonly timings: Timings,
    private readonly rng: Seeded,
    private readonly epoch: number,
    /** Told of each line, or each part of a line said in parts, as the caller begins it, with how long it takes to say: what a live transcriber hears. */
    private readonly onLine: (said: HeardPart, ms: number) => void = () => undefined,
    /** When the greeting began to play, if it is a recording: no reply of the model's, but the caller hears it as one. */
    private readonly recordedGreetingAt: number | null = null,
    /** Whether a reply cut off mid-sentence is waited out, and not answered as if it had been heard (`SimulationOptions.callerWaitsOutCutOffs`). */
    private readonly waitsOutCutOffs = false,
  ) {
    this.anchorAt = this.waitingSince = this.quietSince = Date.now();
    this.givesUpAfter = rng.in(timings.callerGivesUpMs);
  }

  /** The caller's next 20 ms: sound, quiet, or the end of the call. */
  frame(now: number): 'loud' | 'quiet' | 'breath' | 'hangup' {
    const playing = this.line.playing;
    if (playing) this.quietSince = now + FRAME_MS;

    if (this.breathingUntil !== null) {
      if (now < this.breathingUntil) return 'breath';
      this.breathingUntil = null;
      this.note(now, 'finished', '(breath)');
      this.next(now, false);
      return 'quiet';
    }

    if (this.inParts) return this.partFrame(now);

    if (this.saying) {
      const { step, began, ms } = this.saying;
      const at = now - began;
      const pauses = step.pauses ?? [];
      const length = ms + pauses.reduce((sum, pause) => sum + pause.ms, 0);
      if (at < length) return pauses.some((pause) => at >= pause.atMs && at < pause.atMs + pause.ms) ? 'quiet' : 'loud';
      this.saying = null;
      const said = this.whole(step, began, now);
      this.segments.push(said);
      this.model()?.partEnded(said);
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
    if (step.kind === 'breath') {
      this.breathingUntil = now + step.ms;
      this.note(now, 'began', '(breath)');
      return 'breath';
    }
    if (step.parts && step.parts.length > 0) {
      // Said in parts: each is its own stretch of sound, and what the pauses between them do is not decided here.
      const ms = this.lengthOf(step.parts[0]!);
      this.inParts = { step, at: 0, pausing: false, began: now, ms, pauseBegan: 0 };
      this.note(now, 'began', step.text);
      this.onLine(this.part(step, 0, now, now + ms), ms);
      return 'loud';
    }
    const words = step.text.split(/\s+/).filter(Boolean).length;
    const ms = Math.max(FRAME_MS, Math.round((step.ms ?? words * this.rng.in(this.timings.callerMsPerWord)) / FRAME_MS) * FRAME_MS);
    this.saying = { step, began: now, ms };
    this.note(now, 'began', step.text);
    const length = ms + (step.pauses ?? []).reduce((sum, pause) => sum + pause.ms, 0);
    this.onLine(this.whole(step, now, now + length), length);
    return 'loud';
  }

  /** The next 20 ms of a line said in parts: the part being said, or the quiet before the next. */
  private partFrame(now: number): 'loud' | 'quiet' {
    const saying = this.inParts!;
    const parts = saying.step.parts!;
    if (saying.pausing) {
      if (!this.pauseOver(parts[saying.at]!.pause, saying.pauseBegan, now)) return 'quiet';
      saying.pausing = false;
      saying.began = now;
      saying.ms = this.lengthOf(parts[saying.at]!);
      this.note(now, 'resumed', parts[saying.at]!.text);
      this.onLine(this.part(saying.step, saying.at, now, now + saying.ms), saying.ms);
      return 'loud';
    }
    if (now - saying.began < saying.ms) return 'loud';
    // This part has been said: it is what it is, whatever follows it and whenever.
    const said = this.part(saying.step, saying.at, saying.began, now);
    this.segments.push(said);
    this.model()?.partEnded(said);
    if (saying.at + 1 < parts.length) {
      saying.at += 1;
      saying.pausing = true;
      saying.pauseBegan = now;
      this.note(now, 'paused', said.text);
      return 'quiet';
    }
    this.inParts = null;
    this.note(now, 'finished', saying.step.text);
    this.next(now, true);
    return 'quiet';
  }

  /** Whether the quiet before a part, begun at `began`, is over: a set time, or something having happened on the call. */
  private pauseOver(pause: SpeechPart['pause'], began: number, now: number): boolean {
    if (pause === undefined) return true;
    if (typeof pause === 'number') return now - began >= pause;
    if (now - began >= (pause.atMostMs ?? 8_000)) return true;
    const model = this.model();
    let at: number | null;
    if (pause.until === 'heard') {
      // The reply to the turn their pause caused has reached the line.
      const due = model?.stageAt('first-audio', began) ?? null;
      at = due === null ? null : this.line.firstMediaSince(due);
    } else {
      at = model?.stageAt(pause.until, began) ?? null;
    }
    return at !== null && now >= at + (pause.plusMs ?? 0);
  }

  /** How long a part takes to say, in whole frames. */
  private lengthOf(part: SpeechPart): number {
    const words = part.text.split(/\s+/).filter(Boolean).length;
    return Math.max(FRAME_MS, Math.round((part.ms ?? words * this.rng.in(this.timings.callerMsPerWord)) / FRAME_MS) * FRAME_MS);
  }

  /** One part of a line said in parts, as it is said, from `began` to `ended` on the call's clock. */
  private part(step: SayStep, at: number, began: number, ended: number): HeardPart {
    const part = step.parts![at]!;
    return {
      step: this.index,
      part: at,
      last: at === step.parts!.length - 1,
      text: part.text,
      ...(part.transcript !== undefined ? { transcript: part.transcript } : {}),
      ...(part.liveTranscript !== undefined ? { liveTranscript: part.liveTranscript } : {}),
      ...(part.liveConfidence !== undefined ? { liveConfidence: part.liveConfidence } : {}),
      ...(part.calls ? { calls: part.calls } : {}),
      ...(part.ifCut ? { ifCut: part.ifCut } : {}),
      beganAt: began - this.epoch,
      endedAt: ended - this.epoch,
    };
  }

  /** A line said whole, as one stretch. */
  private whole(step: SayStep, began: number, ended: number): HeardPart {
    return {
      step: this.index,
      part: 0,
      last: true,
      text: step.text,
      ...(step.transcript !== undefined ? { transcript: step.transcript } : {}),
      ...(step.liveTranscript !== undefined ? { liveTranscript: step.liveTranscript } : {}),
      ...(step.calls ? { calls: step.calls } : {}),
      beganAt: began - this.epoch,
      endedAt: ended - this.epoch,
    };
  }

  private due(when: When, now: number, playing: boolean): boolean {
    // Three numbers for every step, in this order, whatever its timing: a step's timing never moves the draws of the next.
    const pauseFrom = when.at === 'after-reply' || when.at === 'after-pause' || when.at === 'when-quiet' ? (when.pauseMs ?? this.timings.callerReactionMs) : this.timings.callerReactionMs;
    this.drawn ??= {
      pause: this.rng.in(pauseFrom),
      into: when.at === 'over-reply' ? this.rng.in(when.intoMs) : when.at === 'as-reply-ends' ? this.rng.in(when.aroundMs) : 0,
      patience: this.rng.in(this.timings.callerPatienceMs),
    };
    const { pause, into, patience } = this.drawn;
    if (when.at === 'after-pause') return now - this.waitingSince >= pause;

    const model = this.model();
    const greetedAt = this.recordedGreetingAt !== null && this.recordedGreetingAt >= this.anchorAt ? this.recordedGreetingAt : null;
    let replyAt = model?.firstAudioSince(this.anchorAt) ?? greetedAt;
    const cutAt = this.line.cutAt;
    if (this.waitsOutCutOffs && replyAt !== null && cutAt !== null && cutAt >= replyAt) {
      // What they were hearing stopped mid-sentence. A person does not answer half a question: they wait for
      // the rest of it, or for whatever is said next, and only go on by themselves once their patience is out.
      replyAt = model?.firstAudioSince(cutAt + 1) ?? (this.line.lastMediaAt !== null && this.line.lastMediaAt > cutAt ? this.line.lastMediaAt : null);
    }
    // The reply left the model, reached the line, and nothing of it is still to come or to play.
    // (Or it was made ahead of time and said by the gateway: reported as said once it has played.)
    const ahead = model?.saidAheadSince(this.anchorAt) ?? null;
    const heard = ((replyAt !== null && this.line.lastMediaAt !== null && this.line.lastMediaAt >= replyAt) || ahead !== null) && !playing && !model?.busy;
    // No reply at all: they go on without one.
    const tired = !playing && now - this.waitingSince >= patience;
    if (when.at === 'when-quiet') {
      // Nothing playing and nothing on its way, for the length of the pause.
      return !playing && !model?.busy && now - Math.max(this.quietSince, this.waitingSince) >= pause;
    }
    if (when.at === 'as-reply-ends') {
      // All of the reply has reached the line, so its end is known: `into` before it, or after it when negative.
      const arrived = replyAt !== null && this.line.lastMediaAt !== null && this.line.lastMediaAt >= replyAt && !model?.busy;
      return (arrived && this.line.leftToPlayMs <= into) || tired;
    }
    if (when.at === 'while-saving') return Boolean(model?.saving) || tired;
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
export function fakeFillers(rng: Seeded, lengthMs: Range): { next(kind?: FillerKind): Filler | null; forCall(): FillerPicker } {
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
/*  The live transcriber                                                      */
/* -------------------------------------------------------------------------- */

/**
 * What the live transcriber does wrong, each as the probability that it
 * happens: to the connection once, to a caller line each time. All zero is a
 * transcriber that hears every line and settles it promptly.
 */
export interface LiveTranscription {
  /** The connection cannot be opened: the call goes on with no live words. */
  failsToOpen: number;
  /** A line is settled late (`Timings.sttLateSettleMs`): after the turn it belongs to has ended. */
  lateSettle: number;
  /** A line is never settled: only its running text comes. */
  neverSettles: number;
  /** Nothing at all is made of a line. */
  hearsNothing: number;
  /** The connection goes down while a line is being said. */
  drops: number;

  // Decided by a generator of their own: switching one on moves none of the draws above.

  /** A stretch is settled and not called final: Deepgram's `is_final` without `speech_final`. */
  noSpeechFinal: number;
  /** A running text of a stretch arrives after the stretch was settled: an event out of its order. */
  staleInterim: number;
  /** The settled text of a stretch arrives a second time. */
  duplicateFinal: number;
  /**
   * Its first connection stops sending anything this far into the call, and
   * stays open: Deepgram on a real call (073065aa). A connection opened
   * again afterwards works. Not set: it never stalls.
   */
  stallAtMs?: number;
  /**
   * The cascade path only: every result arrives this much later than it would, and its report of how far it has got
   * runs as far behind. Deepgram behind the audio, not stalled: on real call df64611e it ran about 300 ms behind,
   * more at a call's start. Not set: no lag.
   */
  lagMs?: number;
}

export const STEADY_TRANSCRIBER: LiveTranscription = { failsToOpen: 0, lateSettle: 0, neverSettles: 0, hearsNothing: 0, drops: 0, noSpeechFinal: 0, staleInterim: 0, duplicateFinal: 0 };
export const FLAKY_TRANSCRIBER: LiveTranscription = { ...STEADY_TRANSCRIBER, failsToOpen: 0.1, lateSettle: 0.25, neverSettles: 0.1, hearsNothing: 0.1, drops: 0.03 };
/**
 * The live transcriber as the real calls show it (`MEASURED_TIMINGS`, with
 * its `sttEndpointMs`): of 80 caller turns it settled 7 not at all, made
 * nothing whatever of 5, called 14 of the 73 it settled not final, and
 * settled one in four later than 1.5 s after the caller's last sound. With
 * the delays there, it has a turn settled before the turn is committed about
 * one time in three, as on those calls (27 of 80): the rest of the time the
 * gateway decides on a running text, or on nothing.
 */
export const MEASURED_TRANSCRIBER: LiveTranscription = { ...STEADY_TRANSCRIBER, lateSettle: 0.25, neverSettles: 0.03, hearsNothing: 0.06, noSpeechFinal: 0.19 };

/**
 * The streaming transcriber beside the session, scripted: it is told each
 * line as the caller begins it and reports the words as Deepgram does through
 * `DeepgramSttProvider`: a running text that grows as the line is said, then
 * the line settled, which is also its final transcript. A sound the turn
 * detector makes nothing of is transcribed all the same, as on a real call.
 */
export class LiveTranscriber implements SttProvider {
  readonly name = 'simulated';
  /** Frames of caller audio it was given once open. */
  frames = 0;

  private callbacks: SttSessionCallbacks | null = null;
  private openAt = Infinity;
  private opened = false;
  /** Closed by the gateway, or gone down by itself: nothing more comes from it. */
  private over = false;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  /** What it does with its events beyond being late: a generator of its own. */
  private readonly extra: Seeded;
  /**
   * The stretch it has not settled yet (`Timings.sttEndpointMs`): the parts
   * heard in it, when its quiet will have lasted long enough to settle it,
   * and whether it has been settled.
   */
  private open_: { parts: Array<{ text: string; confidence: number; beganAt: number; endedAt: number }>; endpointAt: number; settle: ReturnType<typeof setTimeout> | null; settled: boolean; fire?: () => void } | null = null;

  constructor(
    private readonly timings: Timings,
    private readonly behaviour: LiveTranscription,
    private readonly rng: Seeded,
    private readonly errors: string[],
    /** Whether each result comes with what Deepgram says beside its text (`SttResultMeta`). Off unless asked for. */
    private readonly withMeta = false,
    /**
     * As the cascade path's Deepgram is (off for the realtime path's calls, which stay as they were):
     * it says when its socket opens (`onOpen`), and a connection opened again (after a stall, or after
     * one that went down) hears again what was said in the audio it is sent first, the last 1.5 s.
     */
    private readonly cascade = false,
  ) {
    this.extra = rng.fork('extra');
    this.finalizeRng = rng.fork('finalize');
  }

  /** How long a Finalize takes to come back settled (`cascade`): a generator of its own. */
  private readonly finalizeRng: Seeded;
  /**
   * `cascade`: when the last words heard were said to their end (on the clock), and how far into its audio its results
   * have reported (its count). Deepgram's report of how far it has got comes from its results: it never passes words it
   * has not reported.
   */
  private saidUntil: number | null = null;
  private reportedToMs = 0;

  /** Connections opened, the first included: only the first stalls (`stallAtMs`). */
  private sessions = 0;
  /** Times the gateway asked it to settle what it holds at once. */
  finalized = 0;
  /** When the gateway asked it to settle, on the call's clock: each is a turn the gateway ended. */
  readonly finalizedAt: number[] = [];
  /** What the caller began to say lately, and when: for a connection opened again (`cascade`). */
  private readonly recent: Array<{ step: HeardPart; ms: number; at: number }> = [];

  open(options: SttSessionOptions): Promise<SttSession> {
    this.sessions += 1;
    const askedAt = Date.now();
    if (this.sessions > 1) {
      // Opened again in place of one that stalled: its count of audio starts again with what it is sent.
      this.opened = false;
      this.frames = 0;
      if (this.cascade) {
        // A new connection: what happened to the one before is not this one's.
        this.over = false;
        this.open_ = null;
        this.saidUntil = null;
        this.reportedToMs = 0;
      }
    }
    this.callbacks = options.callbacks;
    const fails = this.rng.chance(this.behaviour.failsToOpen);
    const ms = this.rng.in(this.timings.sttOpenMs);
    this.openAt = Date.now() + ms;
    return new Promise<SttSession>((resolve, reject) => {
      this.later(ms, () => {
        if (fails) {
          this.over = true;
          reject(new Error('The live transcriber could not be reached'));
          return;
        }
        this.opened = true;
        const session = this.sessions;
        if (this.cascade) {
          this.callbacks?.onOpen?.({ openedAt: Date.now() });
          if (session > 1) {
            // What the gateway sends it first, the caller's last moments, is heard again where it was said: only the
            // words in that audio, measured by what it is sent at once as it opens. A word said before it was never
            // sent to this connection, so it cannot hear it.
            this.later(1, () => {
              const now = Date.now();
              const from = now - this.frames * FRAME_MS;
              // A line begun since it was asked for is heard by it already (its words wait for it to open): not twice.
              for (const said of this.recent.filter((one) => one.at + one.ms >= from && one.at < askedAt)) {
                const text = said.step.liveTranscript !== undefined ? said.step.liveTranscript : said.step.transcript !== undefined ? said.step.transcript : said.step.text;
                const words = (text ?? '').split(/\s+/).filter(Boolean);
                const each = said.ms / Math.max(1, words.length);
                const first = words.findIndex((_, index) => said.at + each * index >= from);
                if (first < 0) continue;
                const heard = words.slice(first).join(' ');
                this.hear({ ...said.step, liveTranscript: heard }, Math.max(FRAME_MS, said.at + said.ms - now), said.at + each * first);
              }
            });
          }
        }
        resolve({
          ...(this.cascade ? { reportsOpen: true } : {}),
          write: () => {
            this.frames += 1;
          },
          finish: async () => undefined,
          finalize: () => {
            this.finalized += 1;
            this.finalizedAt.push(Date.now());
            this.finalizeNow();
          },
          // On time, until the first connection stalls: then what is sent to it backs up in its socket, as on a real
          // call that stalled (073065aa), and nothing it was sent is reported on.
          health: () => {
            const stallAt = this.behaviour.stallAtMs;
            const stalledFor = stallAt !== undefined && session === 1 ? Math.max(0, Date.now() - SIMULATION_EPOCH - stallAt) : 0;
            const sentMs = this.frames * FRAME_MS;
            // The cascade path's Deepgram, as on the real calls: its reports run about 300 ms behind the audio, and
            // never past the start of words it has not yet reported at all (they are on their way, not missing).
            const pending = this.saidUntil !== null && this.audioAt(this.saidUntil) > this.reportedToMs + FRAME_MS;
            const heardMs = this.cascade ? Math.min(sentMs - stalledFor, Math.max(0, sentMs - 300 - (this.behaviour.lagMs ?? 0)), pending ? this.reportedToMs : Infinity) : sentMs - stalledFor;
            return { backlogBytes: stalledFor * 8, sentMs, heardMs, behindMs: stalledFor, ready: true };
          },
          close: () => this.close(),
        });
      });
    });
  }

  /**
   * The caller begins a line, or one part of a line said in parts, that takes `ms` to say.
   * `began`: heard again by a connection opened since, from audio said then (`cascade`).
   */
  hear(step: HeardPart, ms: number, began?: number): void {
    if (this.cascade && began === undefined) {
      const now = Date.now();
      this.recent.push({ step, ms, at: now });
      while (this.recent.length > 0 && this.recent[0]!.at + this.recent[0]!.ms < now - 8_000) this.recent.shift();
    }
    const b = this.behaviour;
    // Drawn for every line, whatever comes of it, so one line's fate does not move the next one's.
    const nothing = this.rng.chance(b.hearsNothing);
    const late = this.rng.chance(b.lateSettle);
    const never = this.rng.chance(b.neverSettles);
    const drops = this.rng.chance(b.drops);
    const interimIn = this.rng.in(this.timings.sttInterimMs);
    const settleIn = this.rng.in(late ? this.timings.sttLateSettleMs : this.timings.sttSettleMs);
    const dropAt = this.rng.between(0, ms);
    if (this.over) return;
    if (drops) this.later(dropAt, () => this.goDown());

    const text = step.liveTranscript !== undefined ? step.liveTranscript : step.transcript !== undefined ? step.transcript : step.text;
    if (this.timings.sttEndpointMs > 0) {
      this.hearStretch(step, ms, text && !nothing ? text : null, { interimIn, settleIn, never }, began);
      return;
    }
    if (!text || nothing) return;
    const words = text.split(/\s+/).filter(Boolean);
    const line = { settled: false };
    // The running text, every other word: each holds everything said so far.
    for (let said = 1; said <= words.length; said += 2) {
      this.later(this.onceOpen((ms * said) / words.length + interimIn), () => {
        if (!line.settled) this.report('onInterimTranscript', words.slice(0, said).join(' '));
      });
    }
    if (never) return;
    this.later(this.onceOpen(ms + settleIn), () => {
      line.settled = true;
      this.report('onSettledSegment', text);
      this.report('onFinalTranscript', text, 0.98);
    });
  }

  /**
   * The same, as Deepgram does it (`Timings.sttEndpointMs`): it settles a
   * stretch of speech only once the caller has been quiet for its own
   * endpointing time, and its word of that comes `settleIn` later. A part
   * that begins before that quiet is up belongs to the stretch still open:
   * the running text carries on from what was said before the pause, and
   * nothing is settled between the two. A part that begins after it starts a
   * stretch of its own, and the settled text of the one before may still be
   * on its way. Neither has anything to do with where the session's turn
   * detector ended a turn: the two listen to the same sound and cut it by
   * rules of their own.
   */
  private hearStretch(step: HeardPart, ms: number, text: string | null, drawn: { interimIn: number; settleIn: number; never: boolean }, began?: number): void {
    const b = this.behaviour;
    const notFinal = this.extra.chance(b.noSpeechFinal);
    const stale = this.extra.chance(b.staleInterim);
    const twice = this.extra.chance(b.duplicateFinal);
    const againIn = this.extra.between(20, 600);
    const now = Date.now();
    const endsAt = now + ms;

    // Still inside the quiet that would have settled it: the stretch goes on.
    let stretch = this.open_;
    if (stretch && !stretch.settled && now < stretch.endpointAt) {
      if (stretch.settle) {
        clearTimeout(stretch.settle);
        this.timers.delete(stretch.settle);
      }
      stretch.settle = null;
    } else {
      stretch = { parts: [], endpointAt: 0, settle: null, settled: false };
      this.open_ = stretch;
    }
    const before = stretch.parts.map((part) => part.text).join(' ');
    stretch.endpointAt = endsAt + this.timings.sttEndpointMs;
    if (text) stretch.parts.push({ text, confidence: step.liveConfidence ?? 0.98, beganAt: began ?? now, endedAt: endsAt });
    if (text && this.cascade) this.saidUntil = Math.max(this.saidUntil ?? 0, endsAt);
    const mine = stretch;

    if (text) {
      const words = text.split(/\s+/).filter(Boolean);
      // The running text, every other word: each holds everything said in the stretch so far.
      for (let said = 1; said <= words.length; said += 2) {
        this.later(this.onceOpen((ms * said) / words.length + drawn.interimIn), () => {
          if (mine.settled) return;
          const soFar = [before, words.slice(0, said).join(' ')].filter(Boolean).join(' ');
          this.report('onInterimTranscript', soFar, undefined, this.meta(mine, false, false, now + (ms * said) / words.length));
        });
      }
    }
    if (drawn.never || mine.parts.length === 0) return;
    const settleAt = this.onceOpen(ms + this.timings.sttEndpointMs + drawn.settleIn);
    const fire = (): void => {
      if (mine.settled) return;
      mine.settle = null;
      mine.settled = true;
      const whole = mine.parts.map((part) => part.text).join(' ');
      const confidence = Math.min(...mine.parts.map((part) => part.confidence));
      const final = !notFinal;
      const settle = (): void => {
        this.report('onSettledSegment', whole, undefined, this.meta(mine, true, final));
        if (final) this.report('onFinalTranscript', whole, confidence, this.meta(mine, true, true));
      };
      settle();
      // The same settled text again, and a running text that comes after its stretch was settled.
      if (twice) this.later(againIn, settle);
      if (stale) this.later(againIn, () => this.report('onInterimTranscript', whole.split(/\s+/).slice(0, -1).join(' ') || whole, undefined, this.meta(mine, false, false)));
    };
    mine.settle = this.later(settleAt, fire);
    mine.fire = fire;
  }

  /** The cascade path's Finalize: what the open stretch holds is settled a round trip from now, if it would be later. */
  private finalizeNow(): void {
    const stretch = this.open_;
    if (!this.cascade || !stretch || stretch.settled || !stretch.fire || !stretch.settle) return;
    // Deepgram settles only the audio it has been sent: words still being said are not in it.
    if (stretch.parts.some((part) => part.endedAt > Date.now())) return;
    const at = Date.now() + this.finalizeRng.in({ min: 250, max: 450 });
    clearTimeout(stretch.settle);
    this.timers.delete(stretch.settle);
    stretch.settle = this.later(this.onceOpen(at - Date.now()), stretch.fire);
  }

  /**
   * What Deepgram says of a result beside its text, when asked for: how sure
   * it is, and where the stretch lies in the audio it was sent, which is its
   * own count of that audio and nobody else's.
   */
  private meta(stretch: NonNullable<LiveTranscriber['open_']>, isFinal: boolean, speechFinal: boolean, upTo?: number): SttResultMeta | undefined {
    if (!this.withMeta || stretch.parts.length === 0) return undefined;
    const first = stretch.parts[0]!;
    const last = stretch.parts.at(-1)!;
    // Each word where it was said: a part's words spread evenly over the time it took. Of a running text, those begun so far.
    const words = stretch.parts.flatMap((part) => {
      const said = part.text.split(/\s+/).filter(Boolean);
      const each = (part.endedAt - part.beganAt) / Math.max(1, said.length);
      return said
        .map((word, index) => ({ word, from: part.beganAt + each * index, to: part.beganAt + each * (index + 1), confidence: part.confidence }))
        .filter((word) => upTo === undefined || word.from < upTo)
        .map((word) => ({ word: word.word, startMs: this.audioAt(word.from), endMs: this.audioAt(word.to), confidence: word.confidence }));
    });
    return {
      confidence: Math.min(...stretch.parts.map((part) => part.confidence)),
      startMs: this.audioAt(first.beganAt),
      endMs: this.audioAt(upTo !== undefined ? Math.min(upTo, last.endedAt) : last.endedAt),
      isFinal,
      speechFinal,
      ...(words.length > 0 ? { words } : {}),
    };
  }

  /** Where a moment of the call lies in the audio this transcriber has been sent, in milliseconds of that audio. */
  private audioAt(time: number): number {
    return Math.max(0, Math.round(this.frames * FRAME_MS - (Date.now() - time)));
  }

  /** `ms` from now, or just after the connection opens if that is later: audio from before it is transcribed once it is up. */
  private onceOpen(ms: number): number {
    return Math.max(ms, this.openAt - Date.now() + 20);
  }

  private goDown(): void {
    if (this.over) return;
    this.over = true;
    this.clearTimers();
    try {
      this.callbacks?.onClose?.();
    } catch (error) {
      this.errors.push(`the live transcriber's onClose threw: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private close(): void {
    this.over = true;
    this.clearTimers();
  }

  private report(name: 'onInterimTranscript' | 'onSettledSegment' | 'onFinalTranscript', text: string, confidence?: number, meta?: SttResultMeta, lagged = false): void {
    if (!this.opened || this.over || !this.callbacks) return;
    // Behind the audio (`lagMs`): the result comes that much later, and nothing of it is reported till then.
    const lag = this.cascade ? (this.behaviour.lagMs ?? 0) : 0;
    if (lag > 0 && !lagged) {
      this.later(lag, () => this.report(name, text, confidence, meta, true));
      return;
    }
    // Stalled: the first connection sends nothing more.
    const stallAt = this.behaviour.stallAtMs;
    if (stallAt !== undefined && this.sessions === 1 && Date.now() - SIMULATION_EPOCH >= stallAt) return;
    if (meta && typeof meta.endMs === 'number') this.reportedToMs = Math.max(this.reportedToMs, meta.endMs);
    try {
      // With nothing beside the text, each is called as it always was.
      if (name === 'onFinalTranscript') {
        if (meta) this.callbacks.onFinalTranscript(text, confidence, meta);
        else this.callbacks.onFinalTranscript(text, confidence);
      } else if (meta) this.callbacks[name]?.(text, meta);
      else this.callbacks[name]?.(text);
    } catch (error) {
      this.errors.push(`the live transcriber's ${name} threw: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private later(ms: number, work: () => void): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      work();
    }, Math.max(0, Math.round(ms)));
    this.timers.add(timer);
    return timer;
  }

  private clearTimers(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
  }
}

/* -------------------------------------------------------------------------- */
/*  Silero and Smart Turn, stood in for                                       */
/* -------------------------------------------------------------------------- */

/**
 * The turn models a call has when the gateway ends its turns itself
 * (AI_REALTIME_ENDPOINT=own). Not the models: what they would say of the
 * script's sound. Silero hears a frame of voice as speech (0.97), a breath
 * as neither (0.45) and silence as quiet (0.02), every 32 ms as the real
 * one does. Smart Turn takes the caller to have finished when the last
 * stretch they said ends as a sentence does ("I don't know." yes, "I'm at
 * 5532" no), and answers `answerMs` later.
 */
export class SimulatedTurnModels {
  constructor(
    private readonly saidInFull: (atMs: number) => boolean,
    private readonly answerMs: number,
  ) {}

  forOwnCall() {
    const chunks: Array<{ samples: number; probability: number }> = [];
    let held = 0;
    let index = 0;
    let origin: number | null = null;
    const answerMs = this.answerMs;
    const saidInFull = this.saidInFull;
    return {
      frame(mulaw: Uint8Array, atMs: number, windows: (list: ReadonlyArray<{ endMs: number; probability: number }>) => void): void {
        origin ??= atMs;
        chunks.push({ samples: mulaw.length, probability: mulaw[0] === 0x00 ? 0.97 : mulaw[0] === 0x70 ? 0.45 : 0.02 });
        held += mulaw.length;
        const list: Array<{ endMs: number; probability: number }> = [];
        while (held >= 256) {
          let need = 256;
          let probability = 0;
          while (need > 0) {
            const chunk = chunks[0]!;
            const take = Math.min(need, chunk.samples);
            probability = Math.max(probability, chunk.probability);
            chunk.samples -= take;
            need -= take;
            if (chunk.samples === 0) chunks.shift();
          }
          held -= 256;
          index += 1;
          list.push({ endMs: origin + index * 32, probability });
        }
        if (list.length > 0) void Promise.resolve().then(() => windows(list));
      },
      ask(_fromMs: number, toMs: number) {
        const complete = saidInFull(toMs);
        return new Promise<{ probability: number; complete: boolean; featuresMs: number; inferenceMs: number }>((resolve) =>
          setTimeout(() => resolve({ probability: complete ? 0.92 : 0.06, complete, featuresMs: 0, inferenceMs: answerMs }), answerMs),
        );
      },
      close(): void {},
    };
  }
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
  /** Whose words the call keeps for each caller turn (AI_REALTIME_TRANSCRIPT). Default: the session's own; deepgram needs `liveWords`. */
  transcript?: 'openai' | 'deepgram';
  /** The wait after an answer to a question people think over (AI_REALTIME_PATIENCE_MS). Default: none. */
  patienceMs?: number;
  /** Whether a name that did not come through is asked to be spelled (AI_REALTIME_SPELL_NAME). Default: off. */
  spellNames?: boolean;
  /** Replies made ahead of time (AI_REALTIME_PREDICT). Needs `speakFirst`, `liveWords` and `providerMeta`. Default: off. */
  predict?: 'off' | 'end' | 'speech';
  /**
   * The gateway ends the caller's turns itself (AI_REALTIME_ENDPOINT=own), on
   * Silero and Smart Turn stood in for (`SimulatedTurnModels`); the scripted
   * session detects nothing. Default: OpenAI's detector, stood in for.
   */
  endpoint?: 'own';
  /** With `endpoint: 'own'`: how long Smart Turn takes to answer. Default: 120 ms. */
  smartTurnMs?: number;
  /** When a reply made ahead of time may be said (AI_REALTIME_RELEASE). Default: commit. */
  release?: 'commit' | 'guarded';
  /** Simulated time after which a call still up is cut off, and `endedBy` says so. Default: five minutes. */
  limitMs?: number;
  /** Have the gateway keep its journal of the call. Default: yes. */
  journal?: boolean;
  /** Print the gateway's own log lines. Default: not, as a fuzz run is hundreds of calls. */
  logs?: boolean;

  // Everything below is off unless asked for. A call that asks for none of
  // it is the call it was before any of it existed, entry for entry.

  /** A live transcriber beside the session, as with AI_REALTIME_LIVE_WORDS=deepgram: `true` for a steady one, or what it does wrong. Default: none. */
  liveWords?: boolean | Partial<LiveTranscription>;
  /** The greeting is played from a recording the instant the stream starts, as on the running API once it has been recorded. Default: the model speaks it. */
  recordedGreeting?: boolean;
  /** Who judges the caller's lines: `rules` is the word lists as a judge, which take a clear yes themselves. Default: nobody. */
  judge?: 'none' | 'rules';
  /** A stream gate that looks the call up before admitting the stream (`Timings.gateMs`). Default: none, as in the eval. */
  gate?: boolean;
  /** The tenant's maximum call length, in seconds. Default: none. */
  maxCallSeconds?: number;
  /** The tenant's flow settings to use in place of the eval's: `maxTurns`, `maxSilenceStreak`. */
  flow?: Partial<FlowConfig>;
  /** What goes wrong with Twilio's echoes of marks. Default: nothing. */
  twilio?: Partial<TwilioFaults>;
  /** Twilio sends its `start` message a second time, this long after the first. It is documented to send it once. */
  repeatedStartAfterMs?: number;
  /** The chance that an intake operation fails at the backend: the database did not answer. Default: never. */
  backendFailure?: number;
  /** Which operations may fail so, by kind (`update`, `state`, `silence`, `end`, …). Default: any. */
  backendFailureOf?: readonly string[];
  /**
   * The caller waits out a reply that is cut off mid-sentence, as a person does, and answers what is said
   * next. Default: not. The first callers written answer whatever they heard the start of, which hides a
   * reply that is stopped and never replaced, and the golden calls are kept for them as they are.
   */
  callerWaitsOutCutOffs?: boolean;
  /** The chance that the backend is slow over a tool call's operation (`Timings.backendSlowMs`), as when the judge is asked on the way. Default: never. */
  slowSaves?: number;
  /**
   * Both providers say what they say beside their words, as their clients
   * pass it on since 25 November 2026: where each places the caller's speech
   * in the audio it was sent (two counts, each its own), how sure the live
   * transcriber is, how each result ended. The gateway writes it in its
   * journal (`meta`) and does nothing else with it. Default: not.
   */
  providerMeta?: boolean;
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
  /**
   * What the caller said, stretch by stretch, as it was said and when: every
   * line, and every part of a line said in parts. The script's own record,
   * which no transcriber and no turn detector has touched.
   */
  segments: HeardPart[];
  /**
   * Every caller turn the turn detector made, with the stretches of speech
   * in it and when each moment of it came (`SimulatedTurn`): the caller's
   * last sound, the detector's decision, the gateway being told, the turn,
   * its transcript, the request for a reply, the reply starting.
   */
  turns: SimulatedTurn[];
  /** `limit`: still up at the simulated-time limit, and cut off there. `failure`: the gateway gave up on the model. */
  endedBy: 'receptionist' | 'caller' | 'failure' | 'limit';
  /** The gateway's teardown ran to its end: the call was finalised with the backend. */
  tornDown: boolean;
  /** Timers still armed half a minute after the call ended: none should be. */
  timersLeft: number;
  /** Throws the gateway let out, and anything the scripted model could not make sense of. */
  errors: string[];
  /** Realtime sessions the gateway opened for the call: one, unless something is wrong. */
  sessionsOpened: number;
  /** Of those, the ones it never closed: each would stay connected to OpenAI after the call. */
  sessionsLeftOpen: number;
  /** Marks whose echo the simulated Twilio lost, by name (`TwilioFaults.lostMark`). */
  lostMarks: string[];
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
export const TAIL_MS = 30_000;
export const DEFAULT_LIMIT_MS = 300_000;
export const ALL_LOG_LEVELS = ['log', 'error', 'warn', 'debug', 'verbose', 'fatal'] as const;

/** Lets every promise that is ready run: promises only, since every timer in a simulated call is a fake one. */
export const drained = () => new Promise<void>((resolve) => setImmediate(resolve));

/** The times at which timers are due, soonest first: a heap of numbers. */
export class DueTimes {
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
    const models: ScriptedModel[] = [];
    /** Whether the caller had said a whole sentence by a moment of the call: set once the caller is made. */
    let saidInFull = (_atMs: number): boolean => false;
    const judge = options.judge === 'rules' ? new RulesJudge() : new NoopJudge();
    const flow: FlowConfig = options.flow ? { ...EVAL_CONFIG, ...options.flow } : EVAL_CONFIG;
    const session = options.flow ? new InMemoryCallSession(() => model?.callerTurns ?? 0, judge, flow) : new InMemoryCallSession(() => model?.callerTurns ?? 0, judge);
    let lead: SimulatedCall['lead'] = null;
    let tornDown = false;
    let failure = false;

    // The backend, a few milliseconds away, as the database is on a live call.
    const backendDelays = seeded.fork('backend');
    // What the backend does wrong, when asked to: from a generator of its own.
    const backendFaults = seeded.fork('backend-faults');
    const failureChance = options.backendFailure ?? 0;
    const slowChance = options.slowSaves ?? 0;
    /** The operations of the model's tool calls: the ones the judge is asked about on a live call. */
    const SAVES = ['update', 'complete', 'callback', 'business_info', 'end'];
    const slow = async <T>(work: () => Promise<T>, kind?: string): Promise<T> => {
      let ms = backendDelays.in(timings.backendMs);
      if (slowChance > 0 && kind !== undefined && SAVES.includes(kind) && backendFaults.chance(slowChance)) ms += backendFaults.in(timings.backendSlowMs);
      if (ms > 0) await new Promise<void>((resolve) => setTimeout(resolve, ms));
      if (failureChance > 0 && kind !== undefined && (options.backendFailureOf?.includes(kind) ?? true) && backendFaults.chance(failureChance)) {
        throw new Error(`The database did not answer (${kind})`);
      }
      const result = await work();
      if (lead === null && session.leadCreatedAtTurn !== null) lead = { atMs: Date.now() - SIMULATION_EPOCH, callerTurn: session.leadCreatedAtTurn };
      return result;
    };
    const backend = {
      applyIntakeOperation: (...args: Parameters<InMemoryCallSession['applyIntakeOperation']>) => slow(() => session.applyIntakeOperation(...args), args[2].kind),
      judgeCallerLine: (...args: Parameters<InMemoryCallSession['judgeCallerLine']>) => slow(() => session.judgeCallerLine(...args)),
      judgeReply: (...args: Parameters<InMemoryCallSession['judgeReply']>) => slow(() => session.judgeReply(...args)),
      appendAiTranscriptLine: () => slow(() => session.appendAiTranscriptLine()),
      logCallEvent: (...args: Parameters<InMemoryCallSession['logCallEvent']>) => slow(() => session.logCallEvent(...args)),
      handleEvent: (...args: Parameters<InMemoryCallSession['handleEvent']>) =>
        slow(async () => {
          if (args[2].kind === 'PROVIDER_ERROR') failure = true;
          const result = await session.handleEvent(...args);
          tornDown = true;
          return result;
        }),
    };
    const businessConfig = {
      load: () =>
        slow(async () => ({
          flow,
          defaultRegionPrefix: '+1',
          ...(options.maxCallSeconds !== undefined ? { maxCallSeconds: options.maxCallSeconds } : {}),
        })),
    };

    const modelDelays = seeded.fork('model');
    const unruly = seeded.fork('misbehaviour');
    const factory: RealtimeConversationFactory = ({ callbacks, manualTurns }) => {
      // A second session on one call is a fault of its own (a repeated start): its ids are its own, as OpenAI's would be.
      model = new ScriptedModel(callbacks, timings, misbehaviour, modelDelays, unruly, SIMULATION_EPOCH, models.length === 0 ? '' : `s${models.length + 1}_`, options.providerMeta ?? false, manualTurns ?? false);
      models.push(model);
      return model;
    };
    const fillers = options.fillers === false ? undefined : fakeFillers(seeded.fork('fillers'), timings.fillerMs);
    const sink = new MemoryJournalSink();
    const greetingText = scenario.greeting ?? EVAL_GREETING;
    const callId = `${scenario.name}-${options.seed}`;

    // What a call has only when asked for: a gate that looks the call up, a
    // greeting already recorded, a transcriber listening beside the session.
    const gate = options.gate
      ? {
          admit: async (start: { businessId?: string; callId?: string }) => {
            await new Promise<void>((resolve) => setTimeout(resolve, seeded.fork('gate').in(timings.gateMs)));
            return { ok: true as const, call: { businessId: start.businessId ?? 'simulated', callId: start.callId ?? callId, callerNumber: EVAL_CALLER, greeting: greetingText } };
          },
        }
      : undefined;
    const greetingClip: Filler | null = options.recordedGreeting
      ? { text: greetingText, audio: Buffer.alloc(Math.round(seeded.fork('greeting').in(timings.greetingMs) / FRAME_MS) * 160, 0xff) }
      : null;
    const greetings = greetingClip ? { get: (text: string) => (text === greetingClip.text ? greetingClip : null), record: async () => undefined } : undefined;
    const transcriber = options.liveWords
      ? new LiveTranscriber(timings, { ...STEADY_TRANSCRIBER, ...(options.liveWords === true ? {} : options.liveWords) }, seeded.fork('transcriber'), errors, options.providerMeta ?? false)
      : null;

    // With nothing asked for: no gate, no greeting bank, no live transcriber. Twilio's side is ours, and the model speaks the greeting.
    const gateway = new RealtimeVoiceGateway(
      backend as never,
      businessConfig as never,
      factory as never,
      fillers,
      judge,
      gate as never,
      greetings as never,
      options.wordsWaitMs ?? WORDS_WAIT_MS,
      transcriber,
      options.speakFirst ?? false,
      options.journal === false ? null : sink,
      options.transcript ?? 'openai',
      {
        patienceMs: options.patienceMs ?? 0,
        spellNames: options.spellNames ?? false,
        predict: options.predict ?? 'off',
        release: options.release ?? 'commit',
        ...(options.endpoint === 'own' ? { endpoint: 'own' as const } : {}),
      },
      options.endpoint === 'own' ? new SimulatedTurnModels((atMs) => saidInFull(atMs), options.smartTurnMs ?? 120) : undefined,
    );
    const twilioFaults: TwilioFaults = { ...NO_TWILIO_FAULTS, ...options.twilio };
    const line = new TwilioLine(SIMULATION_EPOCH, seeded.fork('twilio').in(timings.markEchoMs), twilioFaults, options.twilio ? seeded.fork('twilio-faults') : null, timings.lateMarkMs);
    gateway.handleConnection(line as never);

    const caller = new ScriptedCaller(scenario.steps, line, () => model, timings, seeded.fork('caller'), SIMULATION_EPOCH, (step, ms) => transcriber?.hear(step, ms), greetingClip ? SIMULATION_EPOCH : null, options.callerWaitsOutCutOffs ?? false);
    saidInFull = (atMs) => {
      // What the stand-in for Smart Turn goes by: the last stretch said by then ends as a sentence does.
      const last = caller.segments.filter((part) => part.endedAt <= atMs).at(-1);
      return last !== undefined && /[.!?]["')]*\s*$/.test(last.text);
    };
    const hangUp = () => {
      // As Twilio does when the caller hangs up: the stream is stopped, then its socket closes.
      line.fromTwilio({ event: 'stop' });
      line.close();
    };

    const startMessage = {
      event: 'start',
      streamSid: 'MZsimulated',
      start: {
        callSid: 'CAsimulated',
        customParameters: { businessId: 'simulated', callId, greeting: greetingText, callerNumber: EVAL_CALLER },
      },
    };
    line.fromTwilio(startMessage);
    if (options.repeatedStartAfterMs !== undefined) setTimeout(() => line.fromTwilio(startMessage), options.repeatedStartAfterMs);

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
          line.emit('message', move === 'loud' ? LOUD_MESSAGE : move === 'breath' ? BREATH_MESSAGE : QUIET_MESSAGE);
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
      segments: caller.segments,
      turns: models.flatMap((opened) => opened.turns),
      endedBy: endedBy === 'receptionist' && failure ? 'failure' : endedBy,
      tornDown,
      timersLeft,
      errors: [...errors, ...models.flatMap((opened) => opened.errors)],
      sessionsOpened: models.length,
      sessionsLeftOpen: models.filter((opened) => !opened.closedByGateway).length,
      lostMarks: line.lostMarks,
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
export function receptionistLines(events: InMemoryCallSession['events']): ReceptionistLine[] {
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
