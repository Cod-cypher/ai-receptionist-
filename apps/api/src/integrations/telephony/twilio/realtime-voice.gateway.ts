/**
 * Twilio Media Streams with gpt-realtime as the receptionist — VOICE_PIPELINE=chatgpt.
 *
 * One continuous realtime session per call holds the conversation: it hears
 * the caller, answers what they mean, and calls backend tools. The backend is
 * the authority on everything that must be true, including what to do next:
 *
 *   caller ⇄ Twilio ⇄ this gateway ⇄ gpt-realtime
 *                          │ state note before every reply; tool calls
 *                          ▼
 *                 CallSessionService → validation, priority engine, lead,
 *                                      callback, notifications (unchanged)
 *
 * The model never starts a reply on its own. When the caller finishes a turn,
 * the gateway asks the backend for the state and the one required action,
 * pins that to the conversation as a short note, and only then requests the
 * reply. That is what stops gpt-realtime-mini choosing its own priorities.
 *
 * The caller's words are transcribed 400 to 560 ms after their turn ends, so
 * the first reply to a turn waits for them, up to AI_REALTIME_WORDS_WAIT_MS
 * (500 ms) from the end of the turn, and the note it is asked for with
 * quotes them. Words that come after the wait still count: when they need a
 * reply (a question, a complaint, a check of the line) and the caller has
 * heard nothing yet, the note is pinned again quoting them and the reply
 * asked for again. The tool results' note always quotes them. The model is
 * told what the caller said, instead of being left to work it out from
 * conditional rules.
 *
 * This gateway also owns what only it can see:
 *
 *  - Playback. Twilio `mark`s report how much of each reply the caller has
 *    heard. On barge-in, Twilio's buffer is cleared and the model's memory of
 *    the reply is truncated to what was played.
 *  - Whether caller speech is an interruption. A short sound ("uh-huh", a
 *    cough, a burst of road noise) is talked straight through, as a person
 *    would: the reply keeps playing. If the sound goes on, playback pauses,
 *    and the reply is only abandoned if the caller keeps talking. After a
 *    word or two of acknowledgement ("okay", "yes, yes") the receptionist
 *    carries on where it left off, instead of starting the sentence again —
 *    which callers hear as "it repeats itself". A reply that begins while
 *    they are already talking is held back and judged the same way, from its
 *    first instant, and no filler is started on top of them.
 *  - Live checks on the model's words: guardrails (prices, arrival times,
 *    dispatch, availability) and the required action (no asking for the phone
 *    number while the location is still vague). A failing reply is stopped
 *    before the caller hears it and the model is redirected, once per turn.
 *  - The caller turn counter, from the audio. Confirmations are checked
 *    against it, so the model cannot confirm on the caller's behalf.
 *  - Silence (counted by the backend), transcript order, token usage, and
 *    how long each reply took to reach the caller.
 *
 * Everything that reaches a call comes in through one door (`enter`, and
 * `protect` for a Twilio message): a message from Twilio, a callback of the
 * model or of the live transcriber, a timer. Whatever throws behind that door
 * ends that call and no other. With a journal sink, the same door and the
 * few ways out (to Twilio, to the model, to the backend) are written down in
 * the call's journal, so the call can be run again from it (see
 * `journal/call-journal.ts`). The journal only watches: a call is handled
 * the same with one as without.
 *
 * Four parts of a call's logic are kept by pure machines in `realtime/kernel`,
 * each a `step(state, event)` that gives the next state and what to do about
 * it: the playback ledger (`playback.ts`: what was sent to the caller and
 * what they heard), the transcript (`transcript.ts`: the lines, in speaking
 * order), the floor (`floor.ts`: who is speaking, and whether caller speech
 * over a reply is talked through, paused for or an interruption) and the
 * reply (`reply.ts`: when a reply is asked of the model, which of the replies
 * it starts is the one the caller is waiting for, and what covers their wait).
 * This gateway is their shell. It holds the four states, the sockets, the
 * timers and the audio, sends the events (`toPlayback`, `toTranscript`,
 * `toFloor`, `toReply`) and carries out the effects (`afterPlayback`,
 * `afterTranscript`, `afterFloor`, `afterReply`). Each new state is stored
 * before any of its effects is carried out, because carrying one out can lead
 * to another step, and that step must start from the stored state.
 *
 * What a reply says stays here: the note pinned before it, its instructions,
 * the caller's words it quotes, the backend's state and plan. The reply
 * machine reads none of it. Where a decision of its turns on such things,
 * they are read here first and sent with the event as plain facts.
 */

import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { IncomingMessage } from 'node:http';
import { WebSocketServer } from 'ws';
import { CallEventType } from '@towai/shared';

import { CallSessionService, type IntakeOperationResult } from '../../../call-session/call-session.service';
import { checkReply } from '../../../conversation/guardrails';
import type { IntakeSnapshot } from '../../../conversation/intake';
import { ASKED_AS_ONE, type NextActionPlan, type Topic } from '../../../conversation/next-action';
import { checkReplyAgainstAction, questionsIn } from '../../../conversation/response-check';
import { DEFAULT_FLOW_LIMITS } from '../../../conversation/types';
import { BusinessConfigService } from '../../../modules/businesses/business-config.service';
import { frameRms } from '../../audio/speech-gauge';
import { CALL_JUDGE, type CallJudge } from '../../judgment/judgment.interface';
import { OVERLAP_ACKNOWLEDGEMENT_CEILING, OVERLAP_ANSWER_FLOOR } from '../../judgment/typesafe-questions';
import { NEEDS_REPLY, answersQuestion, classifyCallerWords, inLatinScript, readYesNo, type CallerWordsKind } from '../../realtime/caller-words';
import { RealtimeFillerBank, type Filler, type FillerKind, type FillerPicker } from '../../realtime/filler-bank';
import { CALL_JOURNAL_SINK, CallJournal, type JournalInputSource, type JournalSettings, type JournalSink } from '../../realtime/journal/call-journal';
import {
  endpointMs,
  endpoints,
  initialFloor,
  isCallerSpeaking,
  isCallerTalking,
  isHeld,
  isHolding,
  isOverlap,
  lastSoundAt,
  overlapKeys,
  overlapsWaiting,
  pauses,
  speechBeganAt,
  spokeOverSilence,
  step as floorStep,
  type FloorEffect,
  type FloorEvent,
  type FloorState,
  type FloorTimer,
  type StoppedReply,
} from '../../realtime/kernel/floor';
import {
  BYTES_PER_MS,
  RECORDED_GREETING,
  bytesToMs,
  canDropUnheard,
  fillersPlayed,
  hasAudio,
  heardOf,
  heardPortion,
  initialPlayback,
  isPlaying,
  itemOf,
  lastReplyText,
  playedInFull,
  replyBeingSaid,
  saidBy,
  spokenLines,
  step as playbackStep,
  stillSpeaking,
  wordsOf,
  type PlaybackEffect,
  type PlaybackEvent,
  type PlaybackState,
  type ReplySettledEffect,
  type StopReason,
} from '../../realtime/kernel/playback';
import {
  callerWords,
  initialTranscript,
  isPatient,
  keptWords,
  questionsHeardOn,
  step as transcriptStep,
  transcribed,
  type TranscriptEffect,
  type TranscriptEvent,
  type TranscriptState,
} from '../../realtime/kernel/transcript';
import {
  REQUEST_REASON,
  UNFINISHED_WAIT_MS,
  areToolsRunning,
  coversSilence,
  currentResponse,
  goodbyeHeard,
  heldForWords,
  initialReply,
  isEnding,
  isOrdinary,
  isOwed,
  isReplanning,
  isResponding,
  isStale,
  kindOfReason,
  mayAnswer,
  step as replyStep,
  turnEndedAt,
  turnReplies,
  waitingForMore,
  type AskFacts,
  type ReplyEffect,
  type ReplyEvent,
  type ReplyState,
  type ReplyTimer,
  type RequestKind,
  type TurnRef,
} from '../../realtime/kernel/reply';
import { LiveWords, REALTIME_LIVE_WORDS } from '../../realtime/live-words';
import { GreetingBank } from '../../realtime/greeting-bank';
import {
  REALTIME_CONVERSATION_FACTORY,
  alreadySaidNote,
  type RealtimeConversation,
  type RealtimeConversationCallbacks,
  type RealtimeConversationFactory,
  type RealtimeResponseSummary,
  type ResponseRequest,
} from '../../realtime/openai-realtime-conversation';
import {
  ENDING_NOTE,
  NO_SECOND_ACK_INSTRUCTIONS,
  SAFE_FALLBACK_LINE,
  SELF_TALK_RECOVERY_INSTRUCTIONS,
  SILENCE_CHECK_LINE,
  SILENCE_GOODBYE_INSTRUCTIONS,
  TURN_LIMIT_GOODBYE_INSTRUCTIONS,
  UNCONFIRMED_GOODBYE_INSTRUCTIONS,
  type ActionNoteOptions,
  type CallerJustSaid,
  buildActionNote,
  replyInstructions,
  buildReceptionistInstructions,
  confirmedGoodbyeLine,
  exactLineInstructions,
  greetingInstructions,
  guardrailRecoveryInstructions,
  isBackchannel,
  isHesitation,
  isPresenceCheck,
  redirectNote,
  remarkInstructions,
  saveAfterInstructions,
  speakFirstInstructions,
  renderReadBack,
} from '../../realtime/realtime-instructions';
import { TOOL, createToolExecutor, type ToolExecutor } from '../../realtime/realtime-tools';
import { addResponseUsage, addTranscriptionUsage, emptyUsage, type UsageTotals } from '../../realtime/usage';
import type { SttProvider, SttSessionCallbacks } from '../../stt/stt-provider.interface';
import type { MediaSocket } from './media-stream.gateway';
import { StreamGate } from './stream-gate';

export const REALTIME_STREAM_PATH = '/api/telephony/twilio/realtime';

/** Twilio's frames are a few hundred bytes; anything approaching this is not Twilio. */
export const STREAM_MAX_PAYLOAD_BYTES = 64 * 1024;
/** A socket that has not said which call it carries by then is not Twilio's either. */
export const STREAM_START_TIMEOUT_MS = 10_000;

// What the receptionist said and what the caller heard of it are worked out
// in the kernel. They are still to be had from here, where they always were.
export { heardPortion } from '../../realtime/kernel/playback';
export { transcriptLine } from '../../realtime/kernel/transcript';
// So are the thresholds of a hold, which the floor machine keeps.
export { BARGE_IN_VOICED_MS, HOLD_RESUME_SILENCE_MS, PLAY_THROUGH_VOICED_MS } from '../../realtime/kernel/floor';
// And the clocks and limits of a reply, which the reply machine keeps.
export { FILLER_AFTER_REQUEST_MS, GUARDRAIL_STOPS_PER_TURN, REPLY_STALL_LIMIT, REPLY_STALL_MS, UNFINISHED_WAIT_MS } from '../../realtime/kernel/reply';

/** Silence after the receptionist finishes speaking before it checks in. */
const NO_INPUT_MS = 7_000;
/** The same, once the caller has asked for a moment: "hold on, let me find the exit". */
export const PATIENT_NO_INPUT_MS = 25_000;
/**
 * The longest the first reply to a turn waits for the caller's words, counted
 * from the end of the turn. On the real call of 12 October (6d1304af) they
 * were transcribed 400 to 560 ms after the reply was asked for, on every
 * turn, so every reply was planned without them. AI_REALTIME_WORDS_WAIT_MS;
 * 0 asks at once, as before.
 */
// 500, not 300: the words arrive 400 to 560 ms after the turn ends. At 300
// (real call 07fd8ed3) the wait gave up just before they landed on every
// turn, so each reply paid for the wait and for being asked for twice.
export const WORDS_WAIT_MS = 500;
/** Far longer than any transcript has taken, and well inside the stall limit. */
const WORDS_WAIT_MAX_MS = 2_000;
/** Whether the next question is asked before the answer is saved, when a module provides it; without one, AI_REALTIME_SPEAK_FIRST is read. */
export const REALTIME_SPEAK_FIRST = Symbol('REALTIME_SPEAK_FIRST');
/** The words wait, when a module provides it; without one, AI_REALTIME_WORDS_WAIT_MS is read. */
export const REALTIME_WORDS_WAIT_MS = Symbol('REALTIME_WORDS_WAIT_MS');

/** A words wait from a setting: unset or unreadable is the default; never negative, never past the cap. */
export function readWordsWait(value: unknown): number {
  if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) return WORDS_WAIT_MS;
  const ms = Number(value);
  return Number.isFinite(ms) && ms >= 0 ? Math.min(Math.round(ms), WORDS_WAIT_MAX_MS) : WORDS_WAIT_MS;
}
/** A caller line this long that matches the receptionist's own words is echo, or a transcriber's invention. */
const ECHO_MIN_WORDS = 4;
/**
 * How far back the live transcriber is read when the turn detector gave no
 * start for the speech a turn holds: longer than any one answer, so nothing
 * said on the turn is left out.
 */
const LIVE_WORDS_LOOKBACK_MS = 15_000;
/** A reply this short, with no question in it, is an acknowledgement and nothing else ("Exit 12, got it."). */
const BARE_ACK_MAX_WORDS = 6;
/** Caller lines that may carry an answer: the kinds whose reply is told to save with a short ack. */
const MAY_BE_AN_ANSWER: readonly CallerWordsKind[] = ['detail', 'backchannel', 'unknown'];
/**
 * Plans whose answer only the model can save, so a reply that was an ack and
 * nothing else is followed up. Not the callback number: a yes to it that the
 * model did not save is the judge's to take (`judged`), and two recoveries
 * for one answer would cross.
 */
const ONLY_THE_MODEL_SAVES = /^(?:ASK_|CLARIFY_FIELD$)/;
/**
 * The same, for a turn whose words never came: the transcriber failed, and no
 * live transcriber had them. There is nothing for the judge to read, so a yes
 * to the number or to the read-back is the model's alone to take as well. On
 * a simulated call the caller answered the read-back "Yes, that's right.",
 * its transcription failed, the model said "Got it." and saved nothing: they
 * heard nothing more until "Still there?", and the lead went out unconfirmed.
 */
const NOBODY_ELSE_SAVES = /^(?:ASK_|CLARIFY_FIELD$|CONFIRM_CALLBACK_NUMBER$|AWAIT_CONFIRMATION$)/;

/** A tool result without the call state, which the note sent with it already carries. */
function withoutState(result: { callId: string; output: unknown }): { callId: string; output: unknown } {
  if (!result.output || typeof result.output !== 'object' || !('state' in result.output)) return result;
  const { state: _state, ...rest } = result.output as Record<string, unknown>;
  return { callId: result.callId, output: rest };
}


/**
 * Plans whose asks are counted, and given up on after `MAX_ASKS`: an ask the
 * caller never heard is taken back. Safety advice is among them for that
 * reason only. Talked over, or never said, it is due again on their next turn
 * (`unask` in intake.ts); it used to be given up for good, and the lead said
 * it had been given.
 */
const COUNTED_ASK = /^(?:ASK_|CONFIRM_CALLBACK_NUMBER$|HANDLE_SAFETY$)/;

/** Plans that put a question to the caller, whose answer starts the next turn. */
const PUTS_A_QUESTION = /^(?:ASK_|CLARIFY_FIELD$|CONFIRM_CALLBACK_NUMBER$)/;

/**
 * A question the model asked in the same reply as a save, set against the
 * plan the save produced. With the next question given before the save
 * (`ifAnswered`) it is usually that plan's own question.
 *
 * `fits`: the caller is answering it, so nothing more is asked. It is the
 * plan's question, or about something the save has just settled (asked
 * whether it rolls after "it won't start", the caller may as well say), or a
 * question about nothing the intake tracks ("Sorry, try to what?").
 * `stray`: it is about something that has to wait, or the plan is not a
 * question at all (safety advice): `asked` is what it was about.
 * Null: no question was asked with the save.
 */
export function questionWithSave(
  alreadySaid: string,
  state: Pick<IntakeSnapshot, 'nextAction'> | undefined,
  plan: Pick<NextActionPlan, 'topic' | 'settled'> | null,
): { verdict: 'fits' } | { verdict: 'stray'; asked: Topic } | { verdict: 'unjudged' } | null {
  const questions = alreadySaid ? questionsIn(alreadySaid) : [];
  if (questions.length === 0 || !state) return null;
  const topics = questions.flatMap((question) => question.topics);
  const asks = PUTS_A_QUESTION.test(state.nextAction);
  // Nothing to set it against: left as it was, and the reply to the results carries on from it.
  if (topics.length === 0) return asks ? { verdict: 'fits' } : { verdict: 'unjudged' };
  const wanted = plan?.topic ? [plan.topic, ASKED_AS_ONE[plan.topic]] : [];
  const fits = asks && topics.some((topic) => wanted.includes(topic) || Boolean(plan?.settled.includes(topic)));
  if (fits) return { verdict: 'fits' };
  return { verdict: 'stray', asked: topics.find((topic) => !wanted.includes(topic)) ?? topics[0]! };
}

/** Comparable form of a line: case, punctuation and spacing ignored. */
const comparable =(text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** An error as one line for the log. */
const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** What reached a call, in words, for the log when handling it failed. */
const ENTERED: Record<JournalInputSource, (name: string) => string> = {
  twilio: (name) => `the stream's ${name}`,
  model: (name) => `the model's ${name}`,
  stt: (name) => `the live transcriber's ${name}`,
  timer: (name) => `the ${name} timer`,
  result: (name) => `the result of ${name}`,
};

/** An event for one of the call's machines, before the gateway has put the time on it. */
type Timeless<E> = E extends unknown ? Omit<E, 'at'> : never;

/** Median and maximum of a list of durations. */
export function summarise(values: readonly number[]): { count: number; medianMs: number; maxMs: number } | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return { count: sorted.length, medianMs: sorted[Math.floor(sorted.length / 2)]!, maxMs: sorted[sorted.length - 1]! };
}

interface TwilioMessage {
  event: string;
  streamSid?: string;
  start?: { callSid: string; customParameters?: Record<string, string> };
  media?: { payload: string };
  mark?: { name: string };
}

/** A stretch of an item's audio, as it came from the model or from a recording: its bytes from `from` on. */
interface AudioPiece {
  from: number;
  data: Buffer;
}

/** Why a turn's reply is being asked for, and what comes with it. */
interface TurnOptions {
  /** What the caller said while the receptionist was still speaking, and heard the rest of. */
  overlap?: string;
  /** `judged-yes`: the backend took the caller's answer itself. `redirect`: a reply was stopped. */
  reason?: 'caller-turn' | 'judged-yes' | 'redirect';
  /** The caller's words, whose answer the backend has saved. */
  answered?: string;
  /** The stopped question, for the redirect note. */
  redirect?: { asked: Topic; heard: string };
}

/** What a reply was asked for with, for the trail. */
interface ReplyDetail {
  /** The caller's words, and what kind of line they are. */
  said?: string;
  kind?: CallerWordsKind;
  /**
   * What the reply replaces: one asked for and not started (`asked`), one
   * under way that the caller had heard none of (`started`), or one that
   * finished without a word (`empty`).
   */
  superseded?: 'asked' | 'started' | 'empty';
  /** The words are the live transcriber's: the session's own transcript had not arrived when the reply was asked for. */
  live?: boolean;
  /** How long the request was held for the caller's words once the backend's state was ready: what the wait cost. */
  waitedMs?: number;
  /** How long the turn took to be ended after the caller's last sound: the turn detector's share of the wait. */
  endpointMs?: number;
}

/** A turn's reply as the backend's state left it: what its note and request are built from. */
interface TurnReply {
  reason: NonNullable<TurnOptions['reason']>;
  options: TurnOptions;
  callerTurn: number;
  state: IntakeSnapshot | undefined;
  plan: NextActionPlan | null;
}

/** One reply asked of the model on a caller turn, timed. */
export interface ReplyTiming {
  reason: string;
  /** The request's number, which comes back when its reply starts. */
  tag: string;
  requestedAt: number;
  responseId?: string;
  /** When its first audio came from the model; never, for a reply that said nothing or was dropped. */
  audioAt?: number;
  /** How long its tool calls took to run, the judge included. */
  toolsMs?: number;
}

/**
 * Where one caller turn's wait went, for the trail (TURN_TIMING): without
 * it the total is known and its parts are not, so a change that should have
 * made replies faster cannot be seen to have.
 */
