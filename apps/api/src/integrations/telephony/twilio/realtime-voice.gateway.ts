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
import type { IntakeOperation, IntakeSnapshot } from '../../../conversation/intake';
import { ASKED_AS_ONE, THOUGHT_OVER, type NextActionPlan, type Topic } from '../../../conversation/next-action';
import { initialEndpoint, shapeOf, step as stepEndpoint, type EndpointEvent, type EndpointState } from '../../realtime/kernel/endpoint';
import {
  initialPrediction,
  pending as pendingPrediction,
  saidEarly,
  step as stepPrediction,
  type DiscardReason,
  type PredictionEffect,
  type PredictionEvent,
  type PredictionState,
} from '../../realtime/kernel/prediction';
import { checkReplyAgainstAction, questionsIn } from '../../../conversation/response-check';
import { DEFAULT_FLOW_LIMITS } from '../../../conversation/types';
import { BusinessConfigService } from '../../../modules/businesses/business-config.service';
import { frameRms } from '../../audio/speech-gauge';
import { CALL_JUDGE, type CallJudge } from '../../judgment/judgment.interface';
import { OVERLAP_ACKNOWLEDGEMENT_CEILING, OVERLAP_ANSWER_FLOOR } from '../../judgment/typesafe-questions';
import {
  NEEDS_REPLY,
  answersQuestion,
  classifyCallerWords,
  likelierReading,
  nothingToSave,
  saysAskedAlready,
  saysUnsure,
  answerInDispute,
  completeAnswer,
  fieldsInDispute,
  hearingOf,
  readTurn,
  sameWords,
  type TurnHearing,
  inLatinScript,
  nameAnswer,
  readYesNo,
  replyStillAnswers,
  sameInformation,
  spelledName,
  type CallerWordsKind,
  type NameAnswer,
} from '../../realtime/caller-words';
import { RealtimeFillerBank, type Filler, type FillerKind, type FillerPicker } from '../../realtime/filler-bank';
import { CALL_JOURNAL_SINK, CallJournal, type JournalInputSource, type JournalSettings, type JournalSink } from '../../realtime/journal/call-journal';
import { CallerAudio } from '../../realtime/journal/caller-audio';
import {
  endpointMs,
  endpoints,
  initialFloor,
  isCallerSpeaking,
  holdPhase,
  isCallerTalking,
  isSounding,
  isHeld,
  isHolding,
  isOverlap,
  lastSoundAt,
  overlapKeys,
  overlapsWaiting,
  pauses,
  lastVoicedAt,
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
  isSayingSomething,
  withheldResponse,
  heardOf,
  modelItemsOf,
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
  askedSinceTurn,
  callerTurns,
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
import { LiveWords, REALTIME_LIVE_WORDS, STALL_BACKLOG_BYTES, backlogStart, type PlacedWords } from '../../realtime/live-words';
import { STT_PREOPENER, type SttPreopener } from '../../realtime/stt-preopen';
import { REALTIME_TURN_MODELS, SPEECH_PROBABILITY, turnModelsPayload, type OwnTurnModels, type TurnModelsOfTurn, type TurnModelsProvider, type TurnModelsShadow } from '../../realtime/turn-models';
import { SILERO_WINDOW_MS, initialOwnTurns, stepOwnTurns, type EndedBy, type OpenedBy, type OwnTurnsEffect, type OwnTurnsEvent, type OwnTurnsState } from '../../realtime/kernel/own-turns';
import { GreetingBank } from '../../realtime/greeting-bank';
import {
  REALTIME_CONVERSATION_FACTORY,
  alreadySaidNote,
  type CallerSpeechTiming,
  type RealtimeConversation,
  type RealtimeConversationCallbacks,
  type RealtimeConversationFactory,
  type RealtimeResponseSummary,
  type ResponseRequest,
  writesThePrompt,
} from '../../realtime/openai-realtime-conversation';
import {
  ENDING_NOTE,
  NO_SECOND_ACK_INSTRUCTIONS,
  SAFE_FALLBACK_LINE,
  SELF_TALK_RECOVERY_INSTRUCTIONS,
  SILENCE_CHECK_LINE,
  NOT_CAUGHT_LINE,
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
  heardNameSpeakFirstInstructions,
  nameSpeakFirstInstructions,
  remarkInstructions,
  saveAfterInstructions,
  saveHeardNameInstructions,
  saveNameInstructions,
  speakFirstInstructions,
  speakThenSaveInstructions,
  spellNameInstructions,
  spelledNameInstructions,
  renderReadBack,
} from '../../realtime/realtime-instructions';
import { TOOL, createToolExecutor, toIntakeOperation, type ToolExecutor } from '../../realtime/realtime-tools';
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
// 300 since 27 November 2026, at the owner's instruction (it was 500). The
// session's own transcript arrives 400 to 560 ms after the turn ends, so this
// is short enough only because a live transcriber usually has the words as
// the turn ends. Where it is behind, the reply is asked for without them: on
// simulated calls with measured timings that was 22 turns in 317 (none at
// 500). Those turns are answered on what the model heard, and the caller's
// words are read when they come. Raise AI_REALTIME_WORDS_WAIT_MS if real
// calls show replies that ignore what was said.
export const WORDS_WAIT_MS = 300;
/** The question each detail is first asked with, for telling a whole answer to it (`wholeAnswer`). */
const ASK_OF_TOPIC: Partial<Record<Topic, string>> = {
  service: 'ASK_SERVICE_TYPE',
  location: 'ASK_LOCATION',
  vehicle: 'ASK_VEHICLE',
  condition: 'ASK_VEHICLE_CONDITION',
  movable: 'ASK_VEHICLE_MOVABLE',
  name: 'ASK_CUSTOMER_NAME',
  callback_number: 'CONFIRM_CALLBACK_NUMBER',
};
/** Said when the caller made a sound over the greeting that nobody could make sense of (`overGreeting`): the end of the greeting, again. */
export const GREETING_AGAIN_LINE = 'How can I help?';
/** Far longer than any transcript has taken, and well inside the stall limit. */
const WORDS_WAIT_MAX_MS = 2_000;
/** Whether the next question is asked before the answer is saved, when a module provides it; without one, AI_REALTIME_SPEAK_FIRST is read. */
export const REALTIME_SPEAK_FIRST = Symbol('REALTIME_SPEAK_FIRST');
/** The words wait, when a module provides it; without one, AI_REALTIME_WORDS_WAIT_MS is read. */
export const REALTIME_WORDS_WAIT_MS = Symbol('REALTIME_WORDS_WAIT_MS');
/** Whose words the call keeps for each caller turn, when a module provides it; without one, AI_REALTIME_TRANSCRIPT is read. */
export const REALTIME_TRANSCRIPT = Symbol('REALTIME_TRANSCRIPT');
/** How the caller's answers are waited for and taken (`AnswerSettings`), when a module provides it; without one, the environment is read. */
export const REALTIME_ANSWERS = Symbol('REALTIME_ANSWERS');

/**
 * How the caller's answers are waited for and taken.
 *
 * `patienceMs` (AI_REALTIME_PATIENCE_MS): how much longer the reply waits,
 * after the turn detector has ended a turn that answers a question people
 * stop and think over (`THOUGHT_OVER`), for the caller to go on. What they
 * say in that time is read with what they said before, as one answer. On a
 * real call (40098d72) "I am in 70", a pause of 1.3 s, "Second Street on
 * Broadway Avenue": the turn ended at 1.2 s, and the receptionist asked for
 * a cross street over the rest of the address. 0 waits no longer than the
 * turn detector.
 *
 * `spellNames` (AI_REALTIME_SPELL_NAME=on): a name that did not come through
 * as one is asked to be spelled (`SPELL_YOUR_NAME`). Off, it is saved as the
 * model heard it, with nothing asked, and not said back.
 */
export interface AnswerSettings {
  patienceMs: number;
  spellNames: boolean;
  /**
   * The gateway's own end-of-turn detector (kernel/endpoint.ts,
   * AI_REALTIME_ENDPOINT). `shadow`: it listens to every call and writes what
   * it would have said beside each turn's timing; nothing a caller hears
   * depends on it. `off`: it does not run. `own`: the gateway ends the
   * caller's turns itself (kernel/own-turns.ts), on Silero VAD and Smart
   * Turn; OpenAI detects none, and is sent only the audio of turns the gate
   * opened. `patienceMs` and `predict` are not applied then: both were set
   * against OpenAI's detector.
   */
  endpoint: 'off' | 'shadow' | 'own';
  /**
   * Predictive response generation (kernel/prediction.ts,
   * AI_REALTIME_PREDICT). `end`: when the gateway's own detector takes the
   * caller to have finished an answer whose follow-up question is known, the
   * reply is asked for at once, outside the conversation, and kept back; it
   * is said when OpenAI ends the turn, if what the caller said by then is
   * what it was made for. `off`: every reply is asked for after the turn
   * has ended, as before. Needs the detector (`endpoint`) and the reply
   * that asks the next question first (AI_REALTIME_SPEAK_FIRST). `speech`:
   * as `end`, and also while they are still speaking, as soon as the live
   * transcriber's words have read as a whole answer for a moment
   * (`PREDICT_STEADY_MS`): a reply ready before they have stopped.
   */
  predict: 'off' | 'end' | 'speech';
  /**
   * When a reply made ahead of time may be said (AI_REALTIME_RELEASE).
   * `commit`: once the turn has ended and its reply has been decided, as
   * any reply is. `guarded`: as soon as the gateway's own detector is sure
   * the caller has finished and EARLY_QUIET_MS have passed since their last
   * sound, or OpenAI has ended the turn, whichever is first; it is checked
   * when the turn's reply is decided all the same, and stopped if it no
   * longer holds.
   */
  release: 'commit' | 'guarded';
}

/** What became of a reply made ahead of time, for the timing of the turn it was made for. */
/** A reply made ahead of time, as the gateway holds it. */
interface PredictedReply {
  generationId: number;
  /** The caller turn it was made for. */
  turn: number;
  audio: Buffer[];
  text: string;
  responseId: string;
  itemId: string;
  /** Its sound is going to the caller. */
  released: boolean;
  /** Released ahead of the check, and not yet checked: nobody's reply so far. */
  early: boolean;
  /** The reply machine has it as a reply: said when its turn had ended, or adopted after an early release. */
  adopted: boolean;
  releasedAt: number | null;
  /** The conversation has made all of it, or stopped making it. */
  done: boolean;
  /** Its end has been told to the reply machine. */
  finished: boolean;
  /** Said early, and its playing over before the check: what the caller heard of it. */
  played: { heard: string } | null;
}

export interface PredictionOutcome {
  outcome: 'released' | 'discarded';
  /** Why it was thrown away. */
  reason?: string;
  /** How long before the turn's reply was wanted it had been asked for. */
  aheadMs?: number;
  /** How far it had got: still being made, or all of it ready. */
  phase: string;
  /** It was said before the turn's reply was decided (`release: 'guarded'`). */
  early?: true;
}

/** Questions whose answer is not taken on one transcriber's word (a name, an address): no reply is made ahead of time on it. */
const NOT_PREDICTED = /^(?:ASK_CUSTOMER_NAME|ASK_LOCATION|ASK_LOCATION_DETAIL|CONFIRM_|AWAIT_CONFIRMATION|HANDLE_SAFETY|CLARIFY_FIELD)/;

/** How long the live transcriber's words must have stood unchanged, while the caller is still speaking, before a reply is made on them (`predict: 'speech'`). */
const PREDICT_STEADY_MS = 200;

/**
 * The quiet after the caller's last sound before a reply made ahead of time
 * is said on the gateway's own detector (`release: 'guarded'`). OpenAI puts
 * speech that begins within about 600 ms of the last into the same turn
 * (measured 26 Nov 2026: 200 to 500 ms merged, 600 ms did not). A reply sent
 * after this much quiet is heard about 600 ms after their last sound (the
 * trip to the phone is 270 to 320 ms), and they cannot answer it before they
 * hear it: what they say to it is a turn of its own.
 */
const EARLY_QUIET_MS = 350;

/** The item and the response a predicted reply is played as: names of the gateway's own, which the conversation never had. */
const PREDICTION_PREFIX = 'prediction:';
const PREDICTION_AUDIO = ':audio';

/** The response a predicted reply's item is played under, or null for any other item. */
function predictionResponse(itemId: string): string | null {
  return itemId.startsWith(PREDICTION_PREFIX) && itemId.endsWith(PREDICTION_AUDIO) ? itemId.slice(0, -PREDICTION_AUDIO.length) : null;
}

/** What the gateway's own detector had made of the stretch of speech a turn was, when OpenAI ended it. */
export interface EndpointSaid {
  band: 'likely' | 'sure';
  /** The quiet after their last sound when it got there. */
  quietMs: number;
  /** How long before OpenAI's end of the turn reached the gateway. */
  beforeMs: number;
  /** What the live transcriber's words were, for the purpose: a whole answer, or not. */
  shape: string;
  /** They had gone on speaking after an earlier judgment of the same stretch, this long into the quiet. */
  wentOnAfterMs?: number;
}

/** Why a turn's reply waits for the caller to go on: a sentence broken off, a name being spelled, an answer people think over. */
type WaitReason = 'broke off' | 'spelling' | 'thinking it over';

/** Longest patience a setting may ask for: past this a caller who has finished waits in silence. */
const PATIENCE_MAX_MS = 2_000;

/**
 * AI_REALTIME_ENDPOINT=own. The model is sent only the audio of turns the
 * gate has opened. A turn opens after some of it has been said (strong voice
 * at the ask, 128 ms into the quiet after it; a word as late as the live
 * transcriber is), so the caller's recent frames are kept, and the turn's
 * audio is sent from this long before its first speech: its first word whole,
 * with a moment of the line before it, as OpenAI's own detector pads a turn.
 */
const OWN_PREROLL_MS = 300;
/** How far back Silero's speech windows are kept for that. */
const SPEECH_ENDS_KEPT_MS = 15_000;
/** Our name for a caller turn begun at our own commit, before OpenAI has given its id (`ownCommitted`). */
const OWN_TURN_KEY = 'own-';
/**
 * An acknowledgement of a commit later than this is no longer waited for:
 * taken for the next turn's, it would misname it. They came a median 311 ms
 * after the commit on a real call (151e1a32).
 */
const ACK_GIVE_UP_MS = 1_500;
/** Less audio than this is never committed: OpenAI refuses an empty buffer, and a few frames are no turn. */
const OWN_MIN_COMMIT_MS = 200;
/** The caller's recent frames kept (10 s): for a turn opened late, and for a new transcriber connection. */
const OWN_FRAMES_KEPT = 500;
/** What a transcriber connection opened in place of a stalled one is sent first. */
const STALL_REPLAY_MS = 1_500;
/** How often the live transcriber's health is written in the journal, on a call whose turns the gateway ends. */
const STT_HEALTH_MS = 1_000;
/** With our own turn ends, OpenAI's measure of a stretch of speech past which a reply that carried on talked over the caller. Ours counts the speech only, not the padding and silence of OpenAI's (TALKED_OVER_MS, 1,500). */
const OWN_TALKED_OVER_MS = 700;

/** Settled words that say all a caller will say: a check of the line, a yes, a no, an acknowledgement. */
function isShortCompleteLine(text: string): boolean {
  const kind = classifyCallerWords(text);
  if (kind === 'line_check' || kind === 'backchannel') return true;
  return readYesNo(text) !== null && text.trim().split(/\s+/).length <= 4;
}

/** What opened and ended a turn the gateway ended itself, for its timing (TURN_TIMING `own`). */
export interface OwnTurnRecord {
  openedBy: OpenedBy;
  endedBy: EndedBy;
  /** Smart Turn's last answer on the turn; null when it gave none in time. */
  probability: number | null;
  /** From the last speech to the end of the turn. */
  endedMs: number;
  ceilingMs: number;
  /** Audio sent to the model for the turn. */
  appendedMs: number;
}

/** A patience from a setting: unset or unreadable is none; never negative, never past the cap. */
export function readPatience(value: unknown): number {
  const ms = typeof value === 'string' && value.trim() === '' ? NaN : Number(value);
  return Number.isFinite(ms) && ms > 0 ? Math.min(Math.round(ms), PATIENCE_MAX_MS) : 0;
}

/**
 * Whose words the call keeps for a caller turn: the line in the call's
 * transcript, the words the backend reads (the name and the year it keeps,
 * what it notes), the words the judge reads, and the words said over the
 * receptionist that decide whether they need a reply.
 *
 * openai: the realtime session's own transcription, as always. deepgram: the
 * live transcriber's (AI_REALTIME_LIVE_WORDS), with the session's where it
 * has none. On a real call (be577e89) the session's wrote "Schaut zu" for
 * "South Street" and "Die Kunst" for "Yeah", and the live transcriber had
 * both right. The reply is not affected: it already quotes the live words.
 */
export type TranscriptSource = 'openai' | 'deepgram';

export function readTranscriptSource(value: unknown): TranscriptSource {
  return typeof value === 'string' && value.trim().toLowerCase() === 'deepgram' ? 'deepgram' : 'openai';
}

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
/**
 * How much of the end of the caller's speech the live transcriber may have
 * sent nothing about, as the turn ends, for its words to be quoted at once.
 * On the four recorded real calls, of the turns whose live words were quoted
 * at once, the two quoted wrong were 330 and 275 ms behind (ca8243f5: "Thank
 * you for calling" for "Yeah, how's it going?", and "Yeah. My card" for
 * "Yeah, my car is stuck."); every turn quoted right was 174 ms behind or
 * less. Fitted to those four calls.
 */
const LIVE_WORDS_BEHIND_MS = 250;

/**
 * How old the session's word of a turn's end may be, in the call's audio:
 * the turn's last audio to the audio received when the word comes. On real
 * calls that is the way back from the session, a third of a second. Further
 * out than this, or ahead of the audio received, and its positions are not
 * in the count kept here: no turn is placed by them (`turnHeard`).
 */
const TURN_NEWS_MAX_MS = 3_000;

/**
 * How much voice a turn must have held for it to have been someone speaking,
 * when neither transcriber made out a word of it. Under this it is taken for
 * a noise (a click, a cough, a door), and gets no reply. From it up, the
 * caller said something nobody could write down, and is asked to say it
 * again: on a real call (ada4611e) a second and a half of speech came back
 * from one transcriber in another script and from the other as nothing, was
 * taken for a noise, and the caller heard nothing for eight seconds.
 */
const UNHEARD_SPEECH_VOICED_MS = 500;
/**
 * How much voice a turn must have held for the sound of listening to be
 * played early on it (`FILLER_WHEN_HELD_MS`): a word, however short. Two
 * clicks the turn detector took for speech measured 60 ms each on a real
 * call; "What?" measured 220.
 */
const LISTENED_TO_VOICED_MS = 200;
/**
 * A turn whose longest unbroken sound was shorter than this was a blip, or
 * two, not a word: when the
 * session's transcriber writes a word or two for it all the same, and the
 * live transcriber heard nothing in that stretch of the audio, what was
 * written is not what was said, because nothing was. On a real call
 * (116f03e7) two sounds of 80 ms each came back as "The" and "I"; they were
 * taken for a sentence the caller had broken off, the question they had just
 * asked was never answered, and eight seconds later they were asked "Sorry,
 * the I what?". A yes, a no or an "okay" is kept however short it measured:
 * a real one clipped by the line is worth more than a noise dropped.
 */
const BLIP_VOICED_MS = 120;
/**
 * The same, for a turn said over the receptionist, where the gateway's ear is
 * not to be trusted with the length of a sound (the reply may be in the
 * line): by how long the session's own turn detector says the speech was.
 * That figure has its padding in it. A click measures 844 to 940 ms, the
 * least it gives; a single word, "Mike" or "Yep.", 1,228 and up. On a real
 * call (0cf1736c) a click of 61 ms was written "Go away." as a reply was
 * about to play, and the caller was told "I'm sorry you're feeling that way".
 */
const BLIP_SPOKEN_MS = 1_000;
const BLIP_MAX_WORDS = 2;
/** How many earlier turns nobody answered are quoted with the latest: what was said longer ago than that is not what a reply is to. */
const UNANSWERED_TURNS_MAX = 4;

/**
 * The details that are not taken as heard from a turn two settled
 * transcripts disagree on, unless both bear them out: a wrong one sends a
 * truck to the wrong place, for the wrong vehicle, or the lead to nobody.
 * Such a detail is saved as not clearly heard, checked with the caller once
 * (`CLARIFY_FIELD`), and marked on the lead if it is never confirmed.
 */
const NOT_TAKEN_ON_ONE_READING: readonly string[] = ['customerName', 'customerPhone', 'location', 'destination', 'vehicleMake', 'vehicleModel', 'vehicleType', 'vehicleMovable', 'serviceType'];
/** How far ahead of the audio received a position may be and still be taken: a frame or two in flight. */
const TURN_NEWS_AHEAD_MS = 60;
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
// The wait for a yes to the read-back too: it is given up after MAX_CONFIRMATION_WAITS, and on a real call (151e1a32)
// two turns whose replies were dropped unheard were counted, and the call was closed as unconfirmed while the caller
// was saying "No, no, no" and correcting their name.
const COUNTED_ASK = /^(?:ASK_|CONFIRM_CALLBACK_NUMBER$|HANDLE_SAFETY$|CLARIFY_FIELD$|AWAIT_CONFIRMATION$)/;

/** Among them, the plain questions: asked up to `MAX_ASKS` times and then left, with no count of their own besides. */
const PLAIN_ASK = /^ASK_(?!LOCATION_DETAIL$)/;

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
  state: Pick<IntakeSnapshot, 'nextAction' | 'needed'> | undefined,
  plan: Pick<NextActionPlan, 'topic' | 'settled'> | null,
): { verdict: 'fits' } | { verdict: 'stray'; asked: Topic } | { verdict: 'unjudged' } | null {
  const questions = alreadySaid ? questionsIn(alreadySaid) : [];
  if (questions.length === 0 || !state) return null;
  const topics = questions.flatMap((question) => question.topics);
  const asks = PUTS_A_QUESTION.test(state.nextAction);
  // Nothing to set it against: left as it was, and the reply to the results carries on from it.
  if (topics.length === 0) return asks ? { verdict: 'fits' } : { verdict: 'unjudged' };
  // A question about any detail still needed is the caller's to answer, whichever the backend would have put
  // first: the model chooses the order (`OTHER_ORDER` in action-note.ts). What the save refused or changed is
  // picked up on the caller's next turn, from the state as it then stands.
  const needed = (state.needed ?? []).map((need) => need.topic);
  if (asks && topics.some((topic) => needed.includes(topic))) return { verdict: 'fits' };
  const wanted = plan?.topic ? [plan.topic, ASKED_AS_ONE[plan.topic]] : [];
  const fits = asks && topics.some((topic) => wanted.includes(topic) || Boolean(plan?.settled.includes(topic)));
  if (fits) return { verdict: 'fits' };
  return { verdict: 'stray', asked: topics.find((topic) => !wanted.includes(topic)) ?? topics[0]! };
}