export interface TurnTiming {
  turn: number;
  endedAt: number;
  /** The caller's last sound before the turn ended; null when the gauge did not hear one. */
  lastSoundAt: number | null;
  /** The end of the turn to the backend's state being ready, the wait in the operations queue included. */
  stateMs?: number;
  /** How long the first request was then held for the caller's words. */
  wordsMs?: number;
  replies: ReplyTiming[];
  /** Fillers played to cover a late reply. The recorded ack for a silent save is not one. */
  fillers: number;
  /** When the recorded ack for a silent save was played. */
  ackAt?: number;
}

/** A turn's timing as it is recorded: every figure in milliseconds. */
export function turnTimingPayload(timing: TurnTiming): Record<string, unknown> {
  const from = timing.lastSoundAt ?? timing.endedAt;
  const spoken = timing.replies.filter((reply) => reply.audioAt !== undefined);
  return {
    turn: timing.turn,
    ...(timing.lastSoundAt !== null ? { endedMs: timing.endedAt - timing.lastSoundAt } : {}),
    ...(timing.stateMs !== undefined ? { stateMs: timing.stateMs } : {}),
    ...(timing.wordsMs !== undefined ? { wordsMs: timing.wordsMs } : {}),
    replies: timing.replies.map((reply) => ({
      reason: reply.reason,
      // From the end of the turn, so the gaps between the stages can be read off.
      askedMs: reply.requestedAt - timing.endedAt,
      ...(reply.audioAt !== undefined ? { audioMs: reply.audioAt - reply.requestedAt } : {}),
      ...(reply.toolsMs !== undefined ? { toolsMs: reply.toolsMs } : {}),
    })),
    // The receptionist's own voice, and the last thing it said on the turn:
    // on a turn that saves first, the first is the recorded ack and the
    // second the question. Counted from the audio being sent; a filler still
    // playing is heard first.
    ...(timing.ackAt !== undefined ? { ackMs: timing.ackAt - from } : {}),
    ...(spoken.length > 0
      ? { voiceMs: Math.min(timing.ackAt ?? Infinity, spoken[0]!.audioAt!) - from, lastReplyMs: spoken.at(-1)!.audioAt! - from }
      : timing.ackAt !== undefined
        ? { voiceMs: timing.ackAt - from }
        : {}),
    sinceLastSound: timing.lastSoundAt !== null,
    fillers: timing.fillers,
  };
}

/** The timers a call arms, each by the name its firing is journalled under. */
type TimerName = 'start' | 'limit' | 'stall' | 'retry' | 'unfinished' | 'wordsWait' | 'filler' | 'deferred' | 'end' | 'hold' | 'noInput' | 'line';

/** What a call asks of the rest of the system: the backend, the judge, the stream gate and the recorded greetings. */
interface Collaborators {
  callSession: Pick<
    CallSessionService,
    'applyIntakeOperation' | 'logCallEvent' | 'appendAiTranscriptLine' | 'handleEvent' | 'judgeReply' | 'judgeCallerLine'
  >;
  businessConfig: Pick<BusinessConfigService, 'load'>;
  judge?: Pick<CallJudge, 'judgeOverlap'>;
  gate?: Pick<StreamGate, 'admit'>;
  greetings?: Pick<GreetingBank, 'get' | 'record'>;
}

/**
 * Writes a call to a collaborator in the journal and, when it settles, what
 * came back. The promise handed on is the collaborator's own, not the
 * journal's copy of it: nothing the gateway does next runs a step later for
 * being watched, so a call goes the same way with a journal as without. The
 * result is written first all the same, having been asked for first.
 */
function watched<T>(journal: CallJournal, name: string, args: unknown, work: () => Promise<T>): Promise<T> {
  let own: Promise<T> | undefined;
  journal
    .call(name, args, () => {
      own = work();
      return Promise.resolve(own);
    })
    // The journal's copy fails when the work does. That failure is the gateway's to handle, on `own`.
    .catch(() => undefined);
  return own as Promise<T>;
}

/**
 * The same collaborators, with every call to one written in the call's
 * journal as `<collaborator>.<method>`. The business and call ids are in the
 * journal's header and left out of what is written; so is the stream token.
 */
function journalled(journal: CallJournal, direct: Collaborators): Collaborators {
  const { callSession, businessConfig, judge, gate, greetings } = direct;
  return {
    callSession: {
      applyIntakeOperation: (...a) => watched(journal, 'callSession.applyIntakeOperation', { op: a[2], meta: a[3] }, () => callSession.applyIntakeOperation(...a)),
      logCallEvent: (...a) => watched(journal, 'callSession.logCallEvent', { type: a[2], payload: a[3] }, () => callSession.logCallEvent(...a)),
      appendAiTranscriptLine: (...a) => watched(journal, 'callSession.appendAiTranscriptLine', { text: a[2] }, () => callSession.appendAiTranscriptLine(...a)),
      handleEvent: (...a) => watched(journal, 'callSession.handleEvent', { input: a[2], options: a[3] }, () => callSession.handleEvent(...a)),
      judgeReply: (...a) => watched(journal, 'callSession.judgeReply', { reply: a[2], callerTurn: a[3] }, () => callSession.judgeReply(...a)),
      judgeCallerLine: (...a) => watched(journal, 'callSession.judgeCallerLine', { text: a[2] }, () => callSession.judgeCallerLine(...a)),
    },
    businessConfig: { load: (...a) => watched(journal, 'businessConfig.load', {}, () => businessConfig.load(...a)) },
    ...(judge
      ? { judge: { judgeOverlap: (...a) => watched(journal, 'judge.judgeOverlap', { spoken: a[0], receptionistSaid: a[1] }, () => judge.judgeOverlap(...a)) } }
      : {}),
    ...(gate ? { gate: { admit: (...a) => watched(journal, 'gate.admit', { callSid: a[0].callSid }, () => gate.admit(...a)) } } : {}),
    ...(greetings
      ? {
          greetings: {
            // Answers at once: the recording is in memory or it is not.
            get: (...a) => journal.callSync('greetings.get', { text: a[0] }, () => greetings.get(...a)),
            record: (...a) => watched(journal, 'greetings.record', { text: a[0] }, () => greetings.record(...a)),
          },
        }
      : {}),
  };
}

/** A call's filler lines, with each one asked for written in its journal. */
function journalledFillers(journal: CallJournal, picker: FillerPicker): FillerPicker {
  return { next: (...a) => journal.callSync('fillers.next', { kind: a[0] }, () => picker.next(...a)) };
}

/**
 * The conversation, with everything asked of the model written in the call's
 * journal first. Not the caller's audio: every frame is forwarded, and the
 * journal has each one as it came from Twilio.
 */
function journalledConversation(journal: CallJournal, inner: RealtimeConversation): RealtimeConversation {
  const addAssistantMessage = inner.addAssistantMessage?.bind(inner);
  return {
    appendAudio: (chunk) => inner.appendAudio(chunk),
    requestResponse: (...a) => {
      journal.output('model', 'requestResponse', { request: a[0] });
      inner.requestResponse(...a);
    },
    submitToolResults: (...a) => {
      // `request: null` asks for no reply, and is kept as null: left out, it would read as "the usual reply".
      journal.output('model', 'submitToolResults', { results: a[0], note: a[1], request: a[2] });
      inner.submitToolResults(...a);
    },
    addNote: (...a) => {
      journal.output('model', 'addNote', { text: a[0], pinned: Boolean(a[1]?.pinned) });
      inner.addNote(...a);
    },
    // Only a conversation that can carry a line as the model's own is asked to.
    ...(addAssistantMessage
      ? {
          addAssistantMessage: (...a: [text: string]) => {
            journal.output('model', 'addAssistantMessage', { text: a[0] });
            addAssistantMessage(...a);
          },
        }
      : {}),
    cancelResponse: (...a) => {
      journal.output('model', 'cancelResponse', { keepQueued: Boolean(a[0]?.keepQueued) });
      inner.cancelResponse(...a);
    },
    truncate: (...a) => {
      journal.output('model', 'truncate', { itemId: a[0], audioEndMs: a[1] });
      inner.truncate(...a);
    },
    close: () => {
      journal.output('model', 'close', {});
      inner.close();
    },
  };
}

class RealtimeCallSession {
  streamSid: string | null = null;
  businessId: string | null = null;
  callId: string | null = null;
  greeting: string | null = null;
  instructions = '';
  conversation: RealtimeConversation | null = null;
  execute: ToolExecutor | null = null;

  /**
   * What the receptionist has said and what the caller has heard of it, kept
   * by its machine (kernel/playback): the items still in play, the marks
   * Twilio has not echoed yet, what each reply said. Read through the
   * machine's selectors.
   */
  playback: PlaybackState = initialPlayback();
  /** The audio of the items in play, by item, kept and let go as the playback machine says: until an item settles, so a pause can be resumed. */
  readonly audio = new Map<string, AudioPiece[]>();

  greetingResponseId: string | null = null;
  awaitingGreeting = false;

  /** Caller turns so far, counted from committed audio. */
  callerTurn = 0;
  /** The required action the current reply must follow. */
  activePlan: NextActionPlan | null = null;
  /**
   * What the pinned state note was built from, and the caller turn it was
   * pinned on, so it can be pinned again quoting the caller's words once
   * they are known. Cleared once the call is ending.
   */
  pinned: { state: IntakeSnapshot; options: ActionNoteOptions; turn: number } | null = null;
  /** One redirect per caller turn, so a stubborn model cannot loop. */
  redirectedThisTurn = false;
  /** The caller turn on which a reply that was only an ack was followed up, so it is once per turn. */
  ackFollowedTurn = 0;
  /** The reply to a turn that was an ack and nothing else, left unfollowed because the turn's words were not known yet. */
  ackUnfollowed: { turn: number; responseId: string } | null = null;

  /**
   * Who is speaking, kept by its machine (kernel/floor): whether OpenAI hears
   * the caller, how loudly they speak and when they last made a sound, the
   * hold on a reply they are speaking over, and the turns they spoke over a
   * reply that carried on, until they have heard the rest of it. Read through
   * the machine's selectors.
   */
  floor: FloorState = initialFloor();
  /** The timers the floor machine has asked for, by the name it gave each: the one that ends a hold, and the wait for an overlap's words. */
  readonly floorTimers = new Map<FloorTimer, NodeJS.Timeout>();
  /**
   * The reply, kept by its machine (kernel/reply): whether one is owed and the
   * clock that covers the caller's wait, the number of each request and which
   * response is the one the caller is waiting for, the reply held for their
   * words, tools and saves, failures and retries, the turn's filler, and the
   * ending. Read through the machine's selectors. Given the call's settings
   * as the stream connects.
   */
  reply: ReplyState = initialReply({ fillers: false, wordsWaitMs: 0 });
  /** The timers the reply machine has asked for, by the name it gave each. */
  readonly replyTimers = new Map<ReplyTimer, NodeJS.Timeout>();
  /**
   * What the reply machine does not keep of the replies it schedules: their
   * content. Each is set by the gateway before the event that may need it, or
   * as the machine says a reply is held.
   *
   * `asking`: the turn's reply and the caller's words the event in hand is about.
   * `held`: the first reply to the latest turn, while it waits for their words.
   * `broken`: a line that broke off mid-sentence, and the reply to it.
   * `starting`: what a turn was started with (words said over the receptionist).
   * `redirecting`: the question that was stopped. `rewording`: the pinned note
   * and the words to pin it again with. `acking`: the trail's detail for the
   * reply after a bare ack. `tripped`: the rule a reply broke. `judging`: the
   * plan and state a judgment gave. `done`: the response that has just finished.
   * `spokeFirst`: the words answered by the reply that asked the next question
   * first, and what that reply said once it is done.
   */
  asking: { reply: TurnReply; words: CallerJustSaid | undefined } | null = null;
  held: TurnReply | null = null;
  broken: { reply: TurnReply; words: CallerJustSaid } | null = null;
  starting: TurnOptions | null = null;
  redirecting: { asked: Topic; heard: string; plan: NextActionPlan } | null = null;
  rewording: { pinned: { state: IntakeSnapshot; options: ActionNoteOptions; turn: number }; text: string; kind: CallerWordsKind; needsReply: boolean } | null = null;
  acking: ReplyDetail | null = null;
  tripped: { violations: string[]; detail: string; suppressed: string; heard: string; heardMs: number } | null = null;
  judging: { plan: NextActionPlan | null; state: IntakeSnapshot | undefined } | null = null;
  done: RealtimeResponseSummary | null = null;
  spokeFirst: { words: CallerJustSaid; said: string } | null = null;
  /** The tools of a reply have been run: what goes back with their results, worked out and sent when the reply machine says. */
  resultsDue: ((closing: boolean, callerSpokeMeanwhile: boolean) => void) | null = null;
  resultsSubmit: ((kind: RequestKind | null, tag: string | null) => void) | null = null;
  /**
   * The transcript, kept in speaking order by its machine (kernel/transcript):
   * the lines not yet written, what the caller said on each line once it is
   * transcribed, what the caller heard asked on each turn, and whether they
   * have asked for a moment. Read through the machine's selectors.
   */
  transcript: TranscriptState = initialTranscript();
  /** The timers the transcript machine has asked for, by the name it gave each: one per caller line still waited for. */
  readonly lineTimers = new Map<string, NodeJS.Timeout>();
  /** The streaming transcriber beside the session, when one is set up: the caller's words as they are said. */
  liveWords: LiveWords | null = null;
  /**
   * What the caller said on a turn as the streaming transcriber made it out,
   * by the turn's audio item: known as the turn ends, where the session's
   * own transcript comes about half a second later.
   */
  readonly liveText = new Map<string, string>();
  /** From when the live transcriber's words belong to the caller's latest turn. */
  liveSince = 0;
  /** The audio item of the caller's latest turn: the line whose words the reply to it may still be waiting on. */
  turnKey: string | null = null;
  /**
   * The start of a sentence the caller broke off and then went on with, and
   * the audio item of the turn that finishes it: that turn is quoted whole.
   */
  carried: { key: string; text: string } | null = null;

  /** The recorded ack played for a reply that saves in silence, and which reply, so its results' note says it was said. */
  savedAck: { responseId: string; text: string } | null = null;
  /** This call's rotation through the filler lines, so two calls do not both open with "Mm-hm.". */
  fillers: FillerPicker | null = null;
  /** Caller turn end to first reply audio, per turn. */
  readonly latencies: number[] = [];
  /** The caller's last sound to the moment the reply starts playing, per turn. */
  readonly heardAfter: number[] = [];
  /** Where the wait on the caller's latest turn is going, until the next turn or the end of the call records it. */
  timing: TurnTiming | null = null;
  /** Per turn: the end of the turn to the backend's state; per reply: asked for to first audio; per turn: to the last reply. */
  readonly stateTimes: number[] = [];
  readonly modelTimes: number[] = [];
  readonly lastReplyTimes: number[] = [];


  /** The model was lost, and this is why. The call ends as a technical failure, not a hang-up. */
  failure: string | null = null;
  /** Replies that read the details back. If the caller cuts one short, the backend is told how much they heard. */
  readonly readBacks = new Set<string>();
  /** Replies made under a plan that asks for something, and the caller turn it was counted on. */
  readonly asks = new Map<string, { action: string; turn: number }>();
  /** Asks taken back, as `action@turn`, so that none is taken back twice. */
  readonly takenBack = new Set<string>();
  /** Why each response was asked for, so the trail can say what a reply was in answer to. */
  readonly responseReasons = new Map<string, string>();
  /**
   * The latest reply asked for. One with one-off instructions (the read-back,
   * a goodbye, the fallback line, the silence check) is said word for word,
   * and is never replaced for the caller's words.
   */
  lastRequested: ResponseRequest | null = null;

  /** A configured pricing fact was given to the model, so it may repeat it. */
  pricingAllowed = false;

  readonly usage: UsageTotals = emptyUsage();

  /** Every database operation for this call, strictly in order. */
  ops: Promise<unknown> = Promise.resolve();

  noInputTimer: NodeJS.Timeout | null = null;
  /**
   * Silences in a row since the caller's last turn, as counted here. The
   * backend's count is the one that decides; this one only stands in for it
   * on a silence the backend could not count.
   */
  silences = 0;
  /** The tenant's limit on silences in a row, past which the call ends. */
  maxSilences: number = DEFAULT_FLOW_LIMITS.maxSilenceStreak;
  /** Closes a socket that never says which call it carries. */
  startTimer: NodeJS.Timeout | null = null;
  /** Ends the call at the tenant's maximum length. */
  limitTimer: NodeJS.Timeout | null = null;
  closed = false;

  /** Everything this call received and did, in order, when journals are kept; null when they are not. */
  journal: CallJournal | null = null;
  /** The journal has gone to the sink. What happens after that (a late result, a timer) is still written in it. */
  journalHandedOver = false;

  constructor(
    readonly socket: MediaSocket,
    /** What the call asks of the rest of the system: the gateway's own collaborators or, with a journal, the same ones watched. */
    public services: Collaborators,
  ) {}
}

@Injectable()
export class RealtimeVoiceGateway {
  private readonly logger = new Logger('RealtimeVoice');
  private server: WebSocketServer | null = null;
  /** How long the first reply to a turn may wait for the caller's words; 0 asks at once. */
  private readonly wordsWaitMs: number;
  /**
   * On a turn that answers a question whose follow-up is known, ask the
   * follow-up first and save the answer after it (AI_REALTIME_SPEAK_FIRST).
   * A reply of the model either speaks or saves: saved first, the caller
   * waits through a silent reply for the words of the second, about 0.8 s
   * longer on a real call (61fb40a9: voice at 1.7 s, the question at 2.5 s).
   */
  private readonly speakFirst: boolean;
  /** The collaborators as they were given: what a call with no journal talks to. */
  private readonly services: Collaborators;

  constructor(
    private readonly callSession: CallSessionService,
    private readonly businessConfig: BusinessConfigService,
    @Inject(REALTIME_CONVERSATION_FACTORY)
    private readonly createConversation: RealtimeConversationFactory,
    // Named explicitly: Nest cannot see a class through `Pick<>`, and without
    // the name it silently injected nothing, so no live call ever heard a filler.
    @Optional() @Inject(RealtimeFillerBank) private readonly fillers?: Pick<RealtimeFillerBank, 'next' | 'forCall'>,
    /** Judges words said over the receptionist; without it the word lists below decide. */
    @Optional() @Inject(CALL_JUDGE) private readonly judge?: Pick<CallJudge, 'judgeOverlap'>,
    /**
     * Decides which streams may carry a call. Always present on the running
     * API; the eval harness and the unit tests, which speak for Twilio
     * themselves, run without one.
     */
    @Optional() @Inject(StreamGate) private readonly gate?: Pick<StreamGate, 'admit'>,
    /** Greetings recorded in the call voice, played the instant a stream starts. */
    @Optional() @Inject(GreetingBank) private readonly greetings?: Pick<GreetingBank, 'get' | 'record'>,
    /**
     * How long the first reply to a turn may wait for the caller's words.
     * Not given (the running API, the eval harness): AI_REALTIME_WORDS_WAIT_MS,
     * which the config module has validated into the environment by then.
     */
    @Optional() @Inject(REALTIME_WORDS_WAIT_MS) wordsWaitMs?: number,
    /**
     * A streaming transcriber that listens beside the session, so the
     * caller's words are known as their turn ends (AI_REALTIME_LIVE_WORDS).
     * Without one the first reply to a turn waits for the session's own.
     */
    @Optional() @Inject(REALTIME_LIVE_WORDS) private readonly liveWordsProvider?: SttProvider | null,
    /** Whether the next question may be asked before the answer is saved. Not given: AI_REALTIME_SPEAK_FIRST. */
    @Optional() @Inject(REALTIME_SPEAK_FIRST) speakFirst?: boolean,
    /**
     * Where each call's journal goes when the call is over (CALL_JOURNAL_DIR).
     * Without one no journal is kept, and a call costs what it did before.
     */
    @Optional() @Inject(CALL_JOURNAL_SINK) private readonly journalSink?: JournalSink | null,
  ) {
    this.wordsWaitMs = readWordsWait(wordsWaitMs ?? process.env.AI_REALTIME_WORDS_WAIT_MS);
    this.speakFirst = speakFirst ?? process.env.AI_REALTIME_SPEAK_FIRST === 'on';
    this.services = {
      callSession: this.callSession,
      businessConfig: this.businessConfig,
      ...(this.judge ? { judge: this.judge } : {}),
      ...(this.gate ? { gate: this.gate } : {}),
      ...(this.greetings ? { greetings: this.greetings } : {}),
    };
  }

  /** Attached from `main.ts` only when VOICE_PIPELINE=chatgpt. */
  attach(httpServer: import('node:http').Server): void {
    this.server = new WebSocketServer({ server: httpServer, path: REALTIME_STREAM_PATH, maxPayload: STREAM_MAX_PAYLOAD_BYTES });
    this.server.on('connection', (socket, request) => this.handleConnection(socket, request));
    this.logger.log(`Realtime voice gateway listening on ${REALTIME_STREAM_PATH}${this.gate ? '' : ' (no stream gate: streams are not checked)'}`);
  }

  handleConnection(socket: MediaSocket, _request?: IncomingMessage): void {
    const session = new RealtimeCallSession(socket, this.services);
    session.fillers = this.fillers?.forCall() ?? null;
    session.reply = initialReply({ fillers: session.fillers !== null, wordsWaitMs: this.wordsWaitMs });
    if (this.journalSink) {
      // Read when asked, not kept: a replay puts its own clock in place of `Date`.
      const journal = new CallJournal(this.journalSettings(), () => Date.now());
      session.journal = journal;
      session.services = journalled(journal, this.services);
      if (session.fillers) session.fillers = journalledFillers(journal, session.fillers);
    }
    session.startTimer = this.timer(session, 'start', STREAM_START_TIMEOUT_MS, () => {
      session.startTimer = null;
      if (!session.callId && !session.closed) {
        this.logger.warn('A stream said nothing about which call it carries; closing it.');
        this.hangUp(session);
      }
    });

    // Whatever goes wrong with one call's stream costs that call alone. Left
    // uncaught, a rejection here ends the process, and every live call with
    // it: a start for a business that cannot be loaded did exactly that.
    socket.on('message', (raw: Buffer) => this.protect(session, 'a message', () => this.handleMessage(socket, session, raw.toString())));
    socket.on('close', () => this.enter(session, 'twilio', 'close', undefined, () => this.teardown(session)));
    socket.on('error', (error: Error) =>
      this.enter(session, 'twilio', 'error', { message: error.message }, () => {
        this.logger.error(`Socket error on call ${session.callId}: ${error.message}`);
        this.abandon(session, 'the socket', error);
      }),
    );
  }

  /** What a replay needs to build a gateway like this one. */
  private journalSettings(): JournalSettings {
    return {
      wordsWaitMs: this.wordsWaitMs,
      speakFirst: this.speakFirst,
      liveWords: Boolean(this.liveWordsProvider),
      fillers: Boolean(this.fillers),
      gate: Boolean(this.gate),
      greetings: Boolean(this.greetings),
      judge: Boolean(this.judge),
    };
  }

  /* ------------------------------------------------------------------------ */
  /*  The way in: one door per call, and what fails behind it                 */
  /* ------------------------------------------------------------------------ */

  /** Something failed that nothing else will recover from: the call's stream is closed, and only that. */
  private abandon(session: RealtimeCallSession, what: string, error: unknown): void {
    try {
      this.logger.error(`Call ${session.callId ?? '(not started)'}: ${what} failed, closing the stream: ${describe(error)}`);
      if (session.socket.readyState === session.socket.OPEN) this.hangUp(session);
      else this.teardown(session).catch(() => undefined);
    } catch (failure) {
      // Nothing is left to try. It must still not reach the other calls.
      this.logger.error(`Call ${session.callId ?? '(not started)'}: could not close the stream: ${describe(failure)}`);
    }
  }

  /**
   * Something in the handling of this call threw. Once the conversation is
   * under way the caller is not simply cut off: the call ends as a technical
   * failure, so they hear the apology and the towing team is left a callback
   * with their number, as when the model is lost. Before that, or once the
   * goodbye has begun, there is nothing to save and the stream is closed.
   */
  private broke(session: RealtimeCallSession, what: string, error: unknown): void {
    if (session.conversation && session.callId && !session.closed && !isEnding(session.reply) && !session.failure) {
      try {
        this.fail(session, `${what} failed (${describe(error)})`);
        return;
      } catch {
        // Could not even be ended properly: closed, below.
      }
    }
    this.abandon(session, what, error);
  }

  /**
   * Runs `work` for one call. Whatever it throws, now or once a promise it
   * returned has settled, ends that call and goes no further. Thrown from a
   * callback of the model's socket or from a timer, it would be an uncaught
   * exception: the end of the process, and of every live call on it.
   */
  private protect(session: RealtimeCallSession, what: string, work: () => void | Promise<unknown>): void {
    try {
      const pending = work();
      if (pending) pending.catch((error: unknown) => this.broke(session, what, error));
    } catch (error) {
      this.broke(session, what, error);
    }
  }

  /**
   * Something has reached this call from outside: Twilio, the model, the live
   * transcriber, a timer. It is written in the call's journal, when one is
   * kept, and then handled behind the call's own failure boundary.
   */
  private enter(session: RealtimeCallSession, source: JournalInputSource, name: string, data: unknown, work: () => void | Promise<unknown>): void {
    try {
      session.journal?.input(source, name, data ?? {});
      const pending = work();
      if (pending) pending.catch((error: unknown) => this.broke(session, ENTERED[source](name), error));
    } catch (error) {
      this.broke(session, ENTERED[source](name), error);
    }
  }

  /** A timer for this call. Its firing comes in by the same door as everything else. */
  private timer(session: RealtimeCallSession, name: TimerName, ms: number, fired: () => void | Promise<unknown>): NodeJS.Timeout {
    return setTimeout(() => this.enter(session, 'timer', name, undefined, fired), ms);
  }

  /**
   * How loud one frame of the caller's audio is. Asked once for each frame,
   * in the order they arrive, and the answer is what every gauge is told. A
   * replay has no audio: it answers with the level the journal recorded.
   */
  protected loudness(frame: Buffer): number {
    return frameRms(frame);
  }

  /**
   * The conversation's callbacks, each coming in through `enter`: written in
   * the journal under its own name, and handled behind the call's failure
   * boundary. They are called from the model's socket, where a throw would
   * otherwise be nobody's to catch.
   */
  private fromModel(session: RealtimeCallSession, to: RealtimeConversationCallbacks): RealtimeConversationCallbacks {
    const enter = (name: string, data: unknown, work: () => void) => this.enter(session, 'model', name, data, work);
    // Audio and running text come many times a second: what is written of them is only put together when a journal is kept.
    const kept = session.journal !== null;
    return {
      onSpeechStarted: () => enter('onSpeechStarted', undefined, () => to.onSpeechStarted()),
      onSpeechStopped: (durationMs) => enter('onSpeechStopped', { durationMs }, () => to.onSpeechStopped?.(durationMs)),
      onCallerTurn: (itemId) => enter('onCallerTurn', { itemId }, () => to.onCallerTurn(itemId)),
      onCallerTranscript: (itemId, text) => enter('onCallerTranscript', { itemId, text }, () => to.onCallerTranscript(itemId, text)),
      onResponseStarted: (responseId, requested, reason, tag) =>
        enter('onResponseStarted', { responseId, requested, reason, tag }, () => to.onResponseStarted(responseId, requested, reason, tag)),
      onToolCallStarted: (responseId, name) => enter('onToolCallStarted', { responseId, name }, () => to.onToolCallStarted?.(responseId, name)),
      // The size of the audio, never the audio.
      onAudio: (itemId, chunk) => enter('onAudio', kept ? { itemId, bytes: chunk.length } : undefined, () => to.onAudio(itemId, chunk)),
      onSpokenText: (itemId, text) => enter('onSpokenText', kept ? { itemId, text } : undefined, () => to.onSpokenText(itemId, text)),
      onResponseDone: (response) => enter('onResponseDone', { response }, () => to.onResponseDone(response)),
      onUsage: (reported) => enter('onUsage', { kind: reported.kind, usage: reported.usage }, () => to.onUsage?.(reported)),
      onError: (error) => enter('onError', { message: describe(error) }, () => to.onError(error)),
      onClose: () => enter('onClose', undefined, () => to.onClose?.()),
    };
  }

  /**
   * The live transcriber as the call's `LiveWords` is given it: everything it
   * reports comes in through `enter`, and whether it could be reached is
   * written down too. Its callbacks run on its own socket, like the model's.
   */
  private fromTranscriber(session: RealtimeCallSession, provider: SttProvider): SttProvider {
    const enter = (name: string, data: unknown, work: () => void) => this.enter(session, 'stt', name, data, work);
    return {
      name: provider.name,
      open: (options) => {
        const to = options.callbacks;
        const callbacks: SttSessionCallbacks = {
          onSpeechStarted: () => enter('onSpeechStarted', undefined, () => to.onSpeechStarted?.()),
          onInterimTranscript: (text) => enter('onInterimTranscript', { text }, () => to.onInterimTranscript?.(text)),
          onSettledSegment: (text) => enter('onSettledSegment', { text }, () => to.onSettledSegment?.(text)),
          onFinalTranscript: (text, confidence) => enter('onFinalTranscript', { text, confidence }, () => to.onFinalTranscript(text, confidence)),
          onUtteranceEnd: () => enter('onUtteranceEnd', undefined, () => to.onUtteranceEnd?.()),
          onError: (error) => enter('onError', { message: describe(error) }, () => to.onError(error)),
          onClose: () => enter('onClose', undefined, () => to.onClose?.()),
        };
        const opening = provider.open({ ...options, callbacks });
        // Written on the provider's own promise, which is handed on as it is: `LiveWords` hears of it just after, as it always did.
        const journal = session.journal;
        if (journal) {
          opening.then(
            () => void journal.input('stt', 'opened', {}),
            (error: unknown) => void journal.input('stt', 'openFailed', { message: describe(error) }),
          );
        }
        return opening;
      },
    };
  }

  private handleMessage(socket: MediaSocket, session: RealtimeCallSession, raw: string): void | Promise<void> {
    let message: TwilioMessage;
    try {
      message = JSON.parse(raw) as TwilioMessage;
    } catch {
      return;
    }

    switch (message.event) {
      case 'start': {
        // The token is the stream's proof of who it is, and is kept out of the journal.
        if (session.journal) {
          const { token: _token, ...customParameters } = message.start?.customParameters ?? {};
          session.journal.input('twilio', 'start', { streamSid: message.streamSid ?? null, callSid: message.start?.callSid ?? null, customParameters });
        }
        return this.handleStart(socket, session, message);
      }

      case 'media': {
        // Twilio sends the audio as base64 text. Anything else is not audio,
        // and turning it into a buffer throws.
        const payload = message.media?.payload;
        if (typeof payload === 'string' && payload) {
          const frame = Buffer.from(payload, 'base64');
          // Measured once, here. The journal keeps the level and the length, never the audio.
          const rms = this.loudness(frame);
          session.journal?.input('twilio', 'media', { bytes: frame.length, rms });
          session.conversation?.appendAudio(frame);
          session.liveWords?.write(frame);
          // The floor hears every frame: the line's noise, the caller's own
          // level, their last sound and, while a hold is on, whether this is
          // an interruption yet. 50 times a second: the event is built whole
          // here, and on most frames the floor asks for nothing.
          this.stepFloor(session, { type: 'frame', at: Date.now(), rms, ms: frame.length / BYTES_PER_MS, playing: isPlaying(session.playback) });
        }
        return;
      }

      case 'mark':
        session.journal?.input('twilio', 'mark', { name: message.mark?.name ?? null });
        this.handleMark(session, message.mark?.name);
        return;

      case 'stop':
        session.journal?.input('twilio', 'stop', {});
        return this.teardown(session);

      default:
        return;
    }
  }

  private async handleStart(socket: MediaSocket, session: RealtimeCallSession, message: TwilioMessage): Promise<void> {
    // One realtime session per stream. A repeated start would open a second
    // OpenAI session for the same call.
    if (session.callId) {
      this.logger.warn(`Ignoring a repeated stream start on call ${session.callId}`);
      return;
    }
    session.streamSid = message.streamSid ?? null;
    const params = message.start?.customParameters ?? {};
    let businessId = params['businessId'] ?? null;
    let callId = params['callId'] ?? null;
    let greeting = params['greeting'] ?? null;
    let callerNumber = params['callerNumber'] || null;

    // Nothing the socket says about itself is taken on trust: the voice
    // webhook signed the ids, and the call record says what was said first.
    const gate = session.services.gate;
    if (gate) {
      const verdict = await gate.admit({
        businessId: businessId ?? undefined,
        callId: callId ?? undefined,
        callSid: message.start?.callSid,
        token: params['token'],
      });
      if (!verdict.ok) {
        this.logger.warn(`Refused a stream for call ${callId ?? '?'}: ${verdict.reason}.`);
        this.hangUp(session);
        return;
      }
      ({ businessId, callId, greeting, callerNumber } = verdict.call);
    }

    if (!businessId || !callId) {
      this.logger.error('Realtime stream started without businessId/callId parameters; closing.');
      this.hangUp(session);
      return;
    }
    session.businessId = businessId;
    session.callId = callId;
    session.greeting = greeting;
    session.journal?.identify(businessId, callId);
    if (session.startTimer) {
      clearTimeout(session.startTimer);
      session.startTimer = null;
    }
    // The greeting, recorded in the call voice, plays the instant the stream
    // starts. Spoken by the model, it came 1.5 to 2.5 s after the caller was
    // connected, while the OpenAI session was set up: silence, to the caller.
    const recorded = session.greeting ? (session.services.greetings?.get(session.greeting) ?? null) : null;
    const greeted = recorded !== null && this.playGreeting(session, recorded);

    const config = await session.services.businessConfig.load(session.businessId);
    // Twilio can hang up while the config loads. A session opened after that
    // would never be closed, and would still ask OpenAI for the greeting.
    if (session.closed) {
      this.logger.warn(`Call ${session.callId} ended before its realtime session opened; not opening one.`);
      return;
    }
    session.instructions = buildReceptionistInstructions({
      facts: config.flow.facts,
      callerNumber,
    });
    // The tenant's maximum call length, set on the dashboard and, until now,
    // never applied by any pipeline.
    if (typeof config.maxCallSeconds === 'number' && config.maxCallSeconds > 0) {
      session.limitTimer = this.timer(session, 'limit', config.maxCallSeconds * 1000, () => this.callTooLong(session, config.maxCallSeconds));
    }
    // The backend counts the silences and ends the call on them. The limit
    // is kept here too, for a silence it could not count (handleSilence).
    const maxSilences: unknown = config.flow.maxSilenceStreak;
    if (typeof maxSilences === 'number' && maxSilences > 0) session.maxSilences = maxSilences;
    // The tools act on this call and no other, and confirmations are checked
    // against the caller turns counted here; nothing the model says changes that.
    session.execute = createToolExecutor({
      callSession: session.services.callSession,
      businessId: session.businessId,
      callId: session.callId,
      callerTurn: () => session.callerTurn,
      callerSaid: () => this.turnWords(session)?.text,
    });

    const conversation = this.createConversation({
      label: session.callId,
      instructions: session.instructions,
      // No vocabulary prompt for the transcriber: on the first real call it
      // turned line noise into "Hello, this is Liberty Towing", twice.
      callbacks: this.fromModel(session, {
        // Fires on every speech onset: a hold begins if a reply is playing or being generated.
        onSpeechStarted: () => this.toFloor(session, { type: 'speech.started', playing: isPlaying(session.playback), responding: isResponding(session.reply) }),
        // OpenAI's own verdict on how long the caller spoke, which ends a hold still judging.
        onSpeechStopped: (durationMs) => this.toFloor(session, { type: 'speech.stopped', durationMs }),
        onCallerTurn: (itemId) => this.callerTurn(session, itemId),
        onCallerTranscript: (itemId, text) => this.callerTranscript(session, itemId, text),
        onResponseStarted: (responseId, requested, reason, tag) => {
          session.responseReasons.set(responseId, reason ?? (requested ? 'requested' : 'not requested'));
          const timed = tag === undefined ? undefined : session.timing?.replies.find((reply) => reply.tag === tag);
          if (timed) timed.responseId = responseId;
          if (requested && session.awaitingGreeting) {
            session.awaitingGreeting = false;
            session.greetingResponseId = responseId;
          }
          // The reply machine takes it from here: whether it may be the reply
          // the caller's latest turn is waiting for, and whether it is dropped
          // unheard as it starts (asked for under a plan that has since
          // changed, or before the call began ending and answered only now:
          // on a real call that was a question, played just before the line
          // closed).
          const effects = this.toReply(session, { type: 'response.started', responseId, ...(tag !== undefined ? { tag } : {}), kind: kindOfReason(reason) });
          for (const effect of effects) {
            if (effect.type !== 'playback.drop') continue;
            if (effect.why === 'superseded') this.logger.log(`Call ${session.callId}: dropping a reply (${reason ?? 'not requested'}) asked for before the call state changed`);
            else this.logger.warn(`Call ${session.callId}: dropping a reply (${reason ?? 'not requested'}) that arrived after the call began ending`);
          }
        },
        onToolCallStarted: (responseId, name) => this.toolCallStarted(session, responseId, name),
        onAudio: (itemId, chunk) => this.forwardAudio(socket, session, itemId, chunk),
        onSpokenText: (itemId, text) => this.monitorSpeech(session, itemId, text),
        onResponseDone: (response) => this.responseDone(socket, session, response),
        onUsage: ({ kind, usage }) => {
          if (kind === 'response') addResponseUsage(session.usage, usage);
          else addTranscriptionUsage(session.usage, usage);
        },
        onError: (error) => {
          this.logger.error(`Realtime error on call ${session.callId}: ${error.message}`);
          void this.enqueue(session, () => this.recordProviderError(session, 'error', error.message));
        },
        onClose: () => {
          // Without the model the caller would hear only silence. Once the
          // goodbye is under way the loss costs nothing; before that, the call
          // ends as a technical failure: the caller hears an apology, and the
          // towing team gets a callback with the caller's number.
          if (!session.closed && !isEnding(session.reply)) this.fail(session, 'OpenAI realtime session closed mid-call');
          else if (!session.closed) this.hangUp(session);
        },
      }),
    });
    session.conversation = session.journal ? journalledConversation(session.journal, conversation) : conversation;

    if (this.liveWordsProvider) {
      session.liveWords = new LiveWords(this.fromTranscriber(session, this.liveWordsProvider), {
        label: session.callId,
        onWords: () => this.liveWordsHeard(session),
      });
    }

    // The greeting was chosen and stored by the voice webhook. Played from a
    // recording, it is put in the conversation as the model's own words, so
    // the model carries on from it; otherwise the model speaks it.
    if (session.greeting && greeted) {
      this.greetingSaid(session, session.greeting);
    } else if (session.greeting) {
      session.awaitingGreeting = true;
      this.toReply(session, { type: 'ask', kind: 'greeting' });
    }
  }

  /**
   * Plays the recorded greeting as a synthetic item, like a filler: nothing
   * to truncate or check, and not written to the transcript again, since the
   * voice webhook recorded the greeting it chose. True if it was sent.
   */
  private playGreeting(session: RealtimeCallSession, greeting: Filler): boolean {
    const socket = session.socket;
    if (session.closed || !session.streamSid || socket.readyState !== socket.OPEN) return false;
    session.greetingResponseId = RECORDED_GREETING;
    // An item of its own, all of it sent at once.
    this.toPlayback(session, { type: 'recording.played', kind: 'greeting', text: greeting.text, bytes: greeting.audio.length }, greeting.audio);
    return true;
  }

  /**
   * Tells the model the greeting has been said, so it carries on from it
   * instead of greeting the caller again: as its own message where the
   * conversation can carry one, in a note otherwise.
   */
  private greetingSaid(session: RealtimeCallSession, greeting: string): void {
    const conversation = session.conversation;
    if (conversation?.addAssistantMessage) conversation.addAssistantMessage(greeting);
    else this.note(session, 'greeting', alreadySaidNote(greeting));
  }