/** Comparable form of a line: case, punctuation and spacing ignored. */
const comparable =(text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** An error as one line for the log. */
const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Whether the judge's reading of a caller line says what help they need, or names kinds of help it could be. */
function saysWhatIsNeeded(op: Awaited<ReturnType<CallSessionService['judgeCallerLine']>>): boolean {
  const service = op?.kind === 'judgment' ? op.judgments.service : undefined;
  return service !== undefined && (service.service !== 'unclear' || service.alternatives.length > 0);
}

/** What reached a call, in words, for the log when handling it failed. */
const ENTERED: Record<JournalInputSource, (name: string) => string> = {
  turns: (name) => `the turn models' ${name}`,
  twilio: (name) => `the stream's ${name}`,
  model: (name) => `the model's ${name}`,
  stt: (name) => `the live transcriber's ${name}`,
  timer: (name) => `the ${name} timer`,
  result: (name) => `the result of ${name}`,
  // The cascade pipeline's sources: never entered here.
  text: (name) => `the text model's ${name}`,
  voice: (name) => `the voice's ${name}`,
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
  /** What the gateway's own end-of-turn detector had said of the turn before OpenAI ended it, when it had said anything. */
  endpoint?: EndpointSaid;
  /** What Silero VAD and Smart Turn made of the turn, in shadow; asks still out when the turn began fill in until it is recorded. */
  turnModels?: TurnModelsOfTurn;
  /** What became of a reply made ahead of time for the turn, when one was. */
  prediction?: PredictionOutcome;
  /** What opened and ended the turn, when the gateway ended it itself (AI_REALTIME_ENDPOINT=own). */
  own?: OwnTurnRecord;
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
    ...(timing.endpoint ? { endpoint: timing.endpoint } : {}),
    ...(timing.turnModels ? { turnModels: turnModelsPayload(timing.turnModels) } : {}),
    ...(timing.prediction ? { prediction: timing.prediction } : {}),
    ...(timing.own ? { own: { ...timing.own, probability: timing.own.probability === null ? null : Math.round(timing.own.probability * 1_000) / 1_000 } } : {}),
  };
}