  /**
   * Sends the model a request the reply machine has numbered (`tag`), with
   * its place on the trail. `oneOff`: the instructions for this reply alone,
   * for the trail; the receptionist's own instructions they are sent with are
   * not logged. `detail`: the caller's words it was asked for with.
   */
  private send(session: RealtimeCallSession, tag: string, request: ResponseRequest, oneOff?: string, detail?: ReplyDetail): void {
    this.logEvent(session, CallEventType.REPLY_REQUESTED, {
      reason: request.reason ?? 'unspecified',
      ...(request.toolChoice ? { toolChoice: request.toolChoice } : {}),
      ...(oneOff ? { instructions: oneOff } : {}),
      ...detail,
    });
    session.conversation?.requestResponse(this.tagged(session, tag, request));
  }

  /**
   * The request with its number, which comes back when its reply starts.
   * Every request passes through here: it is remembered as the latest, and
   * timed. The number is the reply machine's, which has already let go of a
   * retry no longer wanted and given the reply time to start ahead of a filler.
   */
  private tagged(session: RealtimeCallSession, tag: string, request: ResponseRequest): ResponseRequest {
    const numbered = { ...request, tag };
    session.lastRequested = numbered;
    session.timing?.replies.push({ reason: request.reason ?? 'unspecified', tag, requestedAt: Date.now() });
    return numbered;
  }

  /**
   * Records where the wait on the turn before went, once: as the next turn
   * begins, or as the call ends. A turn nothing was asked of the model for
   * (an "Um", an acknowledgement) has nothing to record.
   */
  private closeTiming(session: RealtimeCallSession): void {
    const timing = session.timing;
    session.timing = null;
    if (timing) this.recordTiming(session, timing);
  }

  private recordTiming(session: RealtimeCallSession, timing: TurnTiming): void {
    if (timing.replies.length === 0) return;
    const payload = turnTimingPayload(timing);
    if (timing.stateMs !== undefined) session.stateTimes.push(timing.stateMs);
    for (const reply of timing.replies) if (reply.audioAt !== undefined) session.modelTimes.push(reply.audioAt - reply.requestedAt);
    if (typeof payload.lastReplyMs === 'number' && timing.lastSoundAt !== null) session.lastReplyTimes.push(payload.lastReplyMs);
    this.logEvent(session, CallEventType.TURN_TIMING, payload);
  }

  /** Adds a note to the model's conversation, and to the call's trail. */
  private note(
    session: RealtimeCallSession,
    kind: 'state' | 'redirect' | 'guardrail_recovery' | 'self_talk_recovery' | 'greeting',
    text: string,
    options: { pinned?: boolean; action?: string } = {},
  ): void {
    if (options.pinned) session.conversation?.addNote(text, { pinned: true });
    else session.conversation?.addNote(text);
    this.logEvent(session, CallEventType.MODEL_NOTE, {
      kind,
      pinned: Boolean(options.pinned),
      ...(options.action ? { action: options.action } : {}),
      text,
    });
  }

  /* ------------------------------------------------------------------------ */
  /*  The reply machine, and what it asks for                                 */
  /* ------------------------------------------------------------------------ */

  /**
   * Sends the reply machine an event, and does what it asks, in the order it
   * asks. The new state is stored before anything is done about it: doing it
   * can come back here (a recording played restarts the clock that covers the
   * caller's silence; the idle check finds an overlap waiting, and that turn
   * is started), and that step must start from this one's state. `at`: when
   * it happened, where the call has already read the clock for it. Returns
   * what was asked, for a caller that reads it.
   */
  private toReply(session: RealtimeCallSession, event: Timeless<ReplyEvent>, at = Date.now()): ReplyEffect[] {
    const { state, effects } = replyStep(session.reply, { ...event, at } as ReplyEvent);
    session.reply = state;
    for (const effect of effects) this.afterReply(session, effect);
    return effects;
  }

  /** The same, with the turn's reply and the caller's words the machine may ask for a note and a request to be made of. */
  private toReplyAbout(session: RealtimeCallSession, reply: TurnReply | null, words: CallerJustSaid | undefined, event: Timeless<ReplyEvent>): void {
    const before = session.asking;
    session.asking = reply ? { reply, words } : null;
    try {
      this.toReply(session, event);
    } finally {
      session.asking = before;
    }
  }

  /**
   * Carries out one thing the reply machine asked for. Six of them come back
   * to it, each as a step of its own: the backend's state (`state.ready`), the
   * tools once run (`tools.done`), what goes back with their results
   * (`results.ready`), a recording once played (`filler.played`), the look at
   * the line (`idle.check`), and a reply that was only an ack (`ask`).
   */
  private afterReply(session: RealtimeCallSession, effect: ReplyEffect): void {
    switch (effect.type) {
      case 'timer.arm': {
        const { name } = effect;
        session.replyTimers.set(
          name,
          this.timer(session, name, effect.ms, () => {
            // Forgotten as it fires: a timer that has fired is never cleared.
            session.replyTimers.delete(name);
            this.replyTimerFired(session, name);
          }),
        );
        return;
      }

      case 'timer.clear': {
        // Asked for a timer that is not running once the call is over: nothing to do.
        const timer = session.replyTimers.get(effect.name);
        if (timer) clearTimeout(timer);
        session.replyTimers.delete(effect.name);
        return;
      }

      case 'quiet.clear':
        this.clearNoInputTimer(session);
        return;

      case 'quiet.time':
        this.armNoInputTimer(session.socket, session);
        return;

      case 'request':
        this.sendRequest(session, effect);
        return;

      case 'results.submit':
        session.resultsSubmit?.(effect.kind, effect.tag);
        return;

      case 'model.cancel':
        session.conversation?.cancelResponse({ keepQueued: true });
        return;

      case 'playback.drop':
        // What it has said so far is settled as never said; what still comes for it goes nowhere.
        this.toPlayback(session, { type: 'response.dropped', responseId: effect.responseId });
        return;

      case 'playback.done':
        // No more audio or words will come for what it said: whatever of it has played out is final.
        this.toPlayback(session, { type: 'response.done', responseId: effect.responseId });
        return;

      case 'reply.begun':
        if (session.responseReasons.get(effect.responseId) === 'read-back' || session.activePlan?.action === 'CONFIRM_DETAILS') session.readBacks.add(effect.responseId);
        else if (session.activePlan && COUNTED_ASK.test(session.activePlan.action)) {
          session.asks.set(effect.responseId, { action: session.activePlan.action, turn: session.callerTurn });
        }
        return;

      case 'state.read':
        this.readState(session, effect.turn);
        return;

      case 'words.hold':
        // Held until the caller's words are transcribed, so the note it is asked for with quotes them.
        session.held = session.asking?.reply ?? null;
        return;

      case 'words.waited':
        if (session.timing?.turn === effect.turn) session.timing.wordsMs = effect.waitedMs;
        return;

      case 'more.wait': {
        // The caller broke off mid-sentence. No filler covers the wait: the
        // pause is theirs, and a sound from the receptionist would land on
        // the rest of their sentence.
        const asking = session.asking;
        if (!asking?.words) return;
        const { reply, words } = asking;
        this.logger.log(`Call ${session.callId}: the caller broke off at "${words.text}"; giving them ${UNFINISHED_WAIT_MS}ms to go on`);
        this.logEvent(session, CallEventType.OVERLAP_DECIDED, { said: words.text, by: 'word lists', decision: 'wait', why: 'broke off mid-sentence: given a moment to go on', unfinished: true, waitMs: UNFINISHED_WAIT_MS });
        session.broken = { reply, words };
        return;
      }

      case 'no.reply': {
        if (effect.why === 'thinking') {
          const said = session.asking?.words?.text ?? '';
          this.logger.log(`Call ${session.callId}: the caller said "${said}", still thinking; no reply`);
          this.logEvent(session, CallEventType.OVERLAP_DECIDED, { said, by: 'word lists', decision: 'no reply', why: 'a sound of thinking: they have not finished', hesitation: true });
        } else {
          this.logger.log(`Call ${session.callId}: neither transcriber made out a word of the turn; no reply`);
          this.logEvent(session, CallEventType.OVERLAP_DECIDED, { said: '', by: 'transcribers', decision: 'no reply', why: 'neither transcriber made out a word: a noise, not speech', noise: true });
        }
        return;
      }

      case 'floor.wait.over':
        this.toFloor(session, { type: 'wait.over' });
        return;

      case 'idle.due':
        this.checkIdle(session.socket, session);
        return;

      case 'overlap.check':
        this.answerDeferred(session);
        return;

      case 'hangup':
        this.hangUp(session);
        return;

      case 'filler.play':
        this.playFiller(session, effect.stalled);
        return;

      case 'stalled':
        this.logger.warn(`Call ${session.callId}: the reply has not started ${effect.waitedMs}ms after it was asked for`);
        return;

      case 'provider.error': {
        const { stage, message } = effect;
        if (stage === 'response_failed') this.logger.error(`Call ${session.callId}: OpenAI failed a reply (${message})`);
        void this.enqueue(session, () => this.recordProviderError(session, stage, message));
        return;
      }

      case 'fail':
        // Nothing is coming. A receptionist that cannot speak hands the caller
        // to a person: the call ends as a failure, with an apology and a callback.
        this.fail(session, effect.why);
        return;

      case 'ending.begun':
        // Replaces the last action note, which may still say to ask something.
        this.note(session, 'state', ENDING_NOTE, { pinned: true, action: 'CLOSE' });
        session.pinned = null;
        return;

      case 'tools.run': {
        const response = session.done;
        if (!response) return;
        this.runTools(session.socket, session, response, effect.after).catch((error: unknown) => this.abandon(session, 'a tool call', error));
        return;
      }

      case 'results.due':
        session.resultsDue?.(effect.closing, effect.spokeMeanwhile);
        return;

      case 'unsaved.check':
        this.recordUnsavedFollowUp(session, effect.responseId);
        return;

      case 'ack.follow':
        this.followBareAck(session, effect.responseId);
        return;

      case 'guardrail.record': {
        const tripped = session.tripped;
        if (!tripped) return;
        this.logEvent(session, CallEventType.GUARDRAIL_TRIPPED, {
          pipeline: 'chatgpt',
          violations: tripped.violations,
          suppressed: tripped.suppressed,
          heard: tripped.heard,
          heardMs: tripped.heardMs,
          attempt: effect.attempt,
        });
        return;
      }

      case 'plan.adopt':
        // The reply under way runs on under the fresh plan's checks.
        if (session.judging?.plan) session.activePlan = session.judging.plan;
        return;
    }
  }

  /** One of the reply machine's timers has gone off. The two that hold a reply come with what the caller's words say now. */
  private replyTimerFired(session: RealtimeCallSession, name: ReplyTimer): void {
    if (name === 'wordsWait') {
      this.wordsWaitOver(session, true);
      return;
    }
    if (name === 'unfinished') {
      const line = waitingForMore(session.reply) ? session.broken : null;
      const busy = isCallerSpeaking(session.floor) || isHolding(session.floor);
      this.toReplyAbout(session, line?.reply ?? null, line?.words, { type: 'timer.fired', name, busy, ask: this.askFacts(session, line?.reply ?? null, line?.words) });
      return;
    }
    this.toReply(session, { type: 'timer.fired', name });
  }

  /** The words and the instructions of a request the reply machine has asked for, by its kind. */
  private sendRequest(session: RealtimeCallSession, effect: Extract<ReplyEffect, { type: 'request' }>): void {
    const { kind, tag } = effect;
    const reason = REQUEST_REASON[kind];
    /** A line said word for word, or to one-off instructions, with no tools. */
    const exact = (instructions: string) => this.send(session, tag, this.rightNow(session, { instructions, toolChoice: 'none', reason }), instructions);
    switch (kind) {
      case 'callerTurn':
      case 'judgedYes':
      case 'speakFirst':
        this.askTurn(session, effect);
        return;

      case 'redirect': {
        if (effect.turn) {
          this.askTurn(session, effect);
          return;
        }
        const stopped = session.redirecting;
        if (stopped) this.note(session, 'redirect', redirectNote(stopped.asked, stopped.plan, stopped.heard));
        this.send(session, tag, { reason });
        return;
      }

      case 'greeting':
        exact(greetingInstructions(session.greeting ?? ''));
        return;

      case 'retry':
        // Any other reply can be asked for again with nothing but "retry":
        // the pinned note says what to do. The greeting's words are in its
        // one-off instructions and nowhere else, and no note is pinned yet.
        if (effect.greeting) {
          session.awaitingGreeting = true;
          exact(greetingInstructions(session.greeting ?? ''));
          return;
        }
        this.send(session, tag, { reason });
        return;

      case 'retryGoodbye':
        this.send(session, tag, { reason });
        return;

      case 'saveAfter': {
        // The reply that asked the next question first is done, heard out or
        // cut short: the caller's answer is saved now, in a reply of its own.
        const first = session.spokeFirst;
        if (first && session.done) first.said = heardOf(session.playback, session.done.id);
        const instructions = saveAfterInstructions(first?.words.text ?? '');
        this.send(session, tag, this.rightNow(session, { reason, toolChoice: 'required', instructions }), instructions);
        return;
      }

      case 'callerWords': {
        const again = session.rewording;
        if (!again) return;
        const { pinned, text, kind: said, needsReply } = again;
        const options: ActionNoteOptions = { ...pinned.options, callerJustSaid: { text, kind: said } };
        this.note(session, 'state', buildActionNote(pinned.state, options), { pinned: true, action: pinned.state.nextAction });
        session.pinned = { ...pinned, options };
        this.logger.log(`Call ${session.callId}: the caller said "${text}" (${said}); asking for the reply again with their words`);
        const oneOff = replyInstructions(pinned.state, { text, kind: said });
        // Without tools for a line that only needs a reply; with them for one that may hold a detail after all.
        const asked: ResponseRequest = needsReply ? { reason, toolChoice: 'none' } : { reason };
        const detail = { said: text, kind: said, ...(effect.superseded ? { superseded: effect.superseded } : {}) };
        if (oneOff) this.send(session, tag, this.rightNow(session, { ...asked, instructions: oneOff }), oneOff, detail);
        else this.send(session, tag, asked, undefined, detail);
        return;
      }

      case 'afterAck':
        this.send(session, tag, { reason }, undefined, session.acking ?? undefined);
        return;

      case 'silenceCheck':
        exact(exactLineInstructions(SILENCE_CHECK_LINE));
        return;

      case 'silenceGoodbye':
        exact(SILENCE_GOODBYE_INSTRUCTIONS);
        return;

      case 'timeLimitGoodbye':
      case 'turnLimitGoodbye':
        exact(TURN_LIMIT_GOODBYE_INSTRUCTIONS);
        return;

      case 'unconfirmedGoodbye':
        // The backend gave up waiting for a yes to the read-back: the
        // details have gone to the towing team unconfirmed.
        exact(UNCONFIRMED_GOODBYE_INSTRUCTIONS);
        return;

      case 'confirmedGoodbye':
        exact(exactLineInstructions(confirmedGoodbyeLine(session.judging?.state)));
        return;

      case 'selfTalkRecovery':
      case 'selfTalkRecoveryGoodbye':
        // Nothing to retract: the model is told again, and carries on.
        this.note(session, 'self_talk_recovery', SELF_TALK_RECOVERY_INSTRUCTIONS);
        this.send(session, tag, { reason });
        return;

      case 'guardrailRecovery':
      case 'guardrailRecoveryGoodbye':
        this.note(session, 'guardrail_recovery', guardrailRecoveryInstructions(session.tripped?.detail ?? '', session.tripped?.heard ?? ''));
        this.send(session, tag, { reason });
        return;

      case 'guardrailFallback':
      case 'guardrailFallbackGoodbye':
        exact(exactLineInstructions(SAFE_FALLBACK_LINE));
        return;

      case 'toolResults':
      case 'readBack':
      case 'toolResultsGoodbye':
        // Only ever asked for with the tools' results (`results.submit`).
        return;
    }
  }

  /** One-off instructions for a single reply, on top of the receptionist's own. */
  private rightNow(session: RealtimeCallSession, request: ResponseRequest): ResponseRequest {
    return {
      ...request,
      instructions: request.instructions ? `${session.instructions}\n\nRIGHT NOW\n${request.instructions}` : undefined,
    };
  }

  /* ------------------------------------------------------------------------ */
  /*  Turns: the backend decides, then the model replies                      */
  /* ------------------------------------------------------------------------ */

  /** The caller's turn ended and its audio is in the conversation. */
  private callerTurn(session: RealtimeCallSession, itemId: string): void {
    session.turnKey = itemId;
    // The speech this turn holds began at the first onset since the last turn.
    session.liveSince = speechBeganAt(session.floor) ?? Date.now() - LIVE_WORDS_LOOKBACK_MS;
    this.takeLiveWords(session, itemId);
    // They went on with a sentence they had broken off: this turn finishes it.
    if (waitingForMore(session.reply) && session.broken) session.carried = { key: itemId, text: session.broken.words.text };
    this.takeBackUnputQuestion(session);
    session.callerTurn += 1;
    // Their line takes its place in the transcript now, on this turn; its
    // words come later. Whatever they had asked for a moment for, they have
    // spoken again.
    this.toTranscript(session, { type: 'caller.turn', key: itemId, turn: session.callerTurn });
    session.redirectedThisTurn = false;
    session.silences = 0;
    const endedAt = Date.now();
    // The reply's part: whatever has begun, or was asked for, before now is no
    // reply to this turn; the failures and stops of the turn before are not
    // this one's; and the silence a clock left over from the reply before was
    // covering is over.
    this.toReply(session, { type: 'caller.turn' }, endedAt);
    // The rest is the floor's. It measures the end of the turn against the
    // caller's last sound (`turn.measured`); speech that ended before the
    // receptionist was cut off was brief, so a hold still judging is ended by
    // carrying on; and the turn is handed on, put aside as an overlap of the
    // reply they spoke over (`overlap.due`) or to be answered (`turn.start`).
    // All of it is carried out in afterFloor.
    this.toFloor(session, { type: 'caller.turn', key: itemId }, endedAt);
  }

  /**
   * An ask is counted when its plan is delivered, once per caller turn, and
   * after three the question is given up. But a turn on which the caller
   * never heard the question is not an ask. On a real call (09ba2f2a) the
   * location was asked twice; the caller said "I have a truck", then "Um",
   * then began the address, and by then the location had been "asked three
   * times" and dropped, so they were asked what was wrong with the truck
   * instead. Called as the next turn begins, for the turn just ended.
   */
  private takeBackUnputQuestion(session: RealtimeCallSession): void {
    const turn = session.callerTurn;
    const plan = session.activePlan;
    if (turn < 1 || isEnding(session.reply) || !plan?.topic || !COUNTED_ASK.test(plan.action)) return;
    // Still being said: whether they hear the question is not known yet.
    if (replyBeingSaid(session.playback)) return;
    const heard = questionsHeardOn(session.transcript, turn);
    const wanted = [plan.topic, ASKED_AS_ONE[plan.topic]];
    // A question in words the lists do not know counts as put: left out, a
    // model that keeps asking that way would never run out of asks.
    if (heard && (heard.has('unplaced') || wanted.some((topic) => topic !== undefined && heard.has(topic)))) return;
    this.takeBack(session, plan.action, turn);
  }

  /** Takes back the ask counted for `action` on `turn`, once. */
  private takeBack(session: RealtimeCallSession, action: string, turn: number): void {
    if (!session.businessId || !session.callId) return;
    const key = `${action}@${turn}`;
    if (session.takenBack.has(key)) return;
    session.takenBack.add(key);
    const { businessId, callId } = session;
    void this.enqueue(session, () => session.services.callSession.applyIntakeOperation(businessId, callId, { kind: 'ask_unheard', action }, { callerTurn: turn }));
  }

  /**
   * A turn is to be answered: the reply machine reads the backend's state
   * (`state.read`) and then asks for the reply, unless tools are running,
   * a save is pending or the call is ending. `overlap` is what the caller
   * said over the receptionist. `unheard`: the turn ended over a reply they
   * had heard nothing of.
   */
  private startTurn(session: RealtimeCallSession, options: TurnOptions = {}, unheard = false): void {
    if (!session.businessId || !session.callId) return;
    const before = session.starting;
    session.starting = options;
    try {
      this.toReply(session, { type: 'turn.start', overlap: Boolean(options.overlap), ...(unheard ? { unheard } : {}) });
    } finally {
      session.starting = before;
    }
  }

  /**
   * Reads the backend's state and required action for a turn, and tells the
   * reply machine when it is back (`state.ready`), with what the caller's
   * words and that state say about the reply.
   */
  private readState(session: RealtimeCallSession, turn: TurnRef): void {
    if (!session.businessId || !session.callId) return;
    const { businessId, callId } = session;
    const reason = REQUEST_REASON[turn.reason] as TurnReply['reason'];
    const callerTurn = turn.turn;
    // What the turn was started with: by the gateway (an overlap's words), or by the machine (a yes the backend took, a redirect).
    const stopped = session.redirecting;
    const options: TurnOptions = session.starting ?? {
      reason,
      ...(turn.answered !== undefined ? { answered: turn.answered } : {}),
      ...(turn.reason === 'redirect' && stopped ? { redirect: { asked: stopped.asked, heard: stopped.heard } } : {}),
    };
    this.enqueue(session, () =>
      session.services.callSession.applyIntakeOperation(businessId, callId, { kind: 'state' }, { callerTurn }),
    )
      .then((result) => {
        // The backend's share of the wait, the queue ahead of it included.
        const timing = session.timing;
        if (reason === 'caller-turn' && timing && timing.turn === callerTurn && timing.stateMs === undefined) timing.stateMs = Date.now() - timing.endedAt;
        // Once the call is ending, only the goodbye is wanted.
        if (session.closed || isEnding(session.reply)) return;
        const ended = Boolean(result?.ended);
        if (!ended && result?.plan) session.activePlan = result.plan;
        const reply: TurnReply = { reason, options, callerTurn, state: result?.output.state as IntakeSnapshot | undefined, plan: result?.plan ?? null };
        // The caller's own words on their latest turn. Words said over the
        // receptionist are the overlap's to quote.
        const words = isOrdinary(session.reply, turn) ? this.turnWords(session) : undefined;
        const key = session.turnKey;
        this.toReplyAbout(session, reply, words, {
          type: 'state.ready',
          turn,
          ended,
          hasState: Boolean(reply.state),
          key,
          // Transcribed already, or failed: nothing to wait for.
          wordsIn: key !== null && (transcribed(session.transcript, key) || session.liveText.has(key)),
          // With no filler recorded there is nothing to cover the wait: on a real
          // call (fe228d39) the recordings had failed at start-up, and every reply
          // came about 400 ms later into plain silence.
          fillersEmpty: (this.fillers as { size?: number } | undefined)?.size === 0,
          ask: this.askFacts(session, reply, words),
        });
      })
      .catch((error: unknown) => this.abandon(session, 'the caller turn', error));
  }

  /**
   * What the caller's words and the backend's state say about a turn's
   * reply, for the reply machine: a sound of thinking, a sentence broken off,
   * an answer whose follow-up can be asked before the save; and whether the
   * response under way can still be dropped unheard.
   */
  private askFacts(session: RealtimeCallSession, reply: TurnReply | null, words: CallerJustSaid | undefined): AskFacts {
    const current = currentResponse(session.reply);
    const canDrop = current !== null && canDropUnheard(session.playback, current);
    if (!reply) return { hesitation: false, unfinished: false, speakFirst: false, canDrop };
    const { reason, options, state } = reply;
    const quoted = state ? words : undefined;
    const plain = reason === 'caller-turn' && !options.overlap && !options.answered;
    // A sound of thinking and nothing else: they have not finished. A reply
    // now would ask again on top of what they are about to say. On a real
    // call (09ba2f2a) "Um" and then "5532" were two turns. Advice and lines
    // said word for word are never held back for it.
    const waitingOnThem = state !== undefined && (PUTS_A_QUESTION.test(state.nextAction) || state.nextAction === 'AWAIT_CONFIRMATION');
    // They answered a question whose follow-up is known: it is asked now,
    // and their answer saved in a reply of its own straight after.
    const next = this.speakFirst && plain && state?.ifAnswered && quoted ? state.ifAnswered : null;
    return {
      hesitation: Boolean(plain && quoted && waitingOnThem && isHesitation(quoted.text)),
      unfinished: plain && quoted?.kind === 'unfinished',
      speakFirst: Boolean(next && quoted && state && answersQuestion(state.nextAction, quoted.text)),
      canDrop,
    };
  }

  /**
   * Pins the backend's state for a turn and sends the request the reply
   * machine has asked for. The caller's words on the turn, when known, are
   * quoted in the note. Still before the save: a "yes" or a detail in them
   * is saved first.
   */
  private askTurn(session: RealtimeCallSession, effect: Extract<ReplyEffect, { type: 'request' }>): void {
    const asking = session.asking;
    if (!asking) throw new Error(`a ${REQUEST_REASON[effect.kind]} reply was asked for with no turn to answer`);
    const { reply, words } = asking;
    const { reason, options, callerTurn, state, plan } = reply;
    const { overlap, answered } = options;
    const { tag, waitedMs } = effect;
    const quoted = state ? words : undefined;
    if (state) {
      const noteOptions: ActionNoteOptions = answered ? { answered, overlap } : quoted ? { beforeSave: true, callerJustSaid: quoted } : { beforeSave: true, overlap };
      this.note(session, 'state', buildActionNote(state, noteOptions), { pinned: true, action: state.nextAction });
      session.pinned = { state, options: noteOptions, turn: callerTurn };
    }
    if (options.redirect && plan) {
      this.note(session, 'redirect', redirectNote(options.redirect.asked, plan, options.redirect.heard));
    }
    // A line that needs a reply carries no detail: there is nothing to save,
    // and a tool call would only cost the caller a round trip.
    const toolChoice = quoted && NEEDS_REPLY.includes(quoted.kind) ? ({ toolChoice: 'none' } as const) : {};
    // Words from the live transcriber, used before the session's own transcript was here.
    const live = quoted !== undefined && session.turnKey !== null && !transcribed(session.transcript, session.turnKey) && session.liveText.has(session.turnKey);
    const endedAfterMs = endpointMs(session.floor);
    const detail = {
      ...(quoted ? { said: quoted.text, kind: quoted.kind } : {}),
      ...(live ? { live: true } : {}),
      ...(waitedMs !== undefined ? { waitedMs } : {}),
      ...(reason === 'caller-turn' && session.callerTurn === callerTurn && endedAfterMs !== null ? { endpointMs: endedAfterMs } : {}),
    };
    if (effect.kind === 'speakFirst' && quoted && state?.ifAnswered) {
      const instructions = speakFirstInstructions(quoted.text, state.ifAnswered.sample);
      this.send(session, tag, this.rightNow(session, { reason: 'speak-first', toolChoice: 'none', instructions }), instructions, detail);
      session.spokeFirst = { words: quoted, said: '' };
      return;
    }
    // What to do about the caller's words also goes with the reply itself
    // (see replyInstructions): the note alone was not followed.
    const oneOff = state && quoted && !answered ? replyInstructions(state, quoted) : null;
    // A line the word lists could not place, long enough to be someone
    // talking: answered like a person too, with tools still allowed.
    const remark = !oneOff && state && quoted && !answered ? remarkInstructions(state, quoted) : null;
    if (oneOff) this.send(session, tag, this.rightNow(session, { reason, toolChoice: 'none', instructions: oneOff }), oneOff, detail);
    else if (remark) this.send(session, tag, this.rightNow(session, { reason, instructions: remark }), remark, detail);
    else this.send(session, tag, { reason, ...toolChoice }, undefined, detail);
  }

  /**
   * The words of the turn whose reply is held for them are known, or the
   * wait for them is over (`fromTimer`): the reply machine is told, with what
   * they say. It asks for the held reply, unless the caller is talking again.
   */
  private wordsWaitOver(session: RealtimeCallSession, fromTimer: boolean): void {
    const held = heldForWords(session.reply);
    const reply = held ? session.held : null;
    const words = held ? this.wordsOf(session, held.key) : undefined;
    const facts = {
      busy: isCallerSpeaking(session.floor) || isHolding(session.floor),
      // Two transcribers heard the turn and neither made out a word: it was a
      // noise the turn detector took for speech. On a real call (a0b7d66e) one
      // wrote it down in Japanese, the other wrote nothing, and the reply to it
      // ("Can I get your first name?") began as the caller started to speak.
      noWords: Boolean(held && reply && !words && session.liveWords?.listening && transcribed(session.transcript, held.key) && reply.reason === 'caller-turn' && !reply.options.overlap),
      ask: this.askFacts(session, reply, words),
    };
    this.toReplyAbout(session, reply, words, fromTimer ? { type: 'timer.fired', name: 'wordsWait', ...facts } : { type: 'words.in', ...facts });
  }

  /**
   * The caller's words on their latest turn, and what kind of line they are,
   * once transcribed. Not the words of a line said over the receptionist,
   * which the overlap path quotes and answers itself.
   */
  private turnWords(session: RealtimeCallSession): CallerJustSaid | undefined {
    const key = session.turnKey;
    if (!key || isOverlap(session.floor, key)) return undefined;
    return this.wordsOf(session, key);
  }

  /**
   * What the caller said on the turn whose audio item is `key`: the
   * session's own transcript once it is here and, until then, the live
   * transcriber's. With the start of the sentence in front, when this turn
   * finishes one they had broken off.
   */
  private wordsOf(session: RealtimeCallSession, key: string): CallerJustSaid | undefined {
    const own = (callerWords(session.transcript, key) ?? session.liveText.get(key))?.trim();
    if (!own) return undefined;
    const text = session.carried?.key === key ? `${session.carried.text} ${own}` : own;
    return { text, kind: classifyCallerWords(text) };
  }

  /**
   * Takes what the live transcriber has made out of the caller's latest
   * turn as that turn's words, if it has anything and the session's own
   * transcript is not here yet. Checked like any caller line: text in
   * another script is taken out, and the receptionist's own words heard
   * back are no line at all. True if the turn now has words.
   */
  private takeLiveWords(session: RealtimeCallSession, key: string): boolean {
    const live = session.liveWords;
    if (!live || session.liveText.has(key) || transcribed(session.transcript, key)) return false;
    const heard = live.words(session.liveSince);
    const text = heard ? inLatinScript(heard) : null;
    if (!text || this.isEcho(session, text)) return false;
    session.liveText.set(key, text);
    // Used: what is said from here on belongs to the next turn.
    live.clear();
    return true;
  }

  /**
   * The live transcriber made out more of what the caller said. Its words
   * are usually here when the turn ends (callerTurn); when they come a
   * moment after, a reply held for the turn's words goes as soon as they do.
   * Not while the caller is talking again: those words are their next turn's.
   */
  private liveWordsHeard(session: RealtimeCallSession): void {
    const held = heldForWords(session.reply);
    if (!held || session.closed || isEnding(session.reply) || isCallerSpeaking(session.floor) || isHolding(session.floor)) return;
    if (this.takeLiveWords(session, held.key)) this.wordsWaitOver(session, false);
  }

  /**
   * The caller's words for the current turn have been transcribed. The first
   * reply waits for the words (`state.ready`), so on most turns it quotes
   * them already and there is nothing to do here. This is for words that come
   * after the wait, or with the wait turned off.
   *
   * When the words need a reply (a question, a complaint, a check of the
   * line, small talk, a sentence cut off) and the caller has heard nothing of
   * the reply yet, the state note is pinned again quoting them, and the reply
   * is asked for again without tools: such a line carries no detail to save.
   * What the words and the pinned note say is read here (`replace`); what the
   * reply's own state says, and the asking, is the reply machine's. Any doubt
   * leaves the reply as it was, and the next turn's note still carries what
   * went unanswered.
   *
   * `deferred`: the line was said over the receptionist, read before the
   * overlap path ran, which can start the turn's reply at once.
   */
  private wordsKnown(session: RealtimeCallSession, heard: string, deferred: boolean): void {
    // The turn's words, with the start of the sentence in front when this turn finishes one they had broken off.
    const said = this.turnWords(session) ?? { text: heard.trim(), kind: classifyCallerWords(heard) };
    const { text, kind } = said;
    // Held because the live transcriber's words broke off mid-sentence. If
    // the session's transcript has the sentence whole, there is nothing to
    // wait for; if it breaks off too, the wait goes on.
    const broken = waitingForMore(session.reply) ? session.broken : null;
    const pinned = session.pinned;
    const before = pinned?.options.callerJustSaid;
    // A line said word for word (read-back, goodbye, fallback, silence check)
    // is never replaced. Instructions about the caller's own words, sent with
    // the reply to their turn, are not such a line: they came from the live
    // transcriber's reading, which the session's transcript may correct.
    // Nor is the rule against a second ack, sent with the reply to a save's results.
    const exactLine = session.lastRequested?.instructions && !['caller-turn', 'tool-results'].includes(session.lastRequested.reason ?? '');
    const needsReply = NEEDS_REPLY.includes(kind);
    const replace =
      // The state for this turn is back, and its note does not say the backend took these words as the answer.
      pinned !== null &&
      pinned.turn === session.callerTurn &&
      !pinned.options.answered &&
      // The reply was not asked for with these very words.
      before?.text !== text &&
      !(session.lastRequested?.instructions && (exactLine || !before)) &&
      // Asked for with the live transcriber's words, and they read the line the same way: nothing to put right.
      !(before && before.kind === kind) &&
      // The reply under way may save, and this reading would take that away.
      // On a real call (a0b7d66e) the live words were "It's Michael." and the
      // session's transcript "Is Michael": the reply was replaced by one that
      // answers a question and saves nothing, and the name was asked for three
      // more times. A transcript that disagrees may give a reply its tools
      // back; it never takes them away.
      !(before && !NEEDS_REPLY.includes(before.kind)) &&
      // A line that needs no reply of its own changes nothing, unless the reply
      // under way was asked for as if it did: that one was told to save nothing.
      (needsReply || Boolean(before && NEEDS_REPLY.includes(before.kind)));
    const current = currentResponse(session.reply);
    session.rewording = pinned ? { pinned, text, kind, needsReply } : null;
    try {
      this.toReplyAbout(session, broken?.reply ?? null, said, {
        type: 'words.known',
        busy: isHolding(session.floor) || isCallerSpeaking(session.floor),
        deferred,
        unfinished: kind === 'unfinished',
        replace,
        canDrop: current !== null && canDropUnheard(session.playback, current),
        playing: isPlaying(session.playback),
        ask: this.askFacts(session, broken?.reply ?? null, said),
      });
    } finally {
      session.rewording = null;
    }
  }

  /** The tenant's maximum call length has passed: whatever is saved goes to the towing team, and the call ends. */
  private callTooLong(session: RealtimeCallSession, seconds: number): void {
    session.limitTimer = null;
    if (session.closed || isEnding(session.reply) || !session.businessId || !session.callId) return;
    const { businessId, callId } = session;
    this.logger.warn(`Call ${callId}: reached the limit of ${seconds}s; ending it.`);
    this.enqueue(session, () =>
      session.services.callSession.applyIntakeOperation(businessId, callId, { kind: 'end', reason: 'Call reached the maximum length before intake finished.' }),
    )
      .then((result) => {
        if (session.closed || isEnding(session.reply)) return;
        // The limit holds whatever the backend says. When ending the call
        // failed there, nothing more used to be done: the timer had fired,
        // and on a simulated call with a 20-second limit the call ran its
        // full minute. The goodbye is said all the same and the line closes
        // after it, or 20 s on if it never plays; what was saved goes to the
        // towing team when the stream's close finalises the call.
        if (!result) this.logger.error(`Call ${callId}: the backend could not end the call at its limit; saying goodbye and closing the line all the same.`);
        this.toReply(session, { type: 'goodbye', kind: 'timeLimitGoodbye' });
      })
      .catch((error: unknown) => this.abandon(session, 'ending a call at its limit', error));
  }


  /**
   * `stalled`: the reply is long overdue, so a filler is played whether or
   * not a caller turn is waiting on it. `kind`: the line to play, where the
   * caller's words do not decide it. Returns what was said, or null if
   * nothing was played. The reply machine is told of a line played
   * (`filler.played`): a clock that is covering the caller's silence counts
   * it from there.
   */
  private playFiller(session: RealtimeCallSession, stalled = false, kind?: FillerKind): string | null {
    const socket = session.socket;
    if (session.closed || isEnding(session.reply) || isPlaying(session.playback) || isHolding(session.floor)) return null;
    // Nor on top of the caller. With nothing playing as they began there is
    // no hold to say so, and a filler that came due used to play over them.
    if (isCallerTalking(session.floor)) return null;
    if (!stalled && turnEndedAt(session.reply) === null) return null;
    if (!session.streamSid || socket.readyState !== socket.OPEN) return null;
    const filler = session.fillers?.next(stalled ? 'stall' : (kind ?? this.fillerKind(session)));
    if (!filler) return null;
    if (session.timing && kind === undefined) session.timing.fillers += 1;

    // An item of its own, all of it sent at once. It replies to no turn, and
    // is never judged as a reply. The recorded ack for a silent save is part
    // of the reply the caller hears, not a cover for a late one.
    const saveAck = kind === 'detail' && !stalled;
    this.toPlayback(session, { type: 'recording.played', kind: 'filler', text: filler.text, bytes: filler.audio.length, ...(saveAck ? { saveAck } : {}) }, filler.audio);
    this.toReply(session, { type: 'filler.played', kind: stalled ? 'stall' : saveAck ? 'ack' : 'turn' });
    return filler.text;
  }

  /**
   * The model saved what the caller said and said nothing: the words the
   * caller is waiting for are a second reply away. A recorded "Got it." is
   * played now, in the gap that reply takes to start, and the note with the
   * results says it was said, so the reply does not open with another.
   *
   * The model was first told to say the ack itself, in the reply that saves.
   * On live runs (18 Nov) it did one or the other: told to say "a short
   * ack" it said nothing, and given the words ("Sorry about that.") it said
   * them, asked its question and saved nothing, so an address was lost. A
   * reply of this model either speaks or saves; the gateway does the other.
   *
   * Only while the caller has heard nothing on this turn and is not talking,
   * and never ahead of a goodbye. Returns what was said, or null.
   */
  private ackSilentSave(session: RealtimeCallSession): string | null {
    if (turnEndedAt(session.reply) === null || isCallerSpeaking(session.floor) || overlapsWaiting(session.floor)) return null;
    const said = this.playFiller(session, false, 'detail');
    if (said === null) return null;
    if (session.timing) session.timing.ackAt = Date.now();
    // The wait is covered: the reply machine, told of the ack, lets the turn's filler go.
    return said;
  }

  /**
   * The model has begun a tool call. For a save with nothing said before it,
   * the recorded ack is played now: the earliest moment it is known that
   * this reply will say nothing. On a live run the call was not finished
   * until some 600 ms later, and the caller waited that out in silence.
   */
  private toolCallStarted(session: RealtimeCallSession, responseId: string, name: string | null): void {
    if (name !== TOOL.UPDATE || session.closed || isEnding(session.reply) || isStale(session.reply, responseId)) return;
    if (session.savedAck?.responseId === responseId) return;
    // The model spoke first in this reply: the caller has their ack.
    if (hasAudio(session.playback, responseId)) return;
    const text = this.ackSilentSave(session);
    if (text !== null) session.savedAck = { responseId, text };
  }

  /**
   * A filler that fits what the caller just said, when their words are
   * known: on the real call of 12 October "Can you help me?" was met with
   * "Mm-hm.", as if it had not been heard.
   */
  private fillerKind(session: RealtimeCallSession): FillerKind {
    const kind = this.turnWords(session)?.kind;
    if (kind === 'question' || kind === 'small_talk') return 'question';
    if (kind === 'detail') return 'detail';
    return 'turn';
  }

  /**
   * Something brief was said while the receptionist was talking. Whether it
   * can be answered yet is the floor's to say (`overlap.check`): once the
   * caller has heard the rest and the words are known. Transcription can lag
   * by seconds, and the caller is waiting: after a moment it is answered
   * without the words rather than leave a long silence (`waited`: that moment
   * has passed). The floor is told what it needs to know of the rest of the
   * call, and asks for the wait's timer or hands the turns on (`overlap.heard`).
   */
  private answerDeferred(session: RealtimeCallSession, waited = false): void {
    this.toFloor(session, {
      type: 'overlap.check',
      waited,
      playing: isPlaying(session.playback),
      responding: isResponding(session.reply),
      toolsRunning: areToolsRunning(session.reply),
      wordsKnown: overlapKeys(session.floor).every((key) => transcribed(session.transcript, key)),
    });
  }