/** The timers a call arms, each by the name its firing is journalled under. */
type TimerName = 'start' | 'limit' | 'stall' | 'retry' | 'unfinished' | 'wordsWait' | 'filler' | 'deferred' | 'end' | 'hold' | 'noInput' | 'line' | 'sttHealth';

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
  const commit = inner.commit?.bind(inner);
  return {
    appendAudio: (chunk) => inner.appendAudio(chunk),
    // Only a session opened with manual turns is asked to (AI_REALTIME_ENDPOINT=own).
    ...(commit
      ? {
          commit: () => {
            journal.output('model', 'commit', {});
            commit();
          },
        }
      : {}),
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
    ...(inner.forget
      ? {
          forget: (itemId: string) => {
            journal.output('model', 'forget', { itemId });
            inner.forget!(itemId);
          },
        }
      : {}),
    close: () => {
      journal.output('model', 'close', {});
      inner.close();
    },
    // Only a conversation that can make a reply ahead of time is asked to.
    ...(inner.predict && inner.cancelPrediction
      ? {
          predict: (request) => {
            const tag = inner.predict!(request);
            journal.output('model', 'predict', { tag, request });
            return tag;
          },
          cancelPrediction: (tag) => {
            journal.output('model', 'cancelPrediction', { tag });
            inner.cancelPrediction!(tag);
          },
        }
      : {}),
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
   * first, what that reply said once it is done, and the name it said back
   * when they were the caller's name.
   */
  asking: { reply: TurnReply; words: CallerJustSaid | undefined } | null = null;
  held: TurnReply | null = null;
  /**
   * The turn whose reply waits for the caller to go on (`more.wait`), with
   * the latest words of it (the session's transcript replaces the live
   * words when it comes), and why it waits.
   */
  broken: { reply: TurnReply; words: CallerJustSaid; why: WaitReason } | null = null;
  starting: TurnOptions | null = null;
  redirecting: { asked: Topic; heard: string; plan: NextActionPlan } | null = null;
  rewording: { pinned: { state: IntakeSnapshot; options: ActionNoteOptions; turn: number }; text: string; kind: CallerWordsKind; other?: string; needsReply: boolean } | null = null;
  acking: ReplyDetail | null = null;
  tripped: { violations: string[]; detail: string; suppressed: string; heard: string; heardMs: number } | null = null;
  judging: { plan: NextActionPlan | null; state: IntakeSnapshot | undefined } | null = null;
  done: RealtimeResponseSummary | null = null;
  spokeFirst: { words: CallerJustSaid; said: string; action?: string; name?: string; nameAsHeard?: true; recover?: true } | null = null;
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
  /**
   * What is known of the live words kept for a turn, by its audio item:
   * settled or a running text, how sure the transcriber said it was, and how
   * they were put to the turn (by where they lie in the call's audio, or by
   * when they arrived).
   */
  readonly liveHeard = new Map<string, { final: boolean; confidence?: number; placedBy: 'audio' | 'arrival'; uncertain?: true }>();
  /** Turns for which live words arrived that could not be put to a turn (no positions, and a stretch begun before the turn): none is quoted for them. */
  readonly liveUnplaced = new Set<string>();
  /** From when the live transcriber's words belong to the caller's latest turn. */
  liveSince = 0;

  // Where things lie in the call's audio. One count, the gateway's own: the
  // caller audio received, in milliseconds from the first frame. The model's
  // session and the live transcriber each count the audio THEY were sent,
  // from where their own stream begins; neither count is ever set against
  // the other. Each is turned into this one first, by where its stream began
  // in it, and only while that is known to hold.
  /** Caller audio received so far, in milliseconds: where in the call's audio the next frame begins. */
  callerAudioMs = 0;
  /** Where in the call's audio the first frame given to the model's session began; null until one is. */
  modelAudioFrom: number | null = null;
  /** The session placed speech where the call cannot have had it: no turn is placed by its positions from then on. */
  modelAudioAdrift = false;
  /** The stretch of speech the session's turn detector last reported, in the call's audio, until the turn it becomes is committed. */
  heardSpan: { fromMs: number; toMs: number; spokenMs?: number; itemId?: string } | null = null;
  /** The stretch of the call's audio each caller turn holds, by its audio item. A turn with none is placed by arrival, as before. */
  readonly turnSpans = new Map<string, { fromMs: number; toMs: number }>();
  /** Where the latest caller turn's audio ended: the next turn's begins no earlier. */
  turnEndedAtMs = 0;
  /**
   * The session's own transcript of each caller turn, as it came (less what
   * is in another script), whichever transcriber's words the call keeps for
   * the line: with AI_REALTIME_TRANSCRIPT=deepgram the line kept is the live
   * transcriber's, and this is the only place the other reading is.
   */
  readonly sessionText = new Map<string, string | null>();
  /**
   * The caller turns the session's transcriber heard and found no words in:
   * it answered with nothing, with its own prompt, or with a word for a blip
   * of sound. Not a turn whose transcript failed, never came or was in
   * another script: what was said there is not known, and the model heard it.
   */
  readonly heardNothing = new Set<string>();
  /** Replies dropped unheard whose end has not come yet: once it has, what they said is taken out of the model's conversation (`forgetUnheard`). */
  readonly droppedReplies = new Set<string>();
  /** Silero is running on this call: it has judged some of the caller's audio (`keepFrom`). */
  sileroHeard = false;
  /** Where each of Silero's windows it heard speech in ends, in the call's audio, over the last 15 s. */
  speechEnds: number[] = [];
  /** Twilio's id for the call, from the stream's start: the live transcriber opened for it at the voice webhook is taken by it. */
  callSid: string | null = null;
  /** With our own turn ends: the turns committed whose acknowledgement has not come, oldest first, by our name for each (`ownCommitted`). */
  unacked: Array<{ key: string; at: number }> = [];
  /** Our own commits so far, to name each turn by. */
  ownCommits = 0;
  /** OpenAI's id for each caller turn begun at our own commit, to our name for it. */
  readonly itemKeys = new Map<string, string>();
  /** A turn's session transcript that came before OpenAI acknowledged the turn, by OpenAI's id: read once it has (`transcriptOf`). */
  readonly wordsBeforeAck = new Map<string, string | null>();
  /** Replies dropped unheard since the last note: the next one tells the model the caller never heard them (`ActionNoteOptions.unheard`). */
  unheardReplies: string[] = [];
  /** When each caller turn was committed, by its audio item. */
  readonly turnCommittedAt = new Map<string, number>();
  /** The same, for each caller turn by its audio item: where the line the call keeps of it begins (AI_REALTIME_TRANSCRIPT=deepgram). */
  readonly turnSince = new Map<string, number>();
  // Which reply was made knowing what. A response is made from everything in
  // the conversation when it starts: every caller turn committed by then,
  // whichever turn it was asked for.
  /** The caller turn each audio item was committed as. */
  readonly turnOfItem = new Map<string, number>();
  /** How many caller turns had been committed when each response started. */
  readonly responseBeganAfter = new Map<string, number>();
  /** The most caller turns any reply the caller has heard some of was made knowing. */
  heardReplyKnew = 0;
  /** How much voice each caller turn held, by its audio item, as the gateway's own ear measured it. */
  readonly turnVoiced = new Map<string, number>();
  /** The longest unbroken stretch of voice each caller turn held, by its audio item: what tells a word from a click or two (`isBlip`). */
  readonly turnLongest = new Map<string, number>();
  /** How long the session's turn detector says each caller turn's speech was, padding and all, by its audio item. */
  readonly turnSpoken = new Map<string, number>();
  /** What the model saved on each caller turn it saved anything on. */
  readonly savedOn = new Map<number, Record<string, unknown>>();
  /** Details kept as not clearly heard because two transcripts of their turn disagree, as `turn:field`: none is held back twice. */
  readonly heldBack = new Set<string>();
  /** The turn whose reply is waiting for settled words, its only words being a running text that reads as a whole answer, and since when. */
  settling: { key: string; since: number } | null = null;
  /**
   * Caller turns whose words the backend has been given with a read of the
   * turn's state (`readState`, `readHeldWords`), by their audio item: the
   * reply to a turn is asked for from a state that has what they said in it.
   */
  readonly wordsRead = new Set<string>();
  /** The turn whose state is being read again with its words, which came after the first read. */
  wordsReading: string | null = null;
  /** Live words found behind the caller as their turn ended, and the turn's audio item: not taken while they come again unchanged. */
  behindWords: { key: string; text: string } | null = null;
  /** The audio item of the caller's latest turn: the line whose words the reply to it may still be waiting on. */
  turnKey: string | null = null;
  /**
   * The start of a sentence the caller broke off and then went on with, and
   * the audio item of the turn that finishes it: that turn is quoted whole.
   */
  carried: { key: string; text: string } | null = null;
  /**
   * For a caller turn, by its audio item: the turns before it that no reply
   * had been asked for when it began, oldest first. Their words are quoted
   * with its own (`wordsOf`): the reply to a turn answers everything said
   * that nothing has been asked for yet, not the last piece of it. On a real
   * call (116f03e7) "Ah, where am I? In a bad place?" was followed by a
   * click the turn detector made a turn of; the reply was for the click, and
   * the question was never answered.
   */
  readonly unansweredBefore = new Map<string, string[]>();
  /** For a caller turn, by its audio item: the turn before it, whose reply was on its way and unheard when it began (`overtakenWords`). */
  readonly replyOnItsWay = new Map<string, string>();
  /** Caller turns let pass with no reply, by audio item: a sound of thinking, a noise. Nothing in them is waiting for an answer. */
  readonly passed = new Set<string>();
  /** The gateway's own end-of-turn detector, listening (`AnswerSettings.endpoint`). */
  endpoint: EndpointState = initialEndpoint();
  /** The furthest it has got with the stretch of speech now open, and when; null when it has said nothing of it. */
  endpointSaid: { band: 'likely' | 'sure'; at: number; quietMs: number; shape: string } | null = null;
  /** They went on after it had judged the open stretch over: how long into the quiet. */
  endpointWentOn: number | null = null;
  /** What it had said of the turn OpenAI has just ended, until that turn's timing is begun. */
  endpointOfTurn: EndpointSaid | null = null;
  /** Silero VAD and Smart Turn, listening in shadow (AI_REALTIME_TURN_MODELS); nothing but the turn's timing reads them. */
  turnModels: TurnModelsShadow | null = null;
  /** What they made of the turn OpenAI has just ended, until that turn's timing is begun. */
  turnModelsOfTurn: TurnModelsOfTurn | null = null;
  /** AI_REALTIME_ENDPOINT=own: the machine that opens and ends the caller's turns (kernel/own-turns.ts). */
  own: OwnTurnsState = initialOwnTurns();
  /** The models it runs on; null when they could not be loaded, and turns open on the live words alone. */
  ownModels: OwnTurnModels | null = null;
  /** The caller's recent frames, with what was known of each as it came. */
  readonly ownFrames: Array<{ atMs: number; frame: Buffer; voiced: boolean; db: number; playing: boolean }> = [];
  /** A turn is open: the caller's frames go to the model as they come. */
  ownAppending = false;
  /** Audio sent to the model for the turn open now. */
  ownAppendedMs = 0;
  /** What opened and ended the turn just committed, until its timing is begun. */
  ownOfTurn: OwnTurnRecord | null = null;
  /** Caller turns committed while the live transcriber was stalled: its words are not taken for them. */
  readonly liveStalledTurns = new Set<string>();
  /** The live transcriber's health is written in the journal once a second. */
  sttHealthTimer: NodeJS.Timeout | null = null;
  /** Replies made ahead of time (`AnswerSettings.predict`): which is live, and how far it has got. */
  prediction: PredictionState = initialPrediction();
  /** What each one has made so far, by the conversation's tag for it: kept back until it is released. */
  readonly predicted = new Map<string, PredictedReply>();
  /** What the caller heard of replies said early and stopped before their turn had ended: the receptionist's words, put in the conversation once that turn is in it. */
  readonly heardEarly: string[] = [];
  /** The reply a prediction would stand in for, while it is being checked: what the reply machine asked for, and with what. */
  releasing: { tag: string; instructions: string; detail: ReplyDetail } | null = null;
  /** Where in the caller's audio the detector's words last changed: a reply is made on words that have stood a moment (`PREDICT_STEADY_MS`). */
  endpointWordsAtMs = 0;
  /** What became of the prediction made for a turn, until that turn's timing can take it. */
  predictionOutcome: (PredictionOutcome & { turn: number }) | null = null;
  /**
   * The model's callbacks as the call takes them in, journal and all, for a reply the gateway plays itself (a
   * prediction released): its start, its words, its sound and its end go in by the same door as any reply's, so
   * the journal has them under the same names and everything that reads a journal reads a predicted reply too.
   */
  modelHandlers: RealtimeConversationCallbacks | null = null;
  /** Words said over the receptionist, and what a second transcriber made of the same turns where the two disagree: quoted with them in the note of the reply that answers them. */
  overlapSecond: { said: string; other: string } | null = null;
  /**
   * The questions counted as asked on each caller turn: every plan the
   * backend issued on it whose asks are counted (`COUNTED_ASK`). A turn can
   * have two, the one its state was read under and the one a save on it led
   * to, and the caller hears the question of one at most
   * (`takeBackUnputQuestion`).
   */
  readonly plansOn = new Map<number, Array<{ action: string; topic?: Topic }>>();
  /** Caller turns whose reply only asked them to finish a sentence they had broken off: that is not the plan's question, put. */
  readonly finishAsked = new Set<number>();
  /**
   * The caller has been asked to spell their name (`SPELL_YOUR_NAME`). Once
   * a call: a second name that does not come through is the model's to save
   * as it heard it, and a spelling is given a moment to go on, since callers
   * stop between letters and the turn detector ends the turn there.
   */
  spellAsked = false;
  /**
   * The receptionist has said sorry on this call. It is said once a call at
   * most, and only for a complaint about the service (`complaintRule`): the
   * note says so from here on.
   */
  saidSorry = false;
  /** The caller turn a recorded acknowledgement was last played on as the turn ended (`ackAtTurnEnd`): never on two turns running. */
  lastAckTurn = -1;
  /** The caller spoke over the greeting and it was cut short: what they said then may be a sound the transcriber made words of (`overGreeting`). */
  greetingCut = false;

  /** The recorded ack played for a reply that saves in silence, and which reply, so its results' note says it was said. */
  savedAck: { responseId: string; text: string } | null = null;
  /** The latest response to have begun a tool call: while it is under way, what it saves would be lost if it were cancelled. */
  toolCallIn: string | null = null;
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
  /** The caller's side of the call as sound, when the sink keeps it (CALL_JOURNAL_AUDIO=on); null when it does not. Handed over with the journal. */
  callerAudio: CallerAudio | null = null;
  /**
   * What was sent to the caller, as sound: every frame sent to Twilio, in the order sent, kept as the caller's is
   * and handed over with it. The journal's `twilio media` outputs say when each was sent, and its `clear`s which
   * were dropped unplayed: the two together are what the caller heard, and when (receptionist-audio.ts).
   */
  sentAudio: CallerAudio | null = null;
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
  /** Whose words the call keeps for each caller turn (AI_REALTIME_TRANSCRIPT); deepgram only takes effect with a live transcriber. */
  private readonly transcript: TranscriptSource;
  /** How the caller's answers are waited for and taken (AI_REALTIME_PATIENCE_MS, AI_REALTIME_SPELL_NAME). */
  private readonly answers: AnswerSettings;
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
    /** Whose words the call keeps for each caller turn. Not given: AI_REALTIME_TRANSCRIPT. */
    @Optional() @Inject(REALTIME_TRANSCRIPT) transcript?: TranscriptSource,
    /** How the caller's answers are waited for and taken. Not given: AI_REALTIME_PATIENCE_MS and AI_REALTIME_SPELL_NAME. */
    @Optional() @Inject(REALTIME_ANSWERS) answers?: Partial<AnswerSettings>,
    /**
     * Silero VAD and Smart Turn, listening to each call in shadow
     * (AI_REALTIME_TURN_MODELS=shadow). Nothing a caller hears depends on
     * them: what they say goes only into each turn's timing.
     */
    @Optional() @Inject(REALTIME_TURN_MODELS) private readonly turnModels?: TurnModelsProvider | null,
    /** The live transcriber's connections opened at each call's voice webhook (`SttPreopener`); without it each is opened as its stream starts. */
    @Optional() @Inject(STT_PREOPENER) private readonly sttPreopener?: SttPreopener | null,
  ) {
    this.wordsWaitMs = readWordsWait(wordsWaitMs ?? process.env.AI_REALTIME_WORDS_WAIT_MS);
    this.speakFirst = speakFirst ?? process.env.AI_REALTIME_SPEAK_FIRST === 'on';
    this.transcript = readTranscriptSource(transcript ?? process.env.AI_REALTIME_TRANSCRIPT);
    const endpoint = answers?.endpoint ?? (process.env.AI_REALTIME_ENDPOINT === 'off' ? 'off' : process.env.AI_REALTIME_ENDPOINT === 'own' ? 'own' : 'shadow');
    // Our own turn ends: the patience was a wait on top of OpenAI's detector, and a reply made ahead was released by it.
    const own = endpoint === 'own';
    this.answers = {
      patienceMs: own ? 0 : readPatience(answers?.patienceMs ?? process.env.AI_REALTIME_PATIENCE_MS),
      spellNames: answers?.spellNames ?? process.env.AI_REALTIME_SPELL_NAME === 'on',
      endpoint,
      predict: own ? 'off' : (answers?.predict ?? (process.env.AI_REALTIME_PREDICT === 'end' ? 'end' : process.env.AI_REALTIME_PREDICT === 'speech' ? 'speech' : 'off')),
      release: answers?.release ?? (process.env.AI_REALTIME_RELEASE === 'guarded' ? 'guarded' : 'commit'),
    };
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
    if (this.transcript === 'deepgram') {
      this.logger.log(
        this.liveWordsProvider
          ? "The call's transcript, the backend and the judge read the live transcriber's words (AI_REALTIME_TRANSCRIPT=deepgram)."
          : "AI_REALTIME_TRANSCRIPT=deepgram needs AI_REALTIME_LIVE_WORDS=deepgram; the session's own transcript is read, as before.",
      );
    }
  }

  handleConnection(socket: MediaSocket, _request?: IncomingMessage): void {
    const session = new RealtimeCallSession(socket, this.services);
    session.fillers = this.fillers?.forCall() ?? null;
    session.reply = initialReply({ fillers: session.fillers !== null, wordsWaitMs: this.wordsWaitMs, ...(this.answers.endpoint === 'own' ? { wordsRequired: true } : {}) });
    if (this.journalSink) {
      // Read when asked, not kept: a replay puts its own clock in place of `Date`.
      const journal = new CallJournal(this.journalSettings(), () => Date.now());
      session.journal = journal;
      if (this.journalSink.keepsAudio) {
        session.callerAudio = new CallerAudio();
        session.sentAudio = new CallerAudio();
      }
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
      // Only when set: a journal of a call on the session's transcript is written as it always was.
      ...(this.transcript === 'deepgram' ? { transcript: 'deepgram' as const } : {}),
      ...(this.answers.patienceMs > 0 ? { patienceMs: this.answers.patienceMs } : {}),
      ...(this.answers.spellNames ? { spellNames: true as const } : {}),
      ...(this.turnModels?.forCall && this.answers.endpoint !== 'own' ? { turnModels: 'shadow' as const } : {}),
      ...(this.answers.endpoint === 'own' ? { endpoint: 'own' as const } : {}),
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
    // What the provider said beside what the call uses (`meta`) is written
    // with the entry. Where it places the speech in the audio it was sent is
    // handed on, for putting the live transcriber's words to the right turn
    // (`turnHeard`); how a transcription ended goes no further. An entry
    // with none reads as it always did.
    const withMeta = (data: Record<string, unknown>, meta: object | undefined) => (meta && Object.keys(meta).length > 0 ? { ...data, meta } : data);
    return {
      onSpeechStarted: (heard) => enter('onSpeechStarted', heard ? withMeta({}, heard) : undefined, () => to.onSpeechStarted()),
      onSpeechStopped: (durationMs, heard) => enter('onSpeechStopped', withMeta({ durationMs }, heard), () => to.onSpeechStopped?.(durationMs, heard)),
      onCallerTurn: (itemId) => enter('onCallerTurn', { itemId }, () => to.onCallerTurn(itemId)),
      onCommitFailed: (reason) => enter('onCommitFailed', { reason }, () => to.onCommitFailed?.(reason)),
      onCallerTranscript: (itemId, text, meta) => enter('onCallerTranscript', withMeta({ itemId, text }, meta), () => to.onCallerTranscript(itemId, text)),
      onResponseStarted: (responseId, requested, reason, tag) =>
        enter('onResponseStarted', { responseId, requested, reason, tag }, () => to.onResponseStarted(responseId, requested, reason, tag)),
      onToolCallStarted: (responseId, name) => enter('onToolCallStarted', { responseId, name }, () => to.onToolCallStarted?.(responseId, name)),
      // The size of the audio, never the audio.
      onAudio: (itemId, chunk) => enter('onAudio', kept ? { itemId, bytes: chunk.length } : undefined, () => to.onAudio(itemId, chunk)),
      onSpokenText: (itemId, text) => enter('onSpokenText', kept ? { itemId, text } : undefined, () => to.onSpokenText(itemId, text)),
      onResponseDone: (response) => enter('onResponseDone', { response }, () => to.onResponseDone(response)),
      onUsage: (reported) => enter('onUsage', { kind: reported.kind, usage: reported.usage }, () => to.onUsage?.(reported)),
      onPredictionAudio: (tag, chunk) => enter('onPredictionAudio', kept ? { tag, bytes: chunk.length } : undefined, () => to.onPredictionAudio?.(tag, chunk)),
      onPredictionText: (tag, text) => enter('onPredictionText', kept ? { tag, text } : undefined, () => to.onPredictionText?.(tag, text)),
      onPredictionDone: (tag, status) => enter('onPredictionDone', { tag, status }, () => to.onPredictionDone?.(tag, status)),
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
        // As for the model's: the transcriber's own account of a result (how
        // sure, which stretch of the audio it was sent, settled or not, word
        // by word) is written with the entry, and handed to `LiveWords`, which
        // places its words in the call's audio by it. On a real call
        // (4dbce454) the wrong "So it's not static." came with a confidence of
        // 0.68 and the right "It's not starting." with 0.99, and neither
        // figure was kept anywhere.
        const withMeta = (data: Record<string, unknown>, meta: object | undefined) => (meta && Object.keys(meta).length > 0 ? { ...data, meta } : data);
        const callbacks: SttSessionCallbacks = {
          onSpeechStarted: (meta) => enter('onSpeechStarted', meta ? withMeta({}, meta) : undefined, () => to.onSpeechStarted?.()),
          onInterimTranscript: (text, meta) => enter('onInterimTranscript', withMeta({ text }, meta), () => to.onInterimTranscript?.(text, meta)),
          onSettledSegment: (text, meta) => enter('onSettledSegment', withMeta({ text }, meta), () => to.onSettledSegment?.(text, meta)),
          onFinalTranscript: (text, confidence, meta) => enter('onFinalTranscript', withMeta({ text, confidence }, meta), () => to.onFinalTranscript(text, confidence, meta)),
          onUtteranceEnd: (meta) => enter('onUtteranceEnd', meta ? withMeta({}, meta) : undefined, () => to.onUtteranceEnd?.()),
          onError: (error) => enter('onError', { message: describe(error) }, () => to.onError(error)),
          onClose: () => enter('onClose', undefined, () => to.onClose?.()),
          // The moment its socket really opened, and from where the audio kept for it is sent (`keepFrom`). A
          // replay hands back the start the recording chose.
          onOpen: (opened) => {
            const span = session.liveWords?.queuedSpan() ?? null;
            const keepFromMs = opened.keepFromMs ?? (span ? this.keepFrom(session, span) : undefined);
            const data = {
              openedMsAgo: Math.max(0, Date.now() - opened.openedAt),
              ...(span ? { queuedFromMs: span.fromMs, queuedToMs: span.toMs } : {}),
              ...(keepFromMs !== undefined ? { keepFromMs } : {}),
            };
            enter('socketOpen', data, () => to.onOpen?.({ openedAt: opened.openedAt, ...(keepFromMs !== undefined ? { keepFromMs } : {}) }));
          },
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

  /**
   * From where in the call's audio the frames kept while the live
   * transcriber's connection opened (`span`) are sent to it. From 300 ms
   * before the first speech Silero heard in them; with none, the last 0.5 s
   * only. Sent whole, the seconds kept while it opened put it that far behind
   * the call (2.4 to 3.3 s on real calls), and most of them were the greeting
   * playing to a quiet line. Without Silero on the call, nothing says where
   * speech was, and all of it is sent, as before.
   */
  private keepFrom(session: RealtimeCallSession, span: { fromMs: number; toMs: number }): number | undefined {
    return session.sileroHeard ? backlogStart(span, session.speechEnds, SILERO_WINDOW_MS) : undefined;
  }

  /** One of Silero's verdicts on the caller's audio, kept for `keepFrom`: the end of each window it heard speech in, over the last 15 s. */
  private sileroWindow(session: RealtimeCallSession, endMs: number, probability: number): void {
    session.sileroHeard = true;
    if (probability < SPEECH_PROBABILITY) return;
    session.speechEnds.push(endMs);
    while (session.speechEnds.length > 0 && endMs - session.speechEnds[0]! > SPEECH_ENDS_KEPT_MS) session.speechEnds.shift();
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
          // The audio itself only where it was asked for, and frame for frame
          // with the journal's entries: those say where in it any moment is.
          session.callerAudio?.push(frame);
          // Where this frame lies in the call's audio, and where each listener's own count of it begins.
          const atMs = session.callerAudioMs;
          session.callerAudioMs += frame.length / BYTES_PER_MS;
          if (session.conversation && session.modelAudioFrom === null) session.modelAudioFrom = atMs;
          // With our own turn ends, only the audio of turns the gate opened goes to the model (`ownFrame`).
          if (this.answers.endpoint !== 'own') session.conversation?.appendAudio(frame);
          session.liveWords?.write(frame, atMs);
          session.turnModels?.frame(frame, atMs);
          if (this.answers.endpoint !== 'off') this.hearEndpoint(session, atMs, rms, frame.length / BYTES_PER_MS);
          // The floor hears every frame: the line's noise, the caller's own
          // level, their last sound and, while a hold is on, whether this is
          // an interruption yet. 50 times a second: the event is built whole
          // here, and on most frames the floor asks for nothing.
          this.stepFloor(session, { type: 'frame', at: Date.now(), rms, ms: frame.length / BYTES_PER_MS, playing: isPlaying(session.playback) });
          if (this.answers.endpoint === 'own') this.ownFrame(session, frame, atMs, rms);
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
    session.callSid = message.start?.callSid ?? null;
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
    const execute = createToolExecutor({
      callSession: session.services.callSession,
      businessId: session.businessId,
      callId: session.callId,
      callerTurn: () => session.callerTurn,
      callerSaid: () => this.turnWords(session)?.text,
      callerSaidOther: () => this.turnWords(session)?.other,
      // Transcribed, and nothing in it: a save is then held to the words of the turns before.
      callerSaidNothing: () => this.saidNothing(session),
      callerSaidInterim: () => this.turnWords(session)?.interim === true,
      callerWordsMissing: () => this.wordsMissing(session),
      callerWordsSoFar: () => this.wordsSoFar(session),
      // A save made on a turn two transcripts disagree on is held to that (`heldToTheHearing`).
      disputed: (slots) => this.disputeOf(session, slots),
    });
    session.execute = (name, rawArguments) => {
      // What was saved on this turn: its question has had an answer (`takeBackDisputedAsk`), and a
      // second transcript that comes after the save is still held against it (`holdBackSaved`).
      const op = name === TOOL.UPDATE ? toIntakeOperation(name, rawArguments) : null;
      if (op?.kind === 'update') session.savedOn.set(session.callerTurn, { ...(session.savedOn.get(session.callerTurn) ?? {}), ...op.slots });
      return execute(name, rawArguments);
    };

    const conversation = this.createConversation({
      label: session.callId,
      instructions: session.instructions,
      ...(this.answers.endpoint === 'own' ? { manualTurns: true } : {}),
      // No vocabulary prompt for the transcriber: on the first real call it
      // turned line noise into "Hello, this is Liberty Towing", twice.
      callbacks: (session.modelHandlers = this.fromModel(session, {
        onPredictionAudio: (tag, chunk) => this.predictionAudio(session, tag, chunk),
        onPredictionText: (tag, text) => this.predictionText(session, tag, text),
        onPredictionDone: (tag, status) => {
          const made = session.predicted.get(tag);
          if (made) made.done = true;
          this.toPrediction(session, { type: 'done', tag, status });
        },
        // Fires on every speech onset: a hold begins if a reply is playing or being generated.
        // `listeningOnly`: all that is playing is a sound of listening, which their speech is no interruption of.
        // With the "Mm-hm." played as soon as a turn is held for its words, a caller who went on with their sentence
        // as it began was taken to have spoken over a reply: their words were put aside until it had finished, and
        // answered late (a simulated call: "It's a", "Mm-hm.", "2019."). Their turn is an ordinary one.
        // With our own turn ends there are none from OpenAI (`turn_detection` is null): the floor hears ours (`afterOwn`).
        onSpeechStarted: () => {
          if (this.answers.endpoint !== 'own') this.speechStarted(session);
        },
        // OpenAI's own verdict on how long the caller spoke, which ends a hold still judging.
        onSpeechStopped: (durationMs, heard) => {
          if (this.answers.endpoint === 'own') return;
          this.turnHeard(session, heard);
          this.speechStopped(session, durationMs);
        },
        onCallerTurn: (itemId) => this.committed(session, itemId),
        onCommitFailed: (reason) => this.commitFailed(session, reason),
        // A turn begun at our own commit is known by our name for it (`ownCommitted`).
        onCallerTranscript: (itemId, text) => this.transcriptOf(session, itemId, text),
        onResponseStarted: (responseId, requested, reason, tag) => {
          session.responseReasons.set(responseId, reason ?? (requested ? 'requested' : 'not requested'));
          session.responseBeganAfter.set(responseId, session.callerTurn);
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
      })),
    });
    session.conversation = session.journal ? journalledConversation(session.journal, conversation) : conversation;

    if (this.liveWordsProvider) {
      // The connection opened for this call at its voice webhook, if there is one still good (`SttPreopener`).
      const provider = this.sttPreopener ? this.sttPreopener.forCall(session.callSid) : this.liveWordsProvider;
      session.liveWords = new LiveWords(this.fromTranscriber(session, provider), {
        label: session.callId,
        onWords: () => this.liveWordsHeard(session),
      });
    }
    if (this.answers.endpoint === 'own') {
      session.ownModels = this.turnModels?.forOwnCall?.() ?? null;
      if (!session.ownModels) this.logger.warn(`Call ${session.callId}: AI_REALTIME_ENDPOINT=own, but the turn models are not loaded: turns open on the live words alone`);
      if (session.liveWords) this.armSttHealth(session);
    } else if (this.turnModels?.forCall) {
      session.turnModels = this.turnModels.forCall(
        () => session.callerAudioMs,
        (window) => this.sileroWindow(session, window.endMs, window.probability),
      );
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
    // Torn down: nobody is on the line to hear it. A save asked for after a reply that spoke first, whose end came
    // just after the hang-up, was asked for all the same (a fuzzed call with our own turn ends, seed 554).
    if (session.closed) return;
    this.logEvent(session, CallEventType.REPLY_REQUESTED, {
      reason: request.reason ?? 'unspecified',
      ...(request.toolChoice ? { toolChoice: request.toolChoice } : {}),
      ...(oneOff ? { instructions: oneOff } : {}),
      ...detail,
    });
    // A reply is being asked for now: one kept back from before the caller's latest turn is no longer the one to say.
    this.dropWithheld(session);
    // Nor is one made ahead of time, if it has not been released by now: this is the reply the turn gets.
    if (pendingPrediction(session.prediction)) this.toPrediction(session, { type: 'invalidate', reason: 'not the reply this turn gets' });
    // One being said early is stopped where they have heard it to: two replies are never said at once.
    if (saidEarly(session.prediction)) this.toPrediction(session, { type: 'retract', reason: 'not the reply this turn gets' });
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
        // The next reply is told the caller never heard it (`ActionNoteOptions.unheard`). Not a goodbye's stale reply.
        if (effect.why !== 'ending') session.unheardReplies.push(effect.responseId);
        session.droppedReplies.add(effect.responseId);
        return;

      case 'playback.done':
        // No more audio or words will come for what it said: whatever of it has played out is final.
        this.toPlayback(session, { type: 'response.done', responseId: effect.responseId });
        if (session.droppedReplies.delete(effect.responseId)) this.forgetUnheard(session, effect.responseId);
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
        // The caller broke off mid-sentence, is spelling their name, or has
        // answered a question people think over. No filler covers the wait:
        // the pause is theirs, and a sound from the receptionist would land
        // on the rest of what they say.
        const asking = session.asking;
        if (!asking?.words) return;
        const { reply, words } = asking;
        const wait = this.waitForMore(session, reply.state, words) ?? { ms: UNFINISHED_WAIT_MS, why: 'broke off' as const };
        if (wait.why === 'broke off') {
          this.logger.log(`Call ${session.callId}: the caller broke off at "${words.text}"; giving them ${wait.ms}ms to go on`);
          this.logEvent(session, CallEventType.OVERLAP_DECIDED, { said: words.text, by: 'word lists', decision: 'wait', why: 'broke off mid-sentence: given a moment to go on', unfinished: true, waitMs: wait.ms });
        } else {
          this.logger.log(`Call ${session.callId}: the caller said "${words.text}" (${wait.why}); giving them ${wait.ms}ms to go on`);
          this.logEvent(session, CallEventType.OVERLAP_DECIDED, {
            said: words.text,
            by: 'word lists',
            decision: 'wait',
            why: wait.why === 'spelling' ? 'spelling their name: given a moment to go on' : 'an answer people stop and think over: given a moment to go on',
            ...(wait.why === 'spelling' ? { spelling: true } : { patience: true }),
            waitMs: wait.ms,
          });
        }
        session.broken = { reply, words, why: wait.why };
        return;
      }

      case 'no.reply': {
        if (effect.why === 'unintelligible') {
          this.notCaught(session);
          return;
        }
        // The turn gets no reply of its own: a reply kept back for it is still the one to say.
        this.releaseWithheld(session);
        // And nothing in it waits for an answer: the turn after it does not quote it (`unansweredBefore`).
        if (session.turnKey !== null) session.passed.add(session.turnKey);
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
        if (session.judging?.plan) this.adoptPlan(session, session.judging.plan, session.callerTurn);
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
      // Also while the line is loud with them and OpenAI has not said so yet: its word comes some 400 ms after
      // they begin, and a wait that runs out in that time used to end with a reply over what they went on to say.
      const busy = isCallerSpeaking(session.floor) || isHolding(session.floor) || isSounding(session.floor);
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
        // Asked for before the caller's words were here, and they have come since: the save is of those.
        if (first && !first.words.text.trim()) first.words = this.turnWords(session) ?? first.words;
        // A name is saved as the name that was said back: told to save the words, the model kept "It's travel." as a note (579edadd).
        const instructions = first?.name
          ? saveNameInstructions(first.name)
          : first?.nameAsHeard
            ? saveHeardNameInstructions(first.words.text)
            : saveAfterInstructions(first?.words.text ?? '', first?.recover === true);
        this.send(session, tag, this.rightNow(session, { reason, toolChoice: 'required', instructions }), instructions);
        return;
      }

      case 'callerWords': {
        const again = session.rewording;
        if (!again) return;
        const { pinned, text, kind: said, other, needsReply } = again;
        const options: ActionNoteOptions = { ...pinned.options, callerJustSaid: { text, kind: said, ...(other ? { other } : {}) } };
        const unheard = this.takeUnheard(session);
        this.note(session, 'state', buildActionNote(pinned.state, unheard ? { ...options, unheard } : options), { pinned: true, action: pinned.state.nextAction });
        session.pinned = { ...pinned, options };
        this.logger.log(`Call ${session.callId}: the caller said "${text}" (${said}); asking for the reply again with their words`);
        const oneOff = replyInstructions(pinned.state, { text, kind: said }, session.saidSorry);
        // Without tools for a line that only needs a reply; with them for one that may hold a detail after all.
        // A line the transcripts disagree on keeps its tools: what the model heard may be a detail.
        const asked: ResponseRequest = needsReply && !other ? { reason, toolChoice: 'none' } : { reason };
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

      case 'notCaught':
        // Only where no recording of the line is ready (`notCaught`).
        exact(exactLineInstructions(NOT_CAUGHT_LINE));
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
    // A reply said early for the turn before this one, and never taken as that turn's reply: this turn has overtaken it.
    const early = saidEarly(session.prediction);
    if (early && early.turn <= session.callerTurn) this.toPrediction(session, { type: 'retract', reason: 'another turn' });
    // What they heard of a reply said early and stopped: the turn it was said in is in the conversation now, and this comes after it.
    for (const heard of session.heardEarly.splice(0)) session.conversation?.addAssistantMessage?.(heard);
    this.endpointTurnEnded(session);
    session.turnModelsOfTurn = session.turnModels?.turnEnded(session.callerAudioMs) ?? null;
    // The turn before this one, if no reply has been asked for since it ended: its reply was held for its words,
    // or for the rest of a sentence, and this turn's reply takes its place (`startTurn` in the reply machine).
    // Its words are this turn's to answer too. Not words said over the receptionist, which are answered or let
    // go on their own; not a turn let pass on purpose (`passed`); and not one whose reply is on its way, which
    // is still that turn's answer unless this one needs another. The start of a sentence they broke off is among
    // them: this turn quotes it from `carried`, set just below, and the turn after, if this one goes unanswered
    // too, from here.
    const before = session.turnKey;
    if (before !== null && before !== itemId && !isOverlap(session.floor, before) && !session.passed.has(before) && !askedSinceTurn(session.reply)) {
      session.unansweredBefore.set(itemId, [...(session.unansweredBefore.get(before) ?? []), before].slice(-UNANSWERED_TURNS_MAX));
    } else if (before !== null && before !== itemId && !isOverlap(session.floor, before) && !session.passed.has(before) && session.heardReplyKnew < (session.turnOfItem.get(before) ?? Infinity)) {
      // Its reply is on its way and the caller has heard none of it. If this turn needs a reply of its own, that one
      // takes its place, and must answer both: on a real call (151e1a32) "No, no, no." to the read-back lost its reply
      // that way, and the turn after it was answered without it. A sound of thinking leaves the reply on its way to be
      // said (`replyOnItsWay`).
      session.replyOnItsWay.set(itemId, before);
    }
    session.turnKey = itemId;
    // The stretch of audio the turn detector just reported is this turn's, unless it named another item.
    const span = session.heardSpan;
    session.heardSpan = null;
    if (span && (span.itemId === undefined || span.itemId === itemId)) {
      session.turnSpans.set(itemId, { fromMs: span.fromMs, toMs: span.toMs });
      if (span.spokenMs !== undefined) session.turnSpoken.set(itemId, span.spokenMs);
      session.turnEndedAtMs = span.toMs;
    }
    // The speech this turn holds began at the first onset since the last turn.
    // Counted here as the reply machine counts it just below: the turn this item is.
    session.turnOfItem.set(itemId, session.callerTurn + 1);
    session.turnCommittedAt.set(itemId, Date.now());
    if (session.liveWords?.isStalled) session.liveStalledTurns.add(itemId);
    session.liveSince = speechBeganAt(session.floor) ?? Date.now() - LIVE_WORDS_LOOKBACK_MS;
    if (this.keepsLiveLines(session)) session.turnSince.set(itemId, session.liveSince);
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
    // OpenAI has ended the turn: a reply made ahead for it need not wait for the turn's reply to be decided.
    this.releaseEarly(session);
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
    const issued = session.plansOn.get(turn) ?? [];
    session.plansOn.delete(turn);
    const finishOnly = session.finishAsked.delete(turn);
    if (turn < 1 || isEnding(session.reply)) return;
    const heard = questionsHeardOn(session.transcript, turn);
    const about = (topic: Topic | undefined) => [topic, topic ? ASKED_AS_ONE[topic] : undefined].some((wanted) => wanted !== undefined && heard?.has(wanted));

    // A turn can be counted as an ask of two questions: the one its state was read under, and the one a save
    // on it led to. The caller heard the second at most. On a real call (116f03e7) the vehicle was "asked" on
    // the turn they gave the street, where the reply asked which part of the street; asked aloud twice after
    // that, it was given up as asked three times, on the turn they answered it. The first is taken back unless
    // it is what they heard. Plain questions only: the request for more of a location and the check of a
    // detail keep counts of their own, which say when to stop asking, and safety advice becomes due again.
    for (const earlier of issued) {
      if (earlier.action === plan?.action || !PLAIN_ASK.test(earlier.action) || about(earlier.topic)) continue;
      this.takeBack(session, earlier.action, turn);
    }

    if (!plan?.topic || !COUNTED_ASK.test(plan.action)) return;
    // All they were asked on the turn was to finish their sentence ("Sorry, the what?"): that is no asking of
    // the plan's question, whether or not they heard it out.
    if (finishOnly && !about(plan.topic)) {
      this.takeBack(session, plan.action, turn);
      return;
    }
    // Still being said: whether they hear the question is not known yet.
    if (replyBeingSaid(session.playback)) return;
    // A question in words the lists do not know counts as put: left out, a
    // model that keeps asking that way would never run out of asks.
    if (heard && (heard.has('unplaced') || about(plan.topic))) return;
    this.takeBack(session, plan.action, turn);
  }

  /**
   * One frame of the caller's audio, for the gateway's own end-of-turn
   * detector. In the quiet after speech it is given the live transcriber's
   * words for the stretch as they stand, placed by where they lie in the
   * audio: what it makes of the quiet depends on them.
   */
  private hearEndpoint(session: RealtimeCallSession, atMs: number, rms: number, ms: number): void {
    const before = session.endpoint;
    if (before.open && before.startedAtMs !== null && before.band !== 'sure' && session.liveWords) {
      const placed = session.liveWords.between(before.startedAtMs - 200, atMs + ms);
      const text = placed?.text ? inLatinScript(placed.text) : null;
      const words = text ? { text, settled: placed!.final, utteranceEnd: false } : null;
      if ((words?.text ?? '') !== (before.words?.text ?? '') || (words?.settled ?? false) !== (before.words?.settled ?? false)) {
        session.endpointWordsAtMs = atMs;
        this.toEndpoint(session, { type: 'words', words });
      }
    }
    this.toEndpoint(session, { type: 'frame', atMs, rms, ms });
    // Still speaking, and what they have said so far has read as a whole answer for a moment: a reply is made on it now.
    const now = session.endpoint;
    if (this.answers.predict === 'speech' && now.open && now.band === 'wait' && now.words && atMs - session.endpointWordsAtMs >= PREDICT_STEADY_MS && atMs - session.endpointWordsAtMs < PREDICT_STEADY_MS + ms) {
      if (shapeOf(now.action, now.words) === 'whole') this.predict(session);
    }
    this.releaseEarly(session);
  }

  /** Steps the detector, and keeps what it says of the stretch of speech now open. */
  private toEndpoint(session: RealtimeCallSession, event: EndpointEvent): void {
    const next = stepEndpoint(session.endpoint, event);
    session.endpoint = next.state;
    for (const effect of next.effects) {
      if (effect.type === 'speech') {
        session.endpointSaid = null;
        session.endpointWentOn = null;
        // A new stretch of speech: a reply made ready in the one before, and not said, was made for less than they are saying.
        const waiting = pendingPrediction(session.prediction);
        if (waiting && waiting.epoch !== effect.epoch) this.toPrediction(session, { type: 'invalidate', reason: 'new speech' });
        this.wentOnOverEarly(session, 'new speech');
      } else if (effect.type === 'endpoint' && effect.band !== 'wait') {
        session.endpointSaid = { band: effect.band, at: Date.now(), quietMs: effect.quietMs, shape: effect.shape };
        this.predict(session);
      } else if (effect.type === 'resumed') {
        // They went on: whatever it had said of the stretch was early.
        session.endpointSaid = null;
        session.endpointWentOn = effect.afterQuietMs;
        this.toPrediction(session, { type: 'invalidate', reason: 'caller went on' });
        this.wentOnOverEarly(session, 'caller went on');
      } else if (effect.type === 'closed' && effect.by === 'quiet') {
        session.endpointSaid = null;
        session.endpointWentOn = null;
      }
    }
  }

  /* ------------------------------------------------------------------------ */
  /*  Replies made ahead of time (kernel/prediction.ts)                       */
  /* ------------------------------------------------------------------------ */

  /**
   * The detector takes the caller to have finished, or nearly: if what they
   * said answers the question on the table and the question after it is
   * known, the reply that asks it is made now, outside the conversation, and
   * kept back. It is the same reply the turn would get once it has ended
   * (`speak-first`), made of the same instructions: a second or so earlier.
   */
  private predict(session: RealtimeCallSession): void {
    if (this.answers.predict === 'off' || !this.speakFirst || !session.conversation?.predict) return;
    const state = session.pinned?.state;
    const text = session.endpoint.words?.text.trim();
    if (!state?.ifAnswered || !text || NOT_PREDICTED.test(state.nextAction)) return;
    const quoted = readTurn(text);
    const reply: TurnReply = { reason: 'caller-turn', options: { reason: 'caller-turn' }, callerTurn: session.callerTurn + 1, state, plan: session.activePlan };
    const facts = this.askFacts(session, reply, quoted);
    if (!facts.speakFirst || facts.unfinished || facts.hesitation) return;
    this.toPrediction(session, {
      type: 'predict',
      at: Date.now(),
      epoch: session.endpoint.epoch,
      turn: session.callerTurn + 1,
      basis: { text: quoted.text, action: state.nextAction, sample: state.ifAnswered.sample, name: null },
      // Not while anything else is being said or made, nor once the call is ending: a reply of its own is not what comes next.
      blocked: session.closed || isEnding(session.reply) || areToolsRunning(session.reply) || isResponding(session.reply) || isPlaying(session.playback),
    });
  }

  /** Steps the prediction machine and carries out what it asks. Gives the effects, for a caller that needs to know what was decided. */
  private toPrediction(session: RealtimeCallSession, event: PredictionEvent): PredictionEffect[] {
    const next = stepPrediction(session.prediction, event);
    session.prediction = next.state;
    for (const effect of next.effects) this.afterPrediction(session, effect);
    return next.effects;
  }

  private afterPrediction(session: RealtimeCallSession, effect: PredictionEffect): void {
    switch (effect.type) {
      case 'ask': {
        const state = session.pinned?.state;
        const conversation = session.conversation;
        if (!state || !conversation?.predict) {
          this.toPrediction(session, { type: 'invalidate', reason: 'failed' });
          return;
        }
        const quoted = readTurn(effect.basis.text);
        const instructions = this.rightNow(session, { instructions: speakFirstInstructions(effect.basis.text, effect.basis.sample) }).instructions ?? '';
        // Everything the reply is made from: the state of the call as the caller's answer finds it, and their words.
        const tag = conversation.predict({
          instructions,
          input: [
            { role: 'system', text: buildActionNote(state, { beforeSave: true, callerJustSaid: quoted }) },
            { role: 'user', text: effect.basis.text },
          ],
        });
        session.predicted.set(tag, {
          generationId: effect.generationId,
          turn: session.callerTurn + 1,
          audio: [],
          text: '',
          responseId: `${PREDICTION_PREFIX}${tag}`,
          itemId: `${PREDICTION_PREFIX}${tag}${PREDICTION_AUDIO}`,
          released: false,
          early: false,
          adopted: false,
          releasedAt: null,
          done: false,
          finished: false,
          played: null,
        });
        this.logger.log(`Call ${session.callId}: a reply to "${effect.basis.text}" is being made ahead of the end of the turn (${tag})`);
        this.toPrediction(session, { type: 'asked', generationId: effect.generationId, tag });
        return;
      }

      case 'cancel':
        if (effect.tag === null) return;
        session.conversation?.cancelPrediction?.(effect.tag);
        session.predicted.delete(effect.tag);
        return;

      case 'release': {
        const made = session.predicted.get(effect.tag);
        const asked = session.releasing;
        const handlers = session.modelHandlers;
        if (effect.early) {
          // Ahead of the check: its sound goes out now, and it is nobody's reply until the turn's reply is decided (`adopt`).
          if (!made || !handlers) return;
          made.released = true;
          made.early = true;
          made.releasedAt = Date.now();
          this.logger.log(`Call ${session.callId}: the reply made ahead (${effect.tag}) is said now, before the turn's reply has been decided`);
          if (made.text) handlers.onSpokenText(made.itemId, made.text);
          const kept = made.audio;
          made.audio = [];
          for (const chunk of kept) handlers.onAudio(made.itemId, chunk);
          return;
        }
        if (!made || !asked || !handlers) return;
        this.logEvent(session, CallEventType.REPLY_REQUESTED, {
          reason: 'speak-first',
          toolChoice: 'none',
          instructions: asked.instructions,
          ...asked.detail,
          predicted: true,
          aheadMs: effect.aheadMs,
        });
        this.dropWithheld(session);
        session.lastRequested = { reason: 'speak-first', toolChoice: 'none', tag: asked.tag };
        session.timing?.replies.push({ reason: 'speak-first', tag: asked.tag, requestedAt: Date.now() });
        made.released = true;
        made.adopted = true;
        made.releasedAt = Date.now();
        // From here it is a reply like any other: started, heard as text and sound, and done.
        handlers.onResponseStarted(made.responseId, true, 'speak-first', asked.tag);
        if (made.text) handlers.onSpokenText(made.itemId, made.text);
        const kept = made.audio;
        made.audio = [];
        for (const chunk of kept) handlers.onAudio(made.itemId, chunk);
        return;
      }

      case 'adopt': {
        // Said early, and it is what this turn's reply would have been: it is that reply from here.
        const made = session.predicted.get(effect.tag);
        const asked = session.releasing;
        const handlers = session.modelHandlers;
        if (!made || !asked || !handlers) return;
        const releasedAt = made.releasedAt ?? Date.now();
        this.logEvent(session, CallEventType.REPLY_REQUESTED, {
          reason: 'speak-first',
          toolChoice: 'none',
          instructions: asked.instructions,
          ...asked.detail,
          predicted: true,
          early: true,
          saidMsAgo: Date.now() - releasedAt,
        });
        this.dropWithheld(session);
        session.lastRequested = { reason: 'speak-first', toolChoice: 'none', tag: asked.tag };
        session.timing?.replies.push({ reason: 'speak-first', tag: asked.tag, requestedAt: releasedAt, audioAt: releasedAt });
        made.early = false;
        made.adopted = true;
        handlers.onResponseStarted(made.responseId, true, 'speak-first', asked.tag);
        // What a reply's first sound does as it goes out, which this one's did before it was anyone's reply.
        session.heardReplyKnew = Math.max(session.heardReplyKnew, session.callerTurn);
        if (coversSilence(session.reply) && mayAnswer(session.reply, made.responseId)) this.toReply(session, { type: 'reply.heard', responseId: made.responseId });
        // No more of it is to come: nothing will say that the turn's reply has reached them, so it is said here.
        if (made.done || effect.played) {
          const endedAt = turnEndedAt(session.reply);
          const last = lastSoundAt(session.floor);
          if (endedAt !== null) session.latencies.push(Math.max(0, releasedAt - endedAt));
          if (last !== null) {
            session.heardAfter.push(Math.max(0, releasedAt - last));
            this.toFloor(session, { type: 'wait.over' });
          }
          this.toReply(session, { type: 'reply.reached' });
        }
        if (effect.played && made.played) {
          const heard = made.played.heard;
          if (heard) session.conversation?.addAssistantMessage?.(heard);
          made.finished = true;
          session.predicted.delete(effect.tag);
          handlers.onResponseDone({ id: made.responseId, status: made.done ? 'completed' : 'cancelled', toolCalls: [] });
        }
        return;
      }

      case 'retract': {
        const made = session.predicted.get(effect.tag);
        if (!made) return;
        made.early = false;
        this.logger.log(`Call ${session.callId}: the reply said early (${effect.tag}) is not this turn's reply after all: ${effect.reason}`);
        if (made.played) {
          // Its playing is over already: what they heard of it is the receptionist's own words.
          session.predicted.delete(effect.tag);
          this.recordHeard(session, made.played.heard, made.turn);
          return;
        }
        // Stopped where they have heard it to; what that leaves is settled as for any item (`predictionSettled`).
        this.toPlayback(session, { type: 'stop', reason: 'stale', only: made.itemId });
        return;
      }

      case 'forward':
        // Its sound is passed on where it arrives (`predictionAudio`).
        return;

      case 'finish': {
        const made = session.predicted.get(effect.tag);
        if (!made || made.finished || !made.released) return;
        made.finished = true;
        session.modelHandlers?.onResponseDone({ id: made.responseId, status: 'completed', toolCalls: [] });
        return;
      }

      case 'outcome': {
        const said: PredictionOutcome = {
          outcome: effect.outcome,
          ...(effect.reason ? { reason: effect.reason } : {}),
          ...(effect.aheadMs !== undefined ? { aheadMs: effect.aheadMs } : {}),
          phase: effect.phase,
          ...(effect.early ? { early: true as const } : {}),
        };
        if (effect.outcome === 'discarded') this.logger.log(`Call ${session.callId}: the reply made ahead for "${effect.basis.text}" was thrown away: ${effect.reason ?? ''}`);
        session.predictionOutcome = { ...said, turn: effect.turn };
        this.timePrediction(session);
        return;
      }
    }
  }

  /** Puts what became of a prediction beside the timing of the turn it was made for, once that turn has one. */
  private timePrediction(session: RealtimeCallSession): void {
    const outcome = session.predictionOutcome;
    if (!outcome || !session.timing || session.timing.turn !== outcome.turn) return;
    const { turn: _turn, ...said } = outcome;
    session.timing.prediction = said;
    session.predictionOutcome = null;
  }

  /**
   * The turn has ended and the reply it gets is the one that asks the next
   * question first. If that reply was made ahead of time and still holds, it
   * is said from what was kept; true then. It holds when the question on the
   * table and the one after it are those it was made for, and the caller's
   * finished line says what it was made from (`sameInformation`): anything
   * added or taken back, and the reply is made afresh from all they said.
   */
  private releasePrediction(session: RealtimeCallSession, asked: { tag: string; instructions: string; detail: ReplyDetail }, turn: number, state: IntakeSnapshot, said: string): boolean {
    const early = saidEarly(session.prediction);
    const waiting = early ?? pendingPrediction(session.prediction);
    if (!waiting) return false;
    const same = sameInformation(waiting.basis.text, said);
    // The same answer, or that answer finished off ("It's a Honda", "It's a Honda Civic."). One already being heard
    // is not stopped for a difference of spelling between two transcribers either.
    const answers = replyStillAnswers(waiting.basis.text, said, early !== null);
    // A reply of the model's is still being made (the save for the turn before, a reply not yet done): asked for
    // in the ordinary way, this one would wait its turn behind that. Said now, the two would be sent at once, one
    // voice over the other (a simulated call, seed 594). It is given up, and the ordinary request waits as it should.
    const verdict: 'holds' | DiscardReason = isResponding(session.reply)
      ? 'another reply under way'
      : waiting.basis.action !== state.nextAction
        ? 'not the reply this turn gets'
        : waiting.basis.sample !== state.ifAnswered?.sample
          ? 'another question follows'
          : answers
            ? 'holds'
            : same === 'extension'
              ? 'more was said'
              : 'different words';
    session.releasing = asked;
    try {
      return this.toPrediction(session, { type: 'validate', at: Date.now(), turn, verdict }).some((effect) => effect.type === 'release' || effect.type === 'adopt');
    } finally {
      session.releasing = null;
    }
  }

  /**
   * The guarded early release (`release: 'guarded'`). A reply made ahead of
   * time, some of whose sound is here, is said before the turn's reply has
   * been decided, when either:
   *
   *   - the gateway's own detector is sure the caller has finished, and they
   *     have been quiet EARLY_QUIET_MS: OpenAI has not ended the turn yet; or
   *   - OpenAI has ended the turn, and the turn is an ordinary one still
   *     waiting for its reply: the state read and the wait for the turn's
   *     words are not waited for.
   *
   * Either way the caller's words as they stand must be what it was made
   * for, nothing else may be sounding, being made or owed, and its words
   * must pass the guardrails. It is nobody's reply yet: when the turn's
   * reply is decided it is checked like any prediction, and adopted as that
   * reply or stopped where they have heard it to (`releasePrediction`).
   * If they go on speaking before their turn has ended, it is stopped at
   * once (`wentOnOverEarly`). Called on every frame of the caller's audio,
   * as sound of a prediction arrives, and as a turn ends.
   */
  private releaseEarly(session: RealtimeCallSession): void {
    if (this.answers.release !== 'guarded') return;
    const waiting = pendingPrediction(session.prediction);
    if (!waiting || waiting.tag === null) return;
    const made = session.predicted.get(waiting.tag);
    if (!made || made.audio.length === 0 || !made.text.trim()) return;
    if (session.closed || isEnding(session.reply) || areToolsRunning(session.reply) || isResponding(session.reply) || isOwed(session.reply)) return;
    if (isPlaying(session.playback) || isHolding(session.floor)) return;
    let words: string | undefined;
    if (session.callerTurn < waiting.turn) {
      // Their turn has not ended by OpenAI's account: our own detector's word is taken, once it is sure.
      const now = session.endpoint;
      if (!now.open || now.band !== 'sure' || now.epoch !== waiting.epoch || now.lastVoicedAtMs === null) return;
      if (session.callerAudioMs - now.lastVoicedAtMs < EARLY_QUIET_MS || isSounding(session.floor)) return;
      words = now.words?.text;
    } else {
      const key = session.turnKey;
      if (session.callerTurn !== waiting.turn || key === null || askedSinceTurn(session.reply)) return;
      if (isOverlap(session.floor, key) || overlapsWaiting(session.floor) || session.passed.has(key) || isCallerSpeaking(session.floor)) return;
      words = this.turnWords(session)?.text;
    }
    if (!words || !replyStillAnswers(waiting.basis.text, words)) return;
    if (waiting.basis.action !== session.pinned?.state.nextAction) return;
    const verdict = checkReply(made.text, { allowPricing: session.pricingAllowed });
    if (!verdict.ok && verdict.violations.some((violation) => violation.code !== 'too_long')) return;
    this.toPrediction(session, { type: 'release.early', at: Date.now() });
  }

  /** The caller turn a reply made ahead of time was made for, by its item; 0 for any other item. */
  private predictedTurn(session: RealtimeCallSession, key: string): number {
    if (!key.startsWith(PREDICTION_PREFIX)) return 0;
    for (const made of session.predicted.values()) if (made.itemId === key) return made.turn;
    return 0;
  }

  /** The caller is speaking again before their turn has ended: a reply said early was made for less than they are saying, and is stopped. */
  private wentOnOverEarly(session: RealtimeCallSession, reason: DiscardReason): void {
    const early = saidEarly(session.prediction);
    if (early && session.callerTurn < early.turn) this.toPrediction(session, { type: 'retract', reason });
  }

  /**
   * What the caller heard of a reply the conversation never had goes into it
   * as the receptionist's own words: now, if the turn it was said for is in
   * the conversation, and after that turn otherwise (`callerTurn`).
   */
  private recordHeard(session: RealtimeCallSession, heard: string, turn: number): void {
    if (!heard) return;
    if (session.callerTurn >= turn) session.conversation?.addAssistantMessage?.(heard);
    else session.heardEarly.push(heard);
  }

  /** Sound of a prediction: kept back, or passed straight on once it has been released. */
  private predictionAudio(session: RealtimeCallSession, tag: string, chunk: Buffer): void {
    const made = session.predicted.get(tag);
    if (!made) return;
    const through = this.toPrediction(session, { type: 'audio', tag }).some((effect) => effect.type === 'forward');
    if (through && made.released) session.modelHandlers?.onAudio(made.itemId, chunk);
    else {
      made.audio.push(chunk);
      this.releaseEarly(session);
    }
  }

  private predictionText(session: RealtimeCallSession, tag: string, text: string): void {
    const made = session.predicted.get(tag);
    if (!made) return;
    made.text = text;
    if (made.released) session.modelHandlers?.onSpokenText(made.itemId, text);
  }

  /**
   * A released prediction has been said, or stopped. The conversation never
   * had it: what the caller heard of it is added now as the receptionist's
   * own words, so the model carries on from it. Stopped while it was still
   * being made, the rest is not made, and its response is ended as one cut
   * short is.
   */
  private predictionSettled(session: RealtimeCallSession, item: ReplySettledEffect): void {
    const entry = [...session.predicted].find(([, made]) => made.itemId === item.key);
    if (!entry) return;
    const [tag, made] = entry;
    const heard = (item.stopped ? heardPortion(item.text, item.bytesPlayed, item.bytesReceived) : item.text).trim();
    if (made.early) {
      // Said early, and over before the turn's reply was decided: it waits for that as it is (`adopt`, `retract`).
      made.played = { heard };
      if (!made.done) session.conversation?.cancelPrediction?.(tag);
      this.toPrediction(session, { type: 'settled', generationId: made.generationId });
      return;
    }
    this.recordHeard(session, heard, made.turn);
    if (made.adopted && !made.finished) {
      made.finished = true;
      session.conversation?.cancelPrediction?.(tag);
      session.modelHandlers?.onResponseDone({ id: made.responseId, status: 'cancelled', toolCalls: [] });
    } else if (!made.adopted && !made.done) {
      // Never anyone's reply: the rest of it is not made.
      session.conversation?.cancelPrediction?.(tag);
    }
    session.predicted.delete(tag);
    this.toPrediction(session, { type: 'settled', generationId: made.generationId });
  }

  /** OpenAI has ended the caller's turn: what the detector had said of it by now is kept for the turn's timing, and its stretch is closed. */
  private endpointTurnEnded(session: RealtimeCallSession): void {
    if (this.answers.endpoint === 'off') return;
    const said = session.endpointSaid;
    session.endpointOfTurn = said
      ? { band: said.band, quietMs: said.quietMs, beforeMs: Date.now() - said.at, shape: said.shape, ...(session.endpointWentOn !== null ? { wentOnAfterMs: session.endpointWentOn } : {}) }
      : null;
    session.endpointSaid = null;
    session.endpointWentOn = null;
    this.toEndpoint(session, { type: 'turn.ended', atMs: session.callerAudioMs });
  }

  /** The backend issued `plan` on caller turn `turn`: the call goes by it from here, and its ask is counted on that turn (`plansOn`). */
  private adoptPlan(session: RealtimeCallSession, plan: NextActionPlan, turn: number): void {
    session.activePlan = plan;
    if (this.answers.endpoint !== 'off') this.toEndpoint(session, { type: 'question', action: plan.action });
    if (!COUNTED_ASK.test(plan.action)) return;
    const issued = session.plansOn.get(turn);
    if (!issued) session.plansOn.set(turn, [{ action: plan.action, ...(plan.topic ? { topic: plan.topic } : {}) }]);
    else if (!issued.some((earlier) => earlier.action === plan.action)) issued.push({ action: plan.action, ...(plan.topic ? { topic: plan.topic } : {}) });
  }

  /** Takes back the ask counted for `action` on `turn`, once. */
  /**
   * What the two transcripts of the caller's latest turn disagree on, for a
   * save or a confirmation the model is making on it: the details among
   * `slots` that they do not both bear out, and whether they disagree on a
   * yes or a no. Null when they are not in dispute. Nothing here says which
   * is right: the judge reads the same text, not the audio, and how sure a
   * transcriber says it is decides nothing.
   */
  private disputeOf(session: RealtimeCallSession, slots: Readonly<Record<string, unknown>>): { fields: string[]; answer: boolean } | null {
    const key = session.turnKey;
    if (key === null || isOverlap(session.floor, key)) return null;
    const hearing = this.hearingOfTurn(session, key);
    if (!hearing.disputed) return null;
    const fields = fieldsInDispute(slots, hearing, NOT_TAKEN_ON_ONE_READING);
    for (const field of fields) session.heldBack.add(`${session.callerTurn}:${field}`);
    const answer = answerInDispute(hearing);
    if (fields.length > 0 || answer) {
      this.logger.log(
        `Call ${session.callId}: two transcripts of the turn disagree ("${hearing.openai ?? ''}" / "${hearing.live ?? ''}")${fields.length > 0 ? `; ${fields.join(', ')} kept as not clearly heard` : ''}${answer ? '; a yes or no on it is not taken' : ''}`,
      );
    }
    return { fields, answer };
  }

  /**
   * The session's transcript of a turn has come, and with the live
   * transcriber's settled words it makes two readings that disagree; the
   * model saved on the turn before that was known (the live words are here
   * as the turn ends, the transcript half a second later). What it saved
   * that the two do not both bear out is kept as not clearly heard from
   * here, as it would have been had the save come after (`disputeOf`).
   * Only while the turn is still the caller's latest: once they have spoken
   * again they may have confirmed it, or put it right.
   */
  private holdBackSaved(session: RealtimeCallSession, turn: number | undefined, hearing: TurnHearing): void {
    if (turn === undefined || turn !== session.callerTurn || !hearing.disputed || !hearing.openai || !hearing.live) return;
    if (!session.businessId || !session.callId || session.closed || isEnding(session.reply)) return;
    const saved = session.savedOn.get(turn);
    if (!saved) return;
    const fields = fieldsInDispute(saved, hearing, NOT_TAKEN_ON_ONE_READING).filter((field) => !session.heldBack.has(`${turn}:${field}`));
    if (fields.length === 0) return;
    for (const field of fields) session.heldBack.add(`${turn}:${field}`);
    const { businessId, callId } = session;
    const op: IntakeOperation = { kind: 'heard_two_ways', fields: fields as Extract<IntakeOperation, { kind: 'heard_two_ways' }>['fields'], readings: [hearing.openai, hearing.live] };
    this.logger.log(`Call ${callId}: the transcript of turn ${turn} ("${hearing.openai}") disagrees with the live words ("${hearing.live}") it was saved from; ${fields.join(', ')} kept as not clearly heard`);
    void this.enqueue(session, async () => {
      const result = await session.services.callSession.applyIntakeOperation(businessId, callId, op, { callerTurn: turn, judge: false });
      // The plan has changed behind the model: it is told when the caller can be spared a reply under the old one.
      this.judged(session, result, hearing.selected ?? '');
    });
  }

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
    // The caller's words on the turn, where they are here already (the live transcriber's, as the turn ends):
    // given to the backend with the read, which reads them for what they settle BEFORE it chooses what to do
    // next. Read after the reply was chosen, "I don't know" was followed by the same question (d16a64b4).
    const said = isOrdinary(session.reply, turn) ? this.turnWords(session) : undefined;
    if (said && session.turnKey !== null) session.wordsRead.add(session.turnKey);
    const heard = said ? { callerSaid: said.text, ...(said.other ? { callerSaidOther: said.other } : {}) } : {};
    this.enqueue(session, () =>
      session.services.callSession.applyIntakeOperation(businessId, callId, { kind: 'state' }, { callerTurn, ...heard }),
    )
      .then((result) => {
        // The backend's share of the wait, the queue ahead of it included.
        const timing = session.timing;
        if (reason === 'caller-turn' && timing && timing.turn === callerTurn && timing.stateMs === undefined) timing.stateMs = Date.now() - timing.endedAt;
        // Once the call is ending, only the goodbye is wanted.
        if (session.closed || isEnding(session.reply)) return;
        const ended = Boolean(result?.ended);
        if (!ended && result?.plan) this.adoptPlan(session, result.plan, callerTurn);
        const state = result?.output.state as IntakeSnapshot | undefined;
        const reply: TurnReply = { reason, options: this.withAnswerTaken(options, state, said), callerTurn, state, plan: result?.plan ?? null };
        // The caller's own words on their latest turn. Words said over the
        // receptionist are the overlap's to quote.
        const words = isOrdinary(session.reply, turn) ? this.turnWords(session) : undefined;
        const key = session.turnKey;
        // A running text that reads as a whole answer: the settled words are waited for (`awaitsSettledWords`).
        const settling = key !== null && !transcribed(session.transcript, key) && this.awaitsSettledWords(session, reply, words);
        if (settling && key !== null && session.settling?.key !== key) session.settling = { key, since: Date.now() };
        this.toReplyAbout(session, reply, words, {
          type: 'state.ready',
          turn,
          ended,
          hasState: Boolean(reply.state),
          key,
          // Transcribed already, or failed: nothing to wait for.
          wordsIn: key !== null && (transcribed(session.transcript, key) || (session.liveText.has(key) && !settling)),
          // With no filler recorded there is nothing to cover the wait: on a real
          // call (fe228d39) the recordings had failed at start-up, and every reply
          // came about 400 ms later into plain silence.
          fillersEmpty: (this.fillers as { size?: number } | undefined)?.size === 0,
          voiced: key !== null && (session.turnVoiced.get(key) ?? 0) >= LISTENED_TO_VOICED_MS,
          // The words are in and there are none: a turn that gets no reply, as when the wait for them finds none.
          ...(isOrdinary(session.reply, turn) ? this.wordless(session, key, reply, words) : {}),
          ask: this.askFacts(session, reply, words),
        });
      })
      .catch((error: unknown) => this.abandon(session, 'the caller turn', error));
  }

  /**
   * A turn's options, once the backend has read the caller's words with the
   * turn's state. Where the words settled something by themselves (a yes to
   * the number, "I don't know", the kind of vehicle), the reply is told the
   * answer is taken (`answered`), as it is for a yes the judge found: the
   * model then does not save it again or ask it again. Not for a line that
   * wants a reply of its own (a question, a complaint): that still gets one.
   */
  private withAnswerTaken(options: TurnOptions, state: IntakeSnapshot | undefined, said: CallerJustSaid | undefined): TurnOptions {
    if (!said || options.answered || options.overlap || !state?.tookFromWords?.length || NEEDS_REPLY.includes(said.kind)) return options;
    return { ...options, answered: said.text };
  }

  /**
   * The words of a turn came after its state was read, while its reply was
   * held for them: the state is read again, with the words, before the
   * reply is asked for. True when that read is under way; the held reply is
   * decided when it is back (`wordsWaitOver` again).
   */
  private readHeldWords(session: RealtimeCallSession, key: string, reply: TurnReply, words: CallerJustSaid, fromTimer: boolean): boolean {
    if (!session.businessId || !session.callId || session.closed || isEnding(session.reply)) return false;
    session.wordsRead.add(key);
    session.wordsReading = key;
    const { businessId, callId } = session;
    const heard = { callerSaid: words.text, ...(words.other ? { callerSaidOther: words.other } : {}) };
    this.enqueue(session, () => session.services.callSession.applyIntakeOperation(businessId, callId, { kind: 'state' }, { callerTurn: reply.callerTurn, ...heard }))
      .then((result) => {
        if (session.wordsReading === key) session.wordsReading = null;
        if (session.closed || isEnding(session.reply)) return;
        const still = heldForWords(session.reply);
        if (still?.key === key && session.held === reply && result && !result.ended) {
          const state = (result.output.state as IntakeSnapshot | undefined) ?? reply.state;
          if (result.plan) this.adoptPlan(session, result.plan, reply.callerTurn);
          session.held = { ...reply, state, plan: result.plan ?? reply.plan, options: this.withAnswerTaken(reply.options, state, words) };
        }
        this.wordsWaitOver(session, fromTimer);
      })
      .catch((error: unknown) => {
        if (session.wordsReading === key) session.wordsReading = null;
        this.abandon(session, 'the caller turn', error);
      });
    return true;
  }

  /**
   * What the caller's words and the backend's state say about a turn's
   * reply, for the reply machine: a sound of thinking, a sentence broken off,
   * an answer whose follow-up can be asked before the save; and whether the
   * response under way can still be dropped unheard.
   */
  private askFacts(session: RealtimeCallSession, reply: TurnReply | null, words: CallerJustSaid | undefined): AskFacts {
    const current = currentResponse(session.reply);
    // Never one that has begun a tool call: it is saving, and given up, what it saves would be lost.
    const canDrop = current !== null && canDropUnheard(session.playback, current) && session.toolCallIn !== current;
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
    // A name is asked about first when it is one, or, with no spelling asked
    // for, whatever it is: then it is not said back (`nameHeard`).
    const name = plain ? this.nameHeard(session, state, quoted) : null;
    const answers =
      state?.nextAction === 'ASK_CUSTOMER_NAME'
        ? name !== null && (name !== 'unclear' || !this.answers.spellNames)
        : Boolean(state && quoted && answersQuestion(state.nextAction, quoted.text));
    const wait = plain ? this.waitForMore(session, state, quoted) : null;
    return {
      hesitation: Boolean(plain && quoted && waitingOnThem && isHesitation(quoted.text)),
      unfinished: wait !== null,
      ...(wait ? { waitMs: wait.ms } : {}),
      speakFirst: Boolean(next && answers) || this.speaksThenSaves(session, reply, quoted),
      canDrop,
    };
  }

  /**
   * The caller's first turn, said over the greeting, with a word or three
   * that say nothing anyone can place. On a real call (57e0a497) a sound over
   * the greeting was written "meaningful", and answered "Sure, what's going
   * on with the car?" as if it had been a request. Such a line is treated as
   * not heard: the end of the greeting is said again, and nothing is saved.
   */
  private overGreeting(session: RealtimeCallSession, reply: TurnReply, quoted: CallerJustSaid | undefined): boolean {
    if (!session.greetingCut || reply.callerTurn !== 1 || reply.reason !== 'caller-turn' || reply.options.overlap || reply.options.answered) return false;
    return quoted !== undefined && quoted.kind === 'unknown' && quoted.text.trim().split(/\s+/).length <= 3;
  }

  /**
   * Whether a turn's reply speaks first and saves after, with no line known
   * beforehand to follow the answer (`speakThenSaveInstructions`). Every
   * plain turn a question is waiting on, whose words may hold an answer or
   * are not here yet: the model never saves before it speaks. Not a line
   * that only wants a reply (a question, small talk), which has nothing to
   * save, unless it says they have answered already: then what they answered
   * is saved from the conversation. Not a bare "okay" to a question that is
   * not a yes-or-no one, which answers nothing. Not while a name is to be
   * spelled, and not before the read-back's yes, which is not a save.
   */
  private speaksThenSaves(session: RealtimeCallSession, reply: TurnReply, quoted: CallerJustSaid | undefined): boolean {
    const { reason, options, state } = reply;
    if (!this.speakFirst || !state || reason !== 'caller-turn' || options.overlap || options.answered) return false;
    if (!/^(?:ASK_|CONFIRM_CALLBACK_NUMBER$)/.test(state.nextAction)) return false;
    if (this.overGreeting(session, reply, quoted)) return false;
    // The last thing still needed: answered, there is nothing left to ask, and all a reply could say before the
    // save is a bare ack with the read-back a second behind it, which a caller starts to answer. That turn is
    // saved first and the read-back is the reply. Unless they say they answered already, which wants its reply.
    const last = (state.needed ?? []).length <= 1;
    if (last && !(quoted && (quoted.kind === 'question' || quoted.kind === 'complaint') && saysAskedAlready(quoted.text))) return false;
    if (!quoted) return true;
    if (this.nameHeard(session, state, quoted) === 'unclear' && this.answers.spellNames && !session.spellAsked) return false;
    return !nothingToSave(quoted, state.nextAction);
  }

  /**
   * Whether the save after a reply that spoke first is still wanted, now that
   * the reply is done: by the turn's words as they are now, which have often
   * come since the reply was asked for. Not for a turn with no words, nor for
   * words with nothing in them to save (`nothingToSave`): asked to save after
   * "Oh" (151e1a32), "Thank you" (6cbdb924) or a turn whose transcript was
   * only the transcriber's own prompt (f2024525), the model saved a tow each
   * time. A name said back is saved as it was said back, whatever the words.
   */
  private saveWanted(session: RealtimeCallSession): boolean {
    const first = session.spokeFirst;
    if (!first || first.name || first.nameAsHeard) return true;
    const words = this.turnWords(session) ?? (first.words.text.trim() ? first.words : undefined);
    // No words known: none, as the transcriber heard it, or not known yet (still to come, failed, in another
    // script), in which case the model, which heard the audio, saves what it heard, as before.
    if (words === undefined) return !this.saidNothing(session);
    return !nothingToSave(words, first.action);
  }

  /**
   * Some turn of the call, before the latest, has no words known though the
   * caller may have said some: its transcript failed, never came or was in
   * another script, and the live transcriber has nothing for it either. Not a
   * turn heard as having none (`heardNothing`).
   */
  private wordsMissing(session: RealtimeCallSession): boolean {
    for (const key of session.turnCommittedAt.keys()) {
      if (key === session.turnKey || session.heardNothing.has(key) || isOverlap(session.floor, key)) continue;
      if (!this.hearingOfTurn(session, key).selected) return true;
    }
    return false;
  }

  /**
   * A reply dropped unheard is done: what it said is taken out of the
   * model's conversation, so that its history is what the caller heard. Each
   * of its messages the caller heard none of is deleted; one they heard the
   * start of (none should be: only an unheard reply is dropped) is cut to
   * that. Left in, the model took the dropped words for said: on a real call
   * (f2024525 turns 3 and 7) "It's going fine, thanks for asking" was dropped
   * unheard, and to "Why didn't you answer me the first time?" it said "I did
   * answer earlier."
   */
  private forgetUnheard(session: RealtimeCallSession, responseId: string): void {
    const conversation = session.conversation;
    if (!conversation || session.closed) return;
    for (const item of modelItemsOf(session.playback, responseId)) {
      if (item.heardMs > 0) conversation.truncate(item.id, item.heardMs);
      else conversation.forget?.(item.id);
    }
  }

  /**
   * What the replies dropped unheard since the last note had said, for the
   * next one (`ActionNoteOptions.unheard`); empty when none was, or none had
   * said anything yet. Read once: the list is cleared.
   */
  private takeUnheard(session: RealtimeCallSession): string {
    const said = session.unheardReplies.map((id) => wordsOf(session.playback, id)).filter((text) => text.trim()).join(' ');
    session.unheardReplies = [];
    return said;
  }

  /** Every reading, by either transcriber, of every caller turn so far: what a save is held to (`IntakeOptions.callerWordsSoFar`). */
  private wordsSoFar(session: RealtimeCallSession): string[] {
    const readings = new Set<string>();
    for (const key of session.turnCommittedAt.keys()) {
      const hearing = this.hearingOfTurn(session, key);
      for (const reading of [hearing.openai, hearing.live]) if (reading?.trim()) readings.add(reading.trim());
    }
    return [...readings];
  }

  /** The caller's latest turn has been heard and has no words in it (`heardNothing`), by either transcriber. */
  private saidNothing(session: RealtimeCallSession): boolean {
    const key = session.turnKey;
    return key !== null && session.heardNothing.has(key) && transcribed(session.transcript, key) && !this.turnWords(session);
  }

  /**
   * Plays a recorded acknowledgement ("Got it.") the moment a turn's reply is
   * asked for, so the caller hears something at once and the model's words
   * follow it. Played when the tool call began, as before, it came after the
   * wait and often on top of the model's own ack ("Okay." "Sure. Do you need
   * a tow"). Only for a line that gave something to acknowledge, and never on
   * two turns running: said every turn, it is a tic. True if one was played;
   * the reply is then told not to open with another.
   */
  private ackAtTurnEnd(session: RealtimeCallSession, state: IntakeSnapshot, quoted: CallerJustSaid | undefined, turn: number): boolean {
    if (!quoted || session.lastAckTurn >= turn - 1) return false;
    if (quoted.kind !== 'detail' && !completeAnswer(state.nextAction, quoted.text)) return false;
    // A no, or "I don't know", is not met with "Got it.".
    if (readYesNo(quoted.text) === 'no' || saysUnsure(quoted.text)) return false;
    if (this.ackSilentSave(session) === null) return false;
    session.lastAckTurn = turn;
    return true;
  }

  /**
   * How long a plain turn's reply waits for the caller to go on, and why, or
   * null for no wait: a sentence broken off and a name being spelled out are
   * given UNFINISHED_WAIT_MS; an answer to a question people think over, the
   * patience (`AnswerSettings`). What they say in that time is read with
   * these words, as one turn (`carried`).
   */
  private waitForMore(
    session: RealtimeCallSession,
    state: IntakeSnapshot | undefined,
    words: CallerJustSaid | undefined,
  ): { ms: number; why: WaitReason } | null {
    if (!state || !words) return null;
    if (words.kind === 'unfinished') return { ms: UNFINISHED_WAIT_MS, why: 'broke off' };
    if (this.spellingName(session, state, words)) return { ms: UNFINISHED_WAIT_MS, why: 'spelling' };
    // Not a line they want answered: a question, a complaint, a check of the line.
    if (this.answers.patienceMs > 0 && THOUGHT_OVER.has(state.nextAction) && !NEEDS_REPLY.includes(words.kind)) {
      // An answer that is whole has nothing to go on with: "Yes.", "Jacob.",
      // "A Honda Civic.", "5532 Hazeldon Road." On real calls the patience
      // was paid on every such turn (0.6 s each on bdb29285) and caught
      // nothing. Whether the words are RIGHT is another matter, and not
      // this one's: a whole answer two transcripts disagree on is still not
      // confirmed (`TurnHearing`).
      if (this.wholeAnswer(state, words.text)) return null;
      // What the turn already waited for its settled words is patience spent.
      const settling = session.settling;
      const spent = settling && settling.key === session.turnKey ? Date.now() - settling.since : 0;
      const ms = this.answers.patienceMs - spent;
      return ms > 0 ? { ms, why: 'thinking it over' } : null;
    }
    return null;
  }

  /**
   * Whether a line is a whole answer to the question the backend named, or
   * to any other still needed: the model may have asked for one of those
   * instead (`OTHER_ORDER`), and "It's a Ford Explorer." is no less whole for
   * the backend having expected where they are.
   */
  private wholeAnswer(state: IntakeSnapshot, text: string): boolean {
    if (completeAnswer(state.nextAction, text)) return true;
    return (state.needed ?? []).some((need) => {
      const action = ASK_OF_TOPIC[need.topic];
      return action !== undefined && action !== state.nextAction && completeAnswer(action, text);
    });
  }

  /**
   * A turn whose only words are a running text that reads as a whole answer
   * to a question people think over. A running text can still grow ("5532"
   * then "5532 Hazeldon Road and"), so it is not taken as whole on its own
   * word: the reply waits for settled words, as it does on a turn with none
   * (AI_REALTIME_WORDS_WAIT_MS at most, less than the patience it replaces),
   * and is decided on those.
   */
  private awaitsSettledWords(session: RealtimeCallSession, reply: TurnReply, words: CallerJustSaid | undefined): boolean {
    const { reason, options, state } = reply;
    if (!state || !words?.interim || this.answers.patienceMs <= 0) return false;
    if (reason !== 'caller-turn' || options.overlap || options.answered) return false;
    return THOUGHT_OVER.has(state.nextAction) && !NEEDS_REPLY.includes(words.kind) && this.wholeAnswer(state, words.text);
  }

  /**
   * What the caller's words give in answer to the name question, when that
   * is the question pending (`nameAnswer`), or null. Where both transcribers
   * have the turn and make different names of it, one of them misheard it,
   * and the name is unclear: said back wrong, it tells the caller they were
   * not listened to, and asking them to spell it costs one turn.
   */
  private nameHeard(session: RealtimeCallSession, state: IntakeSnapshot | undefined, words: CallerJustSaid | undefined): NameAnswer {
    if (state?.nextAction !== 'ASK_CUSTOMER_NAME' || !words) return null;
    const answer = nameAnswer(words.text);
    const key = session.turnKey;
    // A spelling is its own check, and a sentence finished on this turn is more than either reading of the turn alone.
    if (answer === null || answer === 'unclear' || answer.spelled || key === null || session.carried?.key === key) return answer;
    // The same name is a word in common: "Trevor" and "Trevor Smith" agree, "Trevor" and "Kevin" do not.
    const ours = new Set(answer.name.toLowerCase().split(/\s+/));
    for (const other of [callerWords(session.transcript, key), this.liveOf(session, key)]) {
      const theirs = other ? nameAnswer(other) : null;
      if (theirs === 'unclear' || (theirs !== null && !theirs.name.toLowerCase().split(/\s+/).some((word) => ours.has(word)))) return 'unclear';
    }
    return answer;
  }

  /**
   * A name being spelled out, after the caller was asked to spell it. Callers
   * stop between letters, and the turn detector ends the turn at a pause:
   * the turn is given a moment to go on, like a sentence broken off, and the
   * letters that follow are read with these.
   */
  private spellingName(session: RealtimeCallSession, state: IntakeSnapshot | undefined, words: CallerJustSaid | undefined): boolean {
    return session.spellAsked && state?.nextAction === 'ASK_CUSTOMER_NAME' && words !== undefined && spelledName(words.text) !== null;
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
    // The caller's answer to the name question: said back, or asked to be spelled (`nameHeard`).
    const name = reason === 'caller-turn' && !overlap && !answered ? this.nameHeard(session, state, quoted) : null;
    const named = name !== null && name !== 'unclear' ? name : null;
    const spell = name === 'unclear' && this.answers.spellNames && !session.spellAsked;
    if (state) {
      // Not quoted when they are to spell it: the note would say to save what is in the transcript.
      const noteOptions: ActionNoteOptions = {
        ...(answered
          ? { answered, overlap }
          : quoted && !spell
            ? { beforeSave: true, callerJustSaid: quoted }
            : { beforeSave: true, overlap, ...(overlap && session.overlapSecond?.said === overlap ? { overlapOther: session.overlapSecond.other } : {}) }),
        ...(session.saidSorry ? { apologised: true } : {}),
      };
      // Told once, in the note after it: kept in the pinned options it would be said again with every rewording.
      const unheard = this.takeUnheard(session);
      this.note(session, 'state', buildActionNote(state, unheard ? { ...noteOptions, unheard } : noteOptions), { pinned: true, action: state.nextAction });
      session.pinned = { state, options: noteOptions, turn: callerTurn };
    }
    if (options.redirect && plan) {
      this.note(session, 'redirect', redirectNote(options.redirect.asked, plan, options.redirect.heard));
    }
    // A line that needs a reply carries no detail: there is nothing to save,
    // and a tool call would only cost the caller a round trip.
    // Not where the transcripts disagree: what the model heard may be a detail all the same.
    const toolChoice = quoted && NEEDS_REPLY.includes(quoted.kind) && !quoted.other ? ({ toolChoice: 'none' } as const) : {};
    // Words from the live transcriber, used before the session's own transcript was here.
    const live = quoted !== undefined && session.turnKey !== null && !transcribed(session.transcript, session.turnKey) && session.liveText.has(session.turnKey);
    const endedAfterMs = endpointMs(session.floor);
    const detail = {
      ...(quoted ? { said: quoted.text, kind: quoted.kind } : {}),
      ...(quoted?.other ? { other: quoted.other } : {}),
      ...(live ? { live: true } : {}),
      ...this.heardHow(session, quoted),
      ...(waitedMs !== undefined ? { waitedMs } : {}),
      ...(reason === 'caller-turn' && session.callerTurn === callerTurn && endedAfterMs !== null ? { endpointMs: endedAfterMs } : {}),
    };
    if (this.overGreeting(session, reply, quoted)) {
      const instructions = exactLineInstructions(GREETING_AGAIN_LINE);
      this.logger.log(`Call ${session.callId}: "${quoted?.text ?? ''}" was said over the greeting and says nothing: treated as not heard`);
      this.send(session, tag, this.rightNow(session, { reason, toolChoice: 'none', instructions }), instructions, detail);
      return;
    }
    // The follow-up line is known, and their words answer the question: it is asked word for word.
    const lineKnown =
      state?.ifAnswered !== undefined &&
      quoted !== undefined &&
      (state.nextAction === 'ASK_CUSTOMER_NAME' ? name !== null : answersQuestion(state.nextAction, quoted.text));
    if (effect.kind === 'speakFirst' && state && !lineKnown) {
      // No line is known to follow: the model is given what is still needed and asks for what comes next
      // itself. Their words are saved straight after, in a reply of its own.
      const recover = quoted !== undefined && NEEDS_REPLY.includes(quoted.kind);
      const acked = !recover && this.ackAtTurnEnd(session, state, quoted, callerTurn);
      const instructions = recover && quoted ? (replyInstructions(state, quoted, session.saidSorry) ?? speakThenSaveInstructions(state, quoted, acked)) : speakThenSaveInstructions(state, quoted, acked);
      this.send(session, tag, this.rightNow(session, { reason: 'speak-first', toolChoice: 'none', instructions }), instructions, detail);
      session.spokeFirst = { words: quoted ?? { text: '', kind: 'unknown' }, said: '', action: state.nextAction, ...(recover ? { recover: true as const } : {}) };
      return;
    }
    if (effect.kind === 'speakFirst' && quoted && state?.ifAnswered) {
      // A name not known as one, with no spelling asked for, is thanked for and not said back: it is saved as the model heard it.
      const asHeard = name === 'unclear';
      const acked = !named && !asHeard && this.ackAtTurnEnd(session, state, quoted, callerTurn);
      const instructions = named
        ? nameSpeakFirstInstructions(named.name, state.ifAnswered.sample)
        : asHeard
          ? heardNameSpeakFirstInstructions(quoted.text, state.ifAnswered.sample)
          : speakFirstInstructions(quoted.text, state.ifAnswered.sample, acked);
      // Made ahead of time, and still what this turn's reply would be: it is said now, with no wait for the model.
      const predicted = !named && !asHeard && this.releasePrediction(session, { tag, instructions, detail }, callerTurn, state, quoted.text);
      if (!predicted) this.send(session, tag, this.rightNow(session, { reason: 'speak-first', toolChoice: 'none', instructions }), instructions, detail);
      session.spokeFirst = { words: quoted, said: '', action: state.nextAction, ...(named ? { name: named.name } : asHeard ? { nameAsHeard: true } : {}) };
      return;
    }
    if (spell && quoted) {
      // Nothing of it is said back, and nothing saved: on a real call (579edadd) "Travel, got it" and "Okay, Tavern" were said to a Trevor.
      const instructions = spellNameInstructions(quoted.text);
      session.spellAsked = true;
      // Asking them to spell it is not one more ask of their name: counted, it used up the second and last,
      // and the name was given up on the turn they spelled it.
      this.takeBack(session, 'ASK_CUSTOMER_NAME', callerTurn);
      this.logger.log(`Call ${session.callId}: "${quoted.text}" did not come through as a name; the caller is asked to spell it`);
      this.send(session, tag, this.rightNow(session, { reason, toolChoice: 'none', instructions }), instructions, detail);
      return;
    }
    if (named?.spelled) {
      const instructions = spelledNameInstructions(named.name);
      this.send(session, tag, this.rightNow(session, { reason, instructions }), instructions, detail);
      return;
    }
    // What to do about the caller's words also goes with the reply itself
    // (see replyInstructions): the note alone was not followed.
    const oneOff = state && quoted && !answered ? replyInstructions(state, quoted, session.saidSorry) : null;
    // A line the word lists could not place, long enough to be someone
    // talking: answered like a person too, with tools still allowed.
    const remark = !oneOff && state && quoted && !answered ? remarkInstructions(state, quoted) : null;
    // Asked only to finish the sentence they broke off: the question the plan has is not put by this reply (`takeBackUnputQuestion`).
    if (oneOff && quoted?.kind === 'unfinished') session.finishAsked.add(callerTurn);
    if (oneOff) this.send(session, tag, this.rightNow(session, { reason, toolChoice: 'none', instructions: oneOff }), oneOff, detail);
    else if (remark) this.send(session, tag, this.rightNow(session, { reason, instructions: remark }), remark, detail);
    else this.send(session, tag, { reason, ...toolChoice }, undefined, detail);
  }

  /**
   * How the words a reply quotes were heard, for the trail, where it is
   * anything but two settled readings that agree or one settled reading: a
   * running text, a dispute, words put to the turn by their place in the
   * audio, and the live transcriber's own figure for how sure it was (its
   * scale, and no measure of who is right).
   */
  private heardHow(session: RealtimeCallSession, quoted: CallerJustSaid | undefined): Record<string, unknown> {
    const key = session.turnKey;
    if (!quoted || key === null) return {};
    const facts = session.liveHeard.get(key);
    return {
      ...(quoted.interim ? { interim: true } : {}),
      ...(quoted.disputed ? { disputed: true } : {}),
      ...(facts?.placedBy === 'audio' ? { placedBy: 'audio' } : {}),
      ...(facts?.uncertain ? { uncertain: true } : {}),
      ...(facts?.confidence !== undefined ? { liveConfidence: facts.confidence } : {}),
    };
  }

  /**
   * The words of the turn whose reply is held for them are known, or the
   * wait for them is over (`fromTimer`): the reply machine is told, with what
   * they say. It asks for the held reply, unless the caller is talking again.
   */
  private wordsWaitOver(session: RealtimeCallSession, fromTimer: boolean): void {
    const held = heldForWords(session.reply);
    const reply = held ? session.held : null;
    // Live words held back as behind the caller are better than none, now the wait is over and the session's transcript has none.
    if (held && !this.wordsOf(session, held.key)) this.takeLiveWords(session, held.key, true);
    const words = held ? this.wordsOf(session, held.key) : undefined;
    // A read of the turn's state with these words is under way: the reply is decided when it is back.
    if (held && session.wordsReading === held.key) return;
    // Words the backend has not read yet: it reads them, and chooses what comes next, before the reply is asked for.
    if (held && reply && words && !session.wordsRead.has(held.key) && reply.reason === 'caller-turn' && !reply.options.overlap && !reply.options.answered) {
      if (this.readHeldWords(session, held.key, reply, words, fromTimer)) return;
    }
    const none = this.wordless(session, held?.key ?? null, reply, words);
    const facts = {
      // The line loud with them, before OpenAI has said so, holds a reply that has no words to go on. One whose
      // words are known goes on to be decided on them: a half sentence is then waited on, and joined to the rest.
      busy: isCallerSpeaking(session.floor) || isHolding(session.floor) || (isSounding(session.floor) && !words),
      // Two transcribers heard the turn and neither made out a word: it was a
      // noise the turn detector took for speech. On a real call (a0b7d66e) one
      // wrote it down in Japanese, the other wrote nothing, and the reply to it
      // ("Can I get your first name?") began as the caller started to speak.
      ...none,
      // The wait is up and the session's transcriber has not answered for the turn at all, nor the live one given a
      // word: the transcript is only late. Waited for a little longer, where asking now and then asking again for
      // what the words turn out to be costs far more (`WORDS_LATE_MS`).
      // Only on a call with no live transcriber: there the session's transcript is the one source of the words,
      // and it does not come within the wait. With one listening, the wait for words ends when the wait ends
      // (AI_REALTIME_WORDS_WAIT_MS, 300 ms): the reply is asked for on what the model heard.
      // With our own turn ends there is no reply without words (`wordless`): the session's transcript is always waited for.
      pending: Boolean(
        fromTimer && held && reply && !words && (!session.liveWords?.listening || this.answers.endpoint === 'own') && !transcribed(session.transcript, held.key) && reply.reason === 'caller-turn' && !reply.options.overlap,
      ),
      ask: this.askFacts(session, reply, words),
    };
    this.toReplyAbout(session, reply, words, fromTimer ? { type: 'timer.fired', name: 'wordsWait', ...facts } : { type: 'words.in', ...facts });
  }

  /**
   * Whether the turn `key` is settled as having no words, for the reply
   * machine. `noWords`: two transcribers heard it and neither made out a
   * word, the session's own having answered (with nothing, or with a word
   * dropped as written for a blip). `spoke`: with a good half second of voice
   * in it, that was no noise: they spoke, and nobody caught it. `lineReady`:
   * the line that asks them to say it again can be played from its recording;
   * if not, the model is asked for it.
   */
  private wordless(session: RealtimeCallSession, key: string | null, reply: TurnReply | null, words: CallerJustSaid | undefined): { noWords: boolean; spoke: boolean; lineReady: boolean } {
    // Settled as having none: two transcribers heard it, the session's own having answered. With our own turn ends,
    // the session's answer is enough: a turn it heard nothing in gets no reply of its own whether or not the live
    // transcriber is there. A transcript only late is not that: it is waited for a little longer (`pending`), and
    // if it is later still the reply is asked for on the audio, as before.
    const heardOut = key !== null && transcribed(session.transcript, key) && (this.answers.endpoint === 'own' || Boolean(session.liveWords?.listening));
    const noWords = Boolean(key !== null && reply && !words && heardOut && reply.reason === 'caller-turn' && !reply.options.overlap);
    const spoke = Boolean(key !== null && !words && (session.turnVoiced.get(key) ?? 0) >= UNHEARD_SPEECH_VOICED_MS);
    // Looked for only where it would be played: a turn that has words, or may yet, is asked nothing of the kind.
    return { noWords, spoke, lineReady: noWords && spoke && Boolean(session.fillers?.line?.(NOT_CAUGHT_LINE)) };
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
    const hearing = this.hearingOfTurn(session, key);
    const own = hearing.selected;
    // What they said before it that nobody has answered: the start of a sentence they broke off, or whole turns
    // no reply reached them for. A turn with no words of its own (a noise) is then quoted as those alone.
    const before = session.carried?.key === key ? session.carried.text : [this.unansweredWords(session, key), this.overtakenWords(session, key, own)].filter(Boolean).join(' ');
    // Only once it is settled that the turn has none: while its own words are still on their way, it has no words yet.
    if (!own) return before && transcribed(session.transcript, key) ? readTurn(before) : undefined;
    const second = hearing.live && hearing.live !== own ? hearing.live : undefined;
    const whole = (words: string) => (before ? `${before} ${words}` : words);
    // Both transcribers have the turn. Where two settled readings differ, the likelier one is the one gone by
    // (`likelierReading`), and the reply is told of the other (`readTurn`): nothing is asked again for the difference.
    const first = second && hearing.disputed ? likelierReading(session.activePlan?.action, own, second) : own;
    const other = first === own ? second : own;
    const reading = readTurn(whole(first), other ? whole(other) : undefined);
    return { ...reading, ...(hearing.final ? {} : { interim: true as const }), ...(hearing.disputed ? { disputed: true as const } : {}) };
  }

  /**
   * The words of the turn before `key` whose reply was still on its way, unheard, when `key` began
   * (`replyOnItsWay`): quoted with `key`'s own when those need a reply of their own, which takes that reply's place.
   * Not for a sound of thinking, an acknowledgement or a noise: the reply on its way is still the one to say.
   */
  private overtakenWords(session: RealtimeCallSession, key: string, own: string | null | undefined): string {
    const earlier = session.replyOnItsWay.get(key);
    // Words of its own enough to stand as a line: not the first word of a running text ("No,"), which may yet be anything.
    if (!earlier || !own?.trim() || own.trim().split(/\s+/).length < 2) return '';
    const kind = classifyCallerWords(own);
    if (kind === 'backchannel' || kind === 'unknown' || isHesitation(own)) return '';
    // Heard some of a reply made knowing it since all the same: answered.
    if (session.heardReplyKnew >= (session.turnOfItem.get(earlier) ?? Infinity)) return '';
    return this.hearingOfTurn(session, earlier).selected?.trim() ?? '';
  }

  /** The words of the turns before `key` that no reply had reached the caller for when it began (`unansweredBefore`), as one line; empty when there are none. */
  private unansweredWords(session: RealtimeCallSession, key: string): string {
    const earlier = session.unansweredBefore.get(key);
    if (!earlier) return '';
    return earlier
      .map((turn) => this.hearingOfTurn(session, turn).selected?.trim() ?? '')
      .filter(Boolean)
      .join(' ');
  }

  /**
   * Everything the two transcribers made of a caller turn, each reading as
   * it came, and the one the call goes by (`hearingOf`). The session's
   * transcript is the one kept, once it is here; nothing is chosen for being
   * the surer.
   */
  private hearingOfTurn(session: RealtimeCallSession, key: string): TurnHearing {
    const live = this.liveOf(session, key) ?? null;
    const facts = session.liveHeard.get(key);
    // Where the call keeps the live transcriber's words for its lines, the line in the transcript is not the
    // session's reading: that one was kept apart as it came, and is the one compared with the live words here.
    const keepsLive = this.keepsLiveLines(session);
    const openai = keepsLive ? (session.sessionText.has(key) ? session.sessionText.get(key) : undefined) : callerWords(session.transcript, key);
    return hearingOf({
      openai,
      ...(keepsLive ? { kept: 'live' as const } : {}),
      live,
      liveFinal: facts?.final ?? false,
      ...(facts?.confidence !== undefined ? { liveConfidence: facts.confidence } : {}),
      ...(facts ? { placedBy: facts.placedBy } : {}),
    });
  }

  /**
   * The session's turn detector reported a stretch of the caller's speech,
   * in ITS count of the caller audio. Kept in the call's count, for the turn
   * the stretch is about to be committed as (`callerTurn`).
   *
   * The session counts from the first audio it was sent: the first frame
   * the gateway gave it (`modelAudioFrom`), less whatever of the earliest
   * audio was let go before the session was ready (`lostMs`). That is its
   * documented meaning, and it is checked against the one thing known here
   * for certain: a turn that has just ended cannot lie ahead of the audio
   * received, nor seconds behind it. A position that fails the check is not
   * used, and nor is any after it: the turn is then placed by when the
   * words arrived, as before there were positions.
   */
  /* ------------------------------------------------------------------------ */
  /*  Our own turn ends (AI_REALTIME_ENDPOINT=own, kernel/own-turns.ts)       */
  /* ------------------------------------------------------------------------ */

  /** The caller has begun to speak: a hold begins if a reply is playing or being generated (`speech.started`). */
  private speechStarted(session: RealtimeCallSession): void {
    // `listeningOnly`: all that is playing is a sound of listening, which their speech is no interruption of.
    // With the "Mm-hm." played as soon as a turn is held for its words, a caller who went on with their sentence
    // as it began was taken to have spoken over a reply: their words were put aside until it had finished, and
    // answered late (a simulated call: "It's a", "Mm-hm.", "2019."). Their turn is an ordinary one.
    const playing = isPlaying(session.playback);
    this.toFloor(session, {
      type: 'speech.started',
      playing,
      responding: isResponding(session.reply),
      ...(playing && !isSayingSomething(session.playback) ? { listeningOnly: true } : {}),
    });
  }

  /** The caller's speech has stopped, and lasted `durationMs`: it ends a hold still judging. */
  private speechStopped(session: RealtimeCallSession, durationMs: number): void {
    // A reply under way that has begun a tool call is saving: given up, what it saves would be lost.
    const current = currentResponse(session.reply);
    const saving = isResponding(session.reply) && current !== null && session.toolCallIn === current;
    this.toFloor(session, { type: 'speech.stopped', durationMs, ...(saving ? { saving } : {}), ...(this.answers.endpoint === 'own' ? { talkedOverMs: OWN_TALKED_OVER_MS } : {}) });
  }

  /**
   * One frame of the caller's audio, with our own turn ends: kept with what
   * is known of it (the gauge's voice, its level, whether the receptionist
   * was playing), sent to the model while a turn is open, and given to
   * Silero, whose windows come back through `enter` as `turns window`.
   */
  private ownFrame(session: RealtimeCallSession, frame: Buffer, atMs: number, rms: number): void {
    const voiced = session.endpoint.runMs > 0;
    const db = rms > 0 ? 20 * Math.log10(rms / 32_768) : -90;
    session.ownFrames.push({ atMs, frame, voiced, db, playing: isPlaying(session.playback) });
    if (session.ownFrames.length > OWN_FRAMES_KEPT) session.ownFrames.shift();
    if (session.ownAppending) this.appendOwn(session, frame);
    session.ownModels?.frame(frame, atMs, (windows) => {
      for (const window of windows) {
        this.enter(session, 'turns', 'window', { endMs: window.endMs, p: window.probability }, () => this.ownWindow(session, window.endMs, window.probability));
      }
    });
  }

  private appendOwn(session: RealtimeCallSession, frame: Buffer): void {
    session.conversation?.appendAudio(frame);
    session.ownAppendedMs += frame.length / BYTES_PER_MS;
  }

  /** Silero's verdict on 32 ms of the caller's audio, with what the frames under it said. */
  private ownWindow(session: RealtimeCallSession, endMs: number, probability: number): void {
    if (session.closed) return;
    this.sileroWindow(session, endMs, probability);
    const from = endMs - SILERO_WINDOW_MS;
    const under = session.ownFrames.filter((kept) => kept.atMs + kept.frame.length / BYTES_PER_MS > from && kept.atMs < endMs);
    this.toOwn(session, {
      type: 'window',
      endMs,
      probability,
      playing: under.some((kept) => kept.playing),
      gaugeVoiced: under.some((kept) => kept.voiced),
      peakDb: under.length > 0 ? Math.max(...under.map((kept) => kept.db)) : -90,
      action: session.activePlan?.action ?? null,
    });
  }

  /** The live transcriber has placed words: they may open the caller's turn. Not the receptionist's own words heard back. */
  private ownWords(session: RealtimeCallSession): void {
    const live = session.liveWords;
    if (!live || session.closed) return;
    const placed = live.latestPlaced();
    if (placed && this.isEcho(session, placed.text)) return;
    const at = session.callerAudioMs;
    // Settled words that are a line check, a yes, a no or a backchannel end the turn at 500 ms, whatever Smart Turn says.
    const short = Boolean(placed?.final && isShortCompleteLine(placed.text));
    // With no place in the audio, they are taken to be of what was said just before they came.
    this.toOwn(session, { type: 'words', fromMs: placed?.fromMs ?? at - 600, toMs: placed?.toMs ?? at - 300, atMs: at, ...(short ? { short } : {}) });
  }

  private toOwn(session: RealtimeCallSession, event: OwnTurnsEvent): void {
    if (session.closed) return;
    const next = stepOwnTurns(session.own, event);
    session.own = next.state;
    for (const effect of next.effects) this.afterOwn(session, effect);
  }

  private afterOwn(session: RealtimeCallSession, effect: OwnTurnsEffect): void {
    switch (effect.type) {
      // Written in the journal as OpenAI's were, so what reads a journal knows when the caller was speaking.
      case 'speech.started':
        session.journal?.input('turns', 'speechStarted', { atMs: effect.atMs });
        this.speechStarted(session);
        return;
      case 'speech.stopped':
        session.journal?.input('turns', 'speechStopped', { durationMs: effect.durationMs });
        this.speechStopped(session, effect.durationMs);
        return;
      case 'open':
        // The turn is the caller's: its audio from a moment before its first speech, and the rest as it comes.
        for (const kept of session.ownFrames) if (kept.atMs >= effect.fromMs - OWN_PREROLL_MS) this.appendOwn(session, kept.frame);
        session.ownAppending = true;
        return;
      case 'ask': {
        const models = session.ownModels;
        if (!models) return;
        const { id } = effect;
        models.ask(effect.fromMs, effect.atMs).then(
          (result) =>
            this.enter(session, 'turns', 'smartTurn', { id, probability: result.probability, complete: result.complete, ms: Math.round(result.featuresMs + result.inferenceMs) }, () =>
              this.toOwn(session, { type: 'answer', id, probability: result.probability, complete: result.complete, atMs: session.callerAudioMs }),
            ),
          (error: unknown) => this.enter(session, 'turns', 'smartTurnFailed', { id, message: describe(error) }, () => undefined),
        );
        return;
      }
      case 'end':
        this.ownTurnEnded(session, effect);
        return;
    }
  }

  /**
   * Our rule has ended the caller's turn: what was sent of it is committed,
   * and OpenAI's `committed` comes back as the turn (`callerTurn`), as its
   * own detector's did. The stretch it holds is ours to say, on our clock.
   * The live transcriber is asked to settle what it holds now.
   */
  private ownTurnEnded(session: RealtimeCallSession, effect: Extract<OwnTurnsEffect, { type: 'end' }>): void {
    session.ownAppending = false;
    const appendedMs = session.ownAppendedMs;
    session.ownAppendedMs = 0;
    if (appendedMs < OWN_MIN_COMMIT_MS || !session.conversation?.commit) {
      this.logger.warn(`Call ${session.callId}: a turn ended with ${Math.round(appendedMs)} ms of audio sent for it; nothing is committed`);
      return;
    }
    session.ownOfTurn = { openedBy: effect.openedBy, endedBy: effect.endedBy, probability: effect.probability, endedMs: effect.atMs - effect.lastSpeechMs, ceilingMs: effect.ceilingMs, appendedMs };
    session.heardSpan = { fromMs: Math.max(effect.fromMs, session.turnEndedAtMs), toMs: Math.max(effect.lastSpeechMs, effect.fromMs), spokenMs: Math.max(0, effect.lastSpeechMs - effect.fromMs) };
    session.conversation.commit();
    session.liveWords?.finalize();
    this.ownCommitted(session);
  }

  /**
   * With our own turn ends, the turn begins at our commit, not at OpenAI's
   * acknowledgement of it (`input_audio_buffer.committed`), which came a
   * median 311 ms later on a real call (151e1a32): the state is read, the
   * filler armed and the reply asked for from here. The turn is known by a
   * name of ours (`own-N`) until the acknowledgement brings OpenAI's id for
   * it, which is then read as ours (`itemKeys`).
   *
   * The reply asked for before the acknowledgement is safe: OpenAI takes a
   * session's messages in order, so the request comes after the commit, and
   * a commit asked for before the session is ready is held in its place
   * among the messages waiting (`COMMIT_HERE`).
   *
   * If the acknowledgement never comes, nothing of the turn waits on it: its
   * session transcript, which is named by OpenAI's id, never comes either,
   * and is given up on its timer as any late transcript is; the live words
   * stand in. An acknowledgement more than `ACK_GIVE_UP_MS` late is no longer
   * waited for, so that it is not taken for the next turn's. If OpenAI
   * refuses the commit (`commitFailed`), the turn is not in the model's
   * conversation: the reply asked for is made without its audio, and knows
   * of it only from the live words quoted in its note; its session
   * transcript never comes, and is given up on its timer.
   */
  private ownCommitted(session: RealtimeCallSession): void {
    const now = Date.now();
    const lost = session.unacked.filter((waiting) => now - waiting.at > ACK_GIVE_UP_MS);
    for (const waiting of lost) this.logger.warn(`Call ${session.callId}: OpenAI never acknowledged the commit of ${waiting.key}; its own transcript will not come`);
    session.unacked = session.unacked.filter((waiting) => !lost.includes(waiting));
    const key = `${OWN_TURN_KEY}${++session.ownCommits}`;
    session.unacked.push({ key, at: now });
    this.callerTurn(session, key);
  }

  /**
   * OpenAI's acknowledgement of a caller turn committed. With our own turn
   * ends the turn began at our commit (`ownCommitted`): OpenAI's id for it is
   * kept, and read as ours from here. Otherwise the turn begins now.
   */
  private committed(session: RealtimeCallSession, itemId: string): void {
    // Turns waiting longer than an acknowledgement takes, with a newer one behind them: theirs was lost.
    const now = Date.now();
    while (session.unacked.length > 1 && now - session.unacked[0]!.at > ACK_GIVE_UP_MS) {
      this.logger.warn(`Call ${session.callId}: OpenAI never acknowledged the commit of ${session.unacked[0]!.key}; its own transcript will not come`);
      session.unacked.shift();
    }
    const waiting = this.answers.endpoint === 'own' ? session.unacked.shift() : undefined;
    if (!waiting) {
      this.callerTurn(session, itemId);
      return;
    }
    session.itemKeys.set(itemId, waiting.key);
    // Its words, if they came first.
    if (session.wordsBeforeAck.has(itemId)) {
      const text = session.wordsBeforeAck.get(itemId)!;
      session.wordsBeforeAck.delete(itemId);
      this.callerTranscript(session, waiting.key, text);
    }
  }

  /**
   * The session's transcript of a caller turn, by OpenAI's id for it: read as
   * the turn named ours (`itemKeys`). With our own turn ends, words that come
   * before their turn's acknowledgement are kept until it comes (OpenAI has
   * been seen to send a session's events out of order).
   */
  private transcriptOf(session: RealtimeCallSession, itemId: string, text: string | null): void {
    const key = session.itemKeys.get(itemId);
    if (key === undefined && this.answers.endpoint === 'own' && session.unacked.length > 0 && !session.turnCommittedAt.has(itemId)) {
      session.wordsBeforeAck.set(itemId, text);
      return;
    }
    this.callerTranscript(session, key ?? itemId, text);
  }

  /** OpenAI refused a commit of ours: the oldest turn still waiting for its acknowledgement has no session transcript to come. */
  private commitFailed(session: RealtimeCallSession, reason: string): void {
    const waiting = session.unacked.shift();
    this.logger.warn(`Call ${session.callId}: OpenAI refused the commit of ${waiting?.key ?? 'a turn'}: ${reason}`);
    void this.enqueue(session, () => this.recordProviderError(session, 'commit', reason));
    // Its session transcript will not come, and is given up on its timer as a late one is: given up at once, the
    // turn had no words before the live transcriber's came, and they were quoted with the next turn instead.
  }

  /**
   * The live transcriber has stalled (`stallSeen`: more than 3 s behind the
   * audio sent to it, or more than 2 s of it waiting in the socket, judged
   * only once the connection is open, its start-up queue sent, and it has
   * once been on time). Its words are not taken from here (replies wait for
   * the session's own transcript), and a new connection is opened in its
   * place, sent the last 1.5 s first. It is never given up: a connection that
   * does not catch up is replaced again, soon for the first two, then every
   * 20 s (`retryDue`). With our own turn ends there is no speech event of
   * OpenAI's to fall back on: turns go on opening on strong voice.
   */
  private liveStalled(session: RealtimeCallSession, why: string): void {
    const live = session.liveWords;
    if (!live || session.closed) return;
    live.stalled();
    const recent = session.ownFrames.filter((kept) => kept.atMs >= session.callerAudioMs - STALL_REPLAY_MS).map((kept) => ({ frame: kept.frame, atMs: kept.atMs }));
    live.reconnect(recent);
    this.logger.warn(`Call ${session.callId}: the live transcriber has stalled (${why}); connecting again (${live.reconnects})`);
  }

  /** Once a second: how the live transcriber is keeping up, for the journal; a stall seen, or a new connection due. */
  private armSttHealth(session: RealtimeCallSession): void {
    session.sttHealthTimer = this.timer(session, 'sttHealth', STT_HEALTH_MS, () => {
      session.sttHealthTimer = null;
      const live = session.liveWords;
      if (session.closed || !live) return;
      const health = live.health();
      session.journal?.input('stt', 'health', { ...health, callerMs: session.callerAudioMs });
      if (!live.isStalled && live.stallSeen) {
        this.liveStalled(session, health.backlogBytes !== null && health.backlogBytes > STALL_BACKLOG_BYTES ? `${health.backlogBytes} bytes waiting to be sent` : `${Math.round(health.behindMs ?? 0)} ms behind`);
      } else if (live.retryDue) this.liveStalled(session, 'the connection opened in its place has not caught up');
      this.armSttHealth(session);
    });
  }

  private turnHeard(session: RealtimeCallSession, heard: CallerSpeechTiming | undefined): void {
    session.heardSpan = null;
    if (!heard || session.modelAudioAdrift || session.modelAudioFrom === null) return;
    const { audioStartMs, audioEndMs } = heard;
    if (audioStartMs === undefined || audioEndMs === undefined || audioEndMs < audioStartMs) return;
    const origin = session.modelAudioFrom + (heard.lostMs ?? 0);
    const toMs = origin + audioEndMs;
    const behind = session.callerAudioMs - toMs;
    if (behind < -TURN_NEWS_AHEAD_MS || behind > TURN_NEWS_MAX_MS) {
      session.modelAudioAdrift = true;
      this.logger.warn(
        `Call ${session.callId}: the session placed the end of a turn ${Math.round(behind)} ms behind the audio received; its positions are not used, and live words are put to turns by when they arrive`,
      );
      return;
    }
    // No earlier than the end of the turn before: the lead-in the session adds to a turn is not that turn's speech.
    session.heardSpan = { fromMs: Math.max(origin + audioStartMs, session.turnEndedAtMs), toMs, spokenMs: audioEndMs - audioStartMs, ...(heard.itemId ? { itemId: heard.itemId } : {}) };
  }

  /**
   * What the live transcriber made of the stretch of the call's audio a turn
   * holds, or null when either side cannot be placed in that audio (the turn
   * has no stretch, or the transcriber's count is not the call's).
   */
  private placedWords(session: RealtimeCallSession, key: string): PlacedWords | null {
    // Committed while the live transcriber was stalled: the session's own transcript is the turn's.
    if (session.liveStalledTurns.has(key)) return null;
    const span = session.turnSpans.get(key);
    return span && session.liveWords ? session.liveWords.between(span.fromMs, span.toMs) : null;
  }

  /**
   * The live transcriber's words for a turn, as they stand now. Where the
   * turn can be placed in the audio they are read again each time: its
   * settled text for that stretch, or a second reading of a turn whose
   * transcript came first, may have arrived since. Words not yet taken for a
   * turn that still waits for its transcript are `takeLiveWords`'s to take.
   */
  private liveOf(session: RealtimeCallSession, key: string): string | undefined {
    const placed = this.placedWords(session, key);
    const text = placed?.text ? inLatinScript(placed.text) : null;
    if (placed && text && (session.liveText.has(key) || transcribed(session.transcript, key)) && !this.isEcho(session, text)) {
      session.liveText.set(key, text);
      session.liveHeard.set(key, {
        final: placed.final,
        ...(placed.confidence !== undefined ? { confidence: placed.confidence } : {}),
        placedBy: 'audio',
        ...(placed.uncertain ? { uncertain: true as const } : {}),
      });
    }
    return session.liveText.get(key)?.trim() || undefined;
  }

  /**
   * Takes what the live transcriber has made out of the caller's latest
   * turn as that turn's words, if it has anything and the session's own
   * transcript is not here yet. Checked like any caller line: text in
   * another script is taken out, and the receptionist's own words heard
   * back are no line at all. True if the turn now has words.
   */
  private takeLiveWords(session: RealtimeCallSession, key: string, fallback = false): boolean {
    const live = session.liveWords;
    if (!live || session.liveText.has(key) || session.liveStalledTurns.has(key)) return false;
    // As a fallback, also once the session's transcript has come with no words.
    if (fallback ? callerWords(session.transcript, key) : transcribed(session.transcript, key)) return false;
    // By where they lie in the call's audio, when that is known: the words
    // said in this turn's stretch, whenever they arrived. A caller who has
    // gone on already (on real calls, one turn in eleven) has words here
    // that are their next turn's; words of this turn that come late are
    // still this turn's. With nothing placed in the stretch, the turn has
    // no live words yet: what arrived during it was said elsewhere.
    const placed = this.placedWords(session, key);
    // By when they arrived, where there are no positions: only the stretches first heard of since this turn's
    // speech began. With words here whose stretch began before that, they cannot be put to a turn: none of the
    // live words is quoted for this one, and the reply waits for the session's transcript as on a turn with none.
    const arrived = placed ? null : live.arrived(session.liveSince, this.liveOwesTheTurnBefore(session, key));
    if (arrived?.uncertain) {
      if (!session.liveUnplaced.has(key)) {
        session.liveUnplaced.add(key);
        this.logger.log(`Call ${session.callId}: live words arrived during this turn from a stretch that began before it; they are put to no turn, and none is quoted for it`);
      }
      // Used up all the same: left, they would be found again for the turn after.
      live.clear();
      return false;
    }
    const interim = arrived ? !arrived.final : false;
    const heard = placed ? placed.text : arrived!.text;
    const text = heard ? inLatinScript(heard) : null;
    if (!text || this.isEcho(session, text)) return false;
    if (!fallback && this.liveWordsBehind(session, key, text)) return false;
    session.liveText.set(key, text);
    session.liveHeard.set(
      key,
      placed
        ? { final: placed.final, ...(placed.confidence !== undefined ? { confidence: placed.confidence } : {}), placedBy: 'audio', ...(placed.uncertain ? { uncertain: true as const } : {}) }
        : { final: !interim, placedBy: 'arrival' },
    );
    session.behindWords = null;
    // Used: what is said from here on belongs to the next turn.
    live.clear();
    return true;
  }

  /**
   * Whether the live transcriber may still owe words of the turn before
   * `key`: it was listening, and had not settled that turn when its words
   * were taken (a running text, or nothing). A settled text that then arrives
   * with no running text before it may be that turn's, come late.
   */
  private liveOwesTheTurnBefore(session: RealtimeCallSession, key: string): boolean {
    const turn = session.turnOfItem.get(key);
    if (turn === undefined || turn < 2) return false;
    const before = [...session.turnOfItem.entries()].find(([, number]) => number === turn - 1)?.[0];
    if (before === undefined) return false;
    return session.liveHeard.get(before)?.final !== true;
  }

  /**
   * Whether the live transcriber's words for a turn are behind the caller:
   * as the turn ends, it has sent nothing for the last LIVE_WORDS_BEHIND_MS
   * or more of their speech; or they are the words already found behind,
   * sent again unchanged. The reply then waits for the session's transcript
   * (AI_REALTIME_WORDS_WAIT_MS), or for the live transcriber to catch up,
   * and takes these words only if neither has any (`wordsWaitOver`).
   */
  private liveWordsBehind(session: RealtimeCallSession, key: string, text: string): boolean {
    const known = session.behindWords;
    if (known && known.key === key && known.text === text) return true;
    const voiced = lastVoicedAt(session.floor);
    const updated = session.liveWords?.updatedAt ?? null;
    if (voiced === null || updated === null || voiced - updated <= LIVE_WORDS_BEHIND_MS) return false;
    session.behindWords = { key, text };
    this.logger.log(`Call ${session.callId}: the live transcriber's "${text}" is ${voiced - updated} ms behind the caller; the reply waits for the transcript`);
    return true;
  }

  /**
   * The live transcriber made out more of what the caller said. Its words
   * are usually here when the turn ends (callerTurn); when they come a
   * moment after, a reply held for the turn's words goes as soon as they do.
   * Not while the caller is talking again: those words are their next turn's.
   */
  private liveWordsHeard(session: RealtimeCallSession): void {
    if (this.answers.endpoint === 'own') this.ownWords(session);
    const held = heldForWords(session.reply);
    if (!held || session.closed || isEnding(session.reply) || isCallerSpeaking(session.floor) || isHolding(session.floor)) return;
    if (this.takeLiveWords(session, held.key)) {
      this.wordsWaitOver(session, false);
      return;
    }
    // The turn was waiting for its running text to settle (`awaitsSettledWords`), and it has.
    if (session.settling?.key === held.key && this.liveOf(session, held.key) && session.liveHeard.get(held.key)?.final) this.wordsWaitOver(session, false);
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
    session.rewording = pinned ? { pinned, text, kind, ...(said.other ? { other: said.other } : {}), needsReply } : null;
    // Still waited on, once the session's transcript is in: a sentence still
    // broken off, a name still being spelled, an answer still in the moment
    // it was given. Not a sentence that comes whole into the wait for its
    // end: on a real call (bdb29285) the live words "Yeah. It's a" were held
    // for, the transcript "Yeah, it's a corona." came half a second later and
    // was taken for an answer to be given its patience as well, and when the
    // wait ran out the caller was asked "Sorry, it's a what?".
    // Nor a reply asked for while they are going on already: their next turn finishes what they were saying (`carried`).
    const wait = broken ? this.waitForMore(session, broken.reply.state, said) : null;
    const stillWaiting =
      kind === 'unfinished' ||
      (broken !== null && isCallerSpeaking(session.floor)) ||
      (wait !== null && (wait.why !== 'thinking it over' || broken?.why === 'thinking it over'));
    // What is waited on is these words from now on: the reply asked for when the wait is over quotes them, not the live words it began with.
    if (broken && stillWaiting) session.broken = { ...broken, words: said };
    try {
      this.toReplyAbout(session, broken?.reply ?? null, said, {
        type: 'words.known',
        busy: isHolding(session.floor) || isCallerSpeaking(session.floor) || isSounding(session.floor),
        deferred,
        unfinished: stillWaiting,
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
   * Says a whole line word for word, from its recording (`RECORDED_LINES`).
   * False when none is ready, or the line cannot be said now: the caller is
   * talking, something is playing, the call is ending. The model is told it
   * was said, as it is of a recorded greeting, so that it carries on from
   * it; and it is written to the transcript as a line of the receptionist's,
   * under what it was said for, not as a filler.
   */
  private sayLine(session: RealtimeCallSession, text: string, why: 'silence-check' | 'not-caught'): boolean {
    const socket = session.socket;
    if (session.closed || isEnding(session.reply) || isPlaying(session.playback) || isHolding(session.floor)) return false;
    if (isCallerSpeaking(session.floor) || isSounding(session.floor)) return false;
    if (!session.streamSid || socket.readyState !== socket.OPEN) return false;
    const take = session.fillers?.line?.(text);
    if (!take) return false;
    this.logEvent(session, CallEventType.REPLY_REQUESTED, { reason: why, recorded: true, instructions: `Said from a recording: "${text}"` });
    this.toPlayback(session, { type: 'recording.played', kind: 'filler', text: take.text, bytes: take.audio.length, line: why }, take.audio);
    session.conversation?.addAssistantMessage?.(take.text);
    return true;
  }

  /**
   * The caller spoke, and neither transcriber made out a word of it. Nothing
   * is known of what they said, so nothing is saved, nothing is taken as an
   * answer, and the question they were asked stands, uncounted: they are
   * asked to say it again, once, in one fixed line. From its recording where
   * one is ready; where none is, the model is asked to say exactly that.
   */
  private notCaught(session: RealtimeCallSession): void {
    // Nothing is asked of anyone once the call is over or ending: only the goodbye is wanted then.
    if (session.closed || isEnding(session.reply)) return;
    const key = session.turnKey;
    const voicedMs = key === null ? 0 : Math.round(session.turnVoiced.get(key) ?? 0);
    this.logger.log(`Call ${session.callId}: neither transcriber made out a word of ${voicedMs} ms of speech; the caller is asked to say it again`);
    this.logEvent(session, CallEventType.OVERLAP_DECIDED, {
      said: '',
      by: 'transcribers',
      decision: 'ask again',
      why: 'neither transcriber made out a word of it, and it was speech, not a noise',
      unintelligible: true,
      voicedMs,
    });
    // A reply kept back from before this turn answers less than they have now said, and is not the one to say.
    this.dropWithheld(session);
    // The question read out for this turn was not answered by it: it is not counted against them.
    const plan = session.activePlan;
    if (plan && COUNTED_ASK.test(plan.action)) this.takeBack(session, plan.action, session.callerTurn);
    // From its recording, where one is ready. Where none is, the reply machine has asked the model for the line
    // (`wordsWaitOver`); a recording that cannot be played now (they are talking again) is left unsaid.
    this.sayLine(session, NOT_CAUGHT_LINE, 'not-caught');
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
    // Nor while OpenAI hears them speaking, or the line is loud with them and
    // OpenAI has not said so yet. A line due while they speak was due for the
    // turn BEFORE the one they are now in: on a real call (ada4611e) "Mm-hm."
    // and "Got it." were each played a third of a second after the caller's
    // last word, in the middle of what they were saying, and "Alright." was
    // played 160 ms into their next sentence.
    if (isCallerSpeaking(session.floor) || isSounding(session.floor)) return null;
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
    session.toolCallIn = responseId;
    if (name !== TOOL.UPDATE || session.closed || isEnding(session.reply) || isStale(session.reply, responseId)) return;
    // Where the reply speaks first, the acknowledgement is played as the caller's turn ends (`ackAtTurnEnd`),
    // not here: a save that begins now comes after the words, or is one the caller is not waiting on.
    if (this.speakFirst) return;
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
    // Where a second transcriber read any of it differently, its reading of the whole goes with them (`overlapOther`).
    const hearings = keys.map((id) => ({ kept: callerWords(session.transcript, id), hearing: this.hearingOfTurn(session, id) }));
    const other = hearings.some(({ hearing }) => hearing.disputed && hearing.live)
      ? hearings
          .map(({ kept, hearing }) => (hearing.disputed && hearing.live ? hearing.live : kept))
          .filter((text): text is string => Boolean(text))
          .join(' ')
          .trim()
      : '';
    session.overlapSecond = said && other && other !== said ? { said, other } : null;
    // Words said over one reply, and put aside until the caller had heard the
    // rest: by now they may have heard another, made after those words were in
    // the conversation. That reply was made knowing them, and has answered
    // them: answered again here, the caller hears a second reply to what they
    // said once. On simulated calls (seeds 89, 740) "It's a Honda", then
    // "Civic." said over a reply: the vehicle was saved and the name asked
    // for, and then "Civic." was answered by itself, with the make and model
    // asked for again. Not a question, a complaint or a check of the line:
    // one of those is answered unless a reply is known to have answered it.
    const latest = Math.max(0, ...keys.map((id) => session.turnOfItem.get(id) ?? Infinity));
    const asksSomething = said ? ['question', 'complaint', 'line_check'].includes(classifyCallerWords(said)) : false;
    if (keys.length > 0 && Number.isFinite(latest) && session.heardReplyKnew >= latest && !asksSomething) {
      this.logEvent(session, CallEventType.OVERLAP_DECIDED, {
        said,
        by: 'what they have heard since',
        decision: 'no reply',
        why: 'a reply made after these words were said has been heard since: it answered them',
      });
      this.noReplyNeeded(socket, session, said);
      return;
    }
    // The judge is asked only where the word lists cannot tell: an "okay" that may be an answer, a line of no
    // known kind. A question, a complaint or a detail is answered at once. On a real call (57e0a497) "Yeah,
    // how's it going?" waited 0.39 s for the judge to say it was not an acknowledgement.
    const plain = said ? ['question', 'complaint', 'line_check', 'small_talk', 'detail'].includes(classifyCallerWords(said)) : false;
    if (known && said && session.services.judge && !plain) {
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
        // (One made ahead of time, and said before its turn had ended, is still said in reply to that turn.)
        this.toTranscript(session, { type: 'reply.expected', key: effect.key, ...(effect.synthetic ? {} : { callerTurn: Math.max(session.callerTurn, this.predictedTurn(session, effect.key)) }) });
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
        // A reply of the model's is reaching them: what it was made knowing, they have now been answered on.
        if (effect.from === 0) {
          const item = itemOf(session.playback, effect.key);
          if (item && item.synthetic === false && item.responseId) session.heardReplyKnew = Math.max(session.heardReplyKnew, session.responseBeganAfter.get(item.responseId) ?? 0);
        }
        // The reply they spoke over the silence of is reaching them after all.
        if (spokeOverSilence(session.floor) && itemOf(session.playback, effect.key)?.synthetic === false) this.toFloor(session, { type: 'reply.sent' });
        const frame = this.audioOf(session, effect.key, effect.from, effect.to);
        session.journal?.output('twilio', 'media', { item: effect.key, bytes: frame.length });
        // In step with the journal: a frame is kept exactly when it is written there.
        session.sentAudio?.push(frame);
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
        // A reply made ahead of time was never an item of the conversation: what was heard of it is told to the model as it settles.
        if (!effect.key.startsWith(PREDICTION_PREFIX)) session.conversation?.truncate(effect.key, effect.audioEndMs);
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
  /**
   * The first audio of a reply that was asked for before the caller's latest
   * turn, while that turn is still waiting for its own reply: it answers less
   * than the caller has now said, and it is not known yet whether it is still
   * the one to say. Its audio is kept and not sent (`PlaybackState.withheld`).
   *
   * It is given up when a reply to the turn is asked for (`send`, and the
   * reply machine's own `dropUnheard`): the caller hears one reply, to all
   * they said. It is said after all when the turn turns out to need no reply
   * (a noise, a sound of thinking): then it is still the one to say
   * (`releaseWithheld`). Until one or the other, nothing of it is heard.
   *
   * Before this, such a reply was only given up once the turn's reply was
   * asked for, and by then it had often played: the turn was waiting for its
   * words, or for the caller to go on. On simulated calls (seeds 279, 566,
   * 869) the caller said "My name", paused, and said "is Jacob."; the reply
   * to "My name" played after "is Jacob.", and then the reply to that.
   *
   * Only its sound is kept back or given up here: a reply that is saving
   * (it has begun a tool call) is never cancelled for it, and what it saves
   * is saved (`askFacts`, `canDrop`). Never one the caller has heard any of:
   * speaking over a reply being heard is the floor's to judge. The first turn is left out, as in
   * `askForReply`: before it only the greeting is asked for.
   */
  private withholdIfOutrun(session: RealtimeCallSession, itemId: string): void {
    const current = currentResponse(session.reply);
    if (current === null || session.closed || isEnding(session.reply)) return;
    // Only at its first audio (its words may well be here before that), and only one at a time.
    if (withheldResponse(session.playback) !== null || hasAudio(session.playback, current)) return;
    // A turn of the caller's is waiting for its reply, and this is not it.
    if (callerTurns(session.reply) < 2 || turnEndedAt(session.reply) === null || turnReplies(session.reply).includes(current)) return;
    // (One that is saving is kept back like any other: only its sound is, and what it saves is saved all the same.)
    if (isStale(session.reply, current)) return;
    // Said over the receptionist, and put aside until the caller has heard the rest: that reply is the one being said.
    const key = session.turnKey;
    if (key === null || isOverlap(session.floor, key) || overlapsWaiting(session.floor)) return;
    // The turn's own reply has been asked for already: this one is not said. What it is saving, if anything, is still saved.
    if (askedSinceTurn(session.reply)) {
      this.logger.log(`Call ${session.callId}: a reply asked for before the caller's latest turn has begun to arrive after that turn's own was asked for; it is not said`);
      this.toPlayback(session, { type: 'response.dropped', responseId: current });
      return;
    }
    this.logger.log(`Call ${session.callId}: a reply asked for before the caller's latest turn has begun to arrive; it is kept back until that turn is answered or found to need no answer`);
    this.toPlayback(session, { type: 'response.withheld', responseId: current });
  }

  /** The reply kept back is given up: a reply to the caller's latest turn has been asked for. */
  private dropWithheld(session: RealtimeCallSession): void {
    const responseId = withheldResponse(session.playback);
    if (responseId === null) return;
    this.logger.log(`Call ${session.callId}: dropping a reply asked for before the caller's latest turn; that turn is getting its own`);
    this.toPlayback(session, { type: 'response.dropped', responseId });
  }

  /** The reply kept back is the one to say after all: the caller's latest turn needs no reply of its own. */
  private releaseWithheld(session: RealtimeCallSession): void {
    const responseId = withheldResponse(session.playback);
    if (responseId === null) return;
    this.logger.log(`Call ${session.callId}: the caller's latest turn needs no reply; the reply kept back for it is said`);
    this.toPlayback(session, { type: 'response.released', responseId, turnEndedAt: turnEndedAt(session.reply), lastSoundAt: lastSoundAt(session.floor), replies: turnReplies(session.reply) });
  }

  private forwardAudio(socket: MediaSocket, session: RealtimeCallSession, itemId: string, audio: Buffer): void {
    // A message that begins while the caller is talking, with no hold
    // judging them: the floor is told before the audio goes anywhere, and
    // makes one now, as if they had started to talk over it at its first
    // instant (`reply.begins`). Whether they are talking and whether a hold
    // is judging them is the floor's to say; it is asked here first, so that
    // on most chunks nothing more is looked at.
    this.withholdIfOutrun(session, itemId);
    // Also with a hold on that so far only watches (they spoke over a filler, or a word or two over the reply
    // before): this message must not begin over them either, and the floor stops playback for it.
    // And with their speech still under way by OpenAI's account, though they are quiet this instant: the message
    // begins, and is watched in case they go on.
    const talkingNow = isCallerTalking(session.floor) || isSounding(session.floor);
    if ((talkingNow && (!isHeld(session.floor) || holdPhase(session.floor) === 'watching')) || (!talkingNow && isCallerSpeaking(session.floor) && holdPhase(session.floor) === null)) {
      const current = currentResponse(session.reply);
      const stale = current !== null && isStale(session.reply, current);
      if (!stale && !session.closed && (itemOf(session.playback, itemId)?.bytesReceived ?? 0) === 0) this.toFloor(session, { type: 'reply.begins' });
    }
    this.toPlayback(
      session,
      {
        type: 'audio.received',
        key: itemId,
        responseId: predictionResponse(itemId) ?? currentResponse(session.reply),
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
        saves: this.saveWanted(session),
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
        if (result.plan) this.adoptPlan(session, result.plan, session.callerTurn);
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
          session.savedAck?.responseId === response.id || (!this.speakFirst && !spoken && saved && !ended && this.ackSilentSave(session) !== null);
        // What the model itself said with the save. The recorded ack is not
        // quoted to it: it says again whatever it is shown in quotes.
        const alreadySaid = spoken;
        // The read-back is spoken word for word from the backend's summary:
        // it is what the caller is confirming, so the model may not rephrase it.
        const readBackLine =
          latestState &&
          !closing &&
          latestState.readBack &&
          // Also one they spoke over and heard none of: it is read to them, not asked about.
          (latestState.nextAction === 'CONFIRM_DETAILS' || (latestState.nextAction === 'AWAIT_CONFIRMATION' && latestState.readBackHeard === ''))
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
        // A yes that was not taken: all that is left to do is say so. Left free to call a tool, the model asked
        // for the same completion again, and again, and said nothing: on a real call (116f03e7) three times in
        // a row, and the caller hung up on four seconds of silence after their yes. The reply to a refusal is
        // spoken, and says what the refusal says to say.
        const refusedYes = ended ? undefined : results.map((result) => result.output as { needsConfirmation?: unknown; reason?: unknown } | null).find((output) => output?.needsConfirmation === true);
        const speakOnly = refusedYes
          ? `Do not call a tool in this reply: speak. The caller's yes could not be taken. ${typeof refusedYes.reason === 'string' ? refusedYes.reason : 'Ask them once more, in a few words, whether the details are right.'}`
          : undefined;
        session.resultsSubmit = (kind, tag) => {
          const asked: ResponseRequest | null =
            kind === 'toolResultsGoodbye'
              ? goodbyeLine
                ? this.rightNow(session, { instructions: goodbyeLine, toolChoice: 'none', reason: 'tool-results-goodbye' })
                : { reason: 'tool-results-goodbye' }
              : kind === 'readBack' && readBack
                ? readBack
                : kind === 'toolResults'
                  ? speakOnly
                    ? this.rightNow(session, { reason: 'tool-results', toolChoice: 'none', instructions: speakOnly })
                    : // After the recorded ack, the rule against a second one goes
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
            const toSpeak = !oneOff && kind === 'toolResults' ? speakOnly : undefined;
            const noSecondAck = !oneOff && !toSpeak && request.instructions ? NO_SECOND_ACK_INSTRUCTIONS : undefined;
            this.logEvent(session, CallEventType.REPLY_REQUESTED, {
              reason: request.reason ?? 'tool-results',
              ...(oneOff ? { toolChoice: 'none', instructions: oneOff } : {}),
              ...(toSpeak ? { toolChoice: 'none', instructions: toSpeak } : {}),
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
        if (session.turnKey !== null) {
          session.turnVoiced.set(session.turnKey, effect.voicedMs);
          session.turnLongest.set(session.turnKey, effect.longestMs);
        }
        // The turn's end was set as the turn was counted (callerTurn), just before the floor was told of it.
        session.timing = {
          turn: session.callerTurn,
          endedAt: turnEndedAt(session.reply) ?? Date.now(),
          lastSoundAt: effect.lastSoundAt,
          replies: [],
          fillers: 0,
          ...(session.endpointOfTurn ? { endpoint: session.endpointOfTurn } : {}),
          ...(session.turnModelsOfTurn ? { turnModels: session.turnModelsOfTurn } : {}),
          ...(session.ownOfTurn ? { own: session.ownOfTurn } : {}),
        };
        session.endpointOfTurn = null;
        session.turnModelsOfTurn = null;
        session.ownOfTurn = null;
        this.timePrediction(session);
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
        // Answered or let go on its own account from here: the turn after it does not quote it (`unansweredBefore`).
        if (session.turnKey !== null) session.passed.add(session.turnKey);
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
    if (!session.saidSorry && /\b(?:sorry|apologi[sz]e|apologies)\b/i.test(text)) session.saidSorry = true;
    // Taken unless the message has been stopped or dropped, and then checked
    // against the guardrails and the required action (`words.check`).
    this.toPlayback(session, { type: 'words.received', key: itemId, responseId: predictionResponse(itemId) ?? currentResponse(session.reply), text });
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

    // One too many: the call ends and the goodbye is asked for. Otherwise the caller is checked on: in the
    // recorded line, word for word, where one is ready. Asked of the model, the line has come out as another
    // (real call ada4611e: "Sure. What's the make and model?").
    if (!ended && this.sayLine(session, SILENCE_CHECK_LINE, 'silence-check')) return;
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
        const read = this.wordsToJudge(session, effect.key, effect.text);
        const hearing = this.hearingOfTurn(session, effect.key);
        const dispute = hearing.disputed ? (answerInDispute(hearing) ? ('answer' as const) : ('words' as const)) : undefined;
        this.judgeLine(session, read, turn, this.otherReading(session, effect.key, effect.text, read), dispute).catch((error: unknown) =>
          this.abandon(session, 'judging a caller line', error),
        );
        return;
      }

      case 'write.callerLine': {
        if (!session.businessId || !session.callId) return;
        const { businessId, callId } = session;
        const { key, text } = effect;
        const turn = effect.turn !== undefined ? { callerTurn: effect.turn } : {};
        // Everything heard of the turn goes with the line: each transcript as
        // it came, which the call went by, and whether they disagree. Only
        // where a second transcriber heard it; a line with one reading is
        // written as it always was.
        const hearing = this.hearingOfTurn(session, key);
        const heard = hearing.live
          ? {
              heard: {
                live: hearing.live,
                liveFinal: hearing.liveFinal,
                ...(hearing.liveConfidence !== undefined ? { liveConfidence: hearing.liveConfidence } : {}),
                ...(hearing.placedBy ? { placedBy: hearing.placedBy } : {}),
                // The session's own reading, where the line kept is the live transcriber's.
                ...(hearing.source === 'live' && hearing.openai ? { openai: hearing.openai } : {}),
                source: hearing.source ?? 'openai',
                disputed: hearing.disputed,
              },
            }
          : {};
        const op: IntakeOperation = { kind: 'caller_speech', text, ...(hearing.disputed ? { disputed: true as const } : {}), ...heard };
        void this.enqueue(session, async () => {
          const result = await session.services.callSession.applyIntakeOperation(businessId, callId, op, { ...turn, judge: false });
          this.toTranscript(session, { type: 'callerLine.saved', key, ended: result.ended });
        });
        this.holdBackSaved(session, effect.turn, hearing);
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
  private callerTranscript(session: RealtimeCallSession, itemId: string, written: string | null): void {
    // The transcriber's own prompt, written out for a sound with no words in it, is a turn with no words.
    const prompt = writesThePrompt(written);
    if (prompt) this.logger.log(`Call ${session.callId}: the transcriber wrote out its own prompt ("${written}") for the turn; taken as no words`);
    const given = prompt ? '' : written;
    // A word written for a blip of sound that held none is nobody's reading of the turn.
    const noise = this.isBlip(session, itemId, keptWords(given));
    if (noise) this.logger.log(`Call ${session.callId}: the transcriber wrote "${given ?? ''}" for a sound of ${Math.round(session.turnLongest.get(itemId) ?? 0)} ms the live transcriber heard nothing in; taken for a noise`);
    // Kept as it came, beside whatever line the call keeps: the two readings are compared from here (`hearingOfTurn`).
    if (!session.sessionText.has(itemId)) session.sessionText.set(itemId, noise ? null : keptWords(given));
    if (noise || (written !== null && !given?.trim())) session.heardNothing.add(itemId);
    const text = this.keepsLiveLines(session) ? this.liveLine(session, itemId, given) : given;
    // The receptionist's own words heard back are no line of the caller's.
    // Asked of the words that are kept, once anything in another script is out.
    const kept = keptWords(text);
    this.toTranscript(session, { type: 'caller.transcribed', key: itemId, text, echo: kept ? this.isEcho(session, kept) : false, ...(noise ? { noise } : {}) });
  }

  /**
   * Whether what the session's transcriber wrote for a turn was written for
   * a blip of sound and not for speech (`BLIP_VOICED_MS`): no stretch of
   * voice in the turn was long enough to be a word, by the gateway's own ear,
   * the words are one or two and
   * no answer, and a second transcriber, listening and placed in the same
   * audio, has nothing at all in that stretch. Every one of those: with no
   * second transcriber, or one whose words cannot be placed, the words stand.
   */
  private isBlip(session: RealtimeCallSession, itemId: string, kept: string | null): boolean {
    if (!kept || !session.liveWords?.listening) return false;
    if (isOverlap(session.floor, itemId)) {
      // Said over the receptionist: by the session's own measure of the speech (`BLIP_SPOKEN_MS`).
      const spoken = session.turnSpoken.get(itemId);
      if (spoken === undefined || spoken >= BLIP_SPOKEN_MS) return false;
    } else {
      const longest = session.turnLongest.get(itemId);
      if (longest === undefined || longest >= BLIP_VOICED_MS) return false;
    }
    if (kept.trim().split(' ').filter(Boolean).length > BLIP_MAX_WORDS) return false;
    if (readYesNo(kept) !== null || isBackchannel(kept)) return false;
    const placed = this.placedWords(session, itemId);
    return placed !== null && !placed.uncertain && placed.text === '';
  }

  /** Whether the call keeps the live transcriber's words for its caller lines (AI_REALTIME_TRANSCRIPT=deepgram, with one listening). */
  private keepsLiveLines(session: RealtimeCallSession): boolean {
    return this.transcript === 'deepgram' && session.liveWords !== null;
  }

  /**
   * The line the call keeps of a caller turn, with AI_REALTIME_TRANSCRIPT=
   * deepgram: what the live transcriber made of the turn's speech, read as
   * the session's own transcript of it comes, so nothing waits any longer
   * than before. The session's words where the live transcriber has none of
   * its own (it is down, or heard nothing): a turn the turn detector found and
   * neither transcriber made out stays a line of no words, as before.
   */
  private liveLine(session: RealtimeCallSession, key: string, given: string | null): string | null {
    const since = session.turnSince.get(key);
    const live = session.liveWords;
    if (since === undefined || !live?.listening) return given;
    // By where the turn lies in the call's audio, when that is known: its settled words, and no other turn's.
    const placed = this.placedWords(session, key);
    if (placed) {
      const text = placed.text && placed.final && !placed.uncertain ? inLatinScript(placed.text) : null;
      if (text && text !== given) this.logger.log(`Call ${session.callId}: the line kept is the live transcriber's "${text}"; the session's was "${given ?? ''}"`);
      if (text) {
        session.liveText.set(key, text);
        session.liveHeard.set(key, { final: true, ...(placed.confidence !== undefined ? { confidence: placed.confidence } : {}), placedBy: 'audio' });
      }
      return text || given;
    }
    // Up to where the next turn's speech began, if it has: its words are its own.
    const turns = [...session.turnSince.keys()];
    const next = turns[turns.indexOf(key) + 1];
    // And nothing first heard of once this turn had been committed: that is what they said next, whether or not
    // it has become a turn yet. Read as this turn's transcript came, the turn after had often begun and not ended,
    // and its first words were kept as the end of this turn's line.
    const until = Math.min(next === undefined ? Infinity : (session.turnSince.get(next) ?? Infinity), (session.turnCommittedAt.get(key) ?? Infinity) + 1);
    const heard = inLatinScript(live.heardSince(since, until));
    if (!heard) return given;
    if (heard !== given) this.logger.log(`Call ${session.callId}: the line kept is the live transcriber's "${heard}"; the session's was "${given ?? ''}"`);
    // The live reading of the turn, as kept, and whether all of it is settled: the session's own is beside it (`sessionText`).
    session.liveText.set(key, heard);
    session.liveHeard.set(key, { final: live.settledSince(since, until), placedBy: 'arrival' });
    return heard;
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
    if (item.key.startsWith(PREDICTION_PREFIX)) this.predictionSettled(session, item);
    const isGreeting = item.responseId !== null && item.responseId === session.greetingResponseId;
    const asStored = Boolean(session.greeting) && comparable(session.greeting ?? '').startsWith(comparable(item.text));
    if (session.callerTurn <= 1 && item.stopped === 'interrupted' && (isGreeting || asStored)) session.greetingCut = true;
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
      ...(item.line ? { line: item.line } : {}),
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
    const live = this.liveOf(session, key);
    if (!live || readYesNo(text) !== null || readYesNo(live) === null) return text;
    this.logger.log(`Call ${session.callId}: the live transcriber heard "${live}" where the transcript has "${text}"; the judge reads the first`);
    return live;
  }

  /**
   * The other transcriber's words for a caller line, when it read the line
   * differently from the words the judge is given (`sameWords`), or
   * undefined. The judge reads both then (`judgeLine`).
   */
  private otherReading(session: RealtimeCallSession, key: string, transcript: string, read: string): string | undefined {
    const live = this.liveOf(session, key);
    const other = read === transcript ? live : transcript.trim();
    return other && !sameWords(read, other) ? other : undefined;
  }

  /**
   * Has the judge read a caller line, and folds what it found into the call.
   *
   * With `other`, a second transcript of the line that disagrees with the
   * first, the judge reads both at once, and where the first tells nothing
   * of what the caller needs and the second does, the second is the one
   * folded in. On a real call (4dbce454) the judge was given "I don't know,
   * it's frustrating." and found nothing; the other transcriber had "I don't
   * know. It's not starting.", which nobody read. Only for what help they
   * need and what is wrong: a yes or a no is taken from the second reading by
   * `wordsToJudge`, under its own rule.
   */
  private async judgeLine(session: RealtimeCallSession, text: string, turn: { callerTurn?: number }, other?: string, dispute?: 'words' | 'answer'): Promise<void> {
    if (!session.businessId || !session.callId) return;
    const { businessId, callId } = session;
    const ask = (words: string) => session.services.callSession.judgeCallerLine(businessId, callId, words).catch(() => null);
    let [judgment, second] = await Promise.all([ask(text), other ? ask(other) : null]);
    let read = text;
    if (other && second && saysWhatIsNeeded(second) && !(judgment && saysWhatIsNeeded(judgment))) {
      this.logger.log(`Call ${callId}: the judge found what the caller needs in "${other}" and not in "${text}", two transcripts of one line; the first of these is folded in`);
      judgment = second;
      read = other;
    }
    if (!judgment || session.closed || isEnding(session.reply)) return;
    // The judge read text, one transcript or both, and never the audio: where two settled transcripts of the line disagree, it cannot say which was spoken.
    const op: IntakeOperation = judgment.kind === 'judgment' && dispute ? { ...judgment, disputed: dispute } : judgment;
    const result = await this.enqueue(session, () => session.services.callSession.applyIntakeOperation(businessId, callId, op, turn));
    if (result) this.judged(session, result, read);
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
      const audio = session.callerAudio;
      const sent = session.sentAudio;
      session.callerAudio = null;
      session.sentAudio = null;
      const written = this.journalSink.write(journal, audio && audio.bytes > 0 ? audio.mulaw() : undefined, sent && sent.bytes > 0 ? sent.mulaw() : undefined);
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
    this.toPrediction(session, { type: 'teardown' });
    session.conversation?.close();
    session.liveWords?.close();
    session.liveWords = null;
    session.turnModels?.close();
    session.turnModels = null;
    session.ownModels?.close();
    session.ownModels = null;
    if (session.sttHealthTimer) clearTimeout(session.sttHealthTimer);
    session.sttHealthTimer = null;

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