  /**
   * The caller has heard the rest of what they spoke over: an acknowledgement
   * ("okay", "uh-huh") gets no reply, since replying would repeat the
   * question; anything else — or anything after a question — is answered.
   * `keys`: the turns they spoke, in order. `known`: each was transcribed.
   */
  private overlapHeard(session: RealtimeCallSession, keys: readonly string[], known: boolean): void {
    const socket = session.socket;
    const said = keys
      .map((id) => callerWords(session.transcript, id))
      .filter((text): text is string => Boolean(text))
      .join(' ')
      .trim();
    if (known && said && session.services.judge) {
      this.judgeOverlap(socket, session, said).catch((error: unknown) => this.abandon(session, 'judging words said over the receptionist', error));
      return;
    }
    this.settleOverlap(socket, session, said, known);
  }

  /**
   * The judge reads the words against what the receptionist was saying. A
   * clear answer is answered, a clear acknowledgement is left alone, and
   * anything in between goes to the word lists. If the caller speaks again
   * while the judge is thinking, that turn is the one that gets answered.
   */
  private async judgeOverlap(socket: MediaSocket, session: RealtimeCallSession, said: string): Promise<void> {
    const turnBefore = session.callerTurn;
    const started = Date.now();
    let answers: number | null = null;
    try {
      answers = (await session.services.judge!.judgeOverlap(said, lastReplyText(session.playback)))?.overlap?.answers ?? null;
    } catch {
      answers = null;
    }
    if (session.closed || session.callerTurn !== turnBefore) return;

    const decision =
      answers === null
        ? 'no judgment: word lists decide'
        : answers >= OVERLAP_ANSWER_FLOOR
          ? 'answer'
          : answers <= OVERLAP_ACKNOWLEDGEMENT_CEILING
            ? 'no reply'
            : 'unsure: word lists decide';
    this.logEvent(session, CallEventType.OVERLAP_DECIDED, { said, by: 'judge', answers, ms: Date.now() - started, decision });
    if (answers !== null && answers >= OVERLAP_ANSWER_FLOOR) {
      this.startTurn(session, { overlap: said });
    } else if (answers !== null && answers <= OVERLAP_ACKNOWLEDGEMENT_CEILING) {
      this.noReplyNeeded(socket, session, said);
    } else {
      this.settleOverlap(socket, session, said, true);
    }
  }

  /** The word lists: "hello?" and "uh-huh" were settled by hearing the reply; anything else is answered. */
  private settleOverlap(socket: MediaSocket, session: RealtimeCallSession, said: string, known: boolean): void {
    const askedQuestion = /\?\s*$/.test(lastReplyText(session.playback).trim());
    // "Hello?" while the reply was on its way: hearing the reply answered it.
    const settledByReply = isPresenceCheck(said) || (isBackchannel(said) && !askedQuestion);
    const noReply = known && (!said || settledByReply);
    this.logEvent(session, CallEventType.OVERLAP_DECIDED, {
      said,
      by: 'word lists',
      decision: noReply ? 'no reply' : 'answer',
      why: !known
        ? 'words not transcribed in time'
        : !said
          ? 'no words'
          : isPresenceCheck(said)
            ? 'a check of the line, answered by hearing the reply'
            : settledByReply
              ? 'an acknowledgement'
              : askedQuestion && isBackchannel(said)
                ? 'an acknowledgement after a question, which may be the answer'
                : 'not an acknowledgement',
    });

    if (noReply) {
      this.noReplyNeeded(socket, session, said);
      return;
    }
    this.startTurn(session, { overlap: said || undefined });
  }

  private noReplyNeeded(_socket: MediaSocket, session: RealtimeCallSession, said: string): void {
    this.logger.log(`Call ${session.callId}: caller said "${said || '(nothing clear)'}" over the receptionist; no reply needed`);
    this.toReply(session, { type: 'overlap.none' });
  }

  /**
   * The receptionist's own words arriving as caller speech: the phone fed its
   * speaker back into its microphone, or the transcriber invented a line. Not
   * something the caller said, so not recorded and not answered.
   */
  private isEcho(session: RealtimeCallSession, text: string): boolean {
    const heard = comparable(text);
    if (heard.split(' ').length < ECHO_MIN_WORDS) return false;
    const own = [session.greeting ?? '', ...spokenLines(session.playback)]
      .map(comparable)
      .filter(Boolean);
    return own.some((line) => line === heard || line.includes(heard));
  }

  /* ------------------------------------------------------------------------ */
  /*  Assistant audio and playback                                            */
  /* ------------------------------------------------------------------------ */

  /**
   * Sends the playback machine an event, and does what it asks, in the order
   * it asks. The new state is stored before anything is done about it: doing
   * it can come back here (a player that reports its marks from inside a
   * `clear`, a reply stopped by a check of its own words), and that step must
   * start from this one's state. `arriving`: the audio the event brings, for
   * the machine to say whether it is kept. Returns what was asked, for a
   * caller that reads it: what a stop settled, how much a resume sent.
   */
  private toPlayback(session: RealtimeCallSession, event: Timeless<PlaybackEvent>, arriving?: Buffer): PlaybackEffect[] {
    const { state, effects } = playbackStep(session.playback, { ...event, at: Date.now() } as PlaybackEvent);
    session.playback = state;
    for (const effect of effects) this.afterPlayback(session, effect, arriving);
    return effects;
  }

  /** Carries out one thing the playback machine asked for. */
  private afterPlayback(session: RealtimeCallSession, effect: PlaybackEffect, arriving: Buffer | undefined): void {
    const socket = session.socket;
    switch (effect.type) {
      case 'reply.expected':
        // Its place in the transcript, taken as it begins. A message of the
        // model's is said in reply to the caller turn before it, so it can be
        // judged against that turn's line; a recording replies to no turn.
        this.toTranscript(session, { type: 'reply.expected', key: effect.key, ...(effect.synthetic ? {} : { callerTurn: session.callerTurn }) });
        return;

      case 'audio.keep': {
        // Kept until the item settles, so a pause can be resumed.
        if (!arriving) return;
        const pieces = session.audio.get(effect.key);
        if (pieces) pieces.push({ from: effect.from, data: arriving });
        else session.audio.set(effect.key, [{ from: effect.from, data: arriving }]);
        return;
      }

      case 'timing.firstAudio': {
        // The first audio of a reply asked for on this turn: the model's share of the wait.
        const timed = session.timing?.replies.find((reply) => reply.responseId === effect.responseId);
        if (timed && timed.audioAt === undefined) timed.audioAt = effect.at;
        return;
      }

      case 'timing.replyReached':
        // The reply the caller's turn was waiting for is going out: the wait is over.
        session.latencies.push(effect.afterTurnMs);
        if (effect.afterLastSoundMs !== undefined) {
          session.heardAfter.push(effect.afterLastSoundMs);
          this.toFloor(session, { type: 'wait.over' });
        }
        // The reply is here: the wait is over, and no filler is needed for this turn.
        this.toReply(session, { type: 'reply.reached' });
        return;

      case 'audio.send': {
        // The caller is hearing a reply they were waiting for: nothing is left
        // to cover. Not a recording, and not the reply before still arriving.
        // If another reply has been asked for meanwhile and has not started,
        // the clock is that one's from here, and counts its stalls.
        if (coversSilence(session.reply)) {
          const responseId = itemOf(session.playback, effect.key)?.responseId;
          if (responseId && mayAnswer(session.reply, responseId)) this.toReply(session, { type: 'reply.heard', responseId });
        }
        // The reply they spoke over the silence of is reaching them after all.
        if (spokeOverSilence(session.floor) && itemOf(session.playback, effect.key)?.synthetic === false) this.toFloor(session, { type: 'reply.sent' });
        const frame = this.audioOf(session, effect.key, effect.from, effect.to);
        session.journal?.output('twilio', 'media', { item: effect.key, bytes: frame.length });
        socket.send(JSON.stringify({ event: 'media', streamSid: session.streamSid, media: { payload: frame.toString('base64') } }));
        return;
      }

      case 'mark.send':
        // Twilio echoes each mark when playback reaches it: that is what "heard" means.
        session.journal?.output('twilio', 'mark', { name: effect.name });
        socket.send(JSON.stringify({ event: 'mark', streamSid: session.streamSid, mark: { name: effect.name } }));
        return;

      case 'audio.clear':
        this.clearPlayback(socket, session);
        return;

      case 'rewind.due':
        // The clear is done, and whatever was reported from inside it has been
        // counted. Twilio echoes the marks of cleared audio; from here on they
        // must not count as heard.
        this.toPlayback(session, { type: 'rewind' });
        return;

      case 'model.truncate':
        // The model's memory of its own message, cut to what the caller heard of it.
        session.conversation?.truncate(effect.key, effect.audioEndMs);
        return;

      case 'audio.forget':
        session.audio.delete(effect.key);
        return;

      case 'reply.settled':
        this.settled(session, effect);
        return;

      case 'words.check':
        if (this.checkGuardrails(session, effect.key, effect.text)) return;
        this.checkRequiredAction(session, effect.key, effect.text);
        return;

      case 'idle.check':
        this.checkIdle(socket, session);
        return;

      case 'resume.done':
        // For the floor, which asked for the resume: read from what `toPlayback` returns (afterFloor).
        return;
    }
  }

  /** Bytes `from`..`to` of the audio kept for an item. */
  private audioOf(session: RealtimeCallSession, key: string, from: number, to: number): Buffer {
    const pieces = session.audio.get(key);
    let last = pieces?.[pieces.length - 1];
    if (pieces && last && pieces.length > 1 && from < last.from) {
      // Sent again after a pause, from somewhere in an earlier chunk: the chunks are joined, once.
      last = { from: pieces[0]!.from, data: Buffer.concat(pieces.map((piece) => piece.data)) };
      session.audio.set(key, [last]);
    }
    if (!last) return Buffer.alloc(0);
    return last.data.subarray(from - last.from, to - last.from);
  }

  /**
   * How much of an item has come from the model and how much of it the caller
   * has heard, as the ledger has it now. Read after a stop: marks for audio
   * the stop discarded no longer count.
   */
  private heardSoFar(session: RealtimeCallSession, key: string): { bytesPlayed: number; bytesReceived: number } {
    return itemOf(session.playback, key) ?? { bytesPlayed: 0, bytesReceived: 0 };
  }

  /**
   * Audio of one of the model's messages has come. Whether it is kept, and
   * whether it goes to the caller now, is the ledger's to say: none of a
   * reply that was stopped or dropped, and none while playback is paused for
   * the caller's speech (that is sent when the hold ends).
   */
  private forwardAudio(socket: MediaSocket, session: RealtimeCallSession, itemId: string, audio: Buffer): void {
    // A message that begins while the caller is talking, with no hold
    // judging them: the floor is told before the audio goes anywhere, and
    // makes one now, as if they had started to talk over it at its first
    // instant (`reply.begins`). Whether they are talking and whether a hold
    // is judging them is the floor's to say; it is asked here first, so that
    // on most chunks nothing more is looked at.
    if (isCallerTalking(session.floor) && !isHeld(session.floor)) {
      const current = currentResponse(session.reply);
      const stale = current !== null && isStale(session.reply, current);
      if (!stale && !session.closed && (itemOf(session.playback, itemId)?.bytesReceived ?? 0) === 0) this.toFloor(session, { type: 'reply.begins' });
    }
    this.toPlayback(
      session,
      {
        type: 'audio.received',
        key: itemId,
        responseId: currentResponse(session.reply),
        bytes: audio.length,
        open: !session.closed && Boolean(session.streamSid) && socket.readyState === socket.OPEN,
        turnEndedAt: turnEndedAt(session.reply),
        lastSoundAt: lastSoundAt(session.floor),
        replies: turnReplies(session.reply),
      },
      audio,
    );
  }

  /** Has Twilio drop the audio it holds and has not played. */
  private clearPlayback(socket: MediaSocket, session: RealtimeCallSession): void {
    if (!session.streamSid || socket.readyState !== socket.OPEN) return;
    session.journal?.output('twilio', 'clear', {});
    socket.send(JSON.stringify({ event: 'clear', streamSid: session.streamSid }));
  }

  /** Closes the call's stream: Twilio then asks the voice webhook what comes next, and the socket's close ends the call here. */
  private hangUp(session: RealtimeCallSession): void {
    session.journal?.output('twilio', 'close', {});
    session.socket.close();
  }

  /** Twilio's playback has reached a mark, or discarded the audio before it. */
  private handleMark(session: RealtimeCallSession, name: string | undefined): void {
    if (name) this.toPlayback(session, { type: 'mark.echoed', name });
  }

  private responseDone(_socket: MediaSocket, session: RealtimeCallSession, response: RealtimeResponseSummary): void {
    // A greeting the model had to speak is recorded now, after it, for the next call.
    if (response.id === session.greetingResponseId && session.greeting && session.services.greetings) {
      // For the next call, not this one: a recording that cannot be made costs this call nothing.
      Promise.resolve(session.services.greetings.record(session.greeting)).catch((error: unknown) =>
        this.logger.warn(`Call ${session.callId}: the greeting could not be recorded: ${describe(error)}`),
      );
    }
    // What follows it is the reply machine's: the save after a reply that
    // asked the next question first, its tools, a retry if it failed, the
    // fresh plan if one was waiting on it, and a look at the line.
    const before = session.done;
    session.done = response;
    try {
      this.toReply(session, {
        type: 'response.done',
        responseId: response.id,
        status: response.status,
        toolCalls: response.toolCalls.length,
        kind: kindOfReason(session.responseReasons.get(response.id)),
        // The greeting's words are in its one-off instructions and nowhere else: it is asked for again as it was.
        greeting: response.id === session.greetingResponseId && Boolean(session.greeting),
        detail: response.failure ?? 'no reason given',
      });
    } finally {
      session.done = before;
    }
  }

  /* ------------------------------------------------------------------------ */
  /*  Tools                                                                   */
  /* ------------------------------------------------------------------------ */

  private async runTools(_socket: MediaSocket, session: RealtimeCallSession, response: RealtimeResponseSummary, after: { responseId: string | null } | null): Promise<void> {
    const execute = session.execute;
    if (!execute) {
      // The reply machine has the tools as running: they are not.
      this.toReply(session, { type: 'tools.failed' });
      return;
    }
    // The save that follows a reply which asked the next question first:
    // what that reply said is what the caller is answering, and from here
    // the running tools are what a turn ending meanwhile waits on.
    const savedAfter = after ? { responseId: after.responseId, said: session.spokeFirst?.said ?? '' } : null;
    /** The reply whose words the caller heard with this save: the save's own, or the one before it. */
    const spokenId = savedAfter?.responseId ?? response.id;
    // A reply held for the caller's words is not asked for: these results go
    // back with the fresh state and a note quoting the words, and that reply
    // answers the turn, as for a turn that ends while tools run. The reply
    // machine saw to that as it asked for the tools to be run.

    let finished = false;
    try {
      const results: Array<{ callId: string; output: unknown }> = [];
      let ended = false;
      let latestState: IntakeSnapshot | undefined;
      const toolsStartedAt = Date.now();
      const timed = session.timing?.replies.find((reply) => reply.responseId === response.id);

      for (const call of response.toolCalls) {
        const result = await this.enqueue(session, () => execute(call.name, call.arguments));
        // A call the intake understood is in the trail already, with its result.
        if (!result || (result.plan === null && 'error' in result.output)) {
          this.logEvent(session, CallEventType.TOOL_CALL, {
            kind: call.name,
            args: call.arguments,
            understood: false,
            output: result?.output ?? { error: 'could not be saved' },
          });
        }
        if (!result) {
          results.push({ callId: call.callId, output: { error: 'That could not be saved. Carry on with the caller.' } });
          continue;
        }
        results.push({ callId: call.callId, output: result.output });
        ended ||= result.ended;
        if (result.plan) session.activePlan = result.plan;
        latestState = (result.output.state as IntakeSnapshot | undefined) ?? latestState;
        if (call.name === TOOL.BUSINESS && typeof result.output.fact === 'string' && result.output.fact.startsWith('Pricing')) {
          session.pricingAllowed = true;
        }
      }

      if (timed) timed.toolsMs = Date.now() - toolsStartedAt;
      // The call is ending: by one of these tools, or it began to while they
      // ran or before. Only `ended` was looked at. On a simulated call the
      // turn limit ended the call while the reply under way was a save whose
      // arguments could not be read; its result was an error, not "the call
      // has ended", so an ordinary reply to the results was asked for. That
      // reply was dropped when it started, after the goodbye, and stayed
      // counted as owed: the line was held open until the 20-second limit.
      // Once the call is ending, only the goodbye is asked for, whatever the
      // results are; a save the backend failed on goes the same way.
      // The reply machine begins the ending if a tool ended the call, and says
      // (`results.due`) whether the call is ending and whether the caller
      // spoke while the tools ran; not at all on a call that is over.
      session.resultsDue = (closing, callerSpokeMeanwhile) => {
        // Anything the model said in the same breath as the tool call, so the
        // reply to the results carries on from it instead of saying it again.
        const spoken = savedAfter ? savedAfter.said : saidBy(session.playback, response.id);
        // Saved in silence: a recorded ack covers the reply still to come. It
        // was played as the tool call began, if OpenAI named the tool then.
        const saved = response.toolCalls.some((call) => call.name === TOOL.UPDATE);
        const acked =
          session.savedAck?.responseId === response.id || (!spoken && saved && !ended && this.ackSilentSave(session) !== null);
        // What the model itself said with the save. The recorded ack is not
        // quoted to it: it says again whatever it is shown in quotes.
        const alreadySaid = spoken;
        // The read-back is spoken word for word from the backend's summary:
        // it is what the caller is confirming, so the model may not rephrase it.
        const readBackLine =
          latestState && !closing && latestState.nextAction === 'CONFIRM_DETAILS' && latestState.readBack
            ? exactLineInstructions(renderReadBack(latestState.readBack))
            : undefined;
        const readBack = readBackLine ? this.rightNow(session, { instructions: readBackLine, toolChoice: 'none', reason: 'read-back' }) : undefined;
        // The caller said yes and the model completed the request: the
        // goodbye is said word for word, as when the backend takes the yes.
        const goodbyeLine =
          ended && response.toolCalls.some((call) => call.name === TOOL.COMPLETE) ? exactLineInstructions(confirmedGoodbyeLine(latestState)) : undefined;
        // The model asked a question in the same breath as the save, and the
        // caller heard it: they are answering it. Another question now is two
        // in a row, as on a real call ("what exactly happened?" then "where is
        // the vehicle?"). Their answer starts the next turn, under the fresh
        // plan. Safety advice and the read-back are never left for later, and
        // a caller who spoke while the tools ran is answered.
        const question = !closing && !readBack && !callerSpokeMeanwhile ? questionWithSave(alreadySaid, latestState, session.activePlan) : null;
        // A stray question the caller has heard to the end is theirs to
        // answer: stopping it now stops nothing, and another after it is two in a row.
        const heardOut =
          question?.verdict === 'stray' &&
          latestState !== undefined &&
          PUTS_A_QUESTION.test(latestState.nextAction) &&
          playedInFull(session.playback, spokenId);
        const caller = question?.verdict === 'fits' || heardOut;
        if (caller) {
          this.logger.log(`Call ${session.callId}: the caller is answering "${alreadySaid}"; no second question`);
          // Asked under the plan before the save; it is the fresh plan's question that was put.
          if (latestState && COUNTED_ASK.test(latestState.nextAction)) session.asks.set(spokenId, { action: latestState.nextAction, turn: session.callerTurn });
        }
        // The save changed what comes next (a value refused, a danger found),
        // and the question asked with it has to give way: what is left of it
        // is stopped, and the reply to the results follows the fresh plan.
        const stray =
          question?.verdict === 'stray' && !heardOut && session.activePlan
            ? this.stopStrayQuestion(session, spokenId, question.asked, session.activePlan)
            : false;
        // The caller's words, transcribed by now on any ordinary turn. This is
        // how a line that gives a detail and also asks something ("I'm at exit
        // 42, how long will it take?") has its question answered after the save.
        const words = this.turnWords(session);
        const noteOptions: ActionNoteOptions = {
          // A stray question is covered by its own note: it was stopped, not left for the caller to answer.
          ...(alreadySaid && !stray ? { alreadySaid } : {}),
          ...(acked ? { acked: true } : {}),
          ...(words ? { callerJustSaid: words } : {}),
        };
        const note = latestState && !closing ? buildActionNote(latestState, noteOptions) : undefined;
        if (note && latestState) session.pinned = { state: latestState, options: noteOptions, turn: session.callerTurn };
        // The reply to a tool that ended the call, or whose results came back
        // once it was ending, is the goodbye, unless it has been asked for already.
        // The reply to a tool that ended the call, or whose results came back
        // once it was ending, is the goodbye, unless it has been asked for
        // already; a caller who is answering a question asked with the save is
        // asked nothing more. Which, and its number, is the reply machine's to say.
        session.resultsSubmit = (kind, tag) => {
          const asked: ResponseRequest | null =
            kind === 'toolResultsGoodbye'
              ? goodbyeLine
                ? this.rightNow(session, { instructions: goodbyeLine, toolChoice: 'none', reason: 'tool-results-goodbye' })
                : { reason: 'tool-results-goodbye' }
              : kind === 'readBack' && readBack
                ? readBack
                : kind === 'toolResults'
                  ? // After the recorded ack, the rule against a second one goes
                    // with the reply itself: in the note alone it was not followed
                    // (3 save turns in 11 opened with another ack on a live run).
                    acked
                    ? this.rightNow(session, { reason: 'tool-results', instructions: NO_SECOND_ACK_INSTRUCTIONS })
                    : { reason: 'tool-results' }
                  : null;
          const request = asked && tag !== null ? this.tagged(session, tag, asked) : null;
          // The note carries the state, and is replaced each turn; a copy in
          // every tool result would stay in the conversation for the whole call.
          const lean = note ? results.map((result, i) => (response.toolCalls[i]?.name === TOOL.STATE ? result : withoutState(result))) : results;
          session.conversation?.submitToolResults(lean, note, request);
          if (note) {
            this.logEvent(session, CallEventType.MODEL_NOTE, {
              kind: 'state',
              pinned: true,
              action: latestState?.nextAction,
              text: note,
              toolOutputs: lean.map((result) => result.output),
            });
          }
          if (request) {
            const oneOff = closing ? goodbyeLine : readBackLine;
            const noSecondAck = !oneOff && request.instructions ? NO_SECOND_ACK_INSTRUCTIONS : undefined;
            this.logEvent(session, CallEventType.REPLY_REQUESTED, {
              reason: request.reason ?? 'tool-results',
              ...(oneOff ? { toolChoice: 'none', instructions: oneOff } : {}),
              ...(noSecondAck ? { instructions: noSecondAck } : {}),
            });
          }
        };
        try {
          this.toReply(session, { type: 'results.ready', caller: Boolean(caller), readBack: readBack !== undefined, note: Boolean(note) });
        } finally {
          session.resultsSubmit = null;
        }
      };
      this.toReply(session, { type: 'tools.done', ended });
      finished = true;
    } finally {
      session.resultsDue = null;
      // Running them threw: the reply machine is told they are not running any more.
      if (!finished) this.toReply(session, { type: 'tools.failed' });
    }
  }

  /**
   * The first reply to a turn was an ack and nothing else: no save, no
   * question. The caller, who has just answered a question, would then hear
   * nothing more until the silence check seven seconds later. The reply is asked for again, once per caller turn, with
   * the ack quoted as already said. Tools stay allowed: the detail can still
   * be saved. Only for a line that may carry an answer, and only when a
   * question is what comes next: after "hold on" or a sentence cut off, an
   * ack and a wait is the right reply. True if a reply was asked for.
   */
  private followBareAck(session: RealtimeCallSession, responseId: string): boolean {
    if (session.closed || isEnding(session.reply) || session.ackFollowedTurn === session.callerTurn) return false;
    if (session.responseReasons.get(responseId) !== 'caller-turn') return false;
    const pinned = session.pinned;
    if (!pinned || pinned.turn !== session.callerTurn) return false;
    // Their words are known to be missing: nobody but the model heard the answer.
    const key = session.turnKey;
    const wordless = Boolean(key) && !isOverlap(session.floor, key!) && callerWords(session.transcript, key!) === null && !session.liveText.get(key!)?.trim();
    // Still on their way: the plan is judged once they are here, or known to be missing.
    const awaited = Boolean(key) && !isOverlap(session.floor, key!) && callerWords(session.transcript, key!) === undefined && !session.liveText.get(key!)?.trim();
    // Nor is a detail the judge's to take: said to the read-back or to the number
    // question, it puts something right ("No, wait, it's a Honda Accord, not a
    // Civic."), and only the model can save that. A yes is still the judge's.
    const corrects = !wordless && !awaited && this.turnWords(session)?.kind === 'detail';
    if (!(wordless || awaited || corrects ? NOBODY_ELSE_SAVES : ONLY_THE_MODEL_SAVES).test(pinned.state.nextAction)) return false;
    // The caller is talking again, has asked for a moment, or something else is about to answer the turn.
    if (isHolding(session.floor) || isCallerSpeaking(session.floor) || isPatient(session.transcript) || heldForWords(session.reply) || isReplanning(session.reply) || overlapsWaiting(session.floor)) return false;
    const said = saidBy(session.playback, responseId);
    if (!said || said.includes('?') || said.split(/\s+/).length > BARE_ACK_MAX_WORDS) return false;
    const words = this.turnWords(session);
    if (!wordless && !words) {
      // If they turn out to be missing, this is looked at again (wordsArrived).
      if (awaited) session.ackUnfollowed = { turn: session.callerTurn, responseId };
      return false;
    }
    if (words && !MAY_BE_AN_ANSWER.includes(words.kind)) return false;

    session.ackFollowedTurn = session.callerTurn;
    this.logger.warn(`Call ${session.callId}: the reply was only "${said}", with nothing saved or asked; asking for the rest`);
    const options: ActionNoteOptions = { ...pinned.options, alreadySaid: said };
    this.note(session, 'state', buildActionNote(pinned.state, options), { pinned: true, action: pinned.state.nextAction });
    session.pinned = { ...pinned, options };
    session.acking = words ? { said: words.text, kind: words.kind } : null;
    try {
      this.toReply(session, { type: 'ask', kind: 'afterAck' });
    } finally {
      session.acking = null;
    }
    return true;
  }

  /**
   * The next question was asked in a reply that saved nothing. The live check
   * lets that question through, since it is the one to ask with the save, so
   * a reply that asks it and skips the save is not stopped. It is recorded,
   * so a call or an eval run shows how often the answer went unsaved.
   */
  private recordUnsavedFollowUp(session: RealtimeCallSession, responseId: string): void {
    const plan = session.activePlan;
    const next = plan?.ifAnswered;
    if (!plan || !next || isEnding(session.reply)) return;
    const said = saidBy(session.playback, responseId);
    const question = questionsIn(said).find((q) => q.topics.includes(next.topic) && !(plan.topic && q.topics.includes(plan.topic)));
    if (!question) return;
    this.logger.warn(`Call ${session.callId}: asked the question after ${plan.action} without saving an answer to it: "${question.text}"`);
    this.logEvent(session, CallEventType.ACTION_DEVIATION, { asked: next.topic, question: question.text, required: plan.action, redirected: false, unsaved: true });
  }

  /**
   * Stops what is left of a question asked in the same reply as a save, when
   * the save changed what comes next, and tells the model so. Once per caller
   * turn, like any other redirect. True if the question was stopped.
   */
  private stopStrayQuestion(session: RealtimeCallSession, responseId: string, asked: Topic, plan: NextActionPlan): boolean {
    if (session.redirectedThisTurn) return false;
    session.redirectedThisTurn = true;
    for (const key of stillSpeaking(session.playback, responseId)) {
      // Looked at again each time: the stop before this one may have let it play out.
      const item = itemOf(session.playback, key);
      if (item && !item.stopped && !item.settled) this.stopSpeaking(session, 'redirected', key);
    }
    // Read once stopped: marks for audio discarded by the stop no longer count.
    const heard = heardOf(session.playback, responseId);
    const question = wordsOf(session.playback, responseId);
    this.logger.warn(`Call ${session.callId}: asked about ${asked} with a save that made ${plan.action} the next step: "${question}"`);
    this.logEvent(session, CallEventType.ACTION_DEVIATION, { asked, question, required: plan.action, redirected: true, heard, afterSave: true });
    this.note(session, 'redirect', redirectNote(asked, plan, heard));
    return true;
  }

  /**
   * The model is lost: it never connected, went away, or has stopped
   * replying. Recorded before the stream closes, so that the webhook Twilio
   * calls next can tell this ending from any other and apologise; then the
   * call is finalised as a technical failure, which always leaves the towing
   * team a callback with the caller's number.
   */
  private fail(session: RealtimeCallSession, why: string): void {
    if (session.closed || session.failure) return;
    session.failure = why;
    this.logger.error(`Call ${session.callId}: ${why}; ending the call.`);
    this.enqueue(session, () => this.recordProviderError(session, 'fatal', why))
      .finally(() => {
        if (session.socket.readyState === session.socket.OPEN) this.hangUp(session);
        else this.teardown(session).catch(() => undefined);
      })
      .catch((error: unknown) => this.logger.error(`Call ${session.callId}: could not close the stream of a failed call: ${describe(error)}`));
  }

  /* ------------------------------------------------------------------------ */
  /*  Barge-in and live checks                                                */
  /* ------------------------------------------------------------------------ */

  /**
   * Sends the floor machine an event, and does what it asks, in the order it
   * asks. The new state is stored before anything is done about it: doing it
   * can come back here (a resume sends audio, and audio going out ends a
   * wait; the idle check finds an overlap waiting), and that step must start
   * from this one's state. `at`: when it happened, where the call has already
   * read the clock for it.
   */
  private toFloor(session: RealtimeCallSession, event: Timeless<FloorEvent>, at = Date.now()): void {
    this.stepFloor(session, { ...event, at } as FloorEvent);
  }

  /** One step of the floor machine, for an event that is already whole: a frame of the caller's audio is, 50 times a second. */
  private stepFloor(session: RealtimeCallSession, event: FloorEvent): void {
    const { state, effects } = floorStep(session.floor, event);
    session.floor = state;
    for (let i = 0; i < effects.length; i += 1) this.afterFloor(session, effects[i]!);
  }

  /**
   * Carries out one thing the floor machine asked for. Four of them come back
   * to it with an answer, each as a step of its own: how much a resume sent
   * (`resume.done`), what a stop stopped (`stop.done`), that everything ahead
   * of dropping a hold is done (`settle`), and what the rest of the call looks
   * like when an overlap may be answered (`overlap.check`).
   */
  private afterFloor(session: RealtimeCallSession, effect: FloorEffect): void {
    switch (effect.type) {
      case 'quiet.clear':
        // The caller is making a sound: the quiet on the line is not theirs to be timed.
        this.clearNoInputTimer(session);
        return;

      case 'timer.arm': {
        const { name } = effect;
        session.floorTimers.set(
          name,
          this.timer(session, name, effect.ms, () => {
            // Forgotten as it fires: a timer that has fired is never cleared.
            session.floorTimers.delete(name);
            this.toFloor(session, { type: 'timer.fired', name });
          }),
        );
        return;
      }

      case 'timer.clear': {
        const timer = session.floorTimers.get(effect.name);
        if (timer) clearTimeout(timer);
        session.floorTimers.delete(effect.name);
        return;
      }

      case 'playback.pause':
        this.pausePlayback(session);
        return;

      case 'playback.resume': {
        // Brief: what was held back, or sent and thrown away, goes out, each
        // item from where the caller stopped hearing it. A sound too short to
        // pause for stopped nothing, so nothing is sent again.
        const resumed = this.toPlayback(session, { type: 'resume', turnEndedAt: turnEndedAt(session.reply), lastSoundAt: effect.lastSoundAt, replies: turnReplies(session.reply) });
        const resumedMs = resumed.find((done): done is Extract<PlaybackEffect, { type: 'resume.done' }> => done.type === 'resume.done')?.resumedMs ?? 0;
        // Only now can the resume be recorded: how much went out says whether what they spoke over has reached them.
        this.toFloor(session, { type: 'resume.done', resumedMs });
        return;
      }

      case 'playback.stop': {
        // The caller has the floor. What was stopped goes back to the floor
        // with what the call knows of each reply: whether it read the details
        // back, and the ask it was counted as.
        const stopped = this.stopSpeaking(session, effect.reason).map((item): StoppedReply => {
          const ask = item.responseId ? session.asks.get(item.responseId) : undefined;
          return {
            text: item.text,
            bytesPlayed: item.bytesPlayed,
            bytesReceived: item.bytesReceived,
            readBack: Boolean(item.responseId && session.readBacks.has(item.responseId)),
            ...(ask ? { ask } : {}),
          };
        });
        this.toFloor(session, { type: 'stop.done', stopped });
        return;
      }

      case 'trail': {
        const { payload } = effect;
        if (effect.event === CallEventType.HOLD_RESUMED) {
          if (payload.pausedMs !== undefined) {
            this.logger.log(`Call ${session.callId}: paused ${String(payload.pausedMs)}ms for brief caller speech, resumed ${String(payload.resumedMs)}ms of reply`);
          } else {
            this.logger.log(`Call ${session.callId}: played through ${String(payload.voicedMs)}ms of brief caller speech`);
          }
        } else if (effect.event === CallEventType.TALKED_OVER) {
          this.logger.warn(`Call ${session.callId}: talked over ${String(payload.spokenMs)}ms of caller speech after judging it brief`);
        }
        this.logEvent(session, effect.event, payload);
        return;
      }

      case 'operation': {
        // A read-back the caller spoke over has not been heard: the backend is told how much of it was.
        if (!session.businessId || !session.callId) return;
        const { businessId, callId } = session;
        const { op } = effect;
        void this.enqueue(session, () => session.services.callSession.applyIntakeOperation(businessId, callId, op));
        return;
      }

      case 'ask.unheard':
        // A question stopped before the caller heard it was not asked.
        this.takeBack(session, effect.action, effect.turn);
        return;

      case 'idle.check':
        this.checkIdle(session.socket, session);
        return;

      case 'turn.measured': {
        // The turn before is recorded once this one's state has been asked for:
        // written first, its event would sit in the operations queue ahead of
        // the state read, and the record of the wait would add to the wait.
        const finished = session.timing;
        // The turn's end was set as the turn was counted (callerTurn), just before the floor was told of it.
        session.timing = { turn: session.callerTurn, endedAt: turnEndedAt(session.reply) ?? Date.now(), lastSoundAt: effect.lastSoundAt, replies: [], fillers: 0 };
        if (finished) queueMicrotask(() => this.protect(session, "recording a turn's timing", () => this.recordTiming(session, finished)));
        return;
      }

      case 'settle.due':
        // The resume and its idle check are done, with the hold still in their way: it is dropped now.
        this.toFloor(session, { type: 'settle' });
        return;

      case 'overlap.due':
        // A turn spoken over a reply that carried on (or its words have been
        // waited for long enough). A reply still held for the last turn's
        // words stays held, and is still asked for: this line may need no
        // reply at all, and is judged after it. The filler armed for the turn
        // before is not for this one: they are hearing the reply they spoke
        // over. It used to be cancelled by that reply's audio being taken for
        // the reply to this turn.
        if (!effect.waited) this.toReply(session, { type: 'overlap.turn' });
        this.answerDeferred(session, effect.waited);
        return;

      case 'overlap.heard':
        this.overlapHeard(session, effect.keys, effect.known);
        return;

      case 'turn.start':
        // An ordinary turn. `unheard`: they spoke over nothing. None of the
        // reply had reached them, and none of it was there to send when they
        // stopped. Put aside as an overlap, such a turn waited for that reply
        // and whatever followed it to be over, with no state read, no filler
        // and no ack: on a simulated call the caller gave their address while
        // their first line was still being saved, and heard nothing for five
        // seconds after it, then the next question twice. The reply they
        // never heard is given up once this turn's own reply is asked for
        // (askTurn), and not before: a turn that turns out to be a noise
        // gets no reply, and then the one on its way is still the one to say.
        this.startTurn(session, {}, Boolean(effect.unheard));
        return;
    }
  }

  /** Stops playback where the caller has heard it to. What they have not heard is kept, to be sent again or dropped. */
  private pausePlayback(session: RealtimeCallSession): void {
    // Twilio drops what it holds, and then the marks of that audio are
    // forgotten: Twilio echoes them, and they must not count as heard.
    this.toPlayback(session, { type: 'pause' });
  }

  /**
   * Stops everything not yet heard: the response being generated, Twilio's
   * buffer, and the model's memory of the unheard part.
   *
   * `only`: that one item is given up and nothing else (a live check on a
   * reply's words). Twilio cannot be cleared of one item alone: what it held
   * of the other lines, the rest of a filler or of the reply before, goes
   * with it. The playback machine sends that again behind the clear, so the
   * caller hears those lines out and they are not counted as heard on the
   * strength of marks Twilio echoes for audio it threw away.
   */
  private stopSpeaking(session: RealtimeCallSession, reason: StopReason, only?: string): ReplySettledEffect[] {
    if (isResponding(session.reply)) session.conversation?.cancelResponse();
    const effects = this.toPlayback(session, { type: 'stop', reason, ...(only !== undefined ? { only } : {}) });
    return effects.filter((effect): effect is ReplySettledEffect => effect.type === 'reply.settled');
  }

  /** The model's words, checked as they are produced. */
  private monitorSpeech(session: RealtimeCallSession, itemId: string, text: string): void {
    // Taken unless the message has been stopped or dropped, and then checked
    // against the guardrails and the required action (`words.check`).
    this.toPlayback(session, { type: 'words.received', key: itemId, responseId: currentResponse(session.reply), text });
  }

  /** Prices, arrival times, dispatch, availability. True if the reply was stopped. */
  private checkGuardrails(session: RealtimeCallSession, key: string, text: string): boolean {
    const verdict = checkReply(text, { allowPricing: session.pricingAllowed });
    if (verdict.ok) return false;
    // Length is not a safety matter for a free conversation.
    const violations = verdict.violations.filter((v) => v.code !== 'too_long');
    if (violations.length === 0) return false;

    this.stopSpeaking(session, 'guardrail', key);
    // Read once stopped: marks for audio discarded by the stop no longer count.
    const item = this.heardSoFar(session, key);
    const heard = heardPortion(text, item.bytesPlayed, item.bytesReceived);

    this.logger.warn(`Call ${session.callId}: stopped a reply that ${violations.map((v) => v.detail).join(', ')}: "${text}"`);
    // The reply machine counts the stop and says what comes of it. First
    // time, the model recovers in its own words. After that, a fixed line,
    // every time: the stops are counted over the whole call. Past a few stops
    // on one caller turn nothing more is asked of the model: the call ends as
    // a technical failure, so the caller is apologised to and the towing team
    // gets a callback. A goodbye that broke a rule is still the goodbye when
    // it is said again.
    const before = session.tripped;
    session.tripped = { violations: violations.map((v) => v.code), detail: violations[0]!.detail, suppressed: text, heard, heardMs: bytesToMs(item.bytesPlayed) };
    try {
      this.toReply(session, { type: 'guardrail.stopped', selfTalk: violations[0]!.code === 'self_talk' });
    } finally {
      session.tripped = before;
    }
    return true;
  }

  /**
   * A question about something the priority engine said must wait — the
   * callback number while the location is still "I-95" — is stopped and the
   * model redirected. Once per caller turn: a second deviation is logged only,
   * so a stubborn model costs a clumsy turn, never a loop.
   */
  private checkRequiredAction(session: RealtimeCallSession, key: string, text: string): void {
    const plan = session.activePlan;
    if (!plan || isEnding(session.reply)) return;

    const check = checkReplyAgainstAction(text, plan);
    if (!check.deviation) return;

    const deviation = check.deviation;
    const redirect = !session.redirectedThisTurn;
    // Stopped first, so what the caller heard is read once nothing more can play.
    if (redirect) {
      session.redirectedThisTurn = true;
      this.stopSpeaking(session, 'redirected', key);
    }
    const item = this.heardSoFar(session, key);
    const heard = redirect ? heardPortion(text, item.bytesPlayed, item.bytesReceived) : null;
    this.logger.warn(`Call ${session.callId}: asked about ${deviation.asked} while ${plan.action} was required: "${deviation.question}"`);
    this.logEvent(session, CallEventType.ACTION_DEVIATION, {
      asked: deviation.asked,
      question: deviation.question,
      required: plan.action,
      redirected: redirect,
      ...(redirect ? { heard, heardMs: bytesToMs(item.bytesPlayed) } : {}),
    });
    if (!redirect) return;

    // The backend took the caller's answer itself while this reply was under
    // way: the fresh plan is issued first, then the redirect.
    // Which of the two, the reply machine knows.
    const before = session.redirecting;
    session.redirecting = { asked: deviation.asked, heard: heard ?? '', plan };
    try {
      this.toReply(session, { type: 'redirect' });
    } finally {
      session.redirecting = before;
    }
  }

  /* ------------------------------------------------------------------------ */
  /*  Silence and ending                                                      */
  /* ------------------------------------------------------------------------ */

  /** Nothing is being said or prepared? Then the reply machine waits for the caller, or hangs up. */
  private checkIdle(_socket: MediaSocket, session: RealtimeCallSession): void {
    // Asked at every mark Twilio echoes. While anything is playing the machine would do nothing: it is not asked.
    if (session.closed || isPlaying(session.playback)) return;
    this.toReply(session, { type: 'idle.check', playing: false, held: isHeld(session.floor), overlaps: overlapsWaiting(session.floor) });
  }

  private armNoInputTimer(socket: MediaSocket, session: RealtimeCallSession): void {
    this.clearNoInputTimer(session);
    if (session.closed) return;
    // A caller who asked for a moment is doing what they were asked: give
    // them one. Two checks seven seconds apart ended such calls before.
    const wait = isPatient(session.transcript) ? PATIENT_NO_INPUT_MS : NO_INPUT_MS;
    session.noInputTimer = this.timer(session, 'noInput', wait, () => this.handleSilence(socket, session));
  }

  private clearNoInputTimer(session: RealtimeCallSession): void {
    if (session.noInputTimer) {
      clearTimeout(session.noInputTimer);
      session.noInputTimer = null;
    }
  }

  private async handleSilence(_socket: MediaSocket, session: RealtimeCallSession): Promise<void> {
    if (session.closed || isResponding(session.reply) || isOwed(session.reply) || isEnding(session.reply) || !session.businessId || !session.callId) return;
    const { businessId, callId } = session;
    const turnBefore = session.callerTurn;

    const result = await this.enqueue(session, () =>
      session.services.callSession.applyIntakeOperation(businessId, callId, { kind: 'silence' }),
    );
    if (session.closed) return;
    // The caller spoke up while the silence was being counted: a check-in now
    // would land on top of their words, or just after the reply to them.
    if (session.callerTurn !== turnBefore || isHolding(session.floor) || isResponding(session.reply) || isOwed(session.reply) || isPlaying(session.playback)) return;

    // A silence the backend could not count is a silence all the same. This
    // used to return on the failure, with the timer fired and nothing to arm
    // it again: on a simulated call the line stayed open with nothing said
    // for half a minute, until the caller gave up. The caller is checked on
    // as they would have been, and the tenant's limit on silences in a row
    // is kept by the count made here, so the call still ends if they stay
    // silent. The backend's own count decides whenever it answers.
    session.silences += 1;
    const ended = result ? result.ended : session.silences >= session.maxSilences;
    if (!result) this.logger.error(`Call ${callId}: silence ${session.silences} in a row could not be counted by the backend; ${ended ? 'ending the call' : 'checking on the caller'} all the same.`);

    // One too many: the call ends and the goodbye is asked for. Otherwise the caller is checked on.
    this.toReply(session, { type: 'silence', ended });
  }

  /* ------------------------------------------------------------------------ */
  /*  Transcript                                                              */
  /* ------------------------------------------------------------------------ */

  /**
   * Sends the transcript machine an event, and does what it asks, in the
   * order it asks. The new state is stored before anything is done about it:
   * doing it can come back here (a reply stopped or dropped on hearing the
   * caller's words settles its line there and then), and that step must start
   * from this one's state.
   */
  private toTranscript(session: RealtimeCallSession, event: Timeless<TranscriptEvent>): void {
    const { state, effects } = transcriptStep(session.transcript, { ...event, at: Date.now() } as TranscriptEvent);
    session.transcript = state;
    for (const effect of effects) this.afterTranscript(session, effect);
  }

  /** Carries out one thing the transcript machine asked for. */
  private afterTranscript(session: RealtimeCallSession, effect: TranscriptEffect): void {
    switch (effect.type) {
      case 'timer.arm': {
        // A transcription that never arrives must not hold up every later line.
        const { name } = effect;
        session.lineTimers.set(
          name,
          this.timer(session, 'line', effect.ms, () => {
            // Forgotten as it fires: a timer that has fired is never cleared.
            session.lineTimers.delete(name);
            this.toTranscript(session, { type: 'timer.fired', name });
          }),
        );
        return;
      }

      case 'timer.clear': {
        const timer = session.lineTimers.get(effect.name);
        if (timer) clearTimeout(timer);
        session.lineTimers.delete(effect.name);
        return;
      }

      case 'trail': {
        const { payload } = effect;
        if (effect.event === CallEventType.TRANSCRIPT_DROPPED && payload.reason === 'script') {
          this.logger.warn(`Call ${session.callId}: the transcriber wrote "${String(payload.text)}" in another script; kept "${String(payload.kept)}"`);
        } else if (effect.event === CallEventType.TRANSCRIPT_DROPPED && payload.reason === 'echo') {
          this.logger.warn(`Call ${session.callId}: ignoring the receptionist's own words heard back as caller speech: "${String(payload.text)}"`);
        }
        this.logEvent(session, effect.event, payload);
        return;
      }

      case 'caller.words':
        this.wordsArrived(session, effect.key, effect.text, effect.turn);
        return;

      case 'quiet.retime':
        // Their words arrive after their turn, sometimes after the reply has
        // played and the quiet is already being timed: then it is timed again.
        if (session.noInputTimer) this.armNoInputTimer(session.socket, session);
        return;

      case 'flush.due':
        // The rest of the call has been told the caller's words: what is ready is written now.
        this.toTranscript(session, { type: 'flush' });
        return;

      case 'write.replyLine': {
        if (!session.businessId || !session.callId) return;
        const { businessId, callId } = session;
        const { text } = effect;
        void this.enqueue(session, () => session.services.callSession.appendAiTranscriptLine(businessId, callId, text));
        return;
      }

      case 'judge.reply':
        if (!session.businessId || !session.callId) return;
        // It only records whether the caller was answered: a failure costs the call nothing.
        this.judgeReply(session, effect.said, effect.turn).catch((error: unknown) =>
          this.logger.error(`Call ${session.callId}: judging a reply failed: ${describe(error)}`),
        );
        return;

      case 'judge.callerLine': {
        if (!session.businessId || !session.callId) return;
        // The line's own turn, so the backend knows whether it is the caller's latest word.
        const turn = effect.turn !== undefined ? { callerTurn: effect.turn } : {};
        // Judged beside the call: every operation for a call runs in order,
        // and the next reply must not queue behind a judgment of the last line.
        // What it finds can move the call on (`judged`): a failure there is the call's.
        this.judgeLine(session, this.wordsToJudge(session, effect.key, effect.text), turn).catch((error: unknown) => this.abandon(session, 'judging a caller line', error));
        return;
      }

      case 'write.callerLine': {
        if (!session.businessId || !session.callId) return;
        const { businessId, callId } = session;
        const { key, text } = effect;
        const turn = effect.turn !== undefined ? { callerTurn: effect.turn } : {};
        void this.enqueue(session, async () => {
          const result = await session.services.callSession.applyIntakeOperation(businessId, callId, { kind: 'caller_speech', text }, { ...turn, judge: false });
          this.toTranscript(session, { type: 'callerLine.saved', key, ended: result.ended });
        });
        return;
      }

      case 'call.end':
        // The call has run past its turn limit: close it politely, and
        // hang up in any case once the goodbye has had its chance.
        this.toReply(session, { type: 'goodbye', kind: 'turnLimitGoodbye' });
        return;
    }
  }

  /**
   * A caller line's words are known, or known to be missing (null): what the
   * rest of the call does about it. `turn`: the caller turn the line was
   * spoken on, when it was counted as one.
   */
  private wordsArrived(session: RealtimeCallSession, key: string, text: string | null, turn: number | undefined): void {
    // The reply held for these words goes now, quoting them (without them, if they failed).
    if (heldForWords(session.reply)?.key === key) this.wordsWaitOver(session, false);
    // Read first: the overlap path can start the turn's reply at once.
    const deferred = isOverlap(session.floor, key);
    if (deferred) this.answerDeferred(session);
    if (text && turn !== undefined && turn === session.callerTurn) this.wordsKnown(session, text, deferred);
    // No words came of the turn, and the reply to it was an ack that waited for them: nothing else will follow it.
    const unfollowed = session.ackUnfollowed;
    if (!text && unfollowed && turn === unfollowed.turn && turn === session.callerTurn && !isResponding(session.reply) && !isOwed(session.reply)) this.followBareAck(session, unfollowed.responseId);
  }

  /** The session's transcriber has answered for a caller line: its words, or null when it could make none out. */
  private callerTranscript(session: RealtimeCallSession, itemId: string, text: string | null): void {
    // The receptionist's own words heard back are no line of the caller's.
    // Asked of the words that are kept, once anything in another script is out.
    const kept = keptWords(text);
    this.toTranscript(session, { type: 'caller.transcribed', key: itemId, text, echo: kept ? this.isEcho(session, kept) : false });
  }

  /**
   * An assistant line is final: played in full, or stopped. The playback
   * ledger says so, once for each item, and what it knows of the item goes
   * to the transcript with what the call knows: whether it is the greeting,
   * and what the reply was asked for.
   */
  private settled(session: RealtimeCallSession, item: ReplySettledEffect): void {
    // The voice webhook already recorded the greeting it chose, so it is not
    // written again, even when the caller spoke over it: its words, which stop
    // being transcribed when it is cut off, are the greeting or the start of
    // it. A greeting the model reworded is still written.
    const isGreeting = item.responseId !== null && item.responseId === session.greetingResponseId;
    const asStored = Boolean(session.greeting) && comparable(session.greeting ?? '').startsWith(comparable(item.text));
    // The line gets its text, and everything the receptionist said, played
    // or not, goes on the trail with what asked for it.
    this.toTranscript(session, {
      type: 'reply.settled',
      key: item.key,
      text: item.text,
      stopped: item.stopped,
      bytesPlayed: item.bytesPlayed,
      bytesReceived: item.bytesReceived,
      heardMs: item.heardMs,
      audioMs: item.audioMs,
      synthetic: item.synthetic,
      ...(item.saveAck ? { saveAck: true } : {}),
      ...(isGreeting ? { greeting: asStored ? ('as-stored' as const) : ('reworded' as const) } : {}),
      requestedFor: (item.responseId && session.responseReasons.get(item.responseId)) ?? null,
      ...(item.wait ? { wait: item.wait } : {}),
    });
  }

  /**
   * Has the judge say whether what was said on a turn answered the caller,
   * where they had asked or complained. The backend reminds the model only of
   * what is known to have gone unanswered.
   */
  private async judgeReply(session: RealtimeCallSession, said: string, callerTurn: number): Promise<void> {
    if (!session.businessId || !session.callId) return;
    const { businessId, callId } = session;
    let judgment: Awaited<ReturnType<CallSessionService['judgeReply']>> = null;
    try {
      judgment = await session.services.callSession.judgeReply(businessId, callId, said, callerTurn);
    } catch {
      return;
    }
    if (!judgment || session.closed || isEnding(session.reply)) return;
    const op = judgment;
    void this.enqueue(session, () => session.services.callSession.applyIntakeOperation(businessId, callId, op, { callerTurn }));
  }

  /** Has the judge read a caller line, and folds what it found into the call once it has. */
  /**
   * The words of a caller line the judge reads for a yes or a no. The
   * session's transcript, unless the live transcriber heard the line open
   * with a yes or a no that the transcript does not have. On a real call
   * (61fb40a9) the caller answered the read-back "Yep. Yep. And how long do
   * you think it will take for them to come?"; the session's transcriber
   * wrote only the question, the judge found no yes in it, and the caller
   * was asked to confirm again. A transcriber that works on the whole turn
   * drops short words at its start; one that listens as they are said keeps
   * them. The call's transcript stays the session's.
   */
  private wordsToJudge(session: RealtimeCallSession, key: string, text: string): string {
    const live = session.liveText.get(key);
    if (!live || readYesNo(text) !== null || readYesNo(live) === null) return text;
    this.logger.log(`Call ${session.callId}: the live transcriber heard "${live}" where the transcript has "${text}"; the judge reads the first`);
    return live;
  }

  private async judgeLine(session: RealtimeCallSession, text: string, turn: { callerTurn?: number }): Promise<void> {
    if (!session.businessId || !session.callId) return;
    const { businessId, callId } = session;
    let judgment: Awaited<ReturnType<CallSessionService['judgeCallerLine']>> = null;
    try {
      judgment = await session.services.callSession.judgeCallerLine(businessId, callId, text);
    } catch {
      return;
    }
    if (!judgment || session.closed || isEnding(session.reply)) return;
    const op = judgment;
    const result = await this.enqueue(session, () => session.services.callSession.applyIntakeOperation(businessId, callId, op, turn));
    if (result) this.judged(session, result, text);
  }

  /**
   * The judgment of a caller line may have moved the call on: the backend
   * took a clear yes, to the number or to the read-back, that the model had
   * not saved. On two real calls the model asked again after each "yes".
   * The fresh plan reaches the model as soon as the caller can be spared a
   * reply made under the old one: the reply machine says when. A yes to the
   * read-back that completed the request ends the call with the goodbye, once.
   */
  private judged(session: RealtimeCallSession, result: IntakeOperationResult, said: string): void {
    if (session.closed || isEnding(session.reply)) return;
    const plan = result.plan;
    const current = currentResponse(session.reply);
    const before = session.judging;
    session.judging = { plan, state: result.output.state as IntakeSnapshot | undefined };
    try {
      this.toReply(session, {
        type: 'judged',
        ended: result.ended,
        changed: Boolean(plan && session.activePlan && plan.action !== session.activePlan.action),
        // A caller still talking will start a turn of their own.
        holding: isHolding(session.floor),
        // The reply has been given, and asked something: the caller's answer
        // to it starts the next turn, under the fresh plan.
        asked: /\?\s*$/.test(lastReplyText(session.playback).trim()),
        said,
        canDrop: current !== null && canDropUnheard(session.playback, current),
      });
    } finally {
      session.judging = before;
    }
  }

  /* ------------------------------------------------------------------------ */
  /*  Plumbing                                                                */
  /* ------------------------------------------------------------------------ */

  /** Runs database work for this call in order. Resolves null if it failed. */
  private enqueue<T>(session: RealtimeCallSession, work: () => Promise<T>): Promise<T | null> {
    const run = session.ops.then(work).catch((error: unknown) => {
      this.logger.error(`Call ${session.callId}: ${error instanceof Error ? error.message : error}`);
      return null;
    });
    session.ops = run;
    return run;
  }

  private logEvent(session: RealtimeCallSession, type: CallEventType, payload: Record<string, unknown>): void {
    if (!session.businessId || !session.callId) return;
    const { businessId, callId } = session;
    // The caller turn it happened on, so the trail reads turn by turn.
    const stamped = payload.turn !== undefined ? payload : { ...payload, turn: session.callerTurn };
    void this.enqueue(session, () => session.services.callSession.logCallEvent(businessId, callId, type, stamped));
  }

  /** Leaves a trace in the call's event history, which outlives the API log. */
  private async recordProviderError(session: RealtimeCallSession, stage: string, message: string): Promise<void> {
    if (!session.businessId || !session.callId) return;
    await session.services.callSession.logCallEvent(session.businessId, session.callId, CallEventType.PROVIDER_ERROR, {
      provider: 'openai-realtime',
      stage,
      message,
    });
  }

  private async teardown(session: RealtimeCallSession): Promise<void> {
    if (session.closed) return;
    session.closed = true;
    try {
      await this.finish(session);
    } finally {
      this.handOver(session);
    }
  }

  /**
   * Hands the call's journal to the sink, once, when the call is over. The
   * sink keeps the journal itself, so whatever is written after this (a
   * result that comes back late, a timer that should not have fired) is in
   * it too. A sink that fails is logged: the call is over either way.
   */
  private handOver(session: RealtimeCallSession): void {
    const journal = session.journal;
    if (!journal || !this.journalSink || session.journalHandedOver) return;
    session.journalHandedOver = true;
    const failed = (error: unknown) => this.logger.error(`Call ${session.callId ?? '(not started)'}: its journal could not be kept: ${describe(error)}`);
    try {
      const written = this.journalSink.write(journal);
      if (written) written.catch(failed);
    } catch (error) {
      failed(error);
    }
  }

  /** Everything that ends with the call: its timers, its sessions, the lines still open, and the backend's record of how it ended. */
  private async finish(session: RealtimeCallSession): Promise<void> {
    this.clearNoInputTimer(session);
    if (session.startTimer) clearTimeout(session.startTimer);
    if (session.limitTimer) clearTimeout(session.limitTimer);
    // The reply lets go of its timers and of a reply still held; from here it asks for nothing.
    this.toReply(session, { type: 'teardown' });
    // The floor lets go of the hold and of its two timers; from here it begins no hold and hands no overlap on.
    this.toFloor(session, { type: 'teardown' });
    session.conversation?.close();
    session.liveWords?.close();
    session.liveWords = null;

    // Record what was said, as far as it was heard, before finalising.
    this.toPlayback(session, { type: 'teardown' });
    // Every line still waited for is given up, and what can be written is.
    this.toTranscript(session, { type: 'teardown' });

    if (session.businessId && session.callId) {
      const { businessId, callId } = session;
      this.closeTiming(session);
      const latency = summarise(session.latencies);
      if (latency) {
        this.logger.log(
          `Call ${callId}: reply reached the caller ${latency.medianMs}ms after their turn ended (median of ${latency.count}, max ${latency.maxMs}ms)`,
        );
      }
      // What the caller waited, from their last sound: the turn detector's
      // share, then the whole wait until the reply began to play.
      const endpoint = summarise(endpoints(session.floor));
      const heardAfter = summarise(session.heardAfter);
      if (heardAfter) {
        this.logger.log(
          `Call ${callId}: reply began playing ${heardAfter.medianMs}ms after the caller's last sound (median of ${heardAfter.count}, max ${heardAfter.maxMs}ms)` +
            `${endpoint ? `; their turn was ended ${endpoint.medianMs}ms after it` : ''}; ${fillersPlayed(session.playback)} fillers and ${pauses(session.floor)} pauses in ${session.callerTurn} caller turns`,
        );
      }
      if (session.usage.responses > 0) {
        this.logEvent(session, CallEventType.AI_USAGE, {
          model: 'realtime',
          ...session.usage,
          ...(latency ? { replyLatencyMs: latency } : {}),
          ...(endpoint ? { endpointMs: endpoint } : {}),
          ...(heardAfter ? { lastSoundToReplyMs: heardAfter } : {}),
          // The parts of that wait, from each turn's TURN_TIMING.
          ...(summarise(session.stateTimes) ? { stateMs: summarise(session.stateTimes) } : {}),
          ...(summarise(session.modelTimes) ? { modelMs: summarise(session.modelTimes) } : {}),
          ...(summarise(session.lastReplyTimes) ? { lastSoundToLastReplyMs: summarise(session.lastReplyTimes) } : {}),
          callerTurns: session.callerTurn,
          fillers: fillersPlayed(session.playback),
          pauses: pauses(session.floor),
        });
      }
      // A call that lost its model is a technical failure, and the backend
      // raises a callback for one however little was collected. A hang-up
      // with nothing collected is only an abandoned call.
      const message = session.failure;
      const input = message && !isEnding(session.reply) ? ({ kind: 'PROVIDER_ERROR', message } as const) : ({ kind: 'HANGUP' } as const);
      const trace = {
        endedBy: session.failure ? 'failure' : isEnding(session.reply) ? 'receptionist' : 'caller hung up',
        ...(isEnding(session.reply) ? { goodbyeHeard: goodbyeHeard(session.reply) } : {}),
      };
      await this.enqueue(session, () => session.services.callSession.handleEvent(businessId, callId, input, { phrase: false, trace }));
    }
  }
}
