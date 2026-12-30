/**
 * The cascade voice pipeline (VOICE_PIPELINE=cascade): three parts that each
 * do one job, with the clerk in charge.
 *
 *   ears    Deepgram, the only transcriber (LiveWords: opened at the voice
 *           webhook, finalised as each turn ends, its stalls caught).
 *   turns   our own detector (kernel/own-turns.ts: Silero, Smart Turn, the
 *           ceilings), and the floor (kernel/floor.ts) for barge-in.
 *   clerk   the intake (conversation/intake.ts, through CallSessionService):
 *           it reads the words, keeps the state, decides what is next.
 *   model   one streamed text call per turn (TextModel): the words of the
 *           reply, and tool calls if it saves. Never forced to call one.
 *   voice   ElevenLabs Flash (CascadeVoice): says exactly the text approved.
 *
 * One turn: our detector ends it, Deepgram is finalised, its words are
 * waited for (at most WORDS_WAIT_MS), the clerk reads them and gives the
 * plan. If the clerk knows the exact line (a fixed line, or the follow-up to
 * a plain answer), the voice says it with no model; otherwise the model
 * writes the reply, each sentence is checked (`checkReply`,
 * `checkReplyAgainstAction`) before the voice says it, and its tool calls go
 * to the clerk as they come. Playback, marks and clears are the playback
 * machine's (kernel/playback.ts), as on the realtime path.
 *
 * The realtime path (realtime-voice.gateway.ts) is untouched and stays the
 * fallback. This gateway shares its machines and its journal, not its code.
 */

import type { IncomingMessage } from 'node:http';
import { join } from 'node:path';

import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { CallEventType, type BusinessFacts } from '@towai/shared';
import { WebSocketServer } from 'ws';

import { CallSessionService } from '../../../call-session/call-session.service';
import { doubtfulName, type IntakeOperation, type IntakeSnapshot } from '../../../conversation/intake';
import type { ConversationContext } from '../../../conversation/types';
import { ASKED_AS_ONE, ASKED_ONCE, ASK_PHRASINGS, MAX_ASKS, SHORT_ASKS, THOUGHT_OVER, TOPIC_OF_REQUIREMENT, type NextActionPlan, type Topic } from '../../../conversation/next-action';
import { placeTogether, pointOnRoad } from '../../../conversation/location';
import { askedAbout } from '../../../conversation/ready-answers';
import { ETA_ANSWER, PRICE_ANSWER } from '../../../conversation/ready-answers';
import { checkReply } from '../../../conversation/guardrails';
import { checkReplyAgainstAction, questionsIn } from '../../../conversation/response-check';
import { BusinessConfigService } from '../../../modules/businesses/business-config.service';
import { feedGauge, frameRms, gaugeFloor, newGauge, type GaugeState } from '../../audio/speech-gauge';
import {
  ACK_LINES,
  HOLD_LINES,
  CALLBACK_GOODBYE_LINE,
  extractRequestFor,
  saveMessage,
  understandRequestFor,
  understandMessage,
  FAILURE_GOODBYE_LINE,
  FALLBACK_OPENING,
  LEAD_LATE_LINE,
  leadNote,
  leadPrompt,
  NOTE_DANGER_TOOL,
  FIXED_LINES,
  GREETING_AGAIN_LINE,
  GREETING_BACK_LINE,
  GO_AHEAD_LINE,
  HEAR_YOU_LINE,
  OWN_IT_LINE,
  SORRY_LINE,
  LINE_CUT_LINE,
  NOT_SURE_LINE,
  OPEN_DOOR_LINE,
  READ_BACK_NO_LINE,
  SILENCE_GOODBYE_LINE,
  SILENCE_GOODBYE_NOTHING_LINE,
  jobExists,
  claimsReady,
  promisesHelp,
  speaksAsCaller,
  TAKE_YOUR_TIME_LINE,
  TURN_LIMIT_GOODBYE_LINE,
  UNCONFIRMED_GOODBYE_LINE,
  ackFor,
  cascadeReplyPrompt,
  cascadeSystemPrompt,
  plainAnswer,
  sampleOf,
  turnNote,
} from '../../cascade/cascade-prompt';
import { CascadeHistory } from '../../cascade/history';
import { didYouSay, doubtsAbout, MISHEARD_LINES, oddAnswer, slotsOfOdd, type Doubt, type HeardField } from '../../cascade/hearing';
import { cascadeKeyterms } from '../../cascade/keyterms';
import { LineBank } from '../../cascade/line-bank';
import { SentenceCutter, withoutQuestion } from '../../cascade/sentences';
import { LAYER_NAME, slowLayer, type Layer, type Stages } from '../../cascade/stages';
import { intonationOnly, meaningOf, parseUnderstanding, questionIn, settleUnderstanding, topicOf, TALKS_OF_THE_TALK, UNDERSTAND_TOOL, understandByRules, yesNoQuestion, type Meaning, type Understanding } from '../../cascade/understanding';
import { restatesDetails } from '../../cascade/summary-check';
import { hasPrices, priceFault, saidByBusiness, type PromptFacts } from '../../cascade/business-facts';
import { OPENS_WITH_ACK, SURE, asksWhatTheySaid, fillerFor, firstGuess, fromUnderstanding, noFairChance, notForSaving, restFromCut, wantsAnswer, type Verdict } from '../../cascade/verdict';
import { wordHazard } from '../../../conversation/risk';
import { HAZARD_LABEL } from '../../judgment/typesafe-questions';
import { endOfCallPass } from '../../cascade/end-of-call';
import { asksForCallback, asksToEnd, saidOnce } from '../../cascade/caller-intent';
import { FRAGMENT_WAIT_MS, GO_ON_LINE, endsMidPhrase, joinSplitOrdinals, withToo } from '../../cascade/fragments';
import { natural } from '../../cascade/manners';
import { PHONE_AGAIN_LINES, PHONE_MIN_DIGITS, dialable, digitCount, digitsSaid, endOfCallerId, lastTry, numberFix, numberIn, phoneSaid, saysAYear, wholeNumber, type NumberFix } from '../../cascade/phone-words';
import {
  NUMBER_FROM_START_LINE,
  numberNow,
  theirVehicle,
  voicedDigits,
  allWeHave,
  askAgainFor,
  asksForDetails,
  asksForOwn,
  asksWhatWeNeed,
  checkNumber,
  landmarkIn,
  notSaidBack,
  ownDetail,
  partOfNumber,
  rejectsSayBack,
  savedNow,
  sayBack,
  stillNeeded,
  shortTrouble,
  spokenPlace,
  vaguePlace,
  withLandmark,
  type SaidBack,
  type SaidBackKey,
} from '../../cascade/say-back';
import { SERVICE_WHAT_LINES, saysSomethingElse, serviceNamed } from '../../cascade/service-words';
import { locationAnswer, numberYes, serviceAnswer } from '../../cascade/known-follow-ups';
import { CASCADE_CHECK_MODEL, CASCADE_EXTRACT_MODEL, CASCADE_LEAD_MODEL, CASCADE_TEXT_MODEL, type TextModel, type TextModelEvent, type TextModelRequest } from '../../cascade/text-model';
import { CASCADE_VOICE, type CascadeVoice, type VoiceSession } from '../../cascade/voice';
import { reasonFor } from '../../realtime/action-note';
import { KEY_OF_TOPIC, LEAVE_IT_LINE, MAKE_AND_MODEL_LINE, PLAIN_TRIES, RECALL_TRIES, SIMPLE, askedLine, asksWhatWeAsked, detailBeside, explains, questionNamed, SLOW_DOWN_AGAIN, SLOW_DOWN_SORRY, TOPIC_OF_KEY, answerTo, askingLine, confusion, deniedDetail, plainWords, type AskedAbout } from '../../cascade/slow-down';
import { asksToHearAgain, asksWhy, saysUnsure, classifyCallerWords, completeAnswer, isAskingForTime, isBackchannel, isNoise, isPresenceCheck, nameIn, readYesNo } from '../../realtime/caller-words';
import { CallerAudio } from '../../realtime/journal/caller-audio';
import { CALL_JOURNAL_SINK, CallJournal, type JournalInputSource, type JournalSink } from '../../realtime/journal/call-journal';
import { defaultJournalFileName, FileJournalSink } from '../../realtime/journal/file-sink';
import { keepCallTest } from '../../cascade/call-to-test';
import {
  isCallerSpeaking,
  isCallerTalking,
  isHeld,
  isSounding,
  holdPhase,
  lastSoundAt,
  overlapKeys,
  overlapsWaiting,
  spokeOverSilence,
  step as floorStep,
  initialFloor,
  type FloorEffect,
  type FloorEvent,
  type FloorState,
  type FloorTimer,
  type StoppedReply,
} from '../../realtime/kernel/floor';
import { SILERO_WINDOW_MS, initialOwnTurns, stepOwnTurns, type OpenedBy, type OwnTurnsEffect, type OwnTurnsEvent, type OwnTurnsState } from '../../realtime/kernel/own-turns';
import {
  BYTES_PER_MS,
  bytesToMs,
  heardPortion,
  initialPlayback,
  isPlaying,
  itemOf,
  step as playbackStep,
  type PlaybackEffect,
  type PlaybackEvent,
  type PlaybackState,
  type ReplySettledEffect,
  type StopReason,
} from '../../realtime/kernel/playback';
import { LiveWords, REALTIME_LIVE_WORDS, STALL_BACKLOG_BYTES, backlogStart } from '../../realtime/live-words';
import { FILLER_LINES, type FillerKind } from '../../realtime/filler-bank';
import { NOT_CAUGHT_LINE, READ_BACK_QUESTION, SILENCE_CHECK_LINE, confirmedGoodbyeLine, renderReadBack, renderReadBackRest, spokenService } from '../../realtime/spoken-lines';
import { STT_PREOPENER, type SttPreopener } from '../../realtime/stt-preopen';
import { REALTIME_TURN_MODELS, SPEECH_PROBABILITY, type OwnTurnModels, type TurnModelsProvider } from '../../realtime/turn-models';
import { TOOL, toIntakeOperation } from '../../realtime/realtime-tools';
import type { SttProvider, SttSessionCallbacks } from '../../stt/stt-provider.interface';
import type { MediaSocket } from './media-stream.gateway';
import { StreamGate } from './stream-gate';

/** Where Twilio's media stream for a cascade call connects. */
export const CASCADE_STREAM_PATH = '/api/telephony/twilio/cascade';
/** The lines the cascade path makes once in its voice and keeps (`LineBank`). */
export const CASCADE_LINE_BANK = Symbol('CASCADE_LINE_BANK');
/** Settings of the cascade path not given by the providers (`CascadeSettings`). */
export const CASCADE_SETTINGS = Symbol('CASCADE_SETTINGS');

export interface CascadeSettings {
  /** How long a turn's reply waits for Deepgram's settled words after the turn ends. */
  wordsWaitMs: number;
  /** The caller's line is read while our detector is still deciding the turn has ended (`readAhead`). CASCADE_READ_AHEAD=off turns it off. */
  readAhead: boolean;
  /** The same while Deepgram has stalled: it is being reconnected, and may yet answer. */
  stalledWordsWaitMs: number;
  /** How long a turn waits for the background read of the turn before it (brief: 1.5 s). */
  extractWaitMs: number;
  /** The most tokens a reply may run to. */
  maxReplyTokens: number;
  /**
   * Who leads the conversation (CASCADE_LEAD). clerk: the clerk's own lines, with a small model answering questions in
   * one sentence. model: one lead model writes the whole reply on every caller turn, and the clerk checks it.
   */
  lead: 'clerk' | 'model';
  /** The whole set of questions (`ConversationContext.allQuestions`): safety everywhere, the spare, the drop-off, the number read out. */
  allQuestions: boolean;
}

export const DEFAULT_CASCADE_SETTINGS: CascadeSettings = { allQuestions: true, wordsWaitMs: 1_200, stalledWordsWaitMs: 2_000, extractWaitMs: 1_500, maxReplyTokens: 160, lead: 'clerk', readAhead: true };

/** Model-led: no first sentence approved this long after the turn ended, and the one neutral line is played. */
const LEAD_LATE_MS = 2_200;
/** Model-led: the most sentences of the lead model's that are said in one reply. */
const LEAD_MAX_SENTENCES = 3;
/** Model-led: a question of the lead model's about a phone number, however it is worded. Not a house, unit or exit number. */
const ASKS_A_NUMBER = /\b(?:phone|cell|mobile|reach you|call you back|call(?:ing)? you on|(?:best|good|right|callback|call-back|contact|this|that|same|what|which|a|your|the|different|another|other) number|number (?:to|for|we|should|can|is|you))\b/i;
const NOT_A_PHONE_NUMBER = /\b(?:house|street|building|unit|apartment|suite|exit|route|highway|mile|plate|policy|model|room|lot|space|bay) number\b|\bnumber (?:on|of) the\b/i;
/** Whether a sentence of the lead model's asks about the callback number, which is the clerk's to ask (item 1). */
export function asksForNumber(sentence: string): boolean {
  return sentence.includes('?') && ASKS_A_NUMBER.test(sentence) && !NOT_A_PHONE_NUMBER.test(sentence);
}
/** Model-led: fair chances a caller has to give a required detail before the call may close without it. */
const CLOSE_CHANCES = 2;
/** Model-led: times a missing detail is asked for at the close, however the caller answers: a call does not go round for ever. */
const CLOSE_ASKS_MAX = 3;
/** Model-led: how long a save waits for the understanding of a line the word rules took for a question or a complaint. */
const UNDERSTOOD_WAIT_MS = 1_500;
/** Model-led: how long the read of the whole call for a missing detail is given, once a call. */
const REREAD_MS = 2_500;
/** Model-led: the question each topic is asked with, as the clerk names its asks. */
const LEAD_ASK_OF_TOPIC: Partial<Record<Topic, string>> = { service: 'ASK_SERVICE_TYPE', condition: 'ASK_VEHICLE_CONDITION', location: 'ASK_LOCATION', vehicle: 'ASK_VEHICLE', movable: 'ASK_VEHICLE_MOVABLE', name: 'ASK_CUSTOMER_NAME' };
/** Model-led: each required detail, as the read of the whole call is asked for it. */
const NOTE_TOPIC_OF_REQUIREMENT: Readonly<Record<string, string>> = {
  serviceType: 'what help they need',
  location: 'where the vehicle is',
  vehicle: 'the vehicle (make and model)',
  vehicleCondition: 'what is wrong with the vehicle',
  vehicleMovable: 'whether the vehicle can still drive',
  customerName: "the caller's name",
};
/** Model-led: the details of the record each required detail is saved in. */
const SLOTS_OF_REQUIREMENT: Readonly<Record<string, readonly string[]>> = {
  serviceType: ['serviceType'],
  location: ['location'],
  vehicle: ['vehicleMake', 'vehicleModel', 'vehicleType'],
  vehicleCondition: ['vehicleCondition'],
  vehicleMovable: ['vehicleMovable'],
  customerName: ['customerName'],
};
/** Model-led: the lead model checking the caller is safe, in its own words. */
/** The short safety question, for a caller stopped by a road. */
const ROADSIDE_LINES: readonly string[] = [...(ASK_PHRASINGS['HANDLE_SAFETY:roadside'] ?? []), ...(ASK_PHRASINGS['HANDLE_SAFETY:waiting'] ?? [])];
/** After a read-back, when only a detail or two changed: those are said, and this is asked, never the whole list again. */
const READ_BACK_CHANGE_QUESTION = 'Is everything else right?';
/** How long an acknowledgement waits for the line it goes with, from the words. Past it, a longer one that covers the wait. */
const ACK_HOLD_MS = 700;
/** Plans whose reply closes or confirms: no "Mm-hm." before it (real call bcdd5768, before the goodbye). */
const CONFIRMING = new Set(['CONFIRM_DETAILS', 'AWAIT_CONFIRMATION', 'CLOSE']);
const capital = (line: string) => line.charAt(0).toUpperCase() + line.slice(1);
/** "No.", "My friend is bleeding." to the safety question: not "No, nobody's hurt." or "We're fine." */
const notSafe = (words: string) =>
  /^(?:no|nope|not really)\W*$/i.test(words.trim()) ||
  /\b(?:not|isn'?t|aren'?t) (?:all )?(?:okay|ok|safe|fine|all right|alright)\b/i.test(words) ||
  ['a possible injury', 'fire or fuel risk'].includes(wordHazard(words) ?? '');
const SAFETY_SAID = /\b911\b|\b(?:are|is) (?:you|everyone|everybody)(?: all)? (?:okay|ok|safe|all right|alright|hurt|injured)\b|\bsomewhere safe\b|\bsafe (?:place|spot|distance)\b|\b(?:out|clear) of (?:the way of )?traffic\b|\banyone(?:'s| is) (?:hurt|injured)\b/i;

/** No caller audio for this long, with nothing playing or on its way: "Still there?" (as on the realtime path). */
const NO_INPUT_MS = 7_000;
/** The same after the caller asked for a moment. */
const PATIENT_NO_INPUT_MS = 25_000;
/** A filler covers the wait for a reply this long after the turn ended. */
const FILLER_AFTER_MS = 1_100;
/** A filler is played only after this much quiet from the caller. */
const FILLER_QUIET_MS = 300;
/**
 * A question of the reply's waits this long past the moment it is ready for the read of the caller's details,
 * then is checked against the plan as it stands (brief A). Not when this answer may finish the details: then it
 * waits for the read, so the read-back is never overtaken by a question.
 */
const QUESTION_WAIT_MS = 300;
/** A sentence of the reply that only acknowledges, said after a recorded acknowledgement: not said twice. */
const ACK_ONLY = /^(?:got it|okay|ok|alright|all right|thanks|thank you|great|sure|perfect|understood)[.!,]*$/i;
/** Nothing heard of a reply this long after the turn ended: a stall line, and the reply is waited for again. */
const REPLY_STALL_MS = 5_000;
/** Stall lines before the call is given up as a failure. */
const REPLY_STALL_LIMIT = 3;
/** The goodbye is heard out, or the line is closed this long after it was begun. */
const GOODBYE_LIMIT_MS = 20_000;
/** A stream that does not say which call it is closes after this long. */
const STREAM_START_TIMEOUT_MS = 10_000;
/** What Twilio sends at once, at most. */
const STREAM_MAX_PAYLOAD_BYTES = 64 * 1024;
/** Our detector ends turns: a sound over a reply that went on longer than this was talked over (as with AI_REALTIME_ENDPOINT=own). */
const OWN_TALKED_OVER_MS = 700;
/** The caller's recent frames kept: for Silero, and for a new transcriber connection. */
const FRAMES_KEPT = 500;
/** What a new transcriber connection is sent first, from the audio just before it. */
const STALL_REPLAY_MS = 1_500;
/** The most audio a connection opened again is sent, back to where the stalled one got to; a little before that point. */
/** Whole read-backs a call may hear: the first, and one after each of two corrections. */
export const READ_BACK_LIMIT = 3;
/** Times a call is asked what to change in the read-back: a third no after two tries ends it as the limit above does. */
export const READ_BACK_NO_LIMIT = 2;
const STALL_REPLAY_MAX_MS = 6_000;
const STALL_REPLAY_MARGIN_MS = 300;
/** How often the transcriber's health is looked at, and journalled. */
const STT_HEALTH_MS = 1_000;
/** The end-of-call pass is given this long; past it, the lead stands as saved turn by turn. */
const END_OF_CALL_MS = 25_000;
/** Deepgram stalled this long and still not back: the call cannot hear, and ends with a callback. */
const STALL_GIVE_UP_MS = 8_000;
/** A transcriber connection that went down is opened again at most this often. */
const REVIVE_EVERY_MS = 3_000;
/** A turn with this much voice and no words was someone speaking, not a noise. */
const UNHEARD_SPEECH_VOICED_MS = 500;
/**
 * A stop is provisional (Part 3, 9 December 2026): the sound that stopped a reply is confirmed as the caller taking
 * the floor only when words arrive for it, or its voice lasts this long. Chosen from the audio rehearsal of the seven
 * journalled cascade calls: every wordless sound that stopped a reply held Silero's voice for 416 to 1,152 ms (a
 * breath, a cough, a word from the room), and nothing with no words went longer but one 4.8 s stretch of speech the
 * transcriber lost. Under it, with no words, the cut reply is said again.
 */
const CUT_CONFIRM_VOICED_MS = 1_500;
/** A reply stopped by a sound no turn came of: looked at this long after the stop, and said again if nobody spoke. */
const CUT_CHECK_MS = 1_500;
const CUT_CHECK_LIMIT = 4;
/** A half answer held for more that never came is answered this long after it was held. */
const FRAGMENT_RESCUE_MS = 3_000;
/** A cut reply is said again only this soon after it was stopped. */
const CUT_KEPT_MS = 10_000;
/**
 * Silero's score at and over which a frame is voice for the stop-talking decision (item 8b). The made noises of the
 * rehearsal (cough, door, road, wind, engine) never scored over 0.13; a passing truck reached 0.88, for under 200 ms;
 * every stretch of real speech sat at 0.97 to 1 throughout.
 */
const VOICE_P = SPEECH_PROBABILITY;
/** Silero windows looked back over for that: the latest may be one window behind the frame. */
const VOICE_LOOKBACK_MS = 130;
/** How long a turn whose first guess is unsure waits for the understanding's verdict, from when it was asked for (measured on 46 requests of the replays: median 0.83 s, nine in ten within 1.1 s). */
const VERDICT_WAIT_MS = 1_300;
/** Deepgram this far past the turn's last speech, or past its end, has worked through all of it: it is not stalled. */
const KEEPING_UP_MS = 700;
/** ...and its words are about the turn to its end, give or take this: not half of it, with the rest never sent (fuzz seed 587). */
const WORDS_SHORT_MS = 500;
/** A filler waits this long again for a verdict that is not in. */
const FILLER_RECHECK_MS = 300;
/** Sounds of thinking for a question. Not "Good question.": said to a complaint it was a taunt (real call 6ab9104e). */
const QUESTION_FILLERS: readonly string[] = FILLER_LINES.question.filter((line) => line !== 'Good question.');
/** An acknowledgement that opens a line, alone in its sentence: dropped when a filler has just been heard. */
const LEADING_ACK = /^(?:Got it|Okay|Alright|Thanks|Right|Mm-hm)[.,!]\s+(?=\S)/;
/** Speech windows of Silero's kept, for where to start a new transcriber connection. */
const SPEECH_ENDS_KEPT_MS = 15_000;
/**
 * Deepgram has not yet worked through a turn's audio when its words are due: they are late, not missing, and are
 * waited for this much longer (the filler covers the wait). Real call df64611e: "I didn't catch that" was said twice in
 * its first 18 s.
 */
const LATE_WORDS_MAX_MS = 2_500;
/** How often the wait for late words looks again at how far Deepgram has got (its empty results move it on, and wake nothing). */
const LATE_WORDS_POLL_MS = 100;
/** How long the line is kept open after a goodbye the caller spoke over, for their last words to be read. */
const LAST_WORDS_WAIT_MS = 4_000;
/**
 * How much longer a turn that answers a question people stop and think over (`THOUGHT_OVER`) waits, from the turn's
 * end, for the caller to go on, when the answer is not whole (audit, LONG RUN item 10; the old path's patience,
 * AI_REALTIME_PATIENCE_MS=600, real call 40098d72: "I am in 70", a pause, "Second Street on Broadway Avenue").
 */
const PATIENCE_MS = 600;
/** The same wait, counted from their last sound: a turn that ended on a long quiet has had most of it already (real call ef773841: 1.5 s of quiet, then 0.65 s more). */
const PATIENCE_FROM_SOUND_MS = 1_200;
/** From the end of a turn whose words end on a comma, how long the caller has to go on before it is answered as it is. */
const COMMA_WAIT_MS = 2_000;
/** A sound shorter than this written as one or two words is a click, not a word (the old path's BLIP_VOICED_MS, real call 116f03e7). */
const BLIP_VOICED_MS = 120;
/** A stretch of sound shorter than this, with no word in it, is not the caller going on (`blipEnded`). "No" takes longer to say. */
const NOISE_BLIP_MS = 200;
/** Times a number that did not come through is asked for again in other words; then the plan's own question, whose asks are counted. */
const PHONE_AGAIN_LIMIT = 2;
/** The goodbye that fits the record: "You're all set" only after the caller's yes to the read-back (real call 1cb61224). */
const goodbyeLine = (state: IntakeSnapshot | undefined): string => (state?.unconfirmed ? UNCONFIRMED_GOODBYE_LINE : confirmedGoodbyeLine(state));
/** Times the number is asked for again at the read-back, before the team is left to confirm it. */
const NUMBER_TRIES = 2;
/** Another detail named beside the number. */
const OTHER_DETAIL = /\b(?:name|road|street|avenue|address|location|place|car|truck|van|suv|vehicle|model|tow|winch)\b/i;
/** "Still there?" said with no count from the intake (its save failed): after this many, the call is let go. */
const SILENCE_CHECKS_WITHOUT_INTAKE = 2;
/** An apology, by its words: said at most once a call. */
/** A no with nothing else in it. */
const BARE_NO = /^(?:(?:no|nope|nah|not?|sir|ma'am|i (?:didn'?t|did not)(?: say that)?|that'?s not (?:it|right)|it'?s not)\b[\s,.!]*)+$/i;
const APOLOGY = /\b(?:sorry|apologi[sz]e|apologies|my bad)\b/i;
/** The question each detail is first asked with, for telling a whole answer to it (`thinkingItOver`; as the old path's). */
/**
 * Every line the clerk leads with that is always the same words (LONG RUN item 14): recorded once in the call's
 * voice and played from the bank. A wording with a name, a road or a vehicle in it ({road}, {vehicle}) is voiced live.
 */
export const CLERK_LINES: readonly string[] = [
  ...Object.values(ASK_PHRASINGS)
    .flat()
    .filter((line) => !line.includes('{')),
  ...SERVICE_WHAT_LINES,
  ...PHONE_AGAIN_LINES,
  ...Object.values(MISHEARD_LINES),
  ETA_ANSWER,
  PRICE_ANSWER,
  ...Object.values(SIMPLE).flatMap((one) => [one.ask, one.again, one.alone].filter((line): line is string => Boolean(line))),
  LEAVE_IT_LINE,
  SLOW_DOWN_SORRY,
  SLOW_DOWN_AGAIN,
  ...Object.values(SIMPLE).flatMap((one) => [askingLine(one.about), askedLine(one.about)]),
  MAKE_AND_MODEL_LINE,
  READ_BACK_QUESTION,
  TAKE_YOUR_TIME_LINE,
  OPEN_DOOR_LINE,
];
/**
 * The most a detail turn's question waits for the turn's details to be saved (item 12: the question is chosen after
 * them). The acknowledgement is heard meanwhile; past this, the question is chosen on what is saved by then.
 */
const CLERK_READ_WAIT_MS = 2_500;
/** More, when the read is late: without it the clerk would plan from the rules alone. */
const CLERK_READ_MORE_MS = 2_500;
/**
 * The most the model's one sentence may take after the turn's words are in, across a failure, a refusal and their
 * retries (fuzz seed 731: a failed request, then a slow one refused, then a slow retry left "My name is Jacob."
 * unanswered for 8.2 s). Past it the request is let go and the clerk's own line is said with "Okay." before it.
 */
const MODEL_DEADLINE_MS = 3_000;
/** Kinds of caller line the reply model answers (item 13): everything else is the clerk's. */
/** The verdict's kind as the reply model's note names kinds of line. */
function noteKind(verdict: Verdict): 'question' | 'complaint' | 'small_talk' | 'line_check' {
  if (verdict.kind === 'question' || verdict.kind === 'complaint' || verdict.kind === 'line_check') return verdict.kind;
  return 'small_talk';
}
const ASK_OF_TOPIC: Partial<Record<AskedAbout, string>> = {
  year: 'ASK_VEHICLE_YEAR',
  service: 'ASK_SERVICE_TYPE',
  location: 'ASK_LOCATION',
  vehicle: 'ASK_VEHICLE',
  condition: 'ASK_VEHICLE_CONDITION',
  movable: 'ASK_VEHICLE_MOVABLE',
  name: 'ASK_CUSTOMER_NAME',
  callback_number: 'CONFIRM_CALLBACK_NUMBER',
};
/** Plans counted when put, not when heard, whose count is taken back when the caller talked over them. */
const UNHEARD_TAKEN_BACK = new Set(['HANDLE_SAFETY', 'AWAIT_CONFIRMATION']);

type Collaborators = {
  callSession: Pick<CallSessionService, 'applyIntakeOperation' | 'logCallEvent' | 'appendAiTranscriptLine' | 'handleEvent' | 'judgeCallerLine'> &
    Partial<Pick<CallSessionService, 'recordLateDetail' | 'endOfCallRecord' | 'recordEndOfCallCheck'>>;
  businessConfig: Pick<BusinessConfigService, 'load'>;
  gate?: Pick<StreamGate, 'admit'>;
};

type OperationResult = Awaited<ReturnType<CallSessionService['applyIntakeOperation']>>;

/** One caller turn, as our detector ended it. */
interface Turn {
  turn: number;
  key: string;
  /** What opened it: words from the transcriber, or a strong voice (`own-turns`). Absent on a turn made by the gateway. */
  openedBy?: OpenedBy;
  /** What the reply means as an answer to the question asked (`understanding.ts`): the clerk's rules, or the read. */
  understanding?: Understanding;
  /** Model-led: the caller was answering a question of the lead model's that was not the clerk's item. */
  offPlan?: boolean;
  /** Model-led: the topics of the question the caller had last heard when this turn's words came: a chance to answer them. */
  answering?: readonly Topic[];
  /** Model-led: the read of this turn's words is back, and what it saved is in the state. */
  readBack?: boolean;
  /** The question the caller was answering, as the plan had it before their words. */
  asking?: string;
  /** The caller's words, as answered. */
  words?: string;
  /** What `understanding` means for the plan (`meaningOf`), once worked out. */
  meaning?: Meaning;
  /**
   * THE verdict on the turn (`verdict.ts`): the word rules' first guess when its words come in, the understanding's
   * once it is back. The filler, the count of asks and the shape of the reply read this and nothing else.
   */
  verdict?: Verdict;
  /** The understanding request, begun with the turn's words, and when. */
  understood?: Promise<void>;
  understoodAt?: number;
  /** Resolved when the turn's line has gone to the clerk: the understanding's saves wait for it. */
  spoken?: Promise<void>;
  spokenNow?: () => void;
  /** What the understanding saved or closed, for the read's results. */
  meant?: ReadResult[];
  /** The filler heard on this turn. */
  filled?: string;
  /** A detail of this turn's save held back as probably misheard (B5): asked once more, in other words. */
  misheard?: Doubt;
  /** The question these words answer, when it was one put in plain words and not the plan's (`slowDown`). */
  plainAsk?: string;
  /** What the line makes of the number saved, at the read-back. */
  numberFix?: NumberFix;
  /** The number just put to them, said again in full. */
  numberAgreed?: boolean;
  /** The caller had lost the thread on this turn: the question put again is not one more ask. */
  confused?: boolean;
  /** What the caller had said on the line before this one: what "that" in it can mean. */
  before?: string;
  /** Saves held from the half answers this turn reads again: made after all if its own read saves nothing (real call 3008c30e: "Ford"). */
  reread?: Array<{ event: Extract<TextModelEvent, { type: 'tool' }>; words: string }>;
  /** Where our detector was in the call's audio when it ended the turn (ms). */
  endedAudioMs?: number;
  /** A half answer whose words went in the transcript as heard, never read with what followed (`writeDownHalves`). */
  writtenDown?: boolean;
  /** Where it began and its last speech ended, in the call's audio (ms). */
  fromMs: number;
  lastSpeechMs: number;
  /** When it began and ended, and the caller's last sound, on the clock. */
  startedAt: number;
  endedAt: number;
  lastSoundAt: number;
  times: StageTimes;
  /** The read of the caller's details on this turn, by the extract model, and the saves it made. */
  reading?: Promise<ReadResult[]>;
  /** Resolved when that read has found danger in the line, before the rest of it is in. */
  dangerSeen?: Promise<void>;
  /** The acknowledgement played from the recordings on this turn (brief C). */
  acked?: string;
  /** An acknowledgement is due, and waits for its line, so that nothing is heard between the two. */
  ackOwed?: boolean;
  /**
   * A half answer (item 2): its words stop mid-phrase, or the caller went on within `FRAGMENT_WAIT_MS` of its end
   * before any reply to it was heard. Nothing is saved from it; it is read with the caller's next words as one answer.
   */
  fragment?: boolean;
  /** The caller began again before any answer to this turn was heard (`wentOn`): its own line is not said. */
  wentOn?: boolean;
  /** Its lines not said because the caller seemed to go on: said after all when it was only a blip (`blipEnded`). */
  unsaid?: string[];
  /** Being answered now (`runTurn`), by how many runs. */
  running?: number;
  /** "Go ahead." was said to this half answer: the fragment rescue leaves it alone. */
  toldToGoOn?: boolean;
  /** Saves its read asked for once it was a fragment: dropped when the next turn reads it again, else made then. */
  held?: Array<{ event: Extract<TextModelEvent, { type: 'tool' }>; words: string }>;
}

/** A save, callback or end the read of a turn made, and what the clerk made of it. */
interface ReadResult {
  name: string;
  result: OperationResult | null;
}

/**
 * A reply begun at our turn end on the words so far (brief B), before Deepgram has settled them. Its events are
 * kept as they come; it is adopted if the settled words are the same after normalising, else given up.
 */
/** A request begun before it is known to be wanted: what comes of it is kept, and played to whoever takes it up. */
class BegunEarly {
  readonly events: TextModelEvent[] = [];
  readonly abort = new AbortController();
  done = false;
  error: unknown = null;
  readonly begunAt = Date.now();
  firstTextAt?: number;
  private wake: (() => void) | null = null;

  constructor(
    start: (signal: AbortSignal) => AsyncIterable<TextModelEvent>,
    counted: (event: TextModelEvent) => void,
  ) {
    // Given up: whoever is replaying it stops at once, whether or not the request itself has ended yet.
    this.abort.signal.addEventListener('abort', () => this.nudge());
    void (async () => {
      try {
        for await (const event of start(this.abort.signal)) {
          if (event.type === 'usage') {
            counted(event);
            continue;
          }
          if (event.type === 'text') this.firstTextAt ??= Date.now();
          this.events.push(event);
          this.nudge();
        }
      } catch (error) {
        this.error = error;
      } finally {
        this.done = true;
        this.nudge();
      }
    })();
  }

  /** Its events from the first, then as they come. */
  async *replay(): AsyncIterable<TextModelEvent> {
    let next = 0;
    for (;;) {
      if (this.abort.signal.aborted) return;
      if (next < this.events.length) {
        yield this.events[next++]!;
        continue;
      }
      if (this.done) {
        if (this.error && !this.abort.signal.aborted) throw this.error;
        return;
      }
      await new Promise<void>((resolve) => (this.wake = resolve));
    }
  }

  private nudge(): void {
    const wake = this.wake;
    this.wake = null;
    wake?.();
  }
}

class EarlyReply extends BegunEarly {
  /** Model-led: the request it was begun with, whole. Kept only for a turn whose own request is the same. */
  key?: string;

  constructor(
    readonly turn: Turn,
    readonly from: Turn,
    readonly words: string,
    readonly acked: string | null,
    start: (signal: AbortSignal) => AsyncIterable<TextModelEvent>,
    counted: (event: TextModelEvent) => void,
  ) {
    super(start, counted);
  }
}

type ReadKind = 'extract' | 'understand';

/** When each stage of a turn was done, on the clock: turn end, words in, clerk done, model's first text, first sentence approved, voice's first audio, first frame sent. */
interface StageTimes {
  /** When the transcriber's last settled words of the turn arrived. */
  sttFinalAt?: number;
  wordsAt?: number;
  clerkAt?: number;
  /** When the understanding had been waited for, on a line the rules were not sure of. */
  verdictAt?: number;
  /** What failed on this turn, and in which layer. */
  broke?: Array<{ layer: Layer; what: string }>;
  /** When the reply was asked of the model: the first request of the turn. */
  modelAskedAt?: number;
  modelFirstTextAt?: number;
  firstApprovedAt?: number;
  /** When the first words were given to the voice. */
  voiceAskedAt?: number;
  voiceFirstAudioAt?: number;
  firstFrameAt?: number;
  path?: 'model' | 'lead' | 'known line' | 'fixed line' | 'not caught' | 'none' | 'goodbye';
  regenerated?: boolean;
  fallback?: boolean;
  extractWaitMs?: number;
  words?: string;
  /** When the recorded acknowledgement began (brief C). */
  ackAt?: number;
  /** The turn's reply began with stored audio, a recording, not the live voice (item 19). */
  stored?: boolean;
  /** The reply begun at our turn end: kept, or begun again on the settled words (brief B). */
  early?: 'kept' | 'restarted';
}

/** One thing the receptionist says: a reply of the model's, a line, the greeting, a goodbye. */
interface Reply {
  id: string;
  /** A later part of one clerk line said as several recordings (an answer, then the question): one reply to the caller. */
  part?: boolean;
  /** The caller turn it answers; 0 for none. */
  turn: number;
  kind: 'model' | 'line' | 'greeting' | 'goodbye' | 'filler';
  /** What has been approved and handed to the voice so far. */
  text: string;
  /** The model is still writing it, or the voice still making it. */
  busy: boolean;
  abort: AbortController;
  /** No more text will come for it. */
  ended: boolean;
  /** Said from the bank of recordings: the playback item it is. */
  itemKey?: string;
  times?: StageTimes;
  /** Retries of the voice left: one. */
  voiceRetries: number;
  /** Stopped or superseded: nothing more of it is said, though its model request may still be saving. */
  silenced?: boolean;
  /** The clerk's action when it was begun: what its question was counted as. */
  asked?: string;
  /** The voice finished it while its audio waited behind an earlier reply's. */
  waitedDone?: boolean;
}

class CascadeCall {
  streamSid: string | null = null;
  callSid: string | null = null;
  businessId: string | null = null;
  callId: string | null = null;
  greeting: string | null = null;
  closed = false;
  /** A goodbye is being said: the call ends once it is heard. */
  ending = false;
  failure: string | null = null;
  journal: CallJournal | null = null;
  services: Collaborators;
  callerAudio: CallerAudio | null = null;
  sentAudio: CallerAudio | null = null;

  playback: PlaybackState = initialPlayback();
  floor: FloorState = initialFloor();
  own: OwnTurnsState = initialOwnTurns();
  readonly audio = new Map<string, Array<{ from: number; data: Buffer }>>();
  readonly floorTimers = new Map<FloorTimer, NodeJS.Timeout>();

  liveWords: LiveWords | null = null;
  ownModels: OwnTurnModels | null = null;
  readonly frames: Array<{ atMs: number; frame: Buffer; voiced: boolean; db: number; playing: boolean }> = [];
  callerAudioMs = 0;
  /** Our own ear: whether each frame of the caller's is voice. */
  ear: GaugeState = newGauge();
  speechEnds: number[] = [];
  sileroHeard = false;
  /** Silero's latest windows: whether the sound now is voice, for the stop-talking decision (item 8b). */
  silero: Array<{ endMs: number; p: number }> = [];
  /** The reply a sound stopped, until the sound is confirmed as the caller speaking or the reply is said again (item 8). */
  cut: { text: string; heard: string; at: number; turn: number; goodbye: boolean; turnsThen: number; timer: NodeJS.Timeout | null; checks: number } | null = null;
  /** Every question wording the caller has heard, words only: none is said twice (item 12). */
  readonly heardWordings = new Set<string>();
  /** Topics the caller has heard a question about. */
  readonly heardTopics = new Set<string>();
  /** The last filler played: the next is never the same (item 14). */
  lastFiller = '';
  /** The reply now being said again after a wordless cut: a turn made of the same sound says nothing over it. */
  saidAgain: string | null = null;

  voice: VoiceSession | null = null;
  readonly history = new CascadeHistory();
  /** The reply model's instructions (brief A): shorter, no tools. */
  replySystem = '';
  /** The lead model's instructions (model-led mode). */
  leadSystem = '';
  /** Model-led: replies in a row that neither asked anything nor answered a caller question. */
  leadIdle = 0;
  /** Model-led: the topics of the last question the caller heard, and the turn it was said on. */
  askedTopics: readonly Topic[] = [];
  askedOnTurn = -1;
  /** Model-led: the missing detail the close is held open for, when the caller was last asked for it. */
  closeTopic: Topic | null = null;
  /** Model-led: times each missing detail was asked for at the close. */
  readonly closeAsks = new Map<Topic, number>();
  /** Model-led: the whole call was read once for the details missing at the close. */
  reread = false;
  /** Every sentence the caller has heard on this call, words only: none is said twice (model-led). */
  readonly saidSentences = new Set<string>();
  /** The reply begun at the latest turn's end, not yet adopted or given up (brief B). */
  early: EarlyReply | null = null;
  /** The last turn an acknowledgement was played on: never two turns running (brief C). */
  lastAckTurn = -10;
  ackCursor = 0;
  /** The last acknowledgement played: the next is never the same (item 15). */
  lastAck = '';
  /** The last line the clerk said: the next is never the same wording (item 14). */
  lastClerkLine = '';
  /** The open-door line was said (a caller asked twice what they need, and has not said). */
  openDoorSaid = false;
  /** What the caller last heard the receptionist say (not a filler): the read of their next line is told it. */
  lastSaid = '';
  /** The last question the caller heard, word for word: what their next line is read as a reply to. */
  lastQuestion = '';
  facts: PromptFacts | null = null;

  turnCount = 0;
  /** The turn whose reply is being worked out or said; a newer one makes the work of the older go nowhere. */
  current: Turn | null = null;
  /** The oldest turn none of whose reply has reached the caller: a newer turn's words are read from its start. */
  unansweredFrom: Turn | null = null;
  /**
   * Audio of a reply that came while an earlier reply was still being made by the voice, by reply: sent once that one
   * is done or stopped, so two replies' frames are never sent to Twilio mixed (fuzz seed 534: two voices).
   */
  waitingAudio = new Map<string, Buffer[]>();
  readonly turns = new Map<string, Turn>();
  reply: Reply | null = null;
  readonly replies = new Map<string, Reply>();
  /** Recordings played, by playback item, to the reply they are. */
  readonly recordings = new Map<string, string>();
  replyCount = 0;
  /** The plan and state the clerk gave last. */
  state: IntakeSnapshot | null = null;
  plan: NextActionPlan | null = null;
  /** The background read of a turn answered with a known line, still running. */
  extraction: Promise<void> | null = null;
  /** Saves of the last turn the clerk refused, for the next note. */
  refused: Array<{ field: string; reason: string }> = [];
  /** What a reply dropped before it played had said, for the next note. */
  unheard = '';
  /** What the caller heard of the model's last reply: a sentence of it is not said again. */
  lastHeard = '';
  /** The caller's words on the latest turn: a request for a moment waits longer in the quiet. */
  lastWords = '';
  /** The not-caught line was said for the last turn: the next with no words is not asked about again. */
  notCaughtSaid = false;
  /** The caller heard an apology: no model sentence with another in it is said (audit: sorry at most once a call). */
  saidSorry = false;
  /** The caller spoke over the greeting and it was cut short (audit: a sound then is not a request). */
  greetingCut = false;
  /** "Still there?" said with the intake failing to count it. */
  silenceChecks = 0;
  /** A doubted name was put to the caller to check: their next words are read for the answer (item 6). */
  nameCheckPending = false;
  /** The goodbye ended over the caller: the line is put down once their turn has been read. */
  hangUpAfterTurn = false;
  /** Times a callback number did not come through: its line is said in turn, never the same twice running. */
  phoneAgainSaid = 0;
  /** Digits of a callback number that is not whole yet, as they were said back to the caller. */
  phonePart = '';
  /** A number put together from two lines, put to the caller to check before it is saved. */
  phoneCheck: string | null = null;
  /** The number was the last thing put to them, alone, at the read-back. */
  numberPut = false;
  /** Times the number was asked for again at the read-back. */
  numberTries = 0;
  /** An odd answer said back to be checked ("Did you say your name is Clever?"): a yes saves it as heard. */
  heardCheck: { field: HeardField; heard: string; question: string } | null = null;
  /** They said no to the number they ring from, or one they gave did not come through: a whole number in any line is it. */
  phoneOpen = false;
  /** What the caller has been told is saved (`sayBack`); the number they ring from is in it from the start. */
  told: SaidBack | null = null;
  callerId = '';
  /** The reads of the line begun in the quiet after it, before our detector has ended the turn (`readAhead`). */
  readonly ahead = new Map<ReadKind, { key: string; read: BegunEarly }>();
  /** The questions the caller has heard, oldest first, by what each was about: what "what did you ask?" is answered from. */
  readonly asks: AskedAbout[] = [];
  /** The emergency number the safety question gave, and whether a caller who was not safe has been told to ring it. */
  emergencyNumber?: string;
  toldToRing?: boolean;
  /** They are being told what was asked: the topics, latest first, and how far back they have been taken. */
  lookingBack: { topics: AskedAbout[]; at: number } | null = null;
  /** The question put in plain words to a caller who had lost it, when the plan is at another: their next words answer it. */
  plainAsk: AskedAbout | null = null;
  readonly plainTries = new Map<AskedAbout, number>();
  /** The question a caller who lost the thread is on: nothing else is asked until it is answered or let go. */
  staying: AskedAbout | null = null;
  /** The caller's last line, as read. */
  previousLine = '';
  /** The caller lost the thread, or complained of the questions: every question from here is in its plainest words. */
  slow = false;
  /** What was last said back, and the turn it was said on. */
  saidBack: { keys: SaidBackKey[]; turn: number } | null = null;
  /** The details as they stood when the caller last heard them read back. */
  readBackTold?: SaidBack;
  /** The next of `HOLD_LINES`. */
  holdCursor = 0;
  /** The turn one was last heard on. */
  holdTurn = -9;
  /** Whole read-backs said: past `READ_BACK_LIMIT`, the call ends with the details unconfirmed (rehearsal e1). */
  readBacksSaid = 0;
  /** Times the caller was asked what to change in the read-back: past `READ_BACK_NO_LIMIT`, the same ending. */
  readBackNos = 0;
  /** Times "what do you need help with?" followed "something else": its wordings are said in turn. */
  serviceWhatSaid = 0;
  /** Details asked once more because they were probably misheard (B5): a second doubtful answer is saved as unsure. */
  readonly misheardAsked = new Set<HeardField>();
  /** The line-cut line was said in the present stall. */
  lineCutSaid = false;
  /** The backend's operations, one at a time, in order. */
  queue: Promise<unknown> = Promise.resolve();

  silenceTimer: NodeJS.Timeout | null = null;
  fillerTimer: NodeJS.Timeout | null = null;
  stallTimer: NodeJS.Timeout | null = null;
  stalls = 0;
  limitTimer: NodeJS.Timeout | null = null;
  startTimer: NodeJS.Timeout | null = null;
  goodbyeTimer: NodeJS.Timeout | null = null;
  healthTimer: NodeJS.Timeout | null = null;
  /** When the transcriber last settled any words. */
  sttFinalAt: number | null = null;
  /** When Deepgram was last seen stalled, while it still is. */
  stalledSince: number | null = null;
  /** When a connection that went down was last opened again. */
  lastReviveAt = 0;
  fillerCursor: Record<FillerKind, number> = { turn: 0, question: 0, detail: 0, stall: 0 };

  usage = { modelRequests: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
  readonly timings: Array<Record<string, unknown>> = [];

  constructor(
    readonly socket: MediaSocket,
    services: Collaborators,
  ) {
    this.services = services;
  }
}

/** A step of a machine, for a call. */
type Timeless<E> = E extends unknown ? Omit<E, 'at'> : never;

/** The read-back has been said and its yes is awaited: the clerk's plan, or the call's status, says so. */
function awaitingYes(call: CascadeCall): boolean {
  return call.plan?.action === 'AWAIT_CONFIRMATION' || call.state?.nextAction === 'AWAIT_CONFIRMATION' || call.state?.status === 'awaiting_confirmation';
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

/** Settled words that say all a caller will say: a check of the line, a yes, a no, an acknowledgement. */
function isShortCompleteLine(text: string): boolean {
  const kind = classifyCallerWords(text);
  if (kind === 'line_check' || kind === 'backchannel') return true;
  return readYesNo(text) !== null && text.trim().split(/\s+/).length <= 4;
}

/**
 * A save's arguments without the values that say nothing: null, empty, or a
 * placeholder ("unknown", "not provided"). Measured 3 December 2026, the text
 * models sent `customerName: null` and `location: "unknown"` on lines with no
 * detail in them; the clerk must never take one as what the caller said.
 */
export function withoutPlaceholders(argumentsJson: string): string {
  try {
    const args = JSON.parse(argumentsJson) as Record<string, unknown>;
    // "I don't know" is no place, name or vehicle either (real call 3008c30e: saved over "the highway near Saint
    // Petersburg", and read back as "A tow at I don't know.").
    const says = (value: unknown) => value !== null && !(typeof value === 'string' && (/^\s*(?:|unknown|not (?:provided|given|known|sure)(?: yet)?|n\/?a|none|tbd)\s*$/i.test(value) || saysUnsure(value)));
    const kept: Record<string, unknown> = Object.fromEntries(Object.entries(args).filter(([, value]) => says(value)));
    if (Array.isArray(kept.unsureFields)) kept.unsureFields = kept.unsureFields.filter((key) => !(String(key) in args) || String(key) in kept);
    if (!('location' in kept)) delete kept.locationPrecise;
    // "Something else" and "I don't know what I need" are answers about the help, not a kind of help: never saved as
    // one (rehearsals j and q, 9 December 2026: read back as "Something else for the 2018 Subaru Outback").
    if (typeof kept.serviceType === 'string' && !serviceNamed(kept.serviceType) && (saysSomethingElse(kept.serviceType) || /(?:don'?t|do not) know|not sure|no idea/i.test(kept.serviceType))) delete kept.serviceType;
    return JSON.stringify(kept);
  } catch {
    return argumentsJson;
  }
}

/**
 * The earlier reply a reply's audio must wait behind (item 17, fuzz seed 534: two voices): one begun before it, still
 * being made by the voice, said live (a recording goes out whole at once), and neither stopped nor settled, with some
 * of its audio in already. Twilio plays frames in the order they are sent, so two replies' frames sent in turn are two
 * voices at once.
 */
export function replyStillComing<R extends { id: string; busy: boolean; silenced?: boolean; itemKey?: string }>(
  replies: Iterable<R>,
  reply: R,
  itemOf: (id: string) => { bytesReceived: number; stopped: unknown; settled: boolean } | undefined,
): R | undefined {
  const order = (one: R) => Number(one.id.slice(1));
  for (const other of replies) {
    if (other === reply || order(other) >= order(reply) || !other.busy || other.silenced || other.itemKey) continue;
    const item = itemOf(other.id);
    if (item && item.bytesReceived > 0 && !item.stopped && !item.settled) return other;
  }
  return undefined;
}

/**
 * A model's events until it ends or `signal` is aborted, whichever is first: a request given up (the turn's deadline,
 * a newer turn) stops being waited on at once, even if the stream it came from is slow to notice (item 17).
 */
async function* untilAborted<T>(source: AsyncIterable<T>, signal: AbortSignal): AsyncIterable<T> {
  if (signal.aborted) return;
  const iterator = source[Symbol.asyncIterator]();
  let onAbort: () => void = () => undefined;
  const aborted = new Promise<null>((resolve) => {
    onAbort = () => resolve(null);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    for (;;) {
      const next = await Promise.race([iterator.next(), aborted]);
      if (next === null || next.done) return;
      yield next.value;
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    // Let go of the source without waiting on it; whatever it throws now is of no use.
    void Promise.resolve(iterator.return?.()).catch(() => undefined);
  }
}

/** Words only, for comparing two sentences: case, punctuation and spacing ignored. */
function sameWords(text: string): string {
  return text.toLowerCase().replace(/[‘’]/g, "'").replace(/[^a-z0-9' ]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/** The words the clerk saves with no model, and the call's yes or no to a question it asked. */
/** The question on the table is about the callback number. */
function phoneAsked(action: string | null | undefined): boolean {
  return action === 'ASK_CALLBACK_NUMBER' || action === 'CONFIRM_CALLBACK_NUMBER';
}

function yesOrNo(words: string): 'yes' | 'no' | null {
  const answer = readYesNo(words);
  if (answer !== 'yes' && answer !== 'no') return null;
  // Bare: a yes or a no and nothing more ("Yes.", "No, that's it."), not a yes with a correction after it.
  return words.trim().split(/\s+/).length <= 4 ? answer : null;
}

/** "No, it's 1450 Oak Lawn Avenue" at the number question puts a place right: its digits are no part of a phone number. */
const addressDigits = (words: string) =>
  digitCount(words) < 7 && /\b(?:street|st|avenue|ave|road|rd|boulevard|blvd|drive|dr|lane|ln|highway|hwy|route|interstate|exit|mile)\b/i.test(words);

/** A sentence that only says yes, or thanks: "You got that right.", "That's correct.", "Thanks a lot." */
const ONLY_AGREES =
  /^(?:yes|yeah|yep|yup|correct|exactly|right|perfect|great|good|all good|sounds good|that'?s (?:all )?(?:right|correct|it|all|good|perfect|alright|fine|okay|ok|great)|you got (?:that|it|all that|everything) right|you got it|all (?:of that is |that'?s )?(?:right|correct)|thanks?(?: you)?(?: (?:a lot|so much|very much))?|thank you(?: so much| very much)?)[\s,.!]*$/i;

/**
 * A yes to the read-back in more words than a bare one: every sentence of it agrees or thanks, and nothing in it puts
 * a detail right. Real call df64611e: "Yes. You got that right." went to the model, which asked a question of its own.
 */
function agreesInFull(words: string): boolean {
  if (words.includes('?') || !/^\s*(?:yes|yeah|yep|yup|correct|exactly|that'?s (?:right|correct)|you got (?:that|it))\b/i.test(words)) return false;
  const sentences = words.split(/(?<=[.!])\s+/).map((one) => one.trim()).filter(Boolean);
  return sentences.length > 0 && sentences.every((one) => ONLY_AGREES.test(one) || ONLY_AGREES.test(one.replace(/^(?:yes|yeah|yep)[,\s]+/i, '')));
}

@Injectable()
export class CascadeVoiceGateway {
  private readonly logger = new Logger('CascadeVoice');
  private server: WebSocketServer | null = null;
  private readonly services: Collaborators;
  private readonly settings: CascadeSettings;
  /** The model that reads the details from the caller's words: tools only, off the speech path. */
  private readonly extractModel: TextModel;
  /** The model that looks over a call after it (`endOfCall`), with no one waiting. */
  private readonly checkModel: TextModel;
  /** The model that leads the conversation in model-led mode (`CascadeSettings.lead`). */
  private readonly leadModel: TextModel;

  constructor(
    callSession: CallSessionService,
    businessConfig: BusinessConfigService,
    @Inject(CASCADE_TEXT_MODEL) private readonly model: TextModel,
    @Inject(CASCADE_VOICE) private readonly voice: CascadeVoice,
    @Optional() @Inject(CASCADE_LINE_BANK) private readonly lines?: LineBank | null,
    @Optional() @Inject(REALTIME_LIVE_WORDS) private readonly transcriber?: SttProvider | null,
    @Optional() @Inject(STT_PREOPENER) private readonly preopener?: SttPreopener | null,
    @Optional() @Inject(REALTIME_TURN_MODELS) private readonly turnModels?: TurnModelsProvider | null,
    @Optional() @Inject(StreamGate) gate?: Pick<StreamGate, 'admit'> | null,
    @Optional() @Inject(CALL_JOURNAL_SINK) private readonly journalSink?: JournalSink | null,
    @Optional() @Inject(CASCADE_SETTINGS) settings?: Partial<CascadeSettings> | null,
    @Optional() @Inject(CASCADE_EXTRACT_MODEL) extractModel?: TextModel | null,
    @Optional() @Inject(CASCADE_LEAD_MODEL) leadModel?: TextModel | null,
    @Optional() @Inject(CASCADE_CHECK_MODEL) checkModel?: TextModel | null,
  ) {
    this.services = { callSession, businessConfig, ...(gate ? { gate } : {}) };
    this.extractModel = extractModel ?? model;
    this.checkModel = checkModel ?? this.extractModel;
    this.leadModel = leadModel ?? extractModel ?? model;
    this.settings = { ...DEFAULT_CASCADE_SETTINGS, ...(settings ?? {}) };
  }

  attach(httpServer: import('node:http').Server): void {
    this.server = new WebSocketServer({ server: httpServer, path: CASCADE_STREAM_PATH, maxPayload: STREAM_MAX_PAYLOAD_BYTES });
    this.server.on('connection', (socket, request) => this.handleConnection(socket, request));
    this.logger.log(`Cascade voice gateway listening on ${CASCADE_STREAM_PATH}: replies ${this.model.name}, details ${this.extractModel.name}, voice ${this.voice.name}`);
    // The fixed lines and fillers, made once in this voice and kept: a call that starts before they are made speaks them live.
    // With them, every line the clerk leads with (item 14): each question's wordings with no name, road or vehicle in
    // them (those are voiced live), the ready answers, and the clerk's own follow-ups.
    void this.makeLines([...new Set([...FIXED_LINES, SILENCE_CHECK_LINE, NOT_CAUGHT_LINE, GO_ON_LINE, ...ACK_LINES, ...HOLD_LINES, ...Object.values(FILLER_LINES).flat(), ...CLERK_LINES])]);
  }

  /** Lines made once in this voice and kept: at start-up, the businesses' greetings too. */
  makeLines(texts: readonly string[]): Promise<void> {
    return this.lines?.make(texts) ?? Promise.resolve();
  }

  handleConnection(socket: MediaSocket, _request?: IncomingMessage): void {
    const call = new CascadeCall(socket, this.services);
    if (this.journalSink) {
      const journal = new CallJournal({ wordsWaitMs: this.settings.wordsWaitMs, speakFirst: false, liveWords: Boolean(this.transcriber), fillers: Boolean(this.lines), gate: Boolean(this.services.gate), greetings: Boolean(this.lines), judge: true, endpoint: 'own', pipeline: 'cascade' }, () => Date.now());
      call.journal = journal;
      if (this.journalSink.keepsAudio) {
        call.callerAudio = new CallerAudio();
        call.sentAudio = new CallerAudio();
      }
      call.services = this.journalled(journal, this.services);
    }
    call.startTimer = this.timer(call, 'start', STREAM_START_TIMEOUT_MS, () => {
      call.startTimer = null;
      if (!call.callId && !call.closed) this.hangUp(call);
    });
    socket.on('message', (raw: Buffer) => this.protect(call, 'a message', () => this.handleMessage(call, raw.toString())));
    socket.on('close', () => this.enter(call, 'twilio', 'close', undefined, () => this.teardown(call)));
    socket.on('error', (error: Error) => this.enter(call, 'twilio', 'error', { message: error.message }, () => this.abandon(call, 'the socket', error)));
  }

  /* ------------------------------------------------------------------------ */
  /*  The door: every input is journalled and handled behind one boundary     */
  /* ------------------------------------------------------------------------ */

  private journalled(journal: CallJournal, direct: Collaborators): Collaborators {
    const watched = <T>(name: string, args: unknown, work: () => Promise<T>): Promise<T> => {
      let own: Promise<T> | undefined;
      journal
        .call(name, args, () => {
          own = work();
          return Promise.resolve(own);
        })
        .catch(() => undefined);
      return own as Promise<T>;
    };
    const { callSession, businessConfig, gate } = direct;
    return {
      callSession: {
        applyIntakeOperation: (...a) => watched('callSession.applyIntakeOperation', { op: a[2], meta: a[3] }, () => callSession.applyIntakeOperation(...a)),
        logCallEvent: (...a) => watched('callSession.logCallEvent', { type: a[2], payload: a[3] }, () => callSession.logCallEvent(...a)),
        appendAiTranscriptLine: (...a) => watched('callSession.appendAiTranscriptLine', { text: a[2] }, () => callSession.appendAiTranscriptLine(...a)),
        handleEvent: (...a) => watched('callSession.handleEvent', { input: a[2], options: a[3] }, () => callSession.handleEvent(...a)),
        judgeCallerLine: (...a) => watched('callSession.judgeCallerLine', { text: a[2] }, () => callSession.judgeCallerLine(...a)),
        ...(callSession.recordLateDetail
          ? { recordLateDetail: (...a: Parameters<CallSessionService['recordLateDetail']>) => watched('callSession.recordLateDetail', { words: a[2], slots: a[3] }, () => callSession.recordLateDetail!(...a)) }
          : {}),
        ...(callSession.endOfCallRecord && callSession.recordEndOfCallCheck
          ? {
              endOfCallRecord: (...a: Parameters<CallSessionService['endOfCallRecord']>) => watched('callSession.endOfCallRecord', {}, () => callSession.endOfCallRecord!(...a)),
              recordEndOfCallCheck: (...a: Parameters<CallSessionService['recordEndOfCallCheck']>) => watched('callSession.recordEndOfCallCheck', { check: a[2] }, () => callSession.recordEndOfCallCheck!(...a)),
            }
          : {}),
      },
      businessConfig: { load: (...a) => watched('businessConfig.load', {}, () => businessConfig.load(...a)) },
      ...(gate ? { gate: { admit: (...a) => watched('gate.admit', { callSid: a[0].callSid }, () => gate.admit(...a)) } } : {}),
    };
  }

  private enter(call: CascadeCall, source: JournalInputSource, name: string, data: unknown, work: () => void | Promise<unknown>): void {
    try {
      call.journal?.input(source, name, data ?? {});
      const pending = work();
      if (pending) pending.catch((error: unknown) => this.broke(call, `${source} ${name}`, error));
    } catch (error) {
      this.broke(call, `${source} ${name}`, error);
    }
  }

  private protect(call: CascadeCall, what: string, work: () => void | Promise<unknown>): void {
    try {
      const pending = work();
      if (pending) pending.catch((error: unknown) => this.broke(call, what, error));
    } catch (error) {
      this.broke(call, what, error);
    }
  }

  private timer(call: CascadeCall, name: string, ms: number, fired: () => void | Promise<unknown>): NodeJS.Timeout {
    return setTimeout(() => this.enter(call, 'timer', name, undefined, fired), ms);
  }

  /** Something threw in the handling of this call: it ends as a technical failure (a callback, and the apology after the stream). */
  private broke(call: CascadeCall, what: string, error: unknown): void {
    if (call.callId && !call.closed && !call.ending && !call.failure) {
      this.fail(call, `${what} failed (${describe(error)})`);
      return;
    }
    this.abandon(call, what, error);
  }

  private abandon(call: CascadeCall, what: string, error: unknown): void {
    this.logger.error(`Call ${call.callId ?? '(not started)'}: ${what} failed, closing the stream: ${describe(error)}`);
    if (call.socket.readyState === call.socket.OPEN) this.hangUp(call);
    else void this.teardown(call).catch(() => undefined);
  }

  /** The call cannot go on: the backend is told (it raises a callback), and the stream is closed; Twilio's after-stream apology follows. */
  private fail(call: CascadeCall, why: string): void {
    if (call.closed || call.failure) return;
    call.failure = why;
    this.logger.error(`Call ${call.callId}: ${why}; ending the call.`);
    this.enqueue(call, () => this.logEvent(call, CallEventType.PROVIDER_ERROR, { provider: 'cascade', stage: 'fatal', message: why })).finally(() => this.hangUp(call));
  }

  private enqueue<T>(call: CascadeCall, work: () => Promise<T>): Promise<T> {
    const next = call.queue.then(work, work);
    call.queue = next.catch(() => undefined);
    return next;
  }

  private logEvent(call: CascadeCall, type: CallEventType, payload: Record<string, unknown>): Promise<void> {
    if (!call.businessId || !call.callId) return Promise.resolve();
    return call.services.callSession.logCallEvent(call.businessId, call.callId, type, payload).catch((error: unknown) => this.logger.warn(`Call ${call.callId}: could not log ${type}: ${describe(error)}`));
  }

  /** One operation on the call's intake, in order with the others. Null when it failed: the call goes on. */
  private operate(call: CascadeCall, op: IntakeOperation, meta: Record<string, unknown> = {}): Promise<OperationResult | null> {
    if (!call.businessId || !call.callId) return Promise.resolve(null);
    const { businessId, callId } = call;
    // `refusalSaid`: the caller is told of a refusal by the line that follows (a number that did not come through).
    const { refusalSaid, ...options } = meta;
    return this.enqueue(call, () => call.services.callSession.applyIntakeOperation(businessId, callId, op, { callerTurn: call.turnCount, evidence: true, countAsksWhenHeard: true, cascade: true, dangerRead: true, allQuestions: this.settings.allQuestions && this.settings.lead !== 'model', ...options })).then(
      (result) => {
        const state = result?.output.state as IntakeSnapshot | undefined;
        if (state) {
          call.state = state;
          if (!call.told) {
            call.callerId = String(state.collected?.customerPhone ?? '');
            call.told = call.callerId ? { customerPhone: call.callerId } : {};
          }
        }
        if (result?.plan) call.plan = result.plan;
        // A save refused, by whoever asked for it (the model's read, or the clerk's own): its reason goes into the next
        // note, so the next line does not take the detail for saved (audit, LONG RUN item 10).
        const rejected = (result?.output.rejected as Array<{ field: string; reason: string }> | undefined) ?? [];
        if (rejected.length > 0 && !refusalSaid) call.refused.push(...rejected);
        return result;
      },
      (error: unknown) => {
        this.logger.warn(`Call ${call.callId}: the intake could not take ${op.kind}: ${describe(error)}`);
        return null;
      },
    );
  }

  /* ------------------------------------------------------------------------ */
  /*  Twilio                                                                  */
  /* ------------------------------------------------------------------------ */

  private handleMessage(call: CascadeCall, raw: string): void | Promise<void> {
    let message: { event?: string; streamSid?: string; start?: { callSid?: string; customParameters?: Record<string, string> }; media?: { payload?: string }; mark?: { name?: string } };
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    switch (message.event) {
      case 'start': {
        const { token: _token, ...customParameters } = message.start?.customParameters ?? {};
        call.journal?.input('twilio', 'start', { streamSid: message.streamSid ?? null, callSid: message.start?.callSid ?? null, customParameters });
        return this.start(call, message);
      }
      case 'media': {
        const payload = message.media?.payload;
        if (typeof payload !== 'string' || !payload) return;
        const frame = Buffer.from(payload, 'base64');
        const rms = frameRms(frame);
        call.journal?.input('twilio', 'media', { bytes: frame.length, rms });
        call.callerAudio?.push(frame);
        const atMs = call.callerAudioMs;
        call.callerAudioMs += frame.length / BYTES_PER_MS;
        this.hear(call, frame, atMs, rms);
        return;
      }
      case 'mark':
        call.journal?.input('twilio', 'mark', { name: message.mark?.name ?? null });
        if (message.mark?.name) this.toPlayback(call, { type: 'mark.echoed', name: message.mark.name });
        return;
      case 'stop':
        call.journal?.input('twilio', 'stop', {});
        return this.teardown(call);
      default:
        return;
    }
  }

  private async start(call: CascadeCall, message: { streamSid?: string; start?: { callSid?: string; customParameters?: Record<string, string> } }): Promise<void> {
    if (call.callId) return;
    call.streamSid = message.streamSid ?? null;
    call.callSid = message.start?.callSid ?? null;
    const params = message.start?.customParameters ?? {};
    let businessId = params['businessId'] ?? null;
    let callId = params['callId'] ?? null;
    let greeting = params['greeting'] ?? null;
    const gate = call.services.gate;
    if (gate) {
      const verdict = await gate.admit({ businessId: businessId ?? undefined, callId: callId ?? undefined, callSid: call.callSid ?? undefined, token: params['token'] });
      if (!verdict.ok) {
        this.logger.warn(`Refused a stream for call ${callId ?? '?'}: ${verdict.reason}.`);
        this.hangUp(call);
        return;
      }
      ({ businessId, callId, greeting } = verdict.call);
    }
    if (!businessId || !callId || call.closed) {
      this.hangUp(call);
      return;
    }
    call.businessId = businessId;
    call.callId = callId;
    call.greeting = greeting;
    call.journal?.identify(businessId, callId);
    if (call.startTimer) clearTimeout(call.startTimer);
    call.startTimer = null;

    // The voice first: its socket opens while the rest is set up, and the greeting goes out on it.
    call.voice = this.voice.open({
      onAudio: (id, audio) => this.enter(call, 'voice', 'audio', { id, bytes: audio.length }, () => this.voiceAudio(call, id, audio)),
      onDone: (id) => this.enter(call, 'voice', 'done', { id }, () => this.voiceDone(call, id)),
      onError: (id, error) => this.enter(call, 'voice', 'error', { id, message: error.message }, () => this.voiceFailed(call, id, error)),
    });
    if (this.transcriber) {
      const provider = this.preopener ? this.preopener.forCall(call.callSid) : this.transcriber;
      call.liveWords = new LiveWords(this.fromTranscriber(call, provider), { label: callId, onWords: () => this.wordsCame(call), newConnectionWins: true });
      this.armHealth(call);
    }
    call.ownModels = this.turnModels?.forOwnCall?.() ?? null;
    // The model's connection opened now, while the greeting plays: a call's first request was 2.3 to 3.2 s to its first word cold.
    void this.model.warm?.().catch(() => undefined);
    if (greeting) this.sayLine(call, greeting, 'greeting', 0);

    const config = (await call.services.businessConfig.load(businessId)) as { flow?: { facts?: BusinessFacts }; maxCallSeconds?: number };
    const facts = config.flow?.facts;
    call.facts = facts ? { ...facts, serviceAreas: facts.serviceAreas ?? [], services: facts.services ?? [], businessHoursText: facts.businessHoursText ?? null } : { name: 'the towing company', serviceAreas: [], services: [], businessHoursText: null };
    call.replySystem = cascadeReplyPrompt(call.facts);
    call.leadSystem = leadPrompt(call.facts);
    if (typeof config.maxCallSeconds === 'number' && config.maxCallSeconds > 0) {
      call.limitTimer = this.timer(call, 'limit', config.maxCallSeconds * 1000, () => this.goodbye(call, TURN_LIMIT_GOODBYE_LINE));
    }
    // The plan before the caller has said anything: what the first reply asks for if they say nothing of use.
    await this.operate(call, { kind: 'state' }, { callerTurn: 0 });
  }

  /** One frame of the caller's audio: to the transcriber, the floor, and our detector. */
  private hear(call: CascadeCall, frame: Buffer, atMs: number, rms: number): void {
    call.liveWords?.write(frame, atMs);
    const playing = isPlaying(call.playback);
    // Item 8b: a loud sound Silero scores as not voice never stops the receptionist, and is not the caller talking.
    const voice = this.voiceNow(call, atMs);
    this.stepFloor(call, { type: 'frame', at: Date.now(), rms, ms: frame.length / BYTES_PER_MS, playing, ...(voice === undefined ? {} : { voice }) });
    // Our own ear on each frame, the receptionist playing or not: our detector weighs it against Silero.
    const heard = feedGauge(call.ear, voice === false ? Math.min(rms, gaugeFloor(call.ear)) : rms, frame.length / BYTES_PER_MS);
    call.ear = heard.gauge;
    const voiced = heard.voiced;
    const db = rms > 0 ? 20 * Math.log10(rms / 32_768) : -90;
    call.frames.push({ atMs, frame, voiced, db, playing });
    if (call.frames.length > FRAMES_KEPT) call.frames.shift();
    call.ownModels?.frame(frame, atMs, (windows) => {
      for (const window of windows) {
        this.enter(call, 'turns', 'window', { endMs: window.endMs, p: window.probability }, () => this.sileroWindow(call, window.endMs, window.probability));
      }
    });
  }

  /** Whether the sound at `atMs` is voice by Silero's latest windows; undefined when it has none to go by. */
  private voiceNow(call: CascadeCall, atMs: number): boolean | undefined {
    const latest = call.silero.at(-1);
    if (!latest || atMs - latest.endMs > 2 * VOICE_LOOKBACK_MS) return undefined;
    return call.silero.some((one) => one.endMs >= atMs - VOICE_LOOKBACK_MS && one.p >= VOICE_P);
  }

  private send(call: CascadeCall, message: Record<string, unknown>): void {
    if (call.socket.readyState !== call.socket.OPEN) return;
    call.socket.send(JSON.stringify(message));
  }

  private hangUp(call: CascadeCall): void {
    call.journal?.output('twilio', 'close', {});
    call.socket.close();
  }

  /* ------------------------------------------------------------------------ */
  /*  The ears: Deepgram, and our detector                                    */
  /* ------------------------------------------------------------------------ */

  /** The transcriber as LiveWords is given it: every report journalled, the socket's real opening included. */
  private fromTranscriber(call: CascadeCall, provider: SttProvider): SttProvider {
    const enter = (name: string, data: unknown, work: () => void) => this.enter(call, 'stt', name, data, work);
    return {
      name: provider.name,
      open: (options) => {
        const to = options.callbacks;
        const withMeta = (data: Record<string, unknown>, meta: object | undefined) => (meta && Object.keys(meta).length > 0 ? { ...data, meta } : data);
        const callbacks: SttSessionCallbacks = {
          onSpeechStarted: (meta) => enter('onSpeechStarted', meta ? withMeta({}, meta) : undefined, () => to.onSpeechStarted?.()),
          onInterimTranscript: (text, meta) => enter('onInterimTranscript', withMeta({ text }, meta), () => to.onInterimTranscript?.(text, meta)),
          onSettledSegment: (text, meta) =>
            enter('onSettledSegment', withMeta({ text }, meta), () => {
              call.sttFinalAt = Date.now();
              to.onSettledSegment?.(text, meta);
            }),
          onFinalTranscript: (text, confidence, meta) => enter('onFinalTranscript', withMeta({ text, confidence }, meta), () => to.onFinalTranscript(text, confidence, meta)),
          onUtteranceEnd: (meta) => enter('onUtteranceEnd', meta ? withMeta({}, meta) : undefined, () => to.onUtteranceEnd?.()),
          onError: (error) => enter('onError', { message: describe(error) }, () => to.onError(error)),
          onClose: () => enter('onClose', undefined, () => to.onClose?.()),
          onOpen: (opened) => {
            const span = call.liveWords?.queuedSpan() ?? null;
            const keepFromMs = opened.keepFromMs ?? (span && call.sileroHeard ? backlogStart(span, call.speechEnds, SILERO_WINDOW_MS) : undefined);
            const data = { openedMsAgo: Math.max(0, Date.now() - opened.openedAt), ...(span ? { queuedFromMs: span.fromMs, queuedToMs: span.toMs } : {}), ...(keepFromMs !== undefined ? { keepFromMs } : {}) };
            enter('socketOpen', data, () => {
              // A connection open again is Deepgram back: the 8 s it is given to come back start again from here.
              call.stalledSince = null;
              to.onOpen?.({ openedAt: opened.openedAt, ...(keepFromMs !== undefined ? { keepFromMs } : {}) });
            });
          },
        };
        // With the key terms of the trade and the business (B6): a connection opened again has them too.
        const opening = provider.open({ ...options, keyterms: cascadeKeyterms(call.facts), callbacks });
        const journal = call.journal;
        if (journal) opening.then(() => void journal.input('stt', 'opened', {}), (error: unknown) => void journal.input('stt', 'openFailed', { message: describe(error) }));
        return opening;
      },
    };
  }

  private sileroWindow(call: CascadeCall, endMs: number, probability: number): void {
    if (call.closed) return;
    call.sileroHeard = true;
    call.silero.push({ endMs, p: probability });
    if (call.silero.length > 12) call.silero.shift();
    if (probability >= SPEECH_PROBABILITY) {
      call.speechEnds.push(endMs);
      while (call.speechEnds.length > 0 && endMs - call.speechEnds[0]! > SPEECH_ENDS_KEPT_MS) call.speechEnds.shift();
    }
    const from = endMs - SILERO_WINDOW_MS;
    const under = call.frames.filter((kept) => kept.atMs + kept.frame.length / BYTES_PER_MS > from && kept.atMs < endMs);
    this.toOwn(call, {
      type: 'window',
      endMs,
      probability,
      playing: under.some((kept) => kept.playing),
      gaugeVoiced: under.some((kept) => kept.voiced),
      peakDb: under.length > 0 ? Math.max(...under.map((kept) => kept.db)) : -90,
      action: call.plan?.action ?? null,
    });
  }

  /** Deepgram has new words: they may open a turn, end one sooner, or be what a turn's reply waits for. */
  private wordsCame(call: CascadeCall): void {
    const live = call.liveWords;
    if (!live || call.closed) return;
    const placed = live.latestPlaced();
    const at = call.callerAudioMs;
    const short = Boolean(placed?.final && isShortCompleteLine(placed.text));
    this.toOwn(call, { type: 'words', fromMs: placed?.fromMs ?? at - 600, toMs: placed?.toMs ?? at - 300, atMs: at, ...(short ? { short } : {}) });
    // The reply begun at the turn's end follows its words until they settle (brief B): begun again on words that changed.
    const early = call.early;
    if (early && call.current === early.turn) {
      const now = this.wordsOf(call, early.turn, early.from).text;
      if (now && sameWords(now) !== sameWords(early.words)) {
        if (this.settings.lead === 'model') this.beginEarlyLead(call, early.turn, early.from, 'the words grew');
        else this.beginEarly(call, early.turn, early.from, 'the words grew');
      }
    }
    this.readAhead(call);
    for (const waiter of [...this.wordWaiters.get(call) ?? []]) waiter();
    if (overlapsWaiting(call.floor)) this.overlapCheck(call, false);
  }

  private readonly wordWaiters = new WeakMap<CascadeCall, Set<() => void>>();

  private toOwn(call: CascadeCall, event: OwnTurnsEvent): void {
    if (call.closed) return;
    const next = stepOwnTurns(call.own, event);
    call.own = next.state;
    for (const effect of next.effects) this.afterOwn(call, effect);
  }

  private afterOwn(call: CascadeCall, effect: OwnTurnsEffect): void {
    switch (effect.type) {
      case 'speech.started':
        call.journal?.input('turns', 'speechStarted', { atMs: effect.atMs });
        this.dropAhead(call);
        this.clearSilence(call);
        this.wentOn(call);
        this.toFloor(call, { type: 'speech.started', playing: isPlaying(call.playback), responding: Boolean(call.reply?.busy) });
        return;
      case 'speech.stopped':
        call.journal?.input('turns', 'speechStopped', { durationMs: effect.durationMs });
        this.toFloor(call, { type: 'speech.stopped', durationMs: effect.durationMs, talkedOverMs: OWN_TALKED_OVER_MS });
        this.readAhead(call);
        if (effect.durationMs < NOISE_BLIP_MS) this.protect(call, 'a blip', () => this.blipEnded(call));
        return;
      case 'open':
        return;
      case 'ask': {
        const models = call.ownModels;
        if (!models) return;
        const { id } = effect;
        models.ask(effect.fromMs, effect.atMs).then(
          (result) =>
            this.enter(call, 'turns', 'smartTurn', { id, probability: result.probability, complete: result.complete, ms: Math.round(result.featuresMs + result.inferenceMs) }, () =>
              this.toOwn(call, { type: 'answer', id, probability: result.probability, complete: result.complete, atMs: call.callerAudioMs }),
            ),
          (error: unknown) => this.enter(call, 'turns', 'smartTurnFailed', { id, message: describe(error) }, () => undefined),
        );
        return;
      }
      case 'end':
        this.turnEnded(call, effect);
        return;
    }
  }

  /** Our detector has ended the caller's turn: Deepgram is asked to settle what it holds, and the floor decides what the turn is. */
  private turnEnded(call: CascadeCall, effect: Extract<OwnTurnsEffect, { type: 'end' }>): void {
    if (call.closed || !call.callId) return;
    call.turnCount += 1;
    const key = `t${call.turnCount}`;
    const now = Date.now();
    const turn: Turn = {
      turn: call.turnCount,
      key,
      fromMs: effect.fromMs,
      lastSpeechMs: effect.lastSpeechMs,
      endedAt: now,
      startedAt: now - Math.max(0, effect.atMs - effect.fromMs),
      lastSoundAt: now - Math.max(0, effect.atMs - effect.lastSpeechMs),
      endedAudioMs: effect.atMs,
      openedBy: effect.openedBy,
      times: {},
    };
    call.turns.set(key, turn);
    call.unansweredFrom ??= turn;
    call.journal?.output('cascade', 'turn', { turn: turn.turn, key, fromMs: effect.fromMs, lastSpeechMs: effect.lastSpeechMs, endedBy: effect.endedBy, openedBy: effect.openedBy });
    call.liveWords?.finalize();
    this.toFloor(call, { type: 'caller.turn', key }, now);
  }

  /* ------------------------------------------------------------------------ */
  /*  The floor                                                               */
  /* ------------------------------------------------------------------------ */

  private toFloor(call: CascadeCall, event: Timeless<FloorEvent>, at = Date.now()): void {
    this.stepFloor(call, { ...event, at } as FloorEvent);
  }

  private stepFloor(call: CascadeCall, event: FloorEvent): void {
    const { state, effects } = floorStep(call.floor, event);
    call.floor = state;
    for (const effect of effects) this.afterFloor(call, effect);
  }

  private afterFloor(call: CascadeCall, effect: FloorEffect): void {
    switch (effect.type) {
      case 'quiet.clear':
        this.clearSilence(call);
        return;
      case 'timer.arm': {
        const { name } = effect;
        call.floorTimers.set(
          name,
          this.timer(call, name, effect.ms, () => {
            call.floorTimers.delete(name);
            this.toFloor(call, { type: 'timer.fired', name });
          }),
        );
        return;
      }
      case 'timer.clear': {
        const timer = call.floorTimers.get(effect.name);
        if (timer) clearTimeout(timer);
        call.floorTimers.delete(effect.name);
        return;
      }
      case 'playback.pause':
        this.toPlayback(call, { type: 'pause' });
        return;
      case 'playback.resume': {
        const resumed = this.toPlayback(call, { type: 'resume', ...this.awaited(call), lastSoundAt: effect.lastSoundAt });
        const resumedMs = resumed.find((done): done is Extract<PlaybackEffect, { type: 'resume.done' }> => done.type === 'resume.done')?.resumedMs ?? 0;
        this.toFloor(call, { type: 'resume.done', resumedMs });
        return;
      }
      case 'playback.stop': {
        // Taken before the stop: stopping settles each reply, and a settled reply is gone from the call.
        const replies = new Map(call.replies);
        const recordings = new Map(call.recordings);
        const stopped = this.stopSpeaking(call, 'interrupted').map((item): StoppedReply => {
          const id = item.responseId ?? recordings.get(item.key);
          const reply = id ? (replies.get(id) ?? replies.get(recordings.get(id) ?? '')) : undefined;
          if (reply?.kind === 'greeting') call.greetingCut = true;
          this.keepCut(call, reply, item);
          // The plan the reply put, a model reply's or a line's (the safety advice, the read-back's question), as it was
          // when made (`asked`): the caller's speaking has begun a new turn by now.
          const action = reply && (reply.kind === 'model' || reply.kind === 'line') ? reply.asked : undefined;
          return {
            text: item.text,
            bytesPlayed: item.bytesPlayed,
            bytesReceived: item.bytesReceived,
            readBack: reply?.kind === 'line' && /Did I get all that right\?$/.test(item.text),
            ...(action ? { ask: { action, turn: reply!.turn } } : {}),
          };
        });
        this.toFloor(call, { type: 'stop.done', stopped });
        return;
      }
      case 'trail':
        void this.logEvent(call, effect.event, effect.payload);
        return;
      case 'operation':
        void this.operate(call, effect.op);
        return;
      case 'ask.unheard':
        // Questions for a detail are counted on this path when the caller hears them (`question_heard`): one never heard
        // was never counted. The safety advice and the read-back's question are counted when put: talked over, they are
        // taken back, so the advice is given again in other words and an unheard "Is all that right?" is not a try
        // (audit, LONG RUN item 10: the old path did this through the floor's `ask.unheard`).
        if (UNHEARD_TAKEN_BACK.has(effect.action)) void this.operate(call, { kind: 'ask_unheard', action: effect.action } as IntakeOperation, { callerTurn: effect.turn });
        return;
      case 'idle.check':
        this.checkIdle(call);
        return;
      case 'turn.measured':
        return;
      case 'settle.due':
        this.toFloor(call, { type: 'settle' });
        return;
      case 'overlap.due':
        this.overlapCheck(call, effect.waited);
        return;
      case 'overlap.heard':
        this.overlapHeard(call, effect.keys);
        return;
      case 'turn.start': {
        const turn = call.turns.get(effect.key);
        if (turn) this.protect(call, 'a turn', () => this.runTurn(call, turn));
        return;
      }
    }
  }

  /** What the floor needs to know before it hands on turns said over a reply that carried on. */
  private overlapCheck(call: CascadeCall, waited: boolean): void {
    const keys = overlapKeys(call.floor);
    const wordsKnown = keys.every((key) => {
      const turn = call.turns.get(key);
      return turn ? this.wordsOf(call, turn).final : true;
    });
    this.toFloor(call, { type: 'overlap.check', waited, playing: isPlaying(call.playback), responding: Boolean(call.reply?.busy), toolsRunning: false, wordsKnown });
  }

  /** Turns said over a reply that carried on, now heard out: a sound of listening needs nothing; anything else is a turn. */
  private overlapHeard(call: CascadeCall, keys: readonly string[]): void {
    const turns = keys.map((key) => call.turns.get(key)).filter((turn): turn is Turn => Boolean(turn));
    const last = turns.at(-1);
    if (!last) return;
    const words = turns.map((turn) => this.wordsOf(call, turn).text).filter(Boolean).join(' ').trim();
    // "Hello?" said over a reply that carried on is answered by the reply they then heard (audit: the old path's `isPresenceCheck`).
    if (!words || isBackchannel(words) || isNoise(words) || isPresenceCheck(words)) {
      call.journal?.output('cascade', 'overlap', { keys, words, answered: false });
      this.checkIdle(call);
      return;
    }
    call.journal?.output('cascade', 'overlap', { keys, words, answered: true });
    this.protect(call, 'a turn', () => this.runTurn(call, last, words));
  }

  /* ------------------------------------------------------------------------ */
  /*  One turn                                                                */
  /* ------------------------------------------------------------------------ */

  /** The caller's words on a turn, as Deepgram has placed them in the audio, and whether they are settled. */
  private wordsOf(call: CascadeCall, turn: Turn, from: Turn = turn): { text: string; final: boolean } {
    const live = call.liveWords;
    if (!live) return { text: '', final: true };
    const placed = live.between(from.fromMs - 200, turn.lastSpeechMs + 300);
    if (placed) return { text: placed.text.trim(), final: placed.final };
    // Its words cannot be placed in the audio (its count went adrift): what it has made out since the turn began, by the clock.
    const since = from.startedAt - 200;
    const text = live.words(since);
    return { text, final: Boolean(text) && !live.hasInterim(since) };
  }

  /** Waits for a turn's settled words, at most `ms`: what there is by then. */
  private async waitForWords(call: CascadeCall, turn: Turn, ms: number, from: Turn = turn): Promise<string> {
    const words = this.wordsOf(call, turn, from);
    if (words.final && words.text && this.pastTurn(call, turn)) return words.text;
    await new Promise<void>((resolve) => {
      let waiters = this.wordWaiters.get(call);
      if (!waiters) this.wordWaiters.set(call, (waiters = new Set()));
      const done = () => {
        clearTimeout(timer);
        waiters!.delete(check);
        resolve();
      };
      const check = () => {
        const now = this.wordsOf(call, turn, from);
        if ((now.final && now.text && this.pastTurn(call, turn)) || call.closed) done();
      };
      const timer = setTimeout(done, ms);
      waiters.add(check);
    });
    return this.wordsOf(call, turn, from).text;
  }

  /**
   * Deepgram has worked through the turn's audio, or cannot say: settled words that stop short of it are not the whole
   * turn. Real call df64611e: "It's moving, but it" had settled while "not moving" was still being made out, and was
   * taken for the line.
   */
  private pastTurn(call: CascadeCall, turn: Turn): boolean {
    return call.liveWords?.caughtUpTo(turn.lastSpeechMs - 100) !== false;
  }

  /**
   * The words of a turn Deepgram has not yet worked through: waited for until some come (then until they settle, as
   * for any turn), it has got past the turn's audio with none, or `LATE_WORDS_MAX_MS` has gone by.
   */
  private async waitForLateWords(call: CascadeCall, turn: Turn, from: Turn): Promise<string> {
    const live = call.liveWords!;
    const began = Date.now();
    call.journal?.output('cascade', 'late words', { turn: turn.turn, words: this.wordsOf(call, turn, from).text, heardToMs: live.health().heardMs, lastSpeechMs: turn.lastSpeechMs });
    while (Date.now() - began < LATE_WORDS_MAX_MS && this.still(call, turn)) {
      const now = this.wordsOf(call, turn, from);
      if (now.final && now.text) return now.text;
      if (live.caughtUpTo(turn.lastSpeechMs) !== false) break;
      await new Promise<void>((resolve) => {
        let waiters = this.wordWaiters.get(call);
        if (!waiters) this.wordWaiters.set(call, (waiters = new Set()));
        const done = () => {
          clearTimeout(timer);
          waiters!.delete(done);
          resolve();
        };
        const timer = setTimeout(done, LATE_WORDS_POLL_MS);
        waiters.add(done);
      });
    }
    return this.wordsOf(call, turn, from).text;
  }

  /** The turn now being answered: a newer one has taken its place when this returns false. */
  private still(call: CascadeCall, turn: Turn): boolean {
    return call.current === turn && !call.closed && !call.ending;
  }

  /**
   * One caller turn: words, the clerk, then a line the clerk knows or one
   * model call, each sentence checked before the voice says it.
   * `given`: the words, when they are known already (a turn said over a reply).
   */
  private async runTurn(call: CascadeCall, turn: Turn, given?: string): Promise<void> {
    if (call.closed) return;
    if (call.ending) {
      // The goodbye is going out: nothing more is said, but a detail the call lacks is still kept (item 4).
      const words = given ?? (await this.waitForWords(call, turn, LATE_WORDS_MAX_MS));
      // A sound with no words cut the goodbye: said again, and the call ends when it has been heard.
      if (!words && call.cut?.goodbye && this.sayCutAgain(call, turn, 'a sound with no words, over the goodbye')) {
        call.hangUpAfterTurn = false;
        return;
      }
      if (words) await this.lateDetail(call, words, null);
      if (call.hangUpAfterTurn) this.hangUp(call);
      return;
    }
    call.current = turn;
    this.clearSilence(call);
    // A reply still being worked out, none of which has played, answers less than the caller has now said: it is dropped.
    this.dropUnheard(call);
    if (this.settings.lead === 'model') {
      // Model-led: no filler by default (item 12). Only the watch for a reply that never comes.
      this.clearFiller(call);
      call.stalls = 0;
      this.armStall(call, turn);
    } else this.armFiller(call, turn);

    const stalled = Boolean(call.liveWords?.isStalled);
    // Said since the oldest turn whose reply the caller never heard: those words are still owed an answer, and are read with these.
    const from = call.unansweredFrom && call.unansweredFrom.turn < turn.turn ? call.unansweredFrom : turn;
    // Brief B: the reply begun now, on the words Deepgram has so far; kept if its settled words are the same.
    if (!given && !stalled && this.settings.lead !== 'model') {
      this.readAhead(call);
      this.beginEarly(call, turn, from);
    }
    // Model-led: the lead request begun now, when our detector first thinks the turn has ended, on the words so far.
    // Kept only if the settled words and the clerk's note are the same; else given up with no audio (item 5).
    if (!given && !stalled && this.settings.lead === 'model') this.beginEarlyLead(call, turn, from);
    turn.unsaid = [];
    turn.running = (turn.running ?? 0) + 1;
    try {
      await this.turnWith(call, turn, from, stalled, given);
    } finally {
      turn.running -= 1;
      // Not taken up by the turn (another path answered it, the words changed, a newer turn came): given up.
      if (call.early?.turn === turn) this.dropEarly(call, 'not used');
    }
  }

  /** The reply to a turn begun on its words so far, at our turn end (brief B). */
  private beginEarly(call: CascadeCall, turn: Turn, from: Turn, why = 'a newer turn'): void {
    this.dropEarly(call, why);
    const state = call.state;
    if (!state || !call.replySystem) return;
    const words = this.wordsOf(call, turn, from).text;
    // Nothing yet, a noise, a bare yes or no, or anything the clerk answers itself (item 12): nothing begun. Only a
    // question, a complaint or small talk is answered by the model, in one sentence that asks nothing (item 13), so
    // a reply begun on the plan before the turn can no longer put the wrong question.
    if (!words || isNoise(words) || yesOrNo(words) || asksToHearAgain(words)) return;
    // By the first guess at the turn (`verdict.ts`): the reply is kept only if the turn's verdict still wants one.
    const guess = firstGuess(state.nextAction, call.lastQuestion || null, words);
    if (!wantsAnswer(guess)) return;
    const acked = null;
    const note = turnNote(state, { words, ...(call.unheard ? { unheard: call.unheard } : {}), replyOnly: true, answerOnly: true, turnKind: noteKind(guess) });
    const messages = call.history.messagesIfCaller(words, note);
    call.usage.modelRequests += 1;
    call.journal?.output('text', 'request', { turn: turn.turn, kind: 'early', words });
    call.early = new EarlyReply(
      turn,
      from,
      words,
      acked,
      (signal) => this.model.stream({ system: call.replySystem, messages, tools: [], maxTokens: this.settings.maxReplyTokens, signal }),
      (event) => this.counted(call, event),
    );
  }

  private extractRequest(call: CascadeCall, asking: string, words: string): TextModelRequest {
    return extractRequestFor(this.extractModel, saveMessage(asking, call.lastSaid || null, words));
  }

  private understandRequest(call: CascadeCall, asking: string, words: string, before: string): TextModelRequest {
    const asked = [...new Set(call.asks)].map((about) => `${about} (${SIMPLE[about]!.about})`);
    const content = understandMessage(call.lastQuestion || null, topicOf(asking), call.lastSaid || null, words, { asked, before });
    return understandRequestFor(content);
  }

  /** What a read was made of: the call as it stood and the words, as said (the transcriber's full stops come and go). */
  private readKey(call: CascadeCall, asking: string, words: string): string {
    return JSON.stringify([asking, call.lastQuestion, call.lastSaid, sameWords(words), words.includes('?')]);
  }

  /**
   * The reads of a line (its details, and what it means) begun in the quiet after it, while our detector is still
   * making up its mind that the turn has ended, and the words are settling. They change nothing by themselves: the turn
   * takes them up when its own words turn out to be these (`readOf`), and they are given up the moment the caller goes
   * on. Real call ef773841: the reads, about a second each, were only asked for 0.3 to 2.2 s after the last sound.
   */
  private readAhead(call: CascadeCall): void {
    if (this.settings.lead === 'model' || !this.settings.readAhead || process.env.CASCADE_READ_AHEAD === 'off' || call.closed || call.ending || !call.state || call.liveWords?.isStalled) return;
    const { own, current } = call;
    let fromMs: number;
    let toMs: number;
    if (own.open && !own.speaking && own.lastSpeechMs !== null) {
      fromMs = call.unansweredFrom?.fromMs ?? own.open.fromMs;
      toMs = own.lastSpeechMs;
    } else if (!own.open && current && current.times.wordsAt === undefined) {
      fromMs = (call.unansweredFrom ?? current).fromMs;
      toMs = current.lastSpeechMs;
    } else return;
    let words = call.liveWords?.between(fromMs - 200, toMs + 300)?.text.trim() ?? '';
    words = joinSplitOrdinals(withToo(saidOnce(words))).replace(/,\s*$/, '.');
    // What the clerk answers by its own rules, and half a line, are not read ahead.
    if (!words || isNoise(words) || yesOrNo(words) || endsMidPhrase(words) || asksToHearAgain(words)) return;
    const action = call.state.nextAction;
    const asking = this.plainAction(call) ?? action;
    const key = this.readKey(call, asking, words);
    const guess = firstGuess(action, call.lastQuestion || null, words);
    const kinds: ReadKind[] = guess.by === 'rules' && guess.confidence >= 0.95 ? ['extract'] : ['extract', 'understand'];
    // A line nothing is saved from has no read of its details.
    if (notForSaving(guess, words)) kinds.shift();
    for (const kind of kinds) {
      const begun = call.ahead.get(kind);
      if (begun?.key === key) continue;
      begun?.read.abort.abort();
      const request = kind === 'extract' ? this.extractRequest(call, asking, words) : this.understandRequest(call, asking, words, call.previousLine);
      call.usage.modelRequests += 1;
      call.journal?.output('text', 'request', { kind: `${kind} ahead`, words });
      call.ahead.set(kind, { key, read: new BegunEarly((signal) => this.extractModel.stream({ ...request, signal }), (event) => this.counted(call, event)) });
    }
  }

  /** The question their next words answer, when it is one put to a caller who had lost it and not the plan's own. */
  private plainAction(call: CascadeCall): string | undefined {
    const about = call.plainAsk ?? (call.staying && call.asks.at(-1) === call.staying ? call.staying : null);
    if (!about) return undefined;
    return about === call.state?.topic ? call.state.nextAction : ASK_OF_TOPIC[about];
  }

  private dropAhead(call: CascadeCall): void {
    for (const { read } of call.ahead.values()) read.abort.abort();
    call.ahead.clear();
  }

  /** The read of a line: the one begun in the quiet, if it was made of the same words, else a request of its own. */
  private readOf(call: CascadeCall, turn: Turn, kind: ReadKind, asking: string, words: string): AsyncIterable<TextModelEvent> {
    const begun = call.ahead.get(kind);
    call.ahead.delete(kind);
    const same = begun !== undefined && begun.key === this.readKey(call, asking, words) && !begun.read.error;
    call.journal?.output('text', 'request', { turn: turn.turn, kind, ...(begun ? { ahead: same } : {}) });
    if (same) return begun.read.replay();
    begun?.read.abort.abort();
    call.usage.modelRequests += 1;
    return this.extractModel.stream(kind === 'extract' ? this.extractRequest(call, asking, words) : this.understandRequest(call, asking, words, turn.before ?? ''));
  }

  private dropEarly(call: CascadeCall, why: string): void {
    const early = call.early;
    if (!early) return;
    call.early = null;
    early.abort.abort();
    call.journal?.output('cascade', 'early', { turn: early.turn.turn, kept: false, why });
  }

  /**
   * MODEL-LED: the lead request begun at our turn end, on the words Deepgram has so far (item 5). Its text is only
   * kept in memory: nothing is checked, voiced or counted as said until the turn's own request turns out to be the
   * same, word for word (`leadReply`). A newer turn, words that changed, a save that changed the note: given up.
   */
  private beginEarlyLead(call: CascadeCall, turn: Turn, from: Turn, why = 'a newer turn'): void {
    this.dropEarly(call, why);
    const state = call.state;
    if (!state || !call.leadSystem || process.env.CASCADE_LEAD_EARLY === 'off') return;
    // The read-back, its answer and the closing are the clerk's own lines; a turn with no words yet has nothing to answer.
    if (['CONFIRM_DETAILS', 'AWAIT_CONFIRMATION', 'CLOSE'].includes(state.nextAction)) return;
    const words = this.wordsOf(call, turn, from).text;
    if (!words || isNoise(words) || endsMidPhrase(words) || /,\s*$/.test(words)) return;
    const messages = call.history.messagesIfCaller(words, this.leadNoteFor(call, words));
    call.usage.modelRequests += 1;
    call.journal?.output('text', 'request', { turn: turn.turn, kind: 'lead early', words });
    const early = new EarlyReply(
      turn,
      from,
      words,
      null,
      (signal) => this.leadModel.stream({ system: call.leadSystem, messages, tools: [], maxTokens: this.settings.maxReplyTokens, signal }),
      (event) => this.counted(call, event),
    );
    early.key = this.leadKey(call, words, call.history.messagesIfCaller(words, ''));
    call.early = early;
  }

  /**
   * MODEL-LED: what a lead request was written from, apart from the wording of the note: the caller's words, the call
   * so far, and the clerk's record (what is saved, what is unsure, what is missing, the next item, what was refused).
   * A request begun early is kept only when all of it is unchanged. How often a thing has been asked is left out: the
   * count goes up as the turn's words come in, on every turn.
   */
  private leadKey(call: CascadeCall, words: string, history: readonly unknown[]): string {
    const state = call.state!;
    return JSON.stringify([sameWords(words), history, state.nextAction, state.topic ?? null, state.collected, state.unsure ?? [], state.missing ?? [], state.locationStatus ?? null, state.phoneConfirmed, call.refused, call.unheard, this.missingAtClose(call)?.topic ?? null, call.saidSorry]);
  }

  /** MODEL-LED: the clerk's note for a reply to `words`, as the call stands now. */
  private leadNoteFor(call: CascadeCall, words: string, retryBecause?: string): string {
    const state = call.state!;
    const open = this.missingAtClose(call);
    return leadNote(state, {
      words,
      ...(state.unsure?.length ? { unsure: state.unsure } : {}),
      ...(call.plan?.because?.length ? { because: call.plan.because } : {}),
      ...(call.refused.length > 0 ? { refused: [...call.refused] } : {}),
      ...(call.unheard ? { unheard: call.unheard } : {}),
      ...(retryBecause ? { retryBecause } : {}),
      ...(open ? { get: { topic: open.topic, chances: open.chances, ...(this.closeLine(call, open.topic) ? { sample: this.closeLine(call, open.topic)! } : {}) } } : {}),
      saidSorry: call.saidSorry,
    });
  }

  private async turnWith(call: CascadeCall, turn: Turn, from: Turn, stalled: boolean, given: string | undefined): Promise<void> {
    let words = given ?? (await this.waitForWords(call, turn, stalled ? this.settings.stalledWordsWaitMs : this.settings.wordsWaitMs, from));
    const live = call.liveWords;
    if (!given && live && !stalled && this.still(call, turn) && !this.wordsOf(call, turn, from).final && live.caughtUpTo(turn.lastSpeechMs) === false) {
      // Deepgram has not yet got through this turn's audio: its words are late, not missing, and a running text of it
      // is not the whole line. Waited for (the filler covers the wait), until they settle or it has got past the turn.
      words = await this.waitForLateWords(call, turn, from);
    }
    const keepingUp = Boolean(live) && live!.caughtUpTo(Math.min(turn.endedAudioMs ?? Infinity, turn.lastSpeechMs + KEEPING_UP_MS)) === true && (live!.wordsReach() ?? 0) >= turn.lastSpeechMs - WORDS_SHORT_MS;
    if (!given && words && live && !this.wordsOf(call, turn, from).final && (live.updatedAt ?? 0) < turn.endedAt && !keepingUp) {
      // (Not when it has worked through all of the turn's audio and past its end, and its words reach that end: it is keeping up, and had nothing more
      // to say of it. Real call 3008c30e: 0.3 s behind, and the caller was told the line had cut out.)
      // Never settled, and not a word from Deepgram since the turn ended though it was asked to settle: it has stalled.
      // Half a line is not taken for the line: the caller is asked to say it again, and Deepgram is connected again.
      (turn.times.broke ??= []).push({ layer: 'transcriber', what: 'stalled: the words were never settled' });
      call.journal?.output('cascade', 'stalled', { turn: turn.turn, unsettled: words });
      live.stalled();
      words = '';
    }
    turn.times.wordsAt = Date.now();
    // The settled words are this turn's if they came since it began.
    if (call.sttFinalAt !== null && call.sttFinalAt >= turn.startedAt) turn.times.sttFinalAt = call.sttFinalAt;
    // One thing said over is read as said once ("Something else. Something else.": rehearsal j2, round 3).
    if (words && saidOnce(words) !== words) {
      call.journal?.output('cascade', 'said once', { turn: turn.turn, words, as: saidOnce(words) });
      words = saidOnce(words);
    }
    // "I need that too." written "I need that to": read as the whole line it is (real call abfbb3e4).
    if (words && withToo(words) !== words) {
      call.journal?.output('cascade', 'too, not to', { turn: turn.turn, words });
      words = withToo(words);
    }
    // A street number the transcriber's formatting split ("20 7th Street" for twenty-seventh): joined.
    if (words && joinSplitOrdinals(words) !== words) {
      call.journal?.output('cascade', 'street number joined', { turn: turn.turn, words });
      words = joinSplitOrdinals(words);
    }
    turn.times.words = words;
    if (!this.still(call, turn)) return;
    call.journal?.output('cascade', 'words', { turn: turn.turn, words, final: this.wordsOf(call, turn, from).final, ...(from !== turn ? { fromTurn: from.turn } : {}) });
    // The first guess at the turn, by the word rules (Part 2): the understanding overrules it when it is back.
    turn.verdict = firstGuess(call.state?.nextAction, call.lastQuestion || null, words);
    if (words) call.journal?.output('cascade', 'verdict', { turn: turn.turn, ...turn.verdict });

    // A half answer's saves held back for being read again: dropped when this turn reads its words again, else made now.
    this.releaseHeld(call, turn, words ? from : null);
    if (!words) {
      // The half lines this turn would have been read with are not lost with it: written down as they were heard,
      // with nothing saved from them (item 2; fuzz seed 958: "Sorry, I'm on the", then Deepgram stalled on the rest).
      if (from !== turn) this.writeDownHalves(call, from, turn);
      await this.noWords(call, turn);
      return;
    }
    // A few words that mean nothing, said over the greeting: a sound the transcriber made words of, not a request.
    // The end of the greeting again, and nothing read from them (audit: the old path's `overGreeting`).
    if (turn.turn === 1 && call.greetingCut && classifyCallerWords(words) === 'unknown' && words.split(/\s+/).length <= 3) {
      call.journal?.output('cascade', 'over the greeting', { turn: turn.turn, words });
      if (this.sayCutAgain(call, turn, 'words that mean nothing, over the greeting')) return;
      return this.sayText(call, turn, GREETING_AGAIN_LINE, 'fixed line');
    }
    // A line that stops mid-phrase is not an answer (item 2): nothing is read or saved from it, and the caller is given
    // a moment to go on. If they do, their next turn is read from this one's start, as one answer.
    const restOfNumber = call.phonePart !== '' && dialable(call.phonePart + digitsSaid(words)) !== null;
    const partNumber = !restOfNumber && phoneAsked(call.state?.nextAction) && digitCount(words) > 0 && digitCount(words) < PHONE_MIN_DIGITS && !saysAYear(words) && !addressDigits(words);
    if (!given && (endsMidPhrase(words) || partNumber) && !turn.fragment) {
      // A callback number said in groups ("0328 ... 1393 ... 1112") is one answer, however many turns it takes.
      this.markFragment(call, turn, from, partNumber ? 'part of a number' : 'stops mid-phrase', words);
      this.clearFiller(call);
      const wentOn = await this.waitToGoOn(call, turn);
      if (wentOn || !this.still(call, turn)) return;
      // They were told to go on: the half answer is not answered a second time by the rescue (fuzz seeds 457, 987).
      turn.toldToGoOn = true;
      call.journal?.output('cascade', 'fragment not finished', { turn: turn.turn, words });
      return this.sayText(call, turn, GO_ON_LINE, 'fixed line');
    }
    // One or two words from a sound too short to be a word, or the receptionist's own words come back: nothing was
    // said (audit: the old path's `isBlip` and `isEcho`). A yes, a no or an "okay" is kept however short.
    const voicedMs = turn.lastSpeechMs - turn.fromMs;
    const blip = !given && voicedMs < BLIP_VOICED_MS && words.split(/\s+/).length <= 2 && !yesOrNo(words) && !isBackchannel(words);
    const echo = words.split(/\s+/).length >= 4 && Boolean(call.lastHeard) && sameWords(call.lastHeard).includes(sameWords(words));
    if (blip || echo) {
      call.journal?.output('cascade', blip ? 'blip' : 'echo', { turn: turn.turn, words, voicedMs });
      this.clearFiller(call);
      if (this.sayCutAgain(call, turn, blip ? 'a blip' : 'an echo')) return;
      this.checkIdle(call);
      return;
    }
    // Words the transcriber ended on a comma: the sentence was going on (rehearsal h2: "It's it's 207 7th Street," then,
    // 1.7 s after the turn ended, "7th Street on Michael Avenue in Saint Johns.", read alone, and the house number was
    // lost). A moment for them to go on; if they do, one answer.
    if (!given && /,\s*$/.test(words)) {
      const wentOn = await this.waitToGoOn(call, turn, COMMA_WAIT_MS);
      if (!this.still(call, turn)) return;
      if (wentOn) {
        if (!turn.fragment) this.markFragment(call, turn, from, 'stopped on a comma, then went on', words);
        return;
      }
      // They did not go on: the line is finished as it is. Read with its comma it was "unfinished", and "Oliver Hart,"
      // was answered "Go ahead." (rehearsal f2, round 2).
      words = `${words.replace(/[,\s]+$/, '')}.`;
    }
    // An answer people stop and think over (an address, the vehicle), not whole yet: a moment more for them to go on
    // (audit: the old path's patience). If they do, their next turn is read from this one's start, as one answer.
    if (!given && this.thinkingItOver(call, turn, words)) {
      const quietMs = turn.endedAt - turn.lastSoundAt;
      const wentOn = await this.waitToGoOn(call, turn, Math.min(PATIENCE_MS, Math.max(0, PATIENCE_FROM_SOUND_MS - quietMs)));
      if (!this.still(call, turn)) return;
      if (wentOn) {
        if (!turn.fragment) this.markFragment(call, turn, from, 'went on after a pause', words);
        return;
      }
    }
    // A detail's acknowledgement, from the recordings, the moment its words are in (item 15): the clerk's question
    // follows once the details are saved.
    if (this.settings.lead !== 'model' && this.ackDue(turn, words) && !turn.acked && !turn.filled) {
      turn.ackOwed = true;
      // The longer one at most every third turn: heard on each it is a machine's. Between, the short one, later.
      const long = turn.turn - call.holdTurn > 2;
      this.timer(call, 'ack late', long ? ACK_HOLD_MS : ACK_HOLD_MS + 400, () => {
        if (!turn.ackOwed || !this.still(call, turn) || turn.filled || CONFIRMING.has(call.state?.nextAction ?? '') || !this.ackDue(turn, words)) return;
        turn.ackOwed = false;
        // Never to someone in danger, and never opening as the last one did.
        const opening = (line: string) => line.split(/[,.]/)[0]!;
        const lines = HOLD_LINES.filter((line) => opening(line) !== opening(call.lastAck));
        const line = lines[call.holdCursor++ % lines.length]!;
        if (wordHazard(words) || call.state?.nextAction === 'HANDLE_SAFETY') return;
        if (long && this.playAck(call, turn, line)) {
          call.holdTurn = turn.turn;
          call.lastAck = `${opening(line)}.`;
        } else this.playAck(call, turn, this.nextAck(call));
      });
    }
    call.notCaughtSaid = false;
    call.lineCutSaid = false;
    call.lastWords = words;
    if (turn.before === undefined) {
      turn.before = call.previousLine;
      call.previousLine = words;
    }
    // Words came for the sound: the stop is confirmed, and the reply it cut is not said again (item 8).
    this.dropCut(call, 'words came');
    call.history.caller(words);
    // Model-led: the question they had last heard, for the count of fair chances to answer it (`fairChances`).
    if (this.settings.lead === 'model') turn.answering = call.askedTopics;
    // This turn's words, and the half answers read with them, are written down now: never again at hang-up.
    turn.writtenDown = true;
    if (from !== turn) for (const earlier of call.turns.values()) if (earlier.turn >= from.turn && earlier.turn < turn.turn) earlier.writtenDown = true;

    // The understanding of the line, asked for the moment its words are in (Part 2): it gives the turn's verdict. Not
    // asked where the word rules read the line for certain (a bare yes to a yes-or-no question, a bare greeting, "What?").
    turn.plainAsk ??= this.plainAction(call);
    call.plainAsk = null;
    turn.asking = (this.settings.lead === 'model' ? this.leadAsked(call) : (turn.plainAsk ?? call.state?.nextAction)) ?? '';
    if (!(turn.verdict.by === 'rules' && turn.verdict.confidence >= 0.95) && !turn.understood) {
      turn.meant = [];
      turn.understoodAt = Date.now();
      // What it means is done only once the line itself has gone to the clerk (below), never before it.
      turn.spoken = new Promise<void>((resolve) => (turn.spokenNow = resolve));
      turn.understood = this.understand(call, turn, words, turn.asking, turn.meant);
    }
    // The background read of the turn before, if any: what it saves is in the state this turn is planned from.
    // Model-led: nothing waits in front of the lead model but the turn end (item 11).
    if (call.extraction && this.settings.lead !== 'model') {
      const began = Date.now();
      await Promise.race([call.extraction, new Promise((resolve) => setTimeout(resolve, this.settings.extractWaitMs))]);
      turn.times.extractWaitMs = Date.now() - began;
    }
    // The question they were answering: what the clerk planned before their words. Model-led: the lead model's own
    // last question, when it asked for something other than the clerk's item.
    const askedBefore = this.settings.lead === 'model' ? this.leadAsked(call) : (turn.plainAsk ?? call.state?.nextAction ?? null);
    // The caller's line, and the clerk's reading of it: the plan for this turn. Not judged here: the judge reads the line
    // beside the call (`judge`), and judging it again in the save made two requests to Jev a line, the second in the
    // turn's way (real call f26a19dd: every line judged twice, ~0.35 s each).
    // A complaint, a check of the line or a question about the call itself: nothing is saved from its words (item 5).
    const unsaved = notForSaving(turn.verdict, words);
    if (unsaved) call.journal?.output('cascade', 'nothing saved from', { turn: turn.turn, kind: turn.verdict?.kind, words });
    // Model-led: the lead model asked for something other than the clerk's item. The clerk's own word readers read a
    // line as the answer to its item ("I don't know." closed the name, which was never asked): not on this turn. The
    // read beside the reply still saves what the line gives, as the answer to the question that was heard.
    turn.offPlan = this.settings.lead === 'model' && askedBefore !== null && askedBefore !== (call.state?.nextAction ?? null);
    const noDetails = unsaved || turn.offPlan;
    this.readNumberFix(call, turn, words);
    void this.operate(call, { kind: 'caller_speech', text: words }, { callerTurn: turn.turn, judge: false, ...(noDetails ? { noDetails } : {}) });
    turn.spokenNow?.();
    // A read-back asked about often enough ends the call, but never on a line whose meaning is not in yet (real call
    // bcdd5768: "Yeah. That's alright. Thanks." was closed as never confirmed).
    const read = await this.operate(call, { kind: 'state', holdClose: this.settings.lead !== 'model' }, { callerTurn: turn.turn, callerSaid: words, ...(noDetails ? { noDetails } : {}) });
    turn.times.clerkAt = Date.now();
    if (!this.still(call, turn)) return;
    // The judge reads the line beside the turn; its verdict is used if it is back before the reply is approved.
    const judged = unsaved ? Promise.resolve(false) : this.judge(call, words);
    if (!read || read.ended) {
      if (read?.ended) {
        await this.lateDetail(call, words, read);
        await this.endingAfter(call, turn, read);
        return;
      }
      // The intake could not read the turn: the question on the table, never silence (audit).
      call.journal?.output('cascade', 'no reading', { turn: turn.turn });
      const line = this.planLine(call);
      return this.sayText(call, turn, line ?? NOT_CAUGHT_LINE, 'fixed line');
    }
    await this.answer(call, turn, words, judged, read, askedBefore);
  }

  /**
   * An answer to a question people think over that is not whole yet: not a question or a complaint, and not a whole
   * answer to the question pending or to any other still needed ("5532 Hazeldon Road." is whole; "I am in 70" is not).
   */
  private thinkingItOver(call: CascadeCall, turn: Turn, words: string): boolean {
    const state = call.state;
    if (!state || !THOUGHT_OVER.has(state.nextAction)) return false;
    const kind = turn.verdict?.kind;
    if ((kind !== 'answer' && kind !== 'correction' && kind !== 'other') || yesOrNo(words)) return false;
    if (completeAnswer(state.nextAction, words)) return false;
    return !(state.needed ?? []).some((need) => {
      const action = ASK_OF_TOPIC[need.topic];
      return action !== undefined && action !== state.nextAction && completeAnswer(action, words);
    });
  }

  /** Half answers from `from` up to `turn`, never read with what followed: their words go in the transcript as heard. */
  private writeDownHalves(call: CascadeCall, from: Turn, turn: Turn): void {
    for (const earlier of call.turns.values()) {
      if (earlier.turn < from.turn || earlier.turn >= turn.turn || !earlier.fragment || !earlier.times.words || earlier.writtenDown) continue;
      earlier.writtenDown = true;
      call.journal?.output('cascade', 'half written down', { turn: earlier.turn, words: earlier.times.words });
      call.history.caller(earlier.times.words);
      void this.operate(call, { kind: 'caller_speech', text: earlier.times.words }, { callerTurn: earlier.turn, judge: false });
    }
    if (call.unansweredFrom && call.unansweredFrom.turn <= turn.turn) call.unansweredFrom = null;
  }

  /** A turn is a half answer: nothing is saved from it, and the next turn's words are read from its start. */
  private markFragment(call: CascadeCall, turn: Turn, from: Turn, why: string, words: string): void {
    turn.fragment = true;
    if (!call.unansweredFrom || call.unansweredFrom.turn > from.turn) call.unansweredFrom = from;
    call.journal?.output('cascade', 'fragment', { turn: turn.turn, why, words, fromTurn: from.turn });
    this.armFragmentRescue(call, turn, 0);
  }

  /**
   * A half answer held for the caller to go on, and no turn came after it (rehearsal with road noise, 9 December 2026:
   * the noise was taken for the caller going on, the answer was held, and the line stayed silent for three minutes).
   * Once the line is quiet and nothing newer has come, the words held are answered as they are.
   */
  private armFragmentRescue(call: CascadeCall, turn: Turn, tries: number): void {
    this.timer(call, 'fragment rescue', FRAGMENT_RESCUE_MS, () => {
      if (call.current !== turn || !turn.fragment || turn.toldToGoOn || call.closed || call.ending) return;
      if (isPlaying(call.playback) || call.reply?.busy) return;
      const gathering = call.own.open !== null || call.own.speaking;
      if ((gathering || isCallerSpeaking(call.floor)) && tries < 3) return this.armFragmentRescue(call, turn, tries + 1);
      const words = turn.times.words;
      if (!words) return;
      call.journal?.output('cascade', 'fragment answered', { turn: turn.turn, words, afterMs: Date.now() - turn.endedAt });
      turn.fragment = false;
      turn.wentOn = false;
      this.protect(call, 'a turn', () => this.runTurn(call, turn, words));
    });
  }

  /** Waits, at most until `FRAGMENT_WAIT_MS` after the turn ended, for the caller to speak again. True if they did. */
  private async waitToGoOn(call: CascadeCall, turn: Turn, ms = FRAGMENT_WAIT_MS): Promise<boolean> {
    const until = turn.endedAt + ms;
    while (Date.now() < until && this.still(call, turn)) {
      if (isCallerSpeaking(call.floor) || isSounding(call.floor)) return true;
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
    }
    return isCallerSpeaking(call.floor) || isSounding(call.floor) || !this.still(call, turn);
  }

  /**
   * The caller has begun to speak again. Within `FRAGMENT_WAIT_MS` of the end of the turn being answered, and before
   * any reply to it was heard, that turn was half an answer (item 2; real call df64611e: "Street, Texas." then, 1.4 s
   * later, "And the nearby town I see is hospital."): what is read from it is held, and it is read again with what they
   * say now.
   */
  private wentOn(call: CascadeCall): void {
    const turn = call.current;
    if (!turn || turn.fragment || call.ending || call.closed) return;
    if (Date.now() - turn.endedAt > FRAGMENT_WAIT_MS || turn.times.firstFrameAt !== undefined) return;
    const from = call.unansweredFrom && call.unansweredFrom.turn < turn.turn ? call.unansweredFrom : turn;
    turn.wentOn = true;
    this.markFragment(call, turn, from, 'the caller went on', turn.times.words ?? '');
  }

  /**
   * The sound taken for the caller going on was a blip, with no words in it: the turn it held is answered now. Real
   * call e29a3bb9: 96 ms of sound dropped the reply to "I told you my name", and the caller heard nothing more until
   * they hung up, 18 s after the last word said to them.
   */
  private async blipEnded(call: CascadeCall): Promise<void> {
    const turn = call.current;
    const words = turn?.times.words;
    if (!turn?.fragment || !words || turn.toldToGoOn || call.closed || call.ending) return;
    const unsaid = turn.unsaid ?? [];
    // Half a sentence is still half a sentence: they are told to go on, by the rescue.
    if (unsaid.length === 0 && endsMidPhrase(words)) return;
    const from = call.unansweredFrom && call.unansweredFrom.turn < turn.turn ? call.unansweredFrom : turn;
    // A word was heard in it after all: theirs, and read with what comes.
    if (sameWords(this.wordsOf(call, turn, from).text) !== sameWords(words)) return;
    call.journal?.output('cascade', 'only a blip', { turn: turn.turn, unsaid, running: turn.running ?? 0 });
    turn.fragment = false;
    turn.wentOn = false;
    turn.unsaid = [];
    const held = turn.held ?? [];
    turn.held = [];
    for (const one of held) await this.toolCall(call, turn, one.event, one.words, true);
    // Still being worked out: it goes on, and its line is said when it comes.
    if (!this.still(call, turn) || (turn.running ?? 0) > 0) return;
    if (isPlaying(call.playback) || call.reply?.busy) return;
    if (unsaid.length === 0) return this.runTurn(call, turn, words);
    // Saves held back may have answered the question in the line: the clerk's line as the plan is now.
    if (held.length > 0) return this.clerkSays(call, turn, 'known line');
    this.sayClerk(call, turn, unsaid, 'fixed line');
  }

  /**
   * Saves held from half answers before this turn. When this turn reads their words again (`from` reaches back to
   * them), its own read saves the whole answer, and they are kept only in case it saves nothing (`rereadSaves`);
   * otherwise (no words now, or not read with them) they are made as they were asked for.
   */
  private releaseHeld(call: CascadeCall, turn: Turn, from: Turn | null): void {
    for (const earlier of call.turns.values()) {
      if (earlier.turn >= turn.turn || !earlier.held?.length) continue;
      const held = earlier.held;
      earlier.held = [];
      if (from && from.turn <= earlier.turn) {
        call.journal?.output('cascade', 'held saves dropped', { turn: earlier.turn, readAgainOn: turn.turn, saves: held.length });
        (turn.reread ??= []).push(...held);
        continue;
      }
      call.journal?.output('cascade', 'held saves made', { turn: earlier.turn, saves: held.length });
      for (const one of held) void this.toolCall(call, earlier, one.event, one.words, true);
    }
  }

  /**
   * The whole line's read saved nothing, and a half of it had a detail: that detail is theirs still. Real call 3008c30e:
   * "It's a Ford." was held, then read again with "No. No. What did you ask me?", a question nothing is saved from.
   */
  private async rereadSaves(call: CascadeCall, turn: Turn, results: ReadResult[]): Promise<void> {
    const held = turn.reread ?? [];
    turn.reread = [];
    if (held.length === 0 || turn.fragment || call.closed || turn.verdict?.kind === 'correction' || results.some((one) => one.name === TOOL.UPDATE)) return;
    call.journal?.output('cascade', 'held saves made', { turn: turn.turn, saves: held.length, why: 'the whole line saved nothing' });
    for (const one of held) results.push({ name: one.event.name, result: await this.toolCall(call, turn, one.event, one.words, true) });
  }

  /** The judge's reading of a line, folded into the call's state when it comes. Resolves with whether it now needs the safety line. */
  private judge(call: CascadeCall, words: string): Promise<boolean> {
    if (!call.businessId || !call.callId) return Promise.resolve(false);
    const { businessId, callId } = call;
    return call.services.callSession
      .judgeCallerLine(businessId, callId, words)
      .then(async (op) => {
        if (!op || call.closed) return false;
        const result = await this.operate(call, op);
        // The judge's reading closed the call (a yes to the read-back that made the record): the goodbye now, and
        // nothing more is asked (item 7; real call df64611e asked "What do you need help with right now," here).
        if (result?.ended && !call.ending && !call.closed) {
          call.journal?.output('cascade', 'closed by the judge', { words });
          void this.endingAfter(call, call.current as Turn, result);
          return false;
        }
        return call.plan?.action === 'HANDLE_SAFETY';
      })
      .catch(() => false);
  }

  /** What to say to a turn whose words are known and read. */
  private async answer(call: CascadeCall, turn: Turn, said: string, judged: Promise<boolean>, read: OperationResult, askedBefore: string | null): Promise<void> {
    const state = call.state!;
    const action = state.nextAction;
    // "Michael?" to the name question is the name, said with a rising tone (A3, rehearsal m2): no question to answer.
    const words = intonationOnly(askedBefore ?? action, said) ? said.replace(/\?\s*$/, '.') : said;
    if (words !== said) call.journal?.output('cascade', 'tone, not a question', { turn: turn.turn, said });
    // The question they were answering, and the clerk's fast reading of the reply where its rules are certain of it.
    turn.asking = askedBefore ?? action;
    turn.words = words;
    const rules = understandByRules(turn.asking, call.lastQuestion || null, words);
    if (rules && !turn.understanding) {
      turn.understanding = rules;
      call.journal?.output('cascade', 'understood by rules', { turn: turn.turn, ...rules });
    }
    // MODEL-LED: the last detail came in this turn's words: the clerk's read-back at once, with no wait for the understanding.
    // MODEL-LED: no call closes with a required detail missing while the caller has not had two fair chances to give it (item 3).
    if (this.settings.lead === 'model' && action === 'CONFIRM_DETAILS' && this.missingAtClose(call)) return this.heldOpen(call, turn, words, rules, askedBefore);
    if (this.settings.lead === 'model' && action === 'CONFIRM_DETAILS' && state.readBack && state.tookFromWords?.length) return this.sayPlan(call, turn, 'fixed line');
    // MODEL-LED: the lead model writes the reply to every turn but the read-back's and the closing's, which stay the clerk's.
    if (this.settings.lead === 'model' && !['CONFIRM_DETAILS', 'AWAIT_CONFIRMATION', 'CLOSE'].includes(action)) return this.leadAnswer(call, turn, words, rules, askedBefore);
    if (turn.numberFix) return this.numberFixed(call, turn, words, turn.numberFix);
    // The turn's verdict (Part 2). A first guess that is unsure waits for the understanding, a moment at most.
    const verdict = await this.verdictOf(call, turn, words);
    if (!this.still(call, turn)) return;

    // Lines the clerk says itself, from the words alone.
    if (action === 'HANDLE_SAFETY' && !this.onlyByTheRoad(call)) return this.sayPlan(call, turn, 'fixed line');
    // "No, my wife is bleeding.": not safe, so the number to ring comes before the next question, once. Anything else
    // answers the safety question, and it is not put again.
    if (askedBefore === 'HANDLE_SAFETY' && !call.toldToRing && notSafe(words)) {
      call.toldToRing = true;
      await Promise.race([this.extract(call, turn, words, action), new Promise((resolve) => setTimeout(resolve, CLERK_READ_WAIT_MS))]);
      turn.times.clerkAt = Date.now();
      if (!this.still(call, turn)) return;
      // Asked only because they are by a road: what to do first is get clear of it.
      if (!wordHazard(words) && ROADSIDE_LINES.includes(call.lastQuestion)) {
        return this.sayClerk(call, turn, [`Okay. Get well away from the traffic if you can, and call ${call.emergencyNumber ?? '911'} if you're in danger.`, this.clerkLine(call) ?? ''], 'fixed line');
      }
      return this.sayClerk(call, turn, [`Please call ${call.emergencyNumber ?? '911'} right now, before anything else.`, this.clerkLine(call) ?? ''], 'fixed line');
    }
    // The answer to that check: a yes keeps the name, as heard; another name is saved in its place. Read by the clerk,
    // so the next question never goes out before it.
    if (call.nameCheckPending && call.state?.collected?.customerName) {
      call.nameCheckPending = false;
      const other = nameIn(words);
      const answer = yesOrNo(words);
      const name = other && other.toLowerCase() !== String(call.state.collected.customerName).toLowerCase() ? other : answer === 'yes' ? String(call.state.collected.customerName) : null;
      if (name) {
        const saved = await this.operate(call, { kind: 'update', slots: { customerName: name } } as IntakeOperation, { callerTurn: turn.turn, callerSaid: words });
        turn.times.clerkAt = Date.now();
        if (!this.still(call, turn)) return;
        if (saved?.ended) return this.endingAfter(call, turn, saved);
        call.journal?.output('cascade', 'name checked', { turn: turn.turn, name });
        const next = this.planLine(call);
        return this.sayText(call, turn, next ? `${ackFor('ASK_CUSTOMER_NAME', words)} ${next}` : ackFor('ASK_CUSTOMER_NAME', words), 'fixed line');
      }
    }
    // A callback number, read by the clerk itself (item 3): saved as said, from any country; one that does not come
    // through is asked for again slowly, in other words. Real call df64611e: "032893111114." was refused after the
    // reply had gone out, and the caller heard the same question again, word for word.
    // Two lines' digits put together: a yes saves the number, a bare no begins it again, another number is read as one.
    if (call.phoneCheck) {
      const number = call.phoneCheck;
      call.phoneCheck = null;
      const answer = yesOrNo(words) ?? (numberYes(words) ? 'yes' : null);
      if (answer === 'yes') return this.numberSaid(call, turn, number);
      if (answer === 'no' && digitCount(words) < 4) return this.sayText(call, turn, NUMBER_FROM_START_LINE, 'fixed line');
    }
    if (call.heardCheck) {
      const check = call.heardCheck;
      call.heardCheck = null;
      const answer = yesOrNo(words);
      if (answer === 'yes') {
        const slots = slotsOfOdd(check.field, check.heard);
        const saved = await this.operate(call, { kind: 'update', slots, meant: { keys: Object.keys(slots), question: check.question } } as IntakeOperation, { callerTurn: turn.turn, callerSaid: words });
        turn.times.clerkAt = Date.now();
        if (!this.still(call, turn)) return;
        if (saved?.ended) return this.endingAfter(call, turn, saved);
        call.journal?.output('cascade', 'odd answer confirmed', { turn: turn.turn, ...check });
        // They have just said yes to it: not said back again.
        if (call.state) call.told = { ...(call.told ?? {}), [check.field]: savedNow(call.state)[check.field] };
        return this.clerkSays(call, turn, 'fixed line');
      }
      // A no with what they did say in it ("No, Trevor.") is read as any answer.
      if (answer === 'no' && BARE_NO.test(words)) return this.sayText(call, turn, MISHEARD_LINES[check.field], 'fixed line');
    }
    const digits = digitCount(words);
    const numberDue = !addressDigits(words) && ((call.phonePart !== '' && digits > 0) || (phoneAsked(askedBefore) ? digits >= 4 : call.phoneOpen && digits >= 9));
    if (numberDue && !saysAYear(words)) return this.numberSaid(call, turn, words);
    // They have lost the thread: the question they lost, alone, in plain words (real call ef773841).
    const lost = await this.threadOf(call, turn, words);
    if (!this.still(call, turn)) return;
    if (!lost) call.lookingBack = null;
    else if (await this.slowDown(call, turn, words, lost.kind, lost.meant)) return;
    // Ended by a detail in the same line (the last one needed, or a request to end).
    if (!this.still(call, turn)) return;
    // What was just said back is wrong, and they have not said what is right: asked for it alone. A bare "No." means
    // that only when the question said after it is not one a no answers.
    if (call.saidBack && call.saidBack.turn >= turn.turn - 1) {
      const { keys } = call.saidBack;
      const no = rejectsSayBack(words);
      call.saidBack = null;
      if (no === 'plain' || (no === 'bare no' && askedBefore !== 'ASK_DESTINATION' && !yesNoQuestion(call.lastQuestion || ''))) {
        call.journal?.output('cascade', 'say-back refused', { turn: turn.turn, keys });
        if (keys.length === 1) return this.takeOff(call, turn, keys[0]!);
        return this.sayText(call, turn, askAgainFor(keys), 'fixed line');
      }
    }
    // A name given as one ("Hi. This is Ali.") is saved by the clerk; with nothing else in the line, answered at once
    // (real call 84f64230: 5.9 s, while the read of it was late).
    if (!state.collected?.customerName && /\b(?:my name(?:'s| is)|this is)\b/i.test(words)) {
      const name = nameIn(words.replace(/^(?:(?:hi|hello|hey|yes|yeah|okay)\b[\s,.!]*)+/i, ''));
      if (name && !doubtfulName(name, { values: state.collected ?? {} } as ConversationContext)) {
        const saved = await this.operate(call, { kind: 'update', slots: { customerName: name } } as IntakeOperation, { callerTurn: turn.turn, callerSaid: words });
        turn.times.clerkAt = Date.now();
        if (!this.still(call, turn)) return;
        if (saved?.ended) return this.endingAfter(call, turn, saved);
        if (words.split(/\s+/).length <= 5 && call.state?.collected?.customerName) return this.clerkSays(call, turn, 'known line');
      }
    }
    // They asked something instead of answering a question put once: it is due again, whoever answers theirs.
    if (wantsAnswer(verdict)) {
      await this.stillOpen(call, turn, askedBefore);
      if (!this.still(call, turn)) return;
    }
    // What we have, what we need, what a question of ours meant: the record answers, not the model (real call 84f64230:
    // "For what?" was told "we just need to know what kind of help is needed for your vehicle").
    if (this.aboutDetails(call, turn, words)) return;
    // "Something else." to the question of what help they need: asked what, in plain words (item 4). Real call
    // df64611e heard "What's your vehicle location?" here, and the help was never settled.
    if (action === 'ASK_SERVICE_TYPE' && askedBefore === 'ASK_SERVICE_TYPE' && saysSomethingElse(words)) {
      const line = SERVICE_WHAT_LINES[call.serviceWhatSaid % SERVICE_WHAT_LINES.length]!;
      call.serviceWhatSaid += 1;
      return this.sayText(call, turn, line, 'fixed line');
    }
    if (action === 'CONFIRM_DETAILS' && state.readBack) {
      // The last detail came in this turn's words (the clerk's readers took it), or the words are a plain answer
      // with nothing in them to reply to: the read-back, word for word. A question or a complaint goes to the model first.
      if (state.tookFromWords?.length || yesOrNo(words) || verdict.kind === 'answer' || verdict.kind === 'correction' || (verdict.kind === 'other' && !verdict.remark)) return this.sayPlan(call, turn, 'fixed line');
    }
    if (action === 'AWAIT_CONFIRMATION' || action === 'CONFIRM_DETAILS') {
      const answer = yesOrNo(words) ?? (action === 'AWAIT_CONFIRMATION' && agreesInFull(words) ? 'yes' : null);
      // A yes to details they have not all been told: the one that changed since is said first.
      if (answer === 'yes' && action === 'AWAIT_CONFIRMATION' && this.readBackChange(call)) return this.sayPlan(call, turn, 'fixed line');
      if (answer === 'yes' && action === 'AWAIT_CONFIRMATION') {
        const done = await this.operate(call, { kind: 'complete', callerConfirmed: true }, { callerTurn: turn.turn, callerSaid: words });
        turn.times.clerkAt = Date.now();
        if (!this.still(call, turn)) return;
        if (done?.ended) return this.goodbye(call, goodbyeLine(call.state ?? undefined), turn);
        return this.sayPlan(call, turn, 'fixed line');
      }
      if (answer === 'no' && action === 'AWAIT_CONFIRMATION') return this.sayText(call, turn, READ_BACK_NO_LINE, 'fixed line');
    }
    // Not a yes or no to another question, the one put once that this plan has just moved on from: "No." to "where should
    // it go?" is no word on the number.
    if (action === 'CONFIRM_CALLBACK_NUMBER' && !(ASKED_ONCE as readonly string[]).includes(askedBefore ?? '')) {
      // A bare yes or no, or a yes in a few more words with no other number in it (brief D: the read-back follows).
      const answer = yesOrNo(words) ?? (numberYes(words) ? 'yes' : null);
      if (answer) {
        const saved = await this.operate(call, { kind: 'update', slots: {}, callerIdConfirmed: answer === 'yes' }, { callerTurn: turn.turn, callerSaid: words });
        turn.times.clerkAt = Date.now();
        if (!this.still(call, turn)) return;
        if (saved?.ended) return this.endingAfter(call, turn, saved);
        call.phoneOpen = answer === 'no';
        return this.sayPlan(call, turn, 'fixed line');
      }
    }
    // A question about the arrival time or the price, and nothing else: the ready answer, then the question on the table.
    const asked = askedAbout(words);
    // With a price written down, the model says it (`priceFault` holds it to the figures there): it was never told before 17 December 2026.
    const priced = asked.includes('price') && hasPrices(call.facts);
    if (asked.length > 0 && !priced && verdict.kind === 'question' && words.split(/\s+/).length <= 12) {
      const answers = asked.map((about) => (about === 'eta' ? ETA_ANSWER : PRICE_ANSWER));
      return this.sayClerk(call, turn, [...answers, this.clerkLine(call) ?? ''], 'fixed line');
    }
    // A greeting and nothing else, or a check of the line: the clerk's own answer, then the question on the table
    // (item 7; real call 6ab9104e: "Hi." was read as a line check and told "Yes, I can hear you.").
    if (verdict.kind === 'greeting' && verdict.bare) return this.sayClerk(call, turn, [GREETING_BACK_LINE, this.clerkLine(call) ?? GREETING_AGAIN_LINE], 'fixed line');
    if (verdict.kind === 'line_check') return this.sayClerk(call, turn, [HEAR_YOU_LINE, this.clerkLine(call) ?? GREETING_AGAIN_LINE], 'fixed line');
    // A complaint about being asked the same thing, or about the pace (item 13): an apology, once a call, and a
    // different question; the one on the table is set aside and picked up before the read-back.
    // "What was my name? I told you my name." is a question too, and the answer is what they want (real call e29a3bb9).
    if (verdict.kind === 'complaint' && verdict.about && verdict.answered === null && /^ASK_/.test(action) && !asksWhatTheySaid(words)) return this.ownComplaint(call, turn, words, action);
    // A name that is a vehicle word, or no name (real call df64611e: "Sudan." for "sedan", item 6): the clerk saves it
    // itself, as not clearly heard, and its plan is then the check with the caller. Never the next question over it.
    if (action === 'ASK_CUSTOMER_NAME' && askedBefore === 'ASK_CUSTOMER_NAME' && !state.collected?.customerName) {
      // As the name reader has it, or the whole of a short answer ("Sudan." is no name it knows, and still the answer).
      const bare = words.replace(/[.!]+$/, '').trim();
      const name = nameIn(words) ?? (!words.includes('?') && bare.split(/\s+/).length <= 3 && /^[\p{L}' -]+$/u.test(bare) ? bare : null);
      if (name && doubtfulName(name, { values: state.collected ?? {} } as ConversationContext)) {
        const saved = await this.operate(call, { kind: 'update', slots: { customerName: name } } as IntakeOperation, { callerTurn: turn.turn, callerSaid: words });
        turn.times.clerkAt = Date.now();
        if (!this.still(call, turn)) return;
        if (saved?.ended) return this.endingAfter(call, turn, saved);
        call.journal?.output('cascade', 'name doubted', { turn: turn.turn, name });
        call.nameCheckPending = call.state?.nextAction === 'CLARIFY_FIELD';
        return this.sayPlan(call, turn, 'fixed line');
      }
    }
    // A plain yes, no or choice the rules read, that means a detail of the question asked ("Yeah." to "Is it a tow you
    // need, or something else?"): saved now, and the clerk's next line (real call abfbb3e4).
    if (rules && (rules.answer === 'yes' || rules.answer === 'no' || rules.answer === 'option')) {
      const done = await this.applyMeaning(call, turn, words, rules, turn.asking);
      if (done) {
        turn.times.clerkAt = Date.now();
        if (!this.still(call, turn)) return;
        if (done.ended) return this.endingAfter(call, turn, done);
        return this.clerkSays(call, turn, 'known line');
      }
    }
    // THE CLERK LEADS (LONG RUN Part 3). Only a question, a complaint or small talk goes to the reply model, which
    // answers in one sentence and asks nothing (item 13); the clerk's own line follows it. Anything else (an answer, a
    // detail, an acknowledgement) is the clerk's: its line is chosen after the turn's details are saved (item 12).
    const kind = classifyCallerWords(words);
    // "What?" to the read-back: the details again, all of them, not the bare question (real call 3008c30e: "Is all that
    // right?" to a caller who had not caught one of them).
    if (asksToHearAgain(words) && (action === 'AWAIT_CONFIRMATION' || action === 'CONFIRM_DETAILS')) {
      turn.confused = true;
      return this.sayClerk(call, turn, [allWeHave(state, call.callerId), READ_BACK_QUESTION], 'fixed line');
    }
    // "What?": the question put again, in other words, by the clerk (the intake does not count it as a try).
    if (asksToHearAgain(words)) return this.clerkSays(call, turn, 'known line');
    if (verdict.kind === 'other' && kind === 'asking_for_time') return this.sayClerk(call, turn, [TAKE_YOUR_TIME_LINE], 'fixed line');
    if (verdict.kind === 'other' && kind === 'unfinished') return this.sayClerk(call, turn, [GO_ON_LINE], 'fixed line');
    if (wantsAnswer(verdict)) return this.modelReply(call, turn, words, judged);

    const asking = askedBefore ?? action;
    let clerkSaved = false;
    if (askedBefore && /^ASK_LOCATION(?:_DETAIL)?$/.test(askedBefore) && action === askedBefore) {
      // A location the rules call complete by a rule: the clerk saves it itself (the rules decide, the judge is not waited
      // for); the read beside it takes anything else the line gives.
      const location = locationAnswer(words);
      if (location) {
        const saved = await this.operate(call, { kind: 'update', slots: { location } } as IntakeOperation, { callerTurn: turn.turn, callerSaid: words, judge: false });
        if (!this.still(call, turn)) return;
        if (saved?.ended) return this.endingAfter(call, turn, saved);
        clerkSaved = Boolean(saved && Object.keys((saved.output.saved as Record<string, unknown> | undefined) ?? {}).length > 0);
      }
    }
    // The details of the turn, read by the extract model. A plain answer the clerk's own readers took (or the location
    // it saved itself) has its plan made already: the line is said now, and the read goes on beside it. Otherwise the
    // line waits for the read (and the judge, whose reading may move the plan), at most CLERK_READ_WAIT_MS; the
    // acknowledgement is heard meanwhile.
    const reading = this.extract(call, turn, words, asking);
    const fast = clerkSaved || ((read.output.tookFromWords as string[] | undefined)?.length && plainAnswer(asking, words));
    let results: ReadResult[] | null = null;
    const placeBefore = String(call.state?.collected?.location ?? '');
    if (!fast) {
      const began = Date.now();
      // Danger read from the line: the safety question at once, and the rest of the read goes on beside it.
      const safetyFirst = turn.dangerSeen?.then(() => new Promise<void>((resolve) => (call.state?.nextAction === 'HANDLE_SAFETY' && !this.onlyByTheRoad(call) ? resolve() : undefined)));
      await Promise.race([
        ...(safetyFirst ? [safetyFirst] : []),
        Promise.all([reading.then((done) => (results = done)), judged]),
        new Promise((resolve) => setTimeout(resolve, CLERK_READ_WAIT_MS)),
      ]);
      call.journal?.output('cascade', 'clerk waited', { turn: turn.turn, waitedMs: Date.now() - began, read: results !== null });
      if (results === null && call.state?.nextAction === 'HANDLE_SAFETY' && !this.onlyByTheRoad(call) && this.still(call, turn)) {
        turn.times.clerkAt = Date.now();
        return this.sayPlan(call, turn, 'fixed line');
      }
      // The read is late: a little longer for it. Without it the plan is the rules' alone, and they miss most of a
      // line, so the clerk would ask for what was just said. Rehearsal j2: "It's dead." to "Does it still start and drive,
      // or is it dead?", the read 2.5 s late, and the caller heard "Can you still drive it?".
      if ((results as ReadResult[] | null) === null && this.still(call, turn)) {
        const more = Date.now();
        await Promise.race([reading.then((done) => (results = done)), new Promise((resolve) => setTimeout(resolve, CLERK_READ_MORE_MS))]);
        call.journal?.output('cascade', 'clerk waited more', { turn: turn.turn, waitedMs: Date.now() - more, read: (results as ReadResult[] | null) !== null });
      }
    }
    await this.stillOpen(call, turn, askedBefore, results);
    // A landmark given to "where exactly?" that the read saved nothing from ("I can see a gas station here.").
    const landmark = askedBefore === 'ASK_LOCATION_DETAIL' && placeBefore && String(call.state?.collected?.location ?? '') === placeBefore ? landmarkIn(words) : null;
    if (landmark && this.still(call, turn)) {
      await this.operate(call, { kind: 'update', slots: { location: withLandmark(placeBefore, landmark) } } as IntakeOperation, { callerTurn: turn.turn, callerSaid: words, judge: false });
    }
    turn.times.clerkAt = Date.now();
    if (!this.still(call, turn)) return;
    const ending = (results as ReadResult[] | null)?.find((one) => one.result?.ended);
    if (ending?.result) return this.endingAfter(call, turn, ending.result, ending.name);
    // The understanding is in, and says they have lost the thread after all: the question they lost, never the next one.
    const astray = turn.understanding?.thread;
    if (!fast && astray && !turn.confused && (await this.slowDown(call, turn, words, astray, this.meantBy(call, turn, words)))) return;
    if (!this.still(call, turn)) return;
    // A line of no kind the readers know ("Ugh, this is taking forever."), with nothing in it saved and the plan where it
    // was: not an answer, so not met with the question again bare. The model answers it in one sentence, the clerk's
    // line after it (the read is in: it is not made again).
    const savedNothing = results !== null && !(results as ReadResult[]).some((one) => Object.keys((one.result?.output.saved as Record<string, unknown> | undefined) ?? {}).length > 0);
    // The read's understanding, where it has one: they also asked, complained or made small talk, so the model answers
    // that in one sentence and the clerk's line follows (whatever was saved). Without one, the words' kind decides.
    // The verdict now, with the understanding in: it overrules the first guess the turn was begun on.
    const final = turn.verdict ?? verdict;
    // No understanding came back (the request failed): a line of no kind the rules know, with nothing saved, is answered.
    const unread = final.by === 'rules' && final.confidence < SURE && kind === 'unknown' && savedNothing && call.state?.nextAction === action && !yesOrNo(words) && !isBackchannel(words);
    if (!fast && (wantsAnswer(final) || unread)) {
      call.journal?.output('cascade', 'not an answer', { turn: turn.turn, words, kind: final.kind, by: final.by });
      if (final.kind === 'greeting' && final.bare) return this.sayClerk(call, turn, [GREETING_BACK_LINE, this.clerkLine(call) ?? GREETING_AGAIN_LINE], 'fixed line');
      return this.modelReply(call, turn, words, judged);
    }
    if (!fast && final.kind === 'line_check') return this.sayClerk(call, turn, [HEAR_YOU_LINE, this.clerkLine(call) ?? GREETING_AGAIN_LINE], 'fixed line');
    const own = this.understoodLine(call, turn) ?? (savedNothing && !fast ? this.oddLine(call, turn, words) : null);
    if (own) return this.sayText(call, turn, own, 'fixed line');
    // The line is read whole now, and was no yes: the read-back asked about too often ends here.
    if (call.state?.nextAction === 'AWAIT_CONFIRMATION' && turn.verdict?.kind !== 'correction') {
      const closed = await this.operate(call, { kind: 'state' }, { callerTurn: turn.turn, callerSaid: words });
      if (!this.still(call, turn)) return;
      if (closed?.ended) return this.endingAfter(call, turn, closed);
    }
    return this.clerkSays(call, turn, 'known line');
  }

  /**
   * A question asked once, and a line that put something else right or asked something instead of answering it: the
   * question is due again. Real calls 1cb61224 and bcdd5768: the model corrected at "What year is the RAV4?", and the
   * year never asked for again. For every question asked once, not the year alone.
   */
  private async stillOpen(call: CascadeCall, turn: Turn, askedBefore: string | null, results: ReadResult[] | null = null): Promise<void> {
    if (!askedBefore || !(ASKED_ONCE as readonly string[]).includes(askedBefore) || this.settings.lead === 'model') return;
    const answer = turn.understanding?.answer;
    if (answer === 'dont_know' || answer === 'yes' || answer === 'no' || yesOrNo(turn.words ?? '') || saysUnsure(turn.words ?? '')) return;
    const saved = (results ?? []).flatMap((one) => Object.keys((one.result?.output.saved as Record<string, unknown> | undefined) ?? {}));
    const kind = turn.verdict?.kind;
    if (saved.length === 0 && (kind === undefined || kind === 'answer' || kind === 'other' || kind === 'no_words')) return;
    await this.operate(call, { kind: 'still_open', action: askedBefore }, { callerTurn: turn.turn });
  }

  /** The details changed since they were read back, said with a question of their own; null when none has, or too many to say so. */
  private readBackChange(call: CascadeCall): string | null {
    const { state, readBackTold } = call;
    if (!state || !readBackTold || state.readBackHeard !== undefined || this.settings.lead === 'model') return null;
    const now = savedNow(state);
    const keys = notSaidBack(now, readBackTold).filter((key) => ['serviceType', 'vehicle', 'location', 'destination', 'customerName'].includes(key));
    if (keys.length === 0 || keys.length > 2) return null;
    const line = sayBack(now, keys, true);
    return line ? `${line} ${READ_BACK_CHANGE_QUESTION}` : null;
  }

  /**
   * The clerk's line for the plan as it stands (item 12), said from the recordings when it has one (item 14): the
   * read-back, the safety advice, the next question. Nothing to say: the line is left to the caller.
   */
  private clerkSays(call: CascadeCall, turn: Turn, path: StageTimes['path']): void {
    if (call.state?.nextAction === 'CLOSE') return void this.goodbye(call, goodbyeLine(call.state), turn);
    const line = this.clerkLine(call);
    if (!line) {
      call.journal?.output('cascade', 'no clerk line', { turn: turn.turn, plan: call.state?.nextAction });
      // Never nothing: every reply ends with something the caller can answer (item 13).
      if (call.lastClerkLine !== GO_AHEAD_LINE) return this.sayClerk(call, turn, [GO_AHEAD_LINE], path);
      this.clearFiller(call);
      this.checkIdle(call);
      return;
    }
    this.sayClerk(call, turn, [this.takeSayBack(call, turn) ?? '', line], path);
  }

  /**
   * The details saved since the caller was last told, said back before the next question (real call 84f64230), so a wrong
   * one is put right there and then. Not before the read-back, which says them, the safety line, or a check of one.
   */
  private takeSayBack(call: CascadeCall, turn: Turn, after = ''): string | null {
    const state = call.state;
    if (!state || this.settings.lead === 'model' || (state.nextAction === 'HANDLE_SAFETY' && !this.onlyByTheRoad(call)) || state.nextAction === 'CLARIFY_FIELD') return null;
    const now = savedNow(state);
    const told = call.told ?? {};
    const keys = notSaidBack(now, told).filter((key) => {
      // A place said the same way as before, or trouble in the same few words: nothing new to hear.
      if (key === 'location' && told.location && now.location && spokenPlace(told.location) === spokenPlace(now.location)) return false;
      if (key === 'vehicleCondition' && told.vehicleCondition && now.vehicleCondition && shortTrouble(told.vehicleCondition) === shortTrouble(now.vehicleCondition)) return false;
      // After a sentence that has answered their trouble ("I'm sorry, I can get you a tow."), neither is said again.
      return !after || !(key === 'vehicleCondition' || (key === 'serviceType' && after.toLowerCase().includes(spokenService(now.serviceType!).replace(/^an? /, '').toLowerCase())));
    });
    call.told = now;
    if (keys.length === 0) return null;
    if (['CONFIRM_DETAILS', 'AWAIT_CONFIRMATION', 'CLOSE'].includes(state.nextAction)) return null;
    const corrected = turn.verdict?.kind === 'correction' && keys.every((key) => told[key] !== undefined);
    let line = sayBack(now, keys, corrected, told);
    // After a sentence that has met what they said, straight on; otherwise an opening word that is not the last one heard.
    if (line && after) line = capital(line.replace(LEADING_ACK, ''));
    else if (line && !turn.filled && !turn.acked && !turn.ackOwed && /^Okay,/.test(line)) line = line.replace(/^Okay/, this.nextAck(call).replace(/\.$/, ''));
    if (line) {
      call.saidBack = { keys, turn: turn.turn };
      call.journal?.output('cascade', 'said back', { turn: turn.turn, keys, text: line });
    }
    return line;
  }

  /** The safety question due is only the short one, for a caller stopped by a road with no danger described. */
  private onlyByTheRoad(call: CascadeCall): boolean {
    return call.state?.nextAction === 'HANDLE_SAFETY' && ROADSIDE_LINES.includes(this.planLine(call) ?? '');
  }

  /** A detail they say is wrong, or never said: off the record at once, and asked for again alone. */
  private async takeOff(call: CascadeCall, turn: Turn, key: SaidBackKey): Promise<void> {
    const fields = (key === 'vehicle' ? ['vehicleMake', 'vehicleModel', 'vehicleType'] : [key]) as Extract<IntakeOperation, { kind: 'retract' }>['fields'];
    await this.operate(call, { kind: 'retract', fields }, { callerTurn: turn.turn });
    if (!this.still(call, turn)) return;
    if (call.told) delete call.told[key];
    if (key === 'customerPhone') call.phoneOpen = true;
    call.plainAsk = key === 'customerPhone' ? 'callback_number' : (TOPIC_OF_KEY[key] ?? null);
    call.saidBack = null;
    call.journal?.output('cascade', 'taken off', { turn: turn.turn, key });
    const sorry = call.saidSorry ? '' : 'Sorry, my mistake.';
    this.sayClerk(call, turn, [sorry, askAgainFor([key])], 'fixed line');
  }

  /** The question of ours they mean: the one their words name, else the one the understanding says; only one they have heard. */
  private meantBy(call: CascadeCall, turn: Turn, words: string): AskedAbout | null {
    return [questionNamed(words), turn.understanding?.meant].find((about): about is AskedAbout => Boolean(about) && call.asks.includes(about!)) ?? null;
  }

  /**
   * Whether the caller has lost the thread, how, and which question they mean. The word rules know the plain cases at
   * once ("What do you mean?"); any other line that talks of what was said or asked waits a moment for the
   * understanding, which reads it whatever its words (real call 3008c30e: three such lines in five were on no list).
   * A detail in the same line is saved first.
   */
  private async threadOf(call: CascadeCall, turn: Turn, words: string): Promise<{ kind: NonNullable<ReturnType<typeof confusion>>; meant: AskedAbout | null } | null> {
    const rules = confusion(words, call.lookingBack !== null);
    // What they said themselves, or what we have: the record answers (`aboutDetails`).
    if (!rules && (asksForOwn(words) || asksForDetails(words))) return null;
    if (rules !== 'lost' && (rules || TALKS_OF_THE_TALK.test(words)) && !turn.understanding && turn.understood) {
      const left = Math.max(0, (turn.understoodAt ?? Date.now()) + VERDICT_WAIT_MS - Date.now());
      await Promise.race([turn.understood, new Promise((resolve) => setTimeout(resolve, left))]);
    }
    const kind = rules ?? turn.understanding?.thread;
    if (!kind) return null;
    if (turn.understanding?.answer === 'detail' || turn.reread?.length || detailBeside(words)) {
      await Promise.race([this.extract(call, turn, words, turn.asking ?? call.state!.nextAction), new Promise((resolve) => setTimeout(resolve, CLERK_READ_WAIT_MS))]);
      turn.times.clerkAt = Date.now();
    }
    return { kind, meant: this.meantBy(call, turn, words) };
  }

  /**
   * The caller has lost the thread. One thing is said: what was asked, and that question in its plainest words. Never
   * the next one on the list. After `PLAIN_TRIES` it is left, and the call goes on. False: nothing here fits.
   */
  private async slowDown(call: CascadeCall, turn: Turn, words: string, said: NonNullable<ReturnType<typeof confusion>>, meant: AskedAbout | null = null): Promise<boolean> {
    // "The question before that, about the make and model": named, it is that one.
    const kind = said === 'earlier' && meant && meant !== call.asks.at(-1) ? 'question' : said;
    const state = call.state!;
    this.dropEarly(call, 'the clerk answers');
    call.slow = true;
    if (kind === 'denied') {
      const key = deniedDetail(words, state, call.saidBack?.keys ?? []);
      if (key) {
        turn.confused = true;
        await this.takeOff(call, turn, key);
        return true;
      }
    }
    const confirming = state.nextAction === 'CONFIRM_DETAILS' || state.nextAction === 'AWAIT_CONFIRMATION';
    const opening = call.saidSorry ? SLOW_DOWN_AGAIN : SLOW_DOWN_SORRY;
    const note = (topic: string | undefined, at?: number) => call.journal?.output('cascade', 'slowed down', { turn: turn.turn, kind, topic, ...(at !== undefined ? { at } : {}) });
    if (confirming && kind !== 'earlier') {
      note('details');
      this.sayClerk(call, turn, [opening, allWeHave(state, call.callerId), READ_BACK_QUESTION], 'fixed line');
      return true;
    }
    const latest = kind === 'earlier' ? call.asks.at(-1) : (meant ?? call.asks.at(-1));
    if (!latest) return false;
    const fresh = (about: AskedAbout) => plainWords(about, (line) => call.heardWordings.has(sameWords(line)));
    turn.confused = true;
    // Which question they mean, by the record of those they heard.
    if (kind === 'earlier' || kind === 'question') call.lookingBack ??= { topics: [...new Set([...call.asks].reverse())], at: 0 };
    if (kind === 'question') call.lookingBack!.at = Math.max(0, call.lookingBack!.topics.indexOf(latest));
    if (kind === 'earlier') call.lookingBack!.at += 1;
    const back = call.lookingBack;
    const asked = kind === 'earlier' ? back!.topics[back!.at] : latest;
    if (kind === 'earlier' && asked) {
      const was = SIMPLE[asked];
      const have = answerTo(state, asked);
      const open = have ? back!.topics.find((topic) => SIMPLE[topic] && !answerTo(state, topic)) : asked;
      note(asked, back!.at);
      call.plainAsk = open ?? null;
      const said = `Before that, I asked ${was?.about ?? 'something else'}${have ? `, and you said ${have}` : ''}.`;
      this.sayClerk(call, turn, [said, open ? (fresh(open) ?? SIMPLE[open]!.ask) : (this.clerkLine(call) ?? '')], 'fixed line');
      return true;
    }
    if (kind === 'earlier') {
      this.sayClerk(call, turn, ['That was my first question.', fresh(latest) ?? SIMPLE[latest]!.ask], 'fixed line');
      call.plainAsk = latest;
      return true;
    }
    // The question they lost has its answer already: they are told both, and only what comes next is asked.
    const have = latest === 'location' && state.topic === 'location' ? null : answerTo(state, latest);
    if (have) {
      if (call.staying === latest) call.staying = null;
      if (kind !== 'question') return false;
      note(latest);
      const key = KEY_OF_TOPIC[latest as Topic];
      if (key && call.told) call.told = { ...call.told, [key]: savedNow(state)[key] };
      this.sayClerk(call, turn, [`I asked ${SIMPLE[latest]!.about}, and you said ${have}.`, this.clerkLine(call, { kind: 'answer', answered: 'detail', confidence: 1, by: 'rules' }) ?? GO_AHEAD_LINE], 'fixed line');
      return true;
    }
    const tries = (call.plainTries.get(latest) ?? 0) + 1;
    call.plainTries.set(latest, tries);
    note(latest);
    // Asked what the question was, it is told again, in the same words if need be; one not followed needs other words.
    const plain = kind === 'question' ? (tries > RECALL_TRIES ? null : (fresh(latest) ?? SIMPLE[latest]!.ask)) : tries > PLAIN_TRIES ? null : fresh(latest);
    call.staying = plain ? latest : null;
    const simpler: IntakeOperation = latest === 'year' ? { kind: 'keep_simple', topic: 'vehicle', year: true } : { kind: 'keep_simple', topic: latest, ...(plain ? {} : { giveUp: true }) };
    await this.operate(call, simpler, { callerTurn: turn.turn });
    if (!this.still(call, turn)) return true;
    if (!plain) {
      this.sayClerk(call, turn, [LEAVE_IT_LINE, this.clerkLine(call) ?? GO_AHEAD_LINE], 'fixed line');
      return true;
    }
    call.plainAsk = latest;
    const what = explains(latest, words);
    const lead =
      kind === 'question' && meant && !asksWhatWeAsked(words)
        ? [askedLine(SIMPLE[latest]!.about)]
        : [opening, what ?? (tries === 1 || kind === 'question' ? askingLine(SIMPLE[latest]!.about) : '')];
    this.sayClerk(call, turn, [...lead, plain], 'fixed line');
    return true;
  }

  /** The clerk's own answer to a question about the call: what we have, what we need, what a question of ours meant. */
  private aboutDetails(call: CascadeCall, turn: Turn, words: string): boolean {
    const state = call.state!;
    const confirming = state.nextAction === 'CONFIRM_DETAILS' || state.nextAction === 'AWAIT_CONFIRMATION';
    let line: string | null = null;
    let asksItself = false;
    // Told all of it just now: only the check follows, never the read-back over again.
    let then = this.clerkLine(call) ?? '';
    const own = asksForOwn(words);
    if (own) {
      const found = ownDetail(state, own, call.callerId);
      line = found.line;
      asksItself = !found.has;
      if (own === 'customerPhone' && confirming && found.has) {
        then = 'Is that right?';
        call.numberPut = true;
      }
    } else if (asksForDetails(words)) {
      call.told = savedNow(state);
      line = allWeHave(state, call.callerId);
      if (confirming) then = READ_BACK_QUESTION;
    } else if (!confirming && asksWhatWeNeed(words)) line = stillNeeded(state);
    if (!line) return false;
    // Their question is answered; ours, put again after it, is not one more ask.
    turn.confused = true;
    call.journal?.output('cascade', 'answered from the record', { turn: turn.turn, words, line });
    this.sayClerk(call, turn, asksItself ? [line] : [line, then], 'fixed line');
    return true;
  }

  /**
   * The words of the clerk's line for the plan as it stands: the plan's own line, else one for the plans that have none
   * (a correction to the read-back, the open door, a question asked as often as it has wordings). Never the wording
   * said last (item 14): another of the same question's wordings, when it has one.
   */
  private clerkLine(call: CascadeCall, verdict: Verdict | undefined = call.current?.verdict): string | null {
    return this.stayingLine(call) ?? this.unheardWording(call, this.planOrFallbackLine(call), verdict);
  }

  /** The question a caller who lost the thread is on, in words they have not heard, while the plan has gone on to another; null once it is answered or let go. */
  private stayingLine(call: CascadeCall): string | null {
    const { staying, state } = call;
    if (!staying || !state || !/^(?:ASK_|CONFIRM_CALLBACK_NUMBER$)/.test(state.nextAction) || state.topic === staying) return null;
    const line = answerTo(state, staying) ? null : plainWords(staying, (one) => call.heardWordings.has(sameWords(one)));
    if (!line) call.staying = null;
    return line;
  }

  /**
   * Never the same wording twice (item 12). A question the caller has heard, put again after they asked or complained
   * instead of answering, comes in its short form ("And the vehicle?"); any wording they have heard word for word gives
   * way to one they have not. With none left, the line as it is: the plan gives the question up after `MAX_HEARD`.
   */
  private unheardWording(call: CascadeCall, line: string | null, verdict: Verdict | undefined): string | null {
    const state = call.state;
    if (!line || !state || !/^(?:ASK_|CONFIRM_CALLBACK_NUMBER$)/.test(state.nextAction)) return line;
    const action = state.nextAction;
    const heard = (text: string) => call.heardWordings.has(sameWords(questionIn(text) ?? text));
    // They lost the thread once: plain words from here on.
    // (Not once part of it is known: "What are you driving, a car or a truck?" to "a Ford" hears nothing.)
    const plain = call.slow && state.topic && !answerTo(state, state.topic) && !['ASK_VEHICLE_DETAIL', 'ASK_VEHICLE_YEAR', 'ASK_LOCATION_DETAIL'].includes(action) ? SIMPLE[state.topic] : undefined;
    const simple = plain && !heard(plain.ask) ? (plain.alone ?? plain.ask) : undefined;
    if (simple && !heard(simple)) return simple;
    const short = SHORT_ASKS[action];
    const notAnswered = verdict !== undefined && (wantsAnswer(verdict) || noFairChance(verdict));
    if (short && notAnswered && state.topic && call.heardTopics.has(state.topic) && !heard(short)) return short;
    if (!heard(line)) return line;
    const others = [short, ...Object.entries(ASK_PHRASINGS).flatMap(([key, wordings]) => (key === action || key.startsWith(`${action}:`) ? wordings : []))].filter(
      // What is wrong is known: never "What's going on with the car?" (real call 1cb61224, to "It's stuck in the mud.").
      (one): one is string => Boolean(one) && !one!.includes('{') && !(action === 'ASK_SERVICE_TYPE' && state.collected?.vehicleCondition && /^What's going on/.test(one!)),
    );
    const fresh = others.find((one) => !heard(one));
    if (!fresh) call.journal?.output('cascade', 'out of wordings', { plan: action, line });
    return fresh ?? line;
  }

  private planOrFallbackLine(call: CascadeCall): string | null {
    const state = call.state;
    if (!state) return null;
    // A question about a topic the plan has marked done is never put again (real call abfbb3e4: the service six times).
    // The plan moves on after MAX_ASKS (`determineNextAction`); this stops the clerk's own fallback wordings too.
    const asks = state.topic ? state.needed?.find((one) => one.topic === state.topic)?.asked ?? 0 : 0;
    // What they need has one hearing that is not an ask: the greeting's own question (item 7).
    if (state.nextAction.startsWith('ASK_') && asks >= MAX_ASKS + (state.topic === 'service' ? 1 : 0)) {
      call.journal?.output('cascade', 'question marked done', { plan: state.nextAction, topic: state.topic, asks });
      return null;
    }
    let line = this.planLine(call);
    if (!line) {
      if (state.nextAction === 'AWAIT_CONFIRMATION') line = call.lastClerkLine === READ_BACK_NO_LINE ? READ_BACK_QUESTION : READ_BACK_NO_LINE;
      else if (state.nextAction === 'ASK_SERVICE_TYPE') {
        // The door left open once; after that, what they need is asked again in its own words. Never nothing: with no
        // line the caller heard 8 s of silence after a plain yes (fuzz seed 869).
        line = call.openDoorSaid ? ((ASK_PHRASINGS.ASK_SERVICE_TYPE ?? []).find((one) => one !== call.lastClerkLine) ?? null) : OPEN_DOOR_LINE;
        call.openDoorSaid = true;
      } else line = (ASK_PHRASINGS[state.nextAction] ?? []).find((one) => !one.includes('{')) ?? null;
    }
    if (line && line === call.lastClerkLine) {
      const other = Object.values(ASK_PHRASINGS)
        .find((wordings) => wordings.includes(line!))
        ?.find((one) => one !== line && !one.includes('{'));
      if (other) line = other;
    }
    return line;
  }

  /**
   * Lines the clerk says, in order. Each from the recordings when all of them are recorded and the caller is quiet:
   * a recording is sent whole at once, so a live line after one would be heard first. Otherwise as one line, voiced.
   */
  private sayClerk(call: CascadeCall, turn: Turn, parts: readonly string[], path: StageTimes['path']): void {
    const lines = parts.filter(Boolean);
    if (lines.length === 0) return;
    call.lastClerkLine = lines.at(-1)!;
    const talking = isCallerSpeaking(call.floor) || isSounding(call.floor) || call.ear.trailingSilenceMs < FILLER_QUIET_MS;
    if (lines.length > 1 && !talking && lines.every((line) => this.lines?.has(line))) {
      lines.forEach((line, i) => {
        this.sayText(call, turn, line, path);
        if (i > 0 && call.reply) call.reply.part = true;
      });
      return;
    }
    this.sayText(call, turn, lines.join(' '), path);
  }

  /** The read-back said no to `READ_BACK_LIMIT` times: the record stands as they said it, and the team confirms it on the call back. */
  private async endUnconfirmed(call: CascadeCall, turn: Turn): Promise<void> {
    call.journal?.output('cascade', 'read-back given up', { turn: turn.turn, readBacks: call.readBacksSaid });
    await this.operate(call, { kind: 'end', reason: `The caller did not confirm the details after ${call.readBacksSaid} read-backs: confirm them on the call back.` }, { callerTurn: turn.turn });
    if (!call.closed) await this.goodbye(call, UNCONFIRMED_GOODBYE_LINE, turn);
  }

  /** An acknowledgement, then the line: the acknowledgement only if none was heard on this turn (item 15). */
  private ackThen(call: CascadeCall, turn: Turn, line: string | null, path: StageTimes['path']): void {
    if (!line) return this.clerkSays(call, turn, path);
    const back = this.takeSayBack(call, turn);
    this.sayClerk(call, turn, back ? [back, line] : turn.acked || turn.ackOwed ? [line] : [this.nextAck(call), line], path);
  }

  /** The next acknowledgement in turn, never the one heard last (item 15). */
  private nextAck(call: CascadeCall): string {
    let text = ACK_LINES[call.ackCursor % ACK_LINES.length]!;
    if (text === call.lastAck) text = ACK_LINES[++call.ackCursor % ACK_LINES.length]!;
    call.ackCursor += 1;
    call.lastAck = text;
    return text;
  }

  /**
   * The call's record was made before these words (item 4): the help they need, named now, is kept with the record,
   * never lost. Real call df64611e: "I need help with the towing, obviously." came after the callback had gone in.
   */
  private async lateDetail(call: CascadeCall, words: string, read: OperationResult | null): Promise<void> {
    const service = serviceNamed(words);
    const had = (read?.output.state as { collected?: Record<string, unknown> } | undefined)?.collected?.serviceType ?? call.state?.collected?.serviceType;
    if (!service || had || !call.businessId || !call.callId || !call.services.callSession.recordLateDetail) return;
    call.journal?.output('cascade', 'late detail', { words, serviceType: service });
    await call.services.callSession.recordLateDetail(call.businessId, call.callId, words, { serviceType: service }).catch(() => false);
  }

  /** The number put right at the read-back, read from the words before anything is saved from them. */
  private readNumberFix(call: CascadeCall, turn: Turn, words: string): void {
    const put = call.numberPut;
    call.numberPut = false;
    const { state } = call;
    const saved = state?.collected?.customerPhone;
    if (this.settings.lead === 'model' || !saved || call.readBacksSaid === 0 || !['CONFIRM_DETAILS', 'AWAIT_CONFIRMATION'].includes(state!.nextAction)) return;
    const fix = numberFix(words, String(saved)) ?? (put && rejectsSayBack(words) ? ({ kind: 'wrong' } as const) : null);
    if (!fix) return;
    turn.numberFix = fix;
    // The number just put to them, said again in full: a yes to it.
    turn.numberAgreed = put && fix.kind === 'same' && fix.whole && yesOrNo(words) !== 'no' && !/^\W*no\b/i.test(words);
    call.journal?.output('cascade', 'number at the read-back', { turn: turn.turn, words, saved: String(saved), ...fix });
  }

  /**
   * A number put right at the read-back is said back alone, at once. Real call 1cb61224: the corrected number was never
   * said back by itself, "What should I change?" came after the caller had said what, and the call closed unconfirmed.
   */
  private async numberFixed(call: CascadeCall, turn: Turn, words: string, fix: NumberFix): Promise<void> {
    // Anything else in the line is read and saved beside the reply; a change to another detail is read back in its turn.
    void this.extract(call, turn, words, turn.asking ?? call.state!.nextAction).catch(() => undefined);
    let changed = false;
    if (fix.kind === 'number') {
      const whole = digitsSaid(words).includes(fix.number.replace('+', ''));
      const saved = await this.operate(call, { kind: 'update', slots: { customerPhone: fix.number } } as IntakeOperation, { callerTurn: turn.turn, callerSaid: whole ? words : fix.number, refusalSaid: true });
      turn.times.clerkAt = Date.now();
      if (!this.still(call, turn)) return;
      if (saved?.ended) return this.endingAfter(call, turn, saved);
      changed = Boolean((saved?.output.saved as Record<string, unknown> | undefined)?.customerPhone);
    }
    // Only the number was put right in the line: the next yes is to the details as they stand, with no second read-back.
    if (!OTHER_DETAIL.test(words)) await this.operate(call, { kind: 'number_settled' }, { callerTurn: turn.turn });
    if (!this.still(call, turn)) return;
    if (turn.numberAgreed) {
      const done = await this.operate(call, { kind: 'complete', callerConfirmed: true, agreed: true }, { callerTurn: turn.turn, callerSaid: words });
      turn.times.clerkAt = Date.now();
      if (!this.still(call, turn)) return;
      if (done?.ended) return this.endingAfter(call, turn, done);
    }
    if ((fix.kind === 'number' && !changed) || fix.kind === 'again' || fix.kind === 'wrong') {
      if (call.numberTries >= NUMBER_TRIES) return this.endUnconfirmed(call, turn);
      const line = fix.kind === 'wrong' ? NUMBER_FROM_START_LINE : PHONE_AGAIN_LINES[call.numberTries % PHONE_AGAIN_LINES.length]!;
      call.numberTries += 1;
      return this.sayText(call, turn, line, 'fixed line');
    }
    call.numberPut = true;
    if (call.told && call.state) call.told = savedNow(call.state);
    return this.sayText(call, turn, numberNow(String(call.state!.collected!.customerPhone), changed), 'fixed line');
  }

  /** The caller said a callback number: saved, and the plan goes on; or it did not come through, and is asked for again. */
  private async numberSaid(call: CascadeCall, turn: Turn, words: string): Promise<void> {
    // The rest of a number part of which came through: the two together, put to them before it is saved.
    const joined = call.phonePart && !numberIn(words) ? dialable(call.phonePart + digitsSaid(words)) : null;
    if (joined) {
      call.phoneCheck = joined;
      call.phonePart = '';
      turn.times.clerkAt = Date.now();
      call.journal?.output('cascade', 'number put together', { turn: turn.turn, number: joined });
      return this.sayText(call, turn, checkNumber(joined), 'fixed line');
    }
    const number = numberIn(words) ?? phoneSaid(words);
    // The number they are calling from, said out ("Yes. (817) 409-8408." to "Is this the best number?"): that is a
    // yes to it. Saved as a new number it was "nothing new", the yes was never taken, and the same question came
    // again (rehearsals d1, e1, h1).
    const callerId = String(call.state?.collected?.customerPhone ?? '').replace(/\D/g, '').slice(-10);
    // Part of the number they ring from, the rest lost ("8 Weaven Scene 4098408" for "(817) 409-8408", rehearsal o2):
    // the same yes to it. Already confirmed, nothing is saved over it, and the plan goes on.
    const ownNumber = number !== null && callerId.length === 10 && (number.replace(/\D/g, '').slice(-10) === callerId || (!wholeNumber(number) && endOfCallerId(number, callerId)));
    if (ownNumber && call.state?.phoneConfirmed && yesOrNo(words) !== 'no') {
      call.journal?.output('cascade', 'number is the caller ID', { turn: turn.turn, words, already: true });
      return this.sayPlan(call, turn, 'fixed line');
    }
    if (ownNumber && call.state && !call.state.phoneConfirmed && yesOrNo(words) !== 'no') {
      const confirmed = await this.operate(call, { kind: 'update', slots: {}, callerIdConfirmed: true }, { callerTurn: turn.turn, callerSaid: words });
      turn.times.clerkAt = Date.now();
      if (!this.still(call, turn)) return;
      if (confirmed?.ended) return this.endingAfter(call, turn, confirmed);
      call.journal?.output('cascade', 'number is the caller ID', { turn: turn.turn, words });
      return this.sayPlan(call, turn, 'fixed line');
    }
    const saved = number ? await this.operate(call, { kind: 'update', slots: { customerPhone: number } } as IntakeOperation, { callerTurn: turn.turn, callerSaid: words, refusalSaid: true }) : null;
    turn.times.clerkAt = Date.now();
    if (!this.still(call, turn)) return;
    if (saved?.ended) return this.endingAfter(call, turn, saved);
    const refused = !saved || ((saved.output.rejected as Array<{ field: string }> | undefined) ?? []).some((one) => one.field === 'customerPhone');
    if (refused) {
      call.journal?.output('cascade', 'number not through', { turn: turn.turn, words, digits: digitCount(words) });
      call.phoneOpen = true;
      // What came through is said back, once, so they can go on from it or put it right.
      const part = lastTry(words).replace('+', '');
      if (!call.phonePart && call.phoneAgainSaid === 0 && part.length >= 4 && part.length <= 9) {
        call.phonePart = part;
        call.phoneAgainSaid += 1;
        return this.sayText(call, turn, partOfNumber(part), 'fixed line');
      }
      call.phonePart = '';
      // Asked again in other words twice at most: then the plan's own question, whose asks are counted and run out.
      if (call.phoneAgainSaid >= PHONE_AGAIN_LIMIT) return this.sayPlan(call, turn, 'fixed line');
      const line = PHONE_AGAIN_LINES[call.phoneAgainSaid % PHONE_AGAIN_LINES.length]!;
      call.phoneAgainSaid += 1;
      return this.sayText(call, turn, line, 'fixed line');
    }
    call.phonePart = '';
    call.phoneOpen = false;
    return this.ackThen(call, turn, this.clerkLine(call), 'fixed line');
  }

  /** The plan's own line, said word for word: the read-back, the safety advice, or the question with its sample line. */
  private sayPlan(call: CascadeCall, turn: Turn, path: StageTimes['path']): void {
    const line = this.planLine(call);
    if (line) this.sayClerk(call, turn, [line], path);
  }

  /** The words the clerk's plan is said with, when it has them word for word. */
  private planLine(call: CascadeCall): string | null {
    const state = call.state;
    if (!state) return null;
    // A read-back the caller spoke over is finished from where they stopped hearing it, never begun again from the top.
    if (state.nextAction === 'AWAIT_CONFIRMATION' && state.readBack && state.readBackHeard !== undefined) return renderReadBackRest(state.readBack, state.readBackHeard);
    const change = state.nextAction === 'CONFIRM_DETAILS' || state.nextAction === 'AWAIT_CONFIRMATION' ? this.readBackChange(call) : null;
    if (change) return change;
    if ((state.nextAction === 'CONFIRM_DETAILS' || state.nextAction === 'AWAIT_CONFIRMATION') && state.readBack) return renderReadBack(state.readBack);
    if (state.nextAction === 'CLOSE') return goodbyeLine(state);
    return sampleOf(state.ask);
  }

  /** The call has ended at the clerk (the turn limit, a callback, a request completed): the goodbye that fits. */
  private endingAfter(call: CascadeCall, turn: Turn, result: OperationResult, tool?: string): Promise<void> | void {
    const outcome = (result as { outcome?: string | null }).outcome;
    if (outcome === 'lead_created') return this.goodbye(call, goodbyeLine(call.state ?? undefined), turn);
    // A callback, or the caller wanting to finish: the team calls them back.
    if (outcome === 'callback_created' || tool === TOOL.CALLBACK || tool === TOOL.END) return this.goodbye(call, CALLBACK_GOODBYE_LINE, turn);
    return this.goodbye(call, call.state?.nextAction === 'AWAIT_CONFIRMATION' ? UNCONFIRMED_GOODBYE_LINE : TURN_LIMIT_GOODBYE_LINE, turn);
  }

  /**
   * A turn with no words. Voice enough to have been someone speaking: the
   * not-caught line once (or, while Deepgram is stalled, the line-cut line
   * once). Otherwise a noise, and nothing is said.
   */
  private async noWords(call: CascadeCall, turn: Turn): Promise<void> {
    const voicedMs = turn.lastSpeechMs - turn.fromMs;
    const stalled = Boolean(call.liveWords?.isStalled) || !call.liveWords?.listening;
    turn.times.path = 'none';
    // The caller has the floor again: what they are saying now answers for this turn too (its words, if any come, are
    // read with the next turn's, from this one's start). Never "I didn't catch that" over a caller who is speaking: real
    // call df64611e said it twice in its first 18 s, each time with the caller already into their next line.
    if (isCallerSpeaking(call.floor) || isSounding(call.floor)) {
      call.journal?.output('cascade', 'no words, caller speaking', { turn: turn.turn, voicedMs });
      return;
    }
    if (call.unansweredFrom === turn) call.unansweredFrom = null;
    // The reply this sound cut is already being said again: nothing over it.
    if (call.saidAgain && call.reply?.id === call.saidAgain && (call.reply.busy || isPlaying(call.playback))) {
      call.journal?.output('cascade', 'noise', { turn: turn.turn, voicedMs, saidAgain: call.saidAgain });
      this.clearFiller(call);
      return;
    }
    // The sound stopped a reply and no words came of it: unless its voice went on long enough to be someone speaking,
    // the stop is taken back, and the reply is said again from the sentence it was cut in (items 8 and 9). No filler,
    // no wait for the quiet, no "Still there?".
    if (call.cut && voicedMs < CUT_CONFIRM_VOICED_MS && !stalled) {
      call.journal?.output('cascade', 'noise', { turn: turn.turn, voicedMs, cut: true });
      this.clearFiller(call);
      if (this.sayCutAgain(call, turn, 'a sound with no words')) return;
    }
    this.dropCut(call, 'voice long enough');
    if (voicedMs < UNHEARD_SPEECH_VOICED_MS) {
      call.journal?.output('cascade', 'noise', { turn: turn.turn, voicedMs });
      this.clearFiller(call);
      this.checkIdle(call);
      return;
    }
    if (stalled) {
      if (call.stalledSince !== null && Date.now() - call.stalledSince >= STALL_GIVE_UP_MS) return this.cannotHear(call);
      if (!call.lineCutSaid) {
        call.lineCutSaid = true;
        return this.sayText(call, turn, LINE_CUT_LINE, 'not caught');
      }
      this.checkIdle(call);
      return;
    }
    // Opened by words, and none of them its own: they were the turn before's, settled late, and nobody spoke. Rehearsal
    // f2, round 5: "Oliver Hart." settled 0.5 s after its turn ended, opened a turn of its own, and the caller heard "I
    // didn't catch that." before they had said a word.
    if (turn.openedBy === 'words') {
      call.journal?.output('cascade', 'opened by words not its own', { turn: turn.turn, voicedMs });
      this.clearFiller(call);
      this.checkIdle(call);
      return;
    }
    if (!call.notCaughtSaid) {
      call.notCaughtSaid = true;
      return this.sayText(call, turn, NOT_CAUGHT_LINE, 'not caught');
    }
    // A second turn running with no words: the question on the table, plainly.
    call.notCaughtSaid = false;
    this.sayPlan(call, turn, 'fixed line');
  }

  /** Deepgram is down, or stalled past waiting: the call cannot hear, so it ends with a callback. */
  private async cannotHear(call: CascadeCall): Promise<void> {
    if (call.ending) return;
    this.logger.warn(`Call ${call.callId}: the transcriber is not back after ${STALL_GIVE_UP_MS} ms; ending the call with a callback`);
    await this.operate(call, { kind: 'callback', reason: 'The line could not be heard (the transcriber failed): call them back.' });
    await this.goodbye(call, FAILURE_GOODBYE_LINE);
  }

  /**
   * The background read of a turn answered with a known line: one small model
   * call off the speech path, whose save goes to the clerk with the turn's
   * words, as any other. The next turn waits for it, at most 1.5 s.
   */
  private extract(call: CascadeCall, turn: Turn, words: string, action: string): Promise<ReadResult[]> {
    const asking = turn.asking ?? action;
    const results: ReadResult[] = [];
    let danger: () => void = () => undefined;
    turn.dangerSeen = new Promise((resolve) => (danger = resolve));
    const run = async () => {
      let text = '';
      try {
        for await (const event of this.readOf(call, turn, 'extract', action, words)) {
          this.counted(call, event);
          if (event.type === 'text') text += event.text;
          if (event.type === 'tool') results.push({ name: event.name, result: await this.toolCall(call, turn, event, words) });
          if (event.type === 'tool' && event.name === NOTE_DANGER_TOOL) danger();
        }
      } catch (error) {
        (turn.times.broke ??= []).push({ layer: 'reading', what: `saving failed: ${describe(error)}` });
        call.journal?.output('text', 'extract failed', { turn: turn.turn, error: describe(error) });
        throw error;
      }
      await this.rereadSaves(call, turn, results);
      // What the read came to: the saves it asked for, or its words when it asked for none ("none").
      call.journal?.output('text', 'extracted', { turn: turn.turn, tools: results.map((one) => one.name), ...(text ? { text: text.slice(0, 120) } : {}) });
    };
    // One retry, as for a reply: a line has been said on the strength of this save (fuzz seed 609: a vehicle lost).
    const saving = run()
      .catch((error: unknown) => {
        this.logger.warn(`Call ${call.callId}: the background read of turn ${turn.turn} failed, trying once more: ${describe(error)}`);
        if (call.closed) return;
        call.journal?.output('text', 'request', { turn: turn.turn, kind: 'extract again' });
        return run();
      })
      .catch(async (error: unknown) => {
        this.logger.warn(`Call ${call.callId}: the background read of turn ${turn.turn} failed: ${describe(error)}`);
        // The backstop (item 6): with no read of the line, the word list decides, and never on a complaint.
        const found = wordHazard(words);
        if (found && !call.closed && !notForSaving(turn.verdict, words)) {
          const hazard = Object.entries(HAZARD_LABEL).find(([, label]) => label === found)?.[0] ?? 'other_danger';
          await this.dangerRead(call, turn, words, JSON.stringify({ hazard }), 'the word list (the read failed)');
        }
      });
    // What the reply means as an answer to the question asked, beside the save; not asked when the clerk's rules read it.
    const understanding = turn.understood ?? (turn.understanding ? Promise.resolve() : this.understand(call, turn, words, asking, (turn.meant ??= [])));
    const done = Promise.all([saving, understanding]).then(() => {
      turn.readBack = true;
      results.push(...(turn.meant ?? []));
      return results;
    });
    // The next turn waits for it (at most `extractWaitMs`), so its plan is made with these saves in.
    const tracked: Promise<void> = done.then(() => undefined);
    call.extraction = tracked;
    void tracked.finally(() => {
      if (call.extraction === tracked) call.extraction = null;
    });
    turn.reading = done;
    return done;
  }

  /**
   * The understanding of the caller's line (`understanding.ts`), a request of its own beside the save: the question asked,
   * word for word, and their words; what the reply means as an answer to it, and whether they also asked, complained or
   * made small talk. Settled with the clerk's word rules (`settleUnderstanding`), then done (`applyMeaning`). A failure
   * leaves the turn as it was before the understanding step: the save and the words' class decide.
   */
  private async understand(call: CascadeCall, turn: Turn, words: string, asking: string, results: ReadResult[]): Promise<void> {
    const question = call.lastQuestion || null;
    try {
      for await (const event of this.readOf(call, turn, 'understand', asking, words)) {
        this.counted(call, event);
        if (event.type !== 'tool' || event.name !== UNDERSTAND_TOOL) continue;
        const raw = parseUnderstanding(event.arguments);
        const understood = raw ? settleUnderstanding(raw, question, words) : null;
        call.journal?.input('text', 'understood', { turn: turn.turn, ...(understood ?? { unreadable: event.arguments }) });
        // The understanding decides the turn's verdict: the first guess is overruled (Part 2).
        if (understood) {
          const guess = turn.verdict;
          turn.verdict = fromUnderstanding(turn.understanding?.by === 'rules' ? turn.understanding : understood, words);
          call.journal?.output('cascade', 'verdict', { turn: turn.turn, ...turn.verdict, ...(guess && guess.kind !== turn.verdict.kind ? { overruled: guess.kind } : {}) });
        }
        // The clerk's rules may have read it meanwhile, for certain: theirs stands.
        if (understood && !turn.understanding) {
          turn.understanding = understood;
          if (turn.spoken) await Promise.race([turn.spoken, new Promise((resolve) => setTimeout(resolve, 3_000))]);
          if (call.closed) return;
          const done = await this.applyMeaning(call, turn, words, understood, asking);
          if (done) results.push({ name: UNDERSTAND_TOOL, result: done });
        }
      }
    } catch (error) {
      (turn.times.broke ??= []).push({ layer: 'reading', what: `understanding failed: ${describe(error)}` });
      call.journal?.output('text', 'understand failed', { turn: turn.turn, error: describe(error) });
    }
  }

  /**
   * What a reply means as the answer to the question asked, done (`meaningOf`): a yes to "Is it a tow you need, or
   * something else?" saves a tow, a yes to the number confirms it, a yes to the read-back makes the record, "don't know"
   * closes the question. Real call abfbb3e4: "Yeah." and "I need that too." were no detail, three times. Null when the
   * answer is a detail the read saves in the caller's own words, or nothing.
   */
  private async applyMeaning(call: CascadeCall, turn: Turn, words: string, understood: Understanding, asking: string): Promise<OperationResult | null> {
    const question = call.lastQuestion || null;
    // A line that has lost the thread answers nothing, whatever yes or no it begins with.
    if (this.settings.lead !== 'model' && (confusion(words, call.lookingBack !== null) || (understood.thread && understood.answer !== 'detail' && understood.answer !== 'option'))) return null;
    const meaning = meaningOf(asking, question, understood, words);
    if (!meaning) return null;
    turn.meaning = meaning;
    if (meaning.kind === 'dont_know') call.staying = null;
    call.journal?.output('cascade', 'meaning', { turn: turn.turn, by: understood.by, ...meaning });
    // A half answer saves nothing: it is read again, whole, with what follows (item 2).
    if (turn.fragment) return null;
    // Model-led, and the question heard was not the clerk's item: only a save that names its detail is made. A yes, a
    // "don't know" or a "that's all" would be taken as the answer to the clerk's item, which the caller never heard.
    if (turn.offPlan && meaning.kind !== 'save') return null;
    const options = { callerTurn: turn.turn, callerSaid: words };
    switch (meaning.kind) {
      case 'save':
        return this.operate(call, { kind: 'update', slots: meaning.slots, meant: { keys: meaning.keys, question: question ?? asking } } as IntakeOperation, options);
      case 'spare':
        return this.operate(call, { kind: 'spare', has: meaning.has }, options);
      case 'number':
        return this.operate(call, { kind: 'update', slots: {}, callerIdConfirmed: meaning.confirmed }, options);
      case 'read_back':
        // Made only on a plain yes: a yes with a question in it is answered first, and the read-back asked again.
        if (!meaning.confirmed || understood.also !== 'none' || call.state?.nextAction !== 'AWAIT_CONFIRMATION' || this.readBackChange(call)) return null;
        return this.operate(call, { kind: 'complete', callerConfirmed: true }, options);
      case 'dont_know':
        return this.operate(call, { kind: 'understood', answer: 'dont_know' }, { callerTurn: turn.turn });
      case 'no_more':
        return this.operate(call, { kind: 'understood', answer: 'no_more' }, { callerTurn: turn.turn });
      default:
        return null;
    }
  }

  /**
   * The save's details that were probably misheard (`doubtsAbout`), against the turn's words and how sure Deepgram was
   * of each: the first time for a detail, taken out of the save (`turn.misheard`, and the clerk asks again); the second,
   * left in and returned, to be marked as not clearly heard.
   */
  private heldAsMisheard(call: CascadeCall, turn: Turn, args: string): { args: string; unclear: Doubt[] } {
    let slots: Record<string, unknown>;
    try {
      slots = JSON.parse(args) as Record<string, unknown>;
    } catch {
      return { args, unclear: [] };
    }
    const heard = call.liveWords?.wordsWithConfidence(turn.fromMs - 200, turn.lastSpeechMs + 300) ?? [];
    const doubts = doubtsAbout(slots, heard, (call.state?.collected ?? {}) as Record<string, unknown>);
    if (doubts.length === 0) return { args, unclear: [] };
    const unclear: Doubt[] = [];
    for (const doubt of doubts) {
      // Model-led: kept at once as not clearly heard. Held out of the save, the lead model was never told, and the
      // detail was lost (rehearsals m and p, 10 December: a location said whole, then given up as never answered).
      // More of a place already saved: kept, and said back, which is the check (real call 84f64230: "Tim Horton's" was
      // held back, and never asked about again because "Iqbal Town" was there).
      const more = doubt.field === 'location' && Boolean(call.state?.collected?.location);
      // Not what is no place at all: the place they gave stands.
      if (more && /is not a place$/.test(doubt.why)) {
        for (const key of doubt.keys) delete slots[key];
        call.journal?.output('cascade', 'kept the place', { turn: turn.turn, had: call.state?.collected?.location, ...doubt });
        continue;
      }
      if (more || call.misheardAsked.has(doubt.field) || this.settings.lead === 'model') {
        unclear.push(doubt);
        call.journal?.output('cascade', 'saved as not clearly heard', { turn: turn.turn, ...doubt });
        continue;
      }
      call.misheardAsked.add(doubt.field);
      turn.misheard ??= doubt;
      for (const key of doubt.keys) delete slots[key];
      call.journal?.output('cascade', 'probably misheard', { turn: turn.turn, ...doubt });
    }
    return { args: JSON.stringify(slots), unclear };
  }

  /** A line of the clerk's own for what a reply meant, in place of the plan's question: "What do you need help with?" after "something else", "What should I change?" after a no to the read-back. */
  private understoodLine(call: CascadeCall, turn: Turn): string | null {
    const meaning = turn.meaning;
    // "Something else" opens the question, it does not leave it unanswered: what they need is asked, once, even when
    // the plan has used its two asks and moved on; while the plan still asks it, in turn with its other wordings.
    const serviceOpen = !call.state?.collected?.serviceType && (call.state?.nextAction === 'ASK_SERVICE_TYPE' || call.serviceWhatSaid === 0);
    if (meaning?.kind === 'something_else' && serviceOpen) {
      const line = SERVICE_WHAT_LINES[call.serviceWhatSaid % SERVICE_WHAT_LINES.length]!;
      call.serviceWhatSaid += 1;
      return line;
    }
    if (meaning?.kind === 'read_back' && !meaning.confirmed && call.state?.nextAction === 'AWAIT_CONFIRMATION') return READ_BACK_NO_LINE;
    // A detail probably misheard, still missing: asked once more, in other words (B5).
    const misheard = turn.misheard;
    const collected = call.state?.collected ?? {};
    const missing = misheard && (misheard.field === 'vehicle' ? !collected.vehicleMake && !collected.vehicleModel : !collected[misheard.field]);
    if (misheard && missing && !['CONFIRM_DETAILS', 'AWAIT_CONFIRMATION', 'CLOSE', 'HANDLE_SAFETY'].includes(call.state?.nextAction ?? '')) return MISHEARD_LINES[misheard.field];
    return null;
  }

  /**
   * An answer the understanding calls the detail asked for, and the read saved nothing from: said back once to be
   * checked, or, when it is no few plain words, asked for in other words. Never the bare question again, as if they
   * had not answered.
   */
  private oddLine(call: CascadeCall, turn: Turn, words: string): string | null {
    const field = ({ ASK_CUSTOMER_NAME: 'customerName', ASK_LOCATION: 'location', ASK_VEHICLE: 'vehicle' } as Record<string, HeardField | undefined>)[turn.asking ?? ''];
    if (!field || turn.fragment || turn.misheard || turn.understanding?.answer !== 'detail' || call.misheardAsked.has(field)) return null;
    const collected = call.state?.collected ?? {};
    if (field === 'vehicle' ? collected.vehicleMake || collected.vehicleModel : collected[field]) return null;
    if (['CONFIRM_DETAILS', 'AWAIT_CONFIRMATION', 'CLOSE', 'HANDLE_SAFETY'].includes(call.state?.nextAction ?? '')) return null;
    call.misheardAsked.add(field);
    const heard = oddAnswer(words);
    const question = heard ? didYouSay(field, heard) : MISHEARD_LINES[field];
    if (heard) call.heardCheck = { field, heard, question };
    call.journal?.output('cascade', 'odd answer', { turn: turn.turn, field, heard, words });
    return question;
  }

  private counted(call: CascadeCall, event: TextModelEvent): void {
    if (event.type !== 'usage') return;
    call.usage.inputTokens += event.inputTokens;
    call.usage.cachedInputTokens += event.cachedInputTokens;
    call.usage.outputTokens += event.outputTokens;
  }

  /** A tool call of the model's, done by the clerk with the turn's words. */
  private async toolCall(call: CascadeCall, turn: Turn, event: Extract<TextModelEvent, { type: 'tool' }>, words: string, released = false): Promise<OperationResult | null> {
    call.journal?.input('text', 'tool', { name: event.name, arguments: event.arguments, ...(released ? { released } : {}) });
    // A half answer saves nothing now: its words are read again with the caller's next (item 2).
    if (turn.fragment && !released && event.name === TOOL.UPDATE) {
      (turn.held ??= []).push({ event, words });
      call.journal?.output('cascade', 'save held', { turn: turn.turn, arguments: event.arguments });
      return null;
    }
    // Ending the call or a callback only when the caller's own words ask for it (rehearsal f2: "end_call" on a first
    // sentence full of details, and the caller heard goodbye).
    if ((event.name === TOOL.END && !asksToEnd(words) && !asksForCallback(words)) || (event.name === TOOL.CALLBACK && !asksForCallback(words) && !asksToEnd(words))) {
      call.journal?.output('cascade', 'tool set aside', { turn: turn.turn, name: event.name, why: 'the caller did not ask for it', words });
      return null;
    }
    // Nothing is saved from a complaint, a check of the line or a question about the call (item 5), nor danger read from it.
    // Model-led: the read is not in front of the reply, and can be back before the understanding of the line is. A
    // first guess by the word rules that the line is only a question or a complaint is not acted on until the
    // understanding has said whether it also answers ("Why are you asking where I am? 173rd Street and Michael Avenue."
    // lost its location to this, rehearsal p, 10 December).
    if (this.settings.lead === 'model' && (event.name === TOOL.UPDATE || event.name === NOTE_DANGER_TOOL) && notForSaving(turn.verdict, words) && turn.verdict?.by === 'rules' && turn.understood) {
      await Promise.race([turn.understood.catch(() => undefined), new Promise((resolve) => setTimeout(resolve, UNDERSTOOD_WAIT_MS))]);
    }
    if ((event.name === TOOL.UPDATE || event.name === NOTE_DANGER_TOOL) && notForSaving(turn.verdict, words)) {
      call.journal?.output('cascade', 'save refused', { turn: turn.turn, name: event.name, why: `the line is a ${turn.verdict?.kind}`, arguments: event.arguments });
      return null;
    }
    // Danger the line describes (item 6): folded in as a judgment of the line, as Jev's was.
    if (event.name === NOTE_DANGER_TOOL) return this.dangerRead(call, turn, words, event.arguments);
    let args = event.name === TOOL.UPDATE ? withoutPlaceholders(event.arguments) : event.arguments;
    // Whether the location saved is one a driver could find (item 6): not a detail of the record.
    let locationPrecise: boolean | undefined;
    if (event.name === TOOL.UPDATE) {
      try {
        const parsed = JSON.parse(args) as Record<string, unknown>;
        if (typeof parsed.locationPrecise === 'boolean') locationPrecise = parsed.locationPrecise;
        delete parsed.locationPrecise;
        // The number was read from the words by the clerk: the read of the same line is not saved over it.
        if (turn.numberFix) {
          delete parsed.customerPhone;
          delete parsed.callerIdConfirmed;
          if (Object.keys(parsed).length === 0) return null;
        }
        // The answer to "where exactly?" is more of a vague place already given, never said in its stead.
        const had = call.state?.collected?.location;
        if (this.settings.lead !== 'model' && turn.asking === 'ASK_LOCATION_DETAIL' && turn.verdict?.kind !== 'correction' && typeof had === 'string' && had && typeof parsed.location === 'string' && !/\d/.test(parsed.location) && vaguePlace(had)) {
          const place = withLandmark(had, parsed.location);
          if (place !== had) locationPrecise = undefined;
          parsed.location = place;
        } else if (this.settings.lead !== 'model' && turn.verdict?.kind !== 'correction' && !/^\W*(?:no|nope|actually|wait|sorry|i meant|i mean)\b/i.test(words) && typeof had === 'string' && had && typeof parsed.location === 'string') {
          // The same place described again is added to, never replaced: "heading north" was lost so (real call 326e39ac).
          const place = placeTogether(had, parsed.location, turn.asking === 'ASK_LOCATION_DETAIL');
          if (place && place !== parsed.location) {
            call.journal?.output('cascade', 'place put together', { turn: turn.turn, had, said: parsed.location, place });
            parsed.location = place;
          }
        }
        args = JSON.stringify(parsed);
      } catch {
        // Unreadable arguments are refused below, as before.
      }
    }
    // Probably misheard (B5): held back and asked once more in other words; still doubtful the second time, saved as
    // not clearly heard.
    const unclear: Doubt[] = [];
    if (event.name === TOOL.UPDATE) {
      const held = this.heldAsMisheard(call, turn, args);
      args = held.args;
      unclear.push(...held.unclear);
    }
    const op = toIntakeOperation(event.name, args);
    if (!op) return null;
    const result = await this.operate(call, op, { callerTurn: turn.turn, callerSaid: words });
    if (unclear.length > 0 && result && !result.ended) {
      const fields = unclear.flatMap((doubt) => doubt.keys) as Extract<IntakeOperation, { kind: 'heard_unclearly' }>['fields'];
      await this.operate(call, { kind: 'heard_unclearly', fields, why: unclear.map((doubt) => doubt.why).join('; ') }, { callerTurn: turn.turn });
    }
    // A location the read calls too vague to find is asked about once more, as a location Jev judged partial was.
    const location = call.state?.collected?.location;
    if (locationPrecise === false && typeof location === 'string' && location && !pointOnRoad(location) && result && !result.ended && (result.output.saved as Record<string, unknown> | undefined)?.location !== undefined) {
      call.journal?.output('cascade', 'location not precise', { turn: turn.turn, location });
      const judgments = { location: { text: location, status: 'partial', confidence: 0.9, probabilities: {} } };
      return (await this.operate(call, { kind: 'judgment', text: location, judgments, asked: [{ about: 'location', text: location, ms: 0, found: ['not precise, by the read of the line'] }] } as IntakeOperation, { callerTurn: turn.turn })) ?? result;
    }
    return result;
  }

  /** Danger described in the caller's line, as the extraction read it: the clerk's plan is then the safety check (item 6). */
  private dangerRead(call: CascadeCall, turn: Turn, words: string, argumentsJson: string, by = 'the read of the line'): Promise<OperationResult | null> {
    let hazard = 'other_danger';
    try {
      const parsed = JSON.parse(argumentsJson) as { hazard?: string };
      if (typeof parsed.hazard === 'string' && ['accident', 'injury', 'fire_or_fuel', 'live_traffic', 'other_danger'].includes(parsed.hazard)) hazard = parsed.hazard;
    } catch {
      // The kind is not known: some danger, all the same.
    }
    call.journal?.output('cascade', 'danger described', { turn: turn.turn, hazard, by, words });
    const judgments = { risk: { text: words, danger: 0.95, hazard, hazardProbability: 0.95, urgent: null } };
    return this.operate(call, { kind: 'judgment', text: words, judgments, asked: [{ about: 'speech', text: words, ms: 0, found: [`danger: ${hazard}, by ${by}`] }] } as IntakeOperation, { callerTurn: turn.turn });
  }

  /**
   * The model answers a question, a complaint or small talk (LONG RUN item 13): ONE short sentence that answers
   * them, checked before the voice says it, and never a question or a topic of its own. The reliable model reads the
   * details from the same words beside it (`extract`); once that read is in (at most `CLERK_READ_WAIT_MS`), the
   * clerk's own line follows the sentence, chosen on what is saved by then. A sentence that fails its check is
   * written once more, then "Okay." stands in for it. The model chooses nothing: what is asked is the clerk's.
   */
  private async modelReply(call: CascadeCall, turn: Turn, words: string, judged: Promise<boolean>, retryBecause?: string): Promise<void> {
    const state = call.state!;
    // The details read beside the reply, once a turn: a retry of the reply reads nothing again.
    const reading = turn.reading ?? this.extract(call, turn, words, state.nextAction);

    // The reply begun at our turn end, if its words are the settled ones (brief B); else one begun now.
    const early = call.early?.turn === turn && !retryBecause ? call.early : null;
    if (early) call.early = null;
    const kept = early !== null && sameWords(early.words) === sameWords(words) && !(early.done && early.error);
    if (early && !kept) {
      early.abort.abort();
      call.journal?.output('cascade', 'early', { turn: turn.turn, kept: false, why: 'the settled words differ', early: early.words, settled: words });
    }
    if (early) turn.times.early = kept ? 'kept' : 'restarted';
    const note = turnNote(state, {
      words,
      ...(call.unheard ? { unheard: call.unheard } : {}),
      ...(retryBecause ? { retryBecause } : {}),
      replyOnly: true,
      answerOnly: true,
      ...(turn.verdict ? { turnKind: noteKind(turn.verdict) } : {}),
    });
    call.refused = [];
    call.unheard = '';
    const reply = this.newReply(call, 'model', turn.turn);
    reply.times = turn.times;
    turn.times.path = 'model';
    let source: AsyncIterable<TextModelEvent>;
    if (kept) {
      call.journal?.output('cascade', 'early', { turn: turn.turn, kept: true, reply: reply.id });
      reply.abort.signal.addEventListener('abort', () => early!.abort.abort());
      turn.times.modelAskedAt ??= early!.begunAt;
      if (early!.firstTextAt !== undefined) turn.times.modelFirstTextAt ??= early!.firstTextAt;
      source = early!.replay();
    } else {
      turn.times.modelAskedAt ??= Date.now();
      call.usage.modelRequests += 1;
      call.journal?.output('text', 'request', { turn: turn.turn, kind: retryBecause ? 'again' : 'reply', reply: reply.id });
      // Model-led: the one sentence that answers a question about the read-back is the lead model's too.
      const writer = this.settings.lead === 'model' ? this.leadModel : this.model;
      source = writer.stream({ system: call.replySystem, messages: call.history.messagesFor(note), tools: [], maxTokens: this.settings.maxReplyTokens, signal: reply.abort.signal });
    }

    // The turn's deadline for the model (item 17): the same for the first request and every retry.
    let late = false;
    const deadlineAt = (turn.times.wordsAt ?? Date.now()) + MODEL_DEADLINE_MS;
    const deadline = this.timer(call, 'model deadline', Math.max(0, deadlineAt - Date.now()), () => {
      if (reply.text || !reply.busy || reply.abort.signal.aborted || reply.silenced) return;
      late = true;
      call.journal?.output('cascade', 'model too slow', { turn: turn.turn, reply: reply.id, afterWordsMs: Date.now() - (turn.times.wordsAt ?? Date.now()) });
      reply.abort.abort();
    });
    let safety = false;
    void judged.then((needsSafety) => {
      // The judge found danger before a word was approved: the safety line is said in place of this reply.
      if (needsSafety && !reply.text && reply.busy && !reply.abort.signal.aborted) {
        safety = true;
        reply.abort.abort();
      }
    });
    const cutter = new SentenceCutter();
    let failedFirst: string | null = null;
    let done = false;
    // The caller went on before any of it was said: kept back, as any line for half an answer is (`sayText`). Real call
    // 3008c30e: the reply to "I said it's all good." and the one to it with "Good. Yeah." were both heard.
    const waiting: string[] = [];
    const say = (sentence: string) => {
      if (turn.wentOn && !reply.text) waiting.push(sentence);
      else this.speak(call, reply, [...waiting.splice(0), sentence].join(' '));
    };

    // The one sentence: checked alone. Any question in it is refused, whatever it asks (item 13).
    const take = (written: string): boolean => {
      // The answer is kept and a question on the end of it left off: the clerk asks the next thing itself.
      const answer = withoutQuestion(written);
      const sentence = answer ?? written;
      if (answer) call.journal?.output('cascade', 'question left off', { reply: reply.id, wrote: written, said: answer });
      const guard = checkReply(sentence, { allowPricing: true });
      const violations = guard.ok ? [] : guard.violations.filter((violation) => violation.code !== 'too_long');
      const price = priceFault(sentence, call.facts);
      const asks = sentence.includes('?') || questionsIn(sentence).length > 0;
      // A sentence of more than a few words that the caller heard, word for word, in the last reply: never said again
      // unasked (replayed call 073065aa). Not after "What?", which asks for it.
      const repeated = sentence.split(/\s+/).length > 4 && !asksToHearAgain(words) && sameWords(call.lastHeard).includes(sameWords(sentence));
      // Brief F: only the clerk's read-back says the details back, unless they asked what they had said.
      const summary = asksWhatTheySaid(words) ? null : restatesDetails(sentence, call.state);
      // Sorry at most once a call (audit: the old path's `saidSorry`).
      const apology = call.saidSorry && APOLOGY.test(sentence);
      // No promise of a call, or of help under way, before a lead or a call back exists (real call abfbb3e4).
      const promise = !jobExists(call.state) && promisesHelp(sentence) && !saidByBusiness(sentence, call.facts);
      // Never "I have what I need" before it has (rehearsal p1), and never the caller's words as its own (rehearsal m2).
      const ready = !jobExists(call.state) && claimsReady(sentence);
      const asCaller = speaksAsCaller(sentence, words, call.state?.collected?.customerName ? String(call.state.collected.customerName) : null);
      if (violations.length === 0 && !price && !asks && !repeated && !summary && !apology && !promise && !ready && !asCaller) {
        turn.times.firstApprovedAt ??= Date.now();
        say(sentence);
        return true;
      }
      const why =
        violations[0]?.detail ??
        price ??
        (asks
          ? 'asked a question: only answer them, the receptionist asks the next thing after your sentence'
          : promise
            ? 'promised a call or help under way, and nothing has gone to the towing team yet: say you just need a couple of details first'
            : ready
            ? 'said you have what you need, and details are still missing: say you just need a couple more details'
            : asCaller
            ? "spoke as if you were the caller: you are the receptionist, and the caller's name and car are theirs"
            : apology
            ? 'said sorry again: the caller has had an apology already; own it in a few words with no apology'
            : repeated
              ? 'said again what your last reply said'
              : `said their details back (${summary})`);
      call.journal?.output('cascade', 'refused', { reply: reply.id, sentence, why });
      void this.logEvent(call, CallEventType.GUARDRAIL_TRIPPED, { pipeline: 'cascade', sentence, why, first: true });
      failedFirst = why;
      return false;
    };

    try {
      for await (const event of untilAborted(source, reply.abort.signal)) {
        if (!kept) this.counted(call, event);
        if (event.type !== 'text') continue;
        if (turn.times.modelFirstTextAt === undefined) {
          turn.times.modelFirstTextAt = Date.now();
          call.journal?.input('text', 'first', { reply: reply.id });
        }
        if (done) continue;
        // Whole sentences only: the one sentence is all that is said, so a first clause cut at its comma was said as the
        // answer and the rest of it lost (rehearsal d1: "The tow cost will depend on the truck and the distance,").
        for (const sentence of cutter.push(event.text, false)) {
          if (done || reply.silenced || reply.abort.signal.aborted) break;
          // One sentence and no more: the first decides, said or refused.
          done = true;
          take(sentence);
        }
        // The rest is not wanted: the request is let go.
        if (done && !reply.abort.signal.aborted) break;
      }
      if (!done && !reply.silenced && !reply.abort.signal.aborted) {
        const rest = cutter.flush();
        if (rest) take(rest);
      }
    } catch (error) {
      if (!reply.abort.signal.aborted && !late) {
        clearTimeout(deadline);
        this.endReply(call, reply);
        return this.modelFailed(call, turn, words, judged, error);
      }
    }
    clearTimeout(deadline);
    call.journal?.input('text', 'done', { reply: reply.id, text: reply.text });

    // The read must be in before the clerk's line is chosen: a save may have moved the plan on, or ended the call. It
    // began with the words, so it is waited for at most until `CLERK_READ_WAIT_MS` after them, not that long again.
    let results: ReadResult[] | null = null;
    const readLeft = Math.max(0, (turn.times.wordsAt ?? Date.now()) + CLERK_READ_WAIT_MS - Date.now());
    await Promise.race([reading.then((one) => (results = one)), new Promise((resolve) => setTimeout(resolve, readLeft))]);
    const ending = (results as ReadResult[] | null)?.find((one) => one.result?.ended);
    if (reply.silenced) {
      // Nothing more of it is said. A save that ended the call still ends it.
      this.endReply(call, reply);
      if (ending?.result && !call.ending && !call.closed) return this.endingAfter(call, turn, ending.result, ending.name);
      return;
    }
    if (!this.still(call, turn)) {
      this.endReply(call, reply);
      return;
    }
    if (safety) {
      this.endReply(call, reply);
      return this.sayPlan(call, turn, 'fixed line');
    }
    if (ending?.result) {
      this.endReply(call, reply);
      return this.endingAfter(call, turn, ending.result, ending.name);
    }
    // The sentence failed its check: written once more, then "Okay." in its place. Past the turn's deadline, no more
    // asking: "Okay." and the clerk's line at once.
    if ((failedFirst || late) && !reply.text) {
      this.endReply(call, reply);
      if (failedFirst && !retryBecause && !late && Date.now() < deadlineAt) {
        turn.times.regenerated = true;
        return this.modelReply(call, turn, words, judged, failedFirst);
      }
      turn.times.fallback = true;
      const line = this.clerkLine(call);
      // They asked something: never "Okay." in place of an answer.
      // Asked why, the clerk has the reason itself.
      const reason = asksWhy(words) ? reasonFor(words, call.state?.nextAction) : undefined;
      const opening = reason ? `It's ${reason}.` : turn.verdict?.kind === 'question' ? NOT_SURE_LINE : FALLBACK_OPENING;
      // A detail they gave is said back: after the answer to a question, in place of a bare "Okay.".
      const back = this.takeSayBack(call, turn);
      return this.sayClerk(call, turn, [back && opening === FALLBACK_OPENING ? '' : opening, back ?? '', line ?? ''], 'model');
    }
    // The clerk's line after the sentence, voiced with it (the sentence is playing while it is made).
    // The understanding found a complaint about being asked the same thing, or the pace, after the reply was begun
    // on a first guess: the question complained of is set aside, and a different one follows the sentence (item 13).
    const now = turn.verdict;
    if (now?.kind === 'complaint' && now.about && now.answered === null && /^ASK_/.test(call.state?.nextAction ?? '') && call.heardTopics.has(call.state?.topic ?? '')) {
      const aside = await this.operate(call, { kind: 'set_aside' } as IntakeOperation, { callerTurn: turn.turn });
      call.journal?.output('cascade', 'complaint owned', { turn: turn.turn, about: now.about, setAside: aside?.output.setAside ?? null, next: call.state?.nextAction, late: true });
      if (reply.silenced || !this.still(call, turn)) {
        this.endReply(call, reply);
        return;
      }
    }
    const back = this.takeSayBack(call, turn, [...waiting, reply.text].join(' '));
    // "Okay, Michael." has said it back already: never "Thank you, Michael." after it.
    const saved = savedNow(call.state!);
    const told = [...waiting, reply.text].join(' ').toLowerCase();
    if (back && !(call.saidBack?.keys ?? []).every((key) => told.includes(String(saved[key] ?? '').toLowerCase()))) say(back);
    const line = this.understoodLine(call, turn) ?? this.clerkLine(call) ?? (call.lastClerkLine !== GO_AHEAD_LINE && !reply.text.includes('?') ? GO_AHEAD_LINE : null);
    if (call.state?.nextAction === 'CLOSE') {
      this.endReply(call, reply);
      return this.goodbye(call, goodbyeLine(call.state), turn);
    }
    if (line && !reply.text.includes(line)) {
      call.lastClerkLine = line;
      say(line);
      if (waiting.length === 0) this.safetyPut(call, turn, line);
    }
    if (waiting.length > 0) {
      call.journal?.output('cascade', 'line not said', { turn: turn.turn, text: waiting.join(' '), why: 'the caller went on' });
      (turn.unsaid ??= []).push(waiting.join(' '));
    }
    this.endReply(call, reply);
  }

  /* ------------------------------------------------------------------------ */
  /*  Model-led mode (CASCADE_LEAD=model)                                      */
  /* ------------------------------------------------------------------------ */

  /**
   * MODEL-LED. A turn whose words are known: what the clerk's rules read for certain is saved at once, in the process
   * (a yes or a no to the question asked, a callback number, a whole address), so the note is right; then the lead
   * model writes the reply. Nothing else waits in front of it (item 11): the read of the details and the understanding
   * of the line run beside the reply, and what they save reaches the lead model on the caller's next turn.
   */
  private async leadAnswer(call: CascadeCall, turn: Turn, words: string, rules: Understanding | null, askedBefore: string | null): Promise<void> {
    const action = call.state!.nextAction;
    const asking = askedBefore ?? action;
    const options = { callerTurn: turn.turn, callerSaid: words };
    let done: OperationResult | null = null;
    let byRules = false;
    if (!notForSaving(turn.verdict, words) && !turn.fragment) {
      // A yes to the number only when the number was what they were asked (the lead model may have asked something else).
      const numberAnswer = action === 'CONFIRM_CALLBACK_NUMBER' && askedBefore === action ? (yesOrNo(words) ?? (numberYes(words) ? 'yes' : null)) : null;
      if (phoneAsked(askedBefore) && digitCount(words) >= 4 && !saysAYear(words)) {
        done = await this.numberKept(call, turn, words);
        // It did not come through whole: asked for again by the clerk, whose question the number is (item 1).
        if (call.refused.at(-1)?.field === 'callback number' && call.phoneAgainSaid < PHONE_AGAIN_LIMIT && this.still(call, turn)) {
          call.refused.pop();
          turn.times.clerkAt = Date.now();
          const line = PHONE_AGAIN_LINES[call.phoneAgainSaid % PHONE_AGAIN_LINES.length]!;
          call.phoneAgainSaid += 1;
          return this.sayText(call, turn, line, 'fixed line');
        }
      }
      else if (numberAnswer) {
        done = await this.operate(call, { kind: 'update', slots: {}, callerIdConfirmed: numberAnswer === 'yes' }, options);
        byRules = true;
      } else if (rules && (rules.answer === 'yes' || rules.answer === 'no' || rules.answer === 'option')) {
        done = await this.applyMeaning(call, turn, words, rules, asking);
        byRules = done !== null;
      } else if (askedBefore && /^ASK_LOCATION(?:_DETAIL)?$/.test(askedBefore) && action === askedBefore) {
        const location = locationAnswer(words);
        if (location) done = await this.operate(call, { kind: 'update', slots: { location } } as IntakeOperation, { ...options, judge: false });
      }
    }
    turn.times.clerkAt = Date.now();
    if (!this.still(call, turn)) return;
    if (done?.ended) return this.endingAfter(call, turn, done);
    const now = call.state?.nextAction;
    // The closing and the read-back stay the clerk's fixed lines (item 10).
    if (now === 'CLOSE') return void this.goodbye(call, goodbyeLine(call.state ?? undefined), turn);
    if (done && (now === 'CONFIRM_DETAILS' || now === 'AWAIT_CONFIRMATION') && !this.missingAtClose(call)) return this.sayPlan(call, turn, 'fixed line');
    // Beside the reply, never before it: the details of the line and what it means. Not for a bare yes or no the rules read.
    if (!byRules) void this.extract(call, turn, words, asking);
    return this.leadReply(call, turn, words);
  }

  /**
   * MODEL-LED: what the caller was last asked, as the clerk names its asks. The clerk's own item when the lead model's
   * last line asked for it or asked nothing the clerk knows; else the ask of the detail the lead model did ask for
   * (its own order is allowed: the reading of the answer follows the question that was heard).
   */
  private leadAsked(call: CascadeCall): string | null {
    const planned = call.state?.nextAction ?? null;
    const question = questionIn(call.lastSaid);
    const topics = question ? questionsIn(question).flatMap((one) => one.topics) : [];
    // The close held open for a missing detail: the caller was asked for that, not for the read-back.
    if (planned === 'CONFIRM_DETAILS' && call.closeTopic) return topics.map((topic) => LEAD_ASK_OF_TOPIC[topic]).find(Boolean) ?? LEAD_ASK_OF_TOPIC[call.closeTopic] ?? planned;
    if (!planned || topics.length === 0 || (call.state?.topic && topics.includes(call.state.topic))) return planned;
    if (['CONFIRM_DETAILS', 'AWAIT_CONFIRMATION', 'CLOSE', 'HANDLE_SAFETY', 'CLARIFY_FIELD'].includes(planned)) return planned;
    const number = call.state?.collected?.customerPhone && !call.state.phoneConfirmed && /\b(?:this|that|same) number\b|calling from/i.test(question ?? '') ? 'CONFIRM_CALLBACK_NUMBER' : 'ASK_CALLBACK_NUMBER';
    const asks: Partial<Record<Topic, string>> = { ...LEAD_ASK_OF_TOPIC, callback_number: number };
    const asked = topics.map((topic) => asks[topic]).find(Boolean);
    if (asked && asked !== planned) call.journal?.output('cascade', 'asked by the lead model', { planned, asked, question });
    return asked ?? planned;
  }

  /** MODEL-LED: a callback number in the caller's words, saved by the clerk with nothing said (`numberSaid`, without its lines). */
  private async numberKept(call: CascadeCall, turn: Turn, words: string): Promise<OperationResult | null> {
    const number = phoneSaid(words);
    const callerId = String(call.state?.collected?.customerPhone ?? '').replace(/\D/g, '').slice(-10);
    const ownNumber = number !== null && callerId.length === 10 && (number.replace(/\D/g, '').slice(-10) === callerId || (!wholeNumber(number) && endOfCallerId(number, callerId)));
    const options = { callerTurn: turn.turn, callerSaid: words };
    if (ownNumber && yesOrNo(words) !== 'no') {
      call.journal?.output('cascade', 'number is the caller ID', { turn: turn.turn, words, ...(call.state?.phoneConfirmed ? { already: true } : {}) });
      return call.state?.phoneConfirmed ? null : this.operate(call, { kind: 'update', slots: {}, callerIdConfirmed: true }, options);
    }
    const saved = number ? await this.operate(call, { kind: 'update', slots: { customerPhone: number } } as IntakeOperation, { ...options, refusalSaid: true }) : null;
    const refused = !saved || ((saved.output.rejected as Array<{ field: string }> | undefined) ?? []).some((one) => one.field === 'customerPhone');
    if (refused) {
      call.journal?.output('cascade', 'number not through', { turn: turn.turn, words, digits: digitCount(words) });
      call.refused.push({ field: 'callback number', reason: 'the number they said did not come through whole. Say you did not catch all of it, and ask them to say it once more, slowly.' });
    }
    return saved;
  }

  /**
   * MODEL-LED. The lead model writes the whole reply (items 8, 9): one or two short sentences, streamed, each checked
   * by the clerk's text checks before any audio and voiced as soon as it is written (items 10, 13). A first sentence
   * that fails is written once more; then the clerk's own line stands in. No filler: one neutral line only when the
   * first audio would otherwise be late (item 12). The clerk adds its own short question after two replies in a row that
   * neither ask anything nor answer a caller question, and says the read-back and the closing itself.
   */
  private async leadReply(call: CascadeCall, turn: Turn, words: string, retryBecause?: string): Promise<void> {
    // A required detail is missing with the read-back due: the whole call is read for it once, before it is asked for.
    if (!retryBecause && this.missingAtClose(call) && !call.reread) {
      await this.rereadMissing(call, turn);
      if (!this.still(call, turn)) return;
      if (call.state?.nextAction === 'CONFIRM_DETAILS' && !this.missingAtClose(call)) return this.sayPlan(call, turn, 'fixed line');
    }
    const state = call.state!;
    const open = this.missingAtClose(call);
    if (open && !retryBecause) {
      call.closeTopic = open.topic;
      call.closeAsks.set(open.topic, (call.closeAsks.get(open.topic) ?? 0) + 1);
      call.journal?.output('cascade', 'close held open', { turn: turn.turn, missing: open.topic, chances: open.chances });
    } else if (!open) call.closeTopic = null;
    const note = this.leadNoteFor(call, words, retryBecause);
    // The clerk's next item is the callback number, its own question: the lead model was told to ask nothing (item 1).
    const clerkAsksNext = !open && /^(?:CONFIRM|ASK)_CALLBACK_NUMBER$/.test(state.nextAction);
    const messages = call.history.messagesFor(note);
    // The request begun at our turn end (item 5): kept if it is this request, word for word, and has not failed.
    const early = call.early?.turn === turn && !retryBecause ? call.early : null;
    if (early) call.early = null;
    const kept = early !== null && early.key === this.leadKey(call, words, call.history.messagesFor('')) && !(early.done && early.error) && !early.abort.signal.aborted;
    if (early && !kept) {
      early.abort.abort();
      call.journal?.output('cascade', 'early', { turn: turn.turn, kept: false, why: sameWords(early.words) === sameWords(words) ? "the clerk's record changed" : 'the settled words differ', early: early.words, settled: words });
    }
    if (early) turn.times.early = kept ? 'kept' : 'restarted';
    const reply = this.newReply(call, 'model', turn.turn);
    reply.times = turn.times;
    turn.times.path = 'lead';
    let source: AsyncIterable<TextModelEvent>;
    if (kept) {
      call.journal?.output('cascade', 'early', { turn: turn.turn, kept: true, reply: reply.id, ...(early!.firstTextAt !== undefined ? { firstTextBeforeMs: Date.now() - early!.firstTextAt } : {}) });
      reply.abort.signal.addEventListener('abort', () => early!.abort.abort());
      turn.times.modelAskedAt ??= early!.begunAt;
      if (early!.firstTextAt !== undefined) turn.times.modelFirstTextAt ??= early!.firstTextAt;
      source = early!.replay();
    } else {
      turn.times.modelAskedAt ??= Date.now();
      call.usage.modelRequests += 1;
      call.journal?.output('text', 'request', { turn: turn.turn, kind: retryBecause ? 'lead again' : 'lead', reply: reply.id });
      source = this.leadModel.stream({ system: call.leadSystem, messages, tools: [], maxTokens: this.settings.maxReplyTokens, signal: reply.abort.signal });
    }

    // The one neutral line, only when nothing has been approved well after the turn ended (item 12).
    if (!retryBecause && !turn.filled) {
      if (call.fillerTimer) clearTimeout(call.fillerTimer);
      call.fillerTimer = this.timer(call, 'late line', Math.max(0, turn.endedAt + LEAD_LATE_MS - Date.now()), () => {
        call.fillerTimer = null;
        if (call.current !== turn || turn.times.firstApprovedAt !== undefined || turn.filled) return;
        if (call.closed || call.ending || isPlaying(call.playback) || isCallerSpeaking(call.floor) || isHeld(call.floor) || isSounding(call.floor) || call.ear.trailingSilenceMs < FILLER_QUIET_MS) return;
        const recorded = this.lines?.get(LEAD_LATE_LINE);
        if (!recorded) return;
        this.toPlayback(call, { type: 'recording.played', kind: 'filler', text: LEAD_LATE_LINE, bytes: recorded.length }, recorded);
        call.lastFiller = LEAD_LATE_LINE;
        turn.filled = LEAD_LATE_LINE;
        call.journal?.output('cascade', 'filler', { kind: 'late', text: LEAD_LATE_LINE });
      });
    }
    let late = false;
    const deadlineAt = (turn.times.wordsAt ?? Date.now()) + MODEL_DEADLINE_MS;
    const deadline = this.timer(call, 'model deadline', Math.max(0, deadlineAt - Date.now()), () => {
      if (reply.text || !reply.busy || reply.abort.signal.aborted || reply.silenced) return;
      late = true;
      call.journal?.output('cascade', 'model too slow', { turn: turn.turn, reply: reply.id, afterWordsMs: Date.now() - (turn.times.wordsAt ?? Date.now()) });
      reply.abort.abort();
    });

    const settled = new Set<string>(state.doNotAsk.filter((topic) => !(state.needed ?? []).some((need) => need.topic === topic) && topic !== 'safety' && topic !== 'details'));
    const cutter = new SentenceCutter();
    let failedFirst: string | null = null;
    let stop = false;
    let said = 0;
    let laterRefused = false;
    let raw = '';
    // The clerk's text checks, on every sentence before any audio (item 10). A question is the lead model's to ask.
    const take = (sentence: string): void => {
      const guard = checkReply(sentence, { allowPricing: true });
      const violations = guard.ok ? [] : guard.violations.filter((violation) => violation.code !== 'too_long');
      const price = priceFault(sentence, call.facts);
      const repeated = sentence.split(/\s+/).length > 3 && !asksToHearAgain(words) && call.saidSentences.has(sameWords(sentence));
      const summary = asksWhatTheySaid(words) ? null : restatesDetails(sentence, call.state);
      const apology = call.saidSorry && APOLOGY.test(sentence);
      const promise = !jobExists(call.state) && promisesHelp(sentence) && !saidByBusiness(sentence, call.facts);
      const ready = !jobExists(call.state) && claimsReady(sentence);
      const asCaller = speaksAsCaller(sentence, words, call.state?.collected?.customerName ? String(call.state.collected.customerName) : null);
      const asks = [...new Set(questionsIn(sentence).flatMap((question) => question.topics))].filter((topic) => topic !== 'details');
      // The callback number has one owner, the clerk (item 1): the lead model never asks about it.
      const number = asks.includes('callback_number') || asksForNumber(sentence);
      const known = asks.find((topic) => settled.has(topic));
      // Two details in one question ("your name, and what number can we call you on?"). What they need and what is wrong are one ask.
      const two = asks.filter((topic, i) => !asks.slice(0, i).some((earlier) => ASKED_AS_ONE[earlier] === topic)).length > 1;
      // The clerk asks next, itself: a question of the lead model's after its first sentence is left unsaid.
      if (clerkAsksNext && said > 0 && sentence.includes('?')) {
        call.journal?.output('cascade', 'question left to the clerk', { reply: reply.id, sentence });
        stop = true;
        return;
      }
      // One thing at a time: a second question in a reply is left unsaid, and is not a fault of the first.
      if (said > 0 && sentence.includes('?') && reply.text.includes('?')) {
        call.journal?.output('cascade', 'second question left out', { reply: reply.id, sentence });
        stop = true;
        return;
      }
      const why =
        violations[0]?.detail ??
        price ??
        (promise
          ? 'promised a call or help under way, and nothing has gone to the towing team yet: say you just need a couple of details first'
          : ready
            ? 'said you have what you need, and details are still missing'
            : asCaller
              ? "spoke as if you were the caller: you are the receptionist, and the caller's name and car are theirs"
              : apology
                ? 'said sorry again: the caller has had an apology already; own it in a few words with no apology'
                : repeated
                  ? 'said a sentence the caller has already heard on this call: say it in other words, or say something else'
                  : number
                    ? 'asked about the callback number, which the clerk asks itself: ask nothing about a phone number'
                  : known
                    ? `asked about ${known}, which the caller has already given`
                    : two
                      ? `asked for two things at once (${asks.join(' and ')}): ask for one, the more important`
                    : summary
                      ? `said their details back (${summary})`
                      : null);
      if (!why) {
        turn.times.firstApprovedAt ??= Date.now();
        this.speak(call, reply, sentence);
        said += 1;
        if (said >= LEAD_MAX_SENTENCES) stop = true;
        return;
      }
      // Only the question on the end of it is at fault: what goes before it is said, and the question left off.
      const answer = number || known || two ? withoutQuestion(sentence) : null;
      if (answer) {
        call.journal?.output('cascade', 'question left off', { reply: reply.id, wrote: sentence, said: answer, why });
        take(answer);
        if (said > 0) laterRefused = true;
        stop = true;
        return;
      }
      call.journal?.output('cascade', 'refused', { reply: reply.id, sentence, why, ...(said === 0 ? { first: true } : {}) });
      void this.logEvent(call, CallEventType.GUARDRAIL_TRIPPED, { pipeline: 'cascade', sentence, why, first: said === 0 });
      if (said === 0) failedFirst = why;
      else laterRefused = true;
      stop = true;
    };

    try {
      for await (const event of untilAborted(source, reply.abort.signal)) {
        this.counted(call, event);
        if (event.type === 'usage') call.journal?.output('cascade', 'lead usage', { reply: reply.id, input: event.inputTokens, cached: event.cachedInputTokens });
        if (event.type !== 'text') continue;
        if (turn.times.modelFirstTextAt === undefined) {
          turn.times.modelFirstTextAt = Date.now();
          call.journal?.input('text', 'first', { reply: reply.id });
        }
        raw += event.text;
        if (stop) continue;
        // Each whole sentence to the voice the moment it is written (item 13).
        for (const sentence of cutter.push(event.text, false)) {
          if (stop || reply.silenced || reply.abort.signal.aborted) break;
          take(sentence);
        }
        // A first sentence refused: the request is let go, and written again.
        if (failedFirst) break;
      }
      if (!stop && !reply.silenced && !reply.abort.signal.aborted) {
        const rest = cutter.flush();
        if (rest) take(rest);
      }
    } catch (error) {
      if (!reply.abort.signal.aborted && !late) {
        clearTimeout(deadline);
        this.endReply(call, reply);
        this.logger.warn(`Call ${call.callId}: the lead model failed on turn ${turn.turn}: ${describe(error)}`);
        void this.logEvent(call, CallEventType.PROVIDER_ERROR, { provider: this.leadModel.name, stage: 'lead', message: describe(error) });
        if (!turn.times.regenerated && Date.now() < deadlineAt) {
          turn.times.regenerated = true;
          return this.leadReply(call, turn, words);
        }
        turn.times.fallback = true;
        const line = this.clerkLine(call);
        if (line) return this.sayClerk(call, turn, [FALLBACK_OPENING, line], 'fixed line');
        await this.operate(call, { kind: 'callback', reason: 'The receptionist could not carry on the call: call them back.' });
        return this.goodbye(call, FAILURE_GOODBYE_LINE);
      }
    }
    clearTimeout(deadline);
    call.journal?.input('text', 'done', { reply: reply.id, text: reply.text, ...(raw.trim() !== reply.text ? { wrote: raw.trim().slice(0, 300) } : {}) });
    if (reply.silenced || !this.still(call, turn)) {
      this.endReply(call, reply);
      return;
    }
    if (!reply.text) {
      // Nothing approved: written once more, then the clerk's own line stands in.
      this.endReply(call, reply);
      if (failedFirst && !retryBecause && !late && Date.now() < deadlineAt) {
        turn.times.regenerated = true;
        return this.leadReply(call, turn, words, failedFirst);
      }
      turn.times.fallback = true;
      // The close held open: the clerk's question for the missing detail, never the read-back.
      return this.sayClerk(call, turn, [FALLBACK_OPENING, (open ? this.closeLine(call, open.topic) : this.clerkLine(call)) ?? ''], 'lead');
    }
    call.refused = [];
    call.unheard = '';

    // THE CLERK CHECKS (item 10). Two replies in a row that neither ask anything nor answer a caller question: its own short question.
    const callerAsked = turn.verdict?.kind === 'question' || words.includes('?');
    call.leadIdle = reply.text.includes('?') || callerAsked ? 0 : call.leadIdle + 1;
    // A later sentence was refused and what was said asks nothing: the clerk's question now, not a turn later.
    if (laterRefused && !reply.text.includes('?')) call.leadIdle = 2;
    // The lead model checked they are safe, in its own words: the clerk's safety step is done, and not asked for again.
    if (SAFETY_SAID.test(reply.text)) void this.operate(call, { kind: 'safety_said' } as IntakeOperation, { callerTurn: turn.turn });

    // The read beside the reply, once the reply is on its way to the voice: a save that ended the call still ends it,
    // and when it was the last detail, the clerk's read-back follows the lead model's words.
    const reading = turn.reading;
    let results: ReadResult[] | null = null;
    if (reading) {
      const left = Math.max(0, (turn.times.wordsAt ?? Date.now()) + CLERK_READ_WAIT_MS - Date.now());
      await Promise.race([reading.then((one) => (results = one)), new Promise((resolve) => setTimeout(resolve, left))]);
    }
    const ending = (results as ReadResult[] | null)?.find((one) => one.result?.ended);
    if (reply.silenced || !this.still(call, turn)) {
      this.endReply(call, reply);
      if (ending?.result && !call.ending && !call.closed) return this.endingAfter(call, turn, ending.result, ending.name);
      return;
    }
    if (ending?.result) {
      this.endReply(call, reply);
      return this.endingAfter(call, turn, ending.result, ending.name);
    }
    if (call.state?.nextAction === 'CLOSE') {
      this.endReply(call, reply);
      return this.goodbye(call, goodbyeLine(call.state), turn);
    }
    // The clerk's own question, after two idle replies or a refused later sentence: put only now, with this turn's
    // words read and saved. Put before the read, it asked for the name the caller had just given (rehearsals f, g, i, m, p).
    let clerkAsked = false;
    // Told to ask nothing, and it asked nothing: the clerk's question follows whatever the read of this turn made the next item.
    const owed = clerkAsksNext && !reply.text.includes('?');
    if ((call.leadIdle >= 2 || owed) && /^(?:ASK_|CONFIRM_CALLBACK_NUMBER$|CLARIFY_FIELD$)/.test(call.state?.nextAction ?? '')) {
      const line = this.clerkLine(call);
      if (line) {
        call.journal?.output('cascade', 'clerk adds its question', { turn: turn.turn, reply: reply.id, line });
        call.lastClerkLine = line;
        this.speak(call, reply, line);
        call.leadIdle = 0;
        clerkAsked = true;
      }
    }
    // The callback number is the clerk's to ask (item 1): its own line, right after the lead model's words.
    if (!clerkAsked && !reply.text.includes('?') && /^(?:CONFIRM|ASK)_CALLBACK_NUMBER$/.test(call.state?.nextAction ?? '')) {
      const line = this.clerkLine(call);
      if (line) {
        call.journal?.output('cascade', 'clerk asks the number', { turn: turn.turn, reply: reply.id, line });
        call.lastClerkLine = line;
        this.speak(call, reply, line);
        call.leadIdle = 0;
      }
    }
    if (call.state?.nextAction === 'CONFIRM_DETAILS' && call.state.readBack && !reply.text.includes('?') && !clerkAsked) {
      // Before the read-back the clerk checks the list (item 3): a required detail missing is read for in the whole
      // call once, then asked for, and the read-back waits.
      if (this.missingAtClose(call) && !call.reread) {
        await this.rereadMissing(call, turn);
        if (reply.silenced || !this.still(call, turn)) {
          this.endReply(call, reply);
          return;
        }
      }
      const missing = call.state.nextAction === 'CONFIRM_DETAILS' ? this.missingAtClose(call) : null;
      const line = missing ? this.closeLine(call, missing.topic) : call.state.nextAction === 'CONFIRM_DETAILS' ? this.planLine(call) : null;
      if (missing && line) {
        call.closeTopic = missing.topic;
        call.closeAsks.set(missing.topic, (call.closeAsks.get(missing.topic) ?? 0) + 1);
        call.journal?.output('cascade', 'close held open', { turn: turn.turn, missing: missing.topic, chances: missing.chances, line });
      }
      if (line) {
        call.lastClerkLine = line;
        this.speak(call, reply, line);
      }
    }
    this.endReply(call, reply);
  }

  /**
   * MODEL-LED (item 3): the first required detail still missing when the read-back is due, for which the caller has
   * not yet had `CLOSE_CHANCES` fair chances. Null when nothing is missing, or every missing detail has had its
   * chances (or been asked for `CLOSE_ASKS_MAX` times at the close): then the clerk's read-back goes ahead. The
   * callback number is not here: it is the clerk's own question.
   */
  private missingAtClose(call: CascadeCall): { topic: Topic; requirement: string; chances: number } | null {
    const state = call.state;
    if (this.settings.lead !== 'model' || !state || state.nextAction !== 'CONFIRM_DETAILS') return null;
    for (const requirement of state.missing ?? []) {
      if (requirement === 'customerPhone') continue;
      const topic = TOPIC_OF_REQUIREMENT[requirement];
      const chances = this.fairChances(call, topic);
      if (chances < CLOSE_CHANCES && (call.closeAsks.get(topic) ?? 0) < CLOSE_ASKS_MAX) return { topic, requirement, chances };
    }
    return null;
  }

  /**
   * MODEL-LED: the caller's fair chances to give a detail so far: turns whose words came after a question about it
   * was heard, and were not a complaint, a question back, a greeting or a check of the line (`noFairChance`).
   */
  private fairChances(call: CascadeCall, topic: Topic): number {
    let chances = 0;
    for (const turn of call.turns.values()) {
      // The turn being answered is a chance used only once its words have been read: they may hold the detail.
      if (turn === call.current && !turn.readBack) continue;
      if (turn.answering?.includes(topic) && turn.words && !noFairChance(turn.verdict)) chances += 1;
    }
    return chances;
  }

  /** MODEL-LED: the clerk's own question for a missing detail, in a wording the caller has not heard. */
  private closeLine(call: CascadeCall, topic: Topic): string | null {
    const wordings = (ASK_PHRASINGS[LEAD_ASK_OF_TOPIC[topic] ?? ''] ?? []).filter((one) => !one.includes('{'));
    return wordings.find((one) => !call.heardWordings.has(sameWords(questionIn(one) ?? one))) ?? wordings[0] ?? null;
  }

  /**
   * MODEL-LED (item 3): the read-back is due, a required detail is missing and the caller has just spoken. They may
   * have given it in these words: the read of the line is waited for here, the one place it stands in front of a
   * reply, because the clerk must know whether to ask again or read the details back. Still missing: the lead model
   * is told the single detail to get.
   */
  private async heldOpen(call: CascadeCall, turn: Turn, words: string, rules: Understanding | null, askedBefore: string | null): Promise<void> {
    call.journal?.output('cascade', 'close check', { turn: turn.turn, missing: this.missingAtClose(call)?.topic });
    // A line the word rules took for a complaint or a question may also give the detail: the understanding says.
    if (notForSaving(turn.verdict, words) && turn.verdict?.by === 'rules' && turn.understood) {
      await Promise.race([turn.understood.catch(() => undefined), new Promise((resolve) => setTimeout(resolve, UNDERSTOOD_WAIT_MS))]);
      if (!this.still(call, turn)) return;
    }
    if (!notForSaving(turn.verdict, words) && !turn.fragment) {
      const asked = askedBefore ?? 'CONFIRM_DETAILS';
      if (rules && (rules.answer === 'yes' || rules.answer === 'no' || rules.answer === 'option')) await this.applyMeaning(call, turn, words, rules, asked);
      else if (/^ASK_LOCATION(?:_DETAIL)?$/.test(asked)) {
        const location = locationAnswer(words);
        if (location) await this.operate(call, { kind: 'update', slots: { location } } as IntakeOperation, { callerTurn: turn.turn, callerSaid: words, judge: false });
      }
      const reading = turn.reading ?? this.extract(call, turn, words, asked);
      const left = Math.max(0, (turn.times.wordsAt ?? Date.now()) + CLERK_READ_WAIT_MS - Date.now());
      await Promise.race([reading.catch(() => null), new Promise((resolve) => setTimeout(resolve, left))]);
    }
    turn.times.clerkAt = Date.now();
    if (!this.still(call, turn)) return;
    const now = call.state?.nextAction;
    if (now === 'CLOSE') return void this.goodbye(call, goodbyeLine(call.state ?? undefined), turn);
    // They gave it: the clerk's read-back, at once.
    if (now === 'CONFIRM_DETAILS' && !this.missingAtClose(call)) return this.sayPlan(call, turn, 'fixed line');
    return this.leadReply(call, turn, words);
  }

  /**
   * MODEL-LED (item 3): the whole call read once for the details missing at the close. The three leads lost on
   * 10 December had each been told what was missing, in plain words, earlier in the call. Saves are held to the
   * caller's own lines by the clerk, as any other; only the missing details are taken.
   */
  private async rereadMissing(call: CascadeCall, turn: Turn): Promise<void> {
    call.reread = true;
    const state = call.state;
    const missing = (state?.missing ?? []).filter((one) => one !== 'customerPhone');
    if (!state || missing.length === 0) return;
    const wanted = new Set(missing.flatMap((one) => SLOTS_OF_REQUIREMENT[one] ?? []));
    const lines = call.history.messagesFor('').map((message) => `${message.role === 'user' ? 'Caller' : 'Receptionist'}: ${message.content}`);
    const said = call.history.messagesFor('').filter((message) => message.role === 'user').map((message) => message.content);
    if (turn.words && said.at(-1) !== turn.words) {
      lines.push(`Caller: ${turn.words}`);
      said.push(turn.words);
    }
    const content = [
      'The whole call so far is below. Some details were said by the caller and not saved.',
      `Still missing: ${missing.map((one) => NOTE_TOPIC_OF_REQUIREMENT[one] ?? one).join('; ')}.`,
      'Save only those of the missing details the caller has plainly given in their own words somewhere in the call. Save nothing else, and nothing they did not say. A remark, a complaint or a question is not a detail ("straight to the business" is not a place). A location is a street, a road, a junction, a business or a landmark. If none was given, reply "none".',
      '',
      ...lines,
    ].join('\n');
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), REREAD_MS);
    const saved: string[] = [];
    call.usage.modelRequests += 1;
    call.journal?.output('text', 'request', { turn: turn.turn, kind: 'reread', missing });
    try {
      for await (const event of this.extractModel.stream({ ...extractRequestFor(this.extractModel, content), signal: abort.signal })) {
        this.counted(call, event);
        if (event.type !== 'tool' || event.name !== TOOL.UPDATE) continue;
        let slots: Record<string, unknown>;
        try {
          slots = JSON.parse(withoutPlaceholders(event.arguments)) as Record<string, unknown>;
        } catch {
          continue;
        }
        // A place only if the read calls it one a driver could find: a remark taken for a location is worse than none.
        const kept = Object.fromEntries(Object.entries(slots).filter(([key, value]) => wanted.has(key) && value !== null && value !== '' && (key !== 'location' || slots.locationPrecise === true)));
        if (Object.keys(kept).length === 0) continue;
        const op = toIntakeOperation(TOOL.UPDATE, JSON.stringify(kept));
        if (!op || call.closed) continue;
        const result = await this.operate(call, op, { callerTurn: turn.turn, callerSaid: said.join(' ') });
        saved.push(...Object.keys((result?.output.saved as Record<string, unknown> | undefined) ?? {}));
      }
    } catch (error) {
      if (!abort.signal.aborted) this.logger.warn(`Call ${call.callId}: the read of the whole call for missing details failed: ${describe(error)}`);
    } finally {
      clearTimeout(timer);
    }
    call.journal?.output('cascade', 'reread', { turn: turn.turn, missing, saved, ...(abort.signal.aborted ? { late: true } : {}) });
  }

  /** Whether a turn's words get a recorded acknowledgement the moment they are in (item 15). */
  private ackDue(turn: Turn, words: string): boolean {
    // An answer, by the turn's verdict, sure of itself: never before an answer to a question or a complaint (item 15).
    const verdict = turn.verdict;
    return Boolean(verdict) && (verdict!.kind === 'answer' || verdict!.kind === 'correction') && verdict!.confidence >= SURE && !asksToHearAgain(words) && !TALKS_OF_THE_TALK.test(words);
  }

  /**
   * The turn's verdict for the shape of its reply: the first guess when it is sure of itself, else the
   * understanding's, waited for at most `VERDICT_WAIT_MS` from the words.
   */
  private async verdictOf(call: CascadeCall, turn: Turn, words: string): Promise<Verdict> {
    const guess = turn.verdict ?? firstGuess(turn.asking ?? call.state?.nextAction, call.lastQuestion || null, words);
    turn.verdict ??= guess;
    if (guess.by === 'model' || guess.confidence >= SURE || !turn.understood) return turn.verdict;
    const left = Math.max(0, (turn.understoodAt ?? turn.times.wordsAt ?? Date.now()) + VERDICT_WAIT_MS - Date.now());
    const began = Date.now();
    await Promise.race([turn.understood, new Promise((resolve) => setTimeout(resolve, left))]);
    turn.times.verdictAt ??= Date.now();
    call.journal?.output('cascade', 'verdict waited', { turn: turn.turn, waitedMs: Date.now() - began, by: turn.verdict.by });
    return turn.verdict;
  }

  /**
   * A complaint about being asked the same thing, or about the pace (item 13): owned in a few words, with the call's
   * one apology if it has not been said, and a different question; the one complained of is set aside.
   */
  private async ownComplaint(call: CascadeCall, turn: Turn, words: string, action: string): Promise<void> {
    turn.times.path = 'fixed line';
    // Anything they told us in the same breath is still read, beside the reply.
    if (!turn.reading) void this.extract(call, turn, words, action);
    const aside = await this.operate(call, { kind: 'set_aside' } as IntakeOperation, { callerTurn: turn.turn });
    turn.times.clerkAt = Date.now();
    if (!this.still(call, turn)) return;
    call.journal?.output('cascade', 'complaint owned', { turn: turn.turn, about: turn.verdict?.about, setAside: aside?.output.setAside ?? null, next: call.state?.nextAction });
    const opening = call.saidSorry ? OWN_IT_LINE : SORRY_LINE;
    call.saidSorry = true;
    call.slow = true;
    // The question that follows is another one: an answer to it is an answer, so the verdict no longer shortens it.
    const line = this.clerkLine(call, call.state?.nextAction === action ? turn.verdict : undefined);
    this.sayClerk(call, turn, [opening, line ?? GO_AHEAD_LINE], 'fixed line');
  }

  /* ------------------------------------------------------------------------ */
  /*  A reply stopped by a sound: kept, and said again if nobody spoke        */
  /* ------------------------------------------------------------------------ */

  /** A reply the floor has just stopped: kept until words come for the sound, or it is said again. */
  private keepCut(call: CascadeCall, reply: Reply | undefined, item: ReplySettledEffect): void {
    if (!reply || reply.kind === 'filler' || !item.text || (call.ending && reply.kind !== 'goodbye')) return;
    const heard = heardPortion(item.text, item.bytesPlayed, item.bytesReceived);
    // Heard to its end, or all but: nothing is owed.
    if (item.bytesReceived > 0 && item.bytesPlayed >= item.bytesReceived && reply.ended) return;
    this.dropCut(call, 'cut again');
    const cut = { text: item.text, heard, at: Date.now(), turn: reply.turn, goodbye: reply.kind === 'goodbye', turnsThen: call.turnCount, timer: null as NodeJS.Timeout | null, checks: 0 };
    call.cut = cut;
    call.journal?.output('cascade', 'cut kept', { reply: reply.id, heard, text: item.text });
    this.armCutCheck(call);
  }

  /** No turn came of the sound that stopped a reply (the detector never opened one): said again once the line is quiet. */
  private armCutCheck(call: CascadeCall): void {
    const cut = call.cut;
    if (!cut) return;
    cut.timer = this.timer(call, 'cut check', CUT_CHECK_MS, () => {
      if (call.cut !== cut) return;
      cut.timer = null;
      cut.checks += 1;
      // A turn has come since, or is being said: its own path confirms the stop or says the reply again.
      if (call.turnCount !== cut.turnsThen) return;
      // The sound is still being heard, or the detector is still making a turn of it: looked at again.
      const gathering = call.own.open !== null || call.own.segment !== null || call.own.speaking;
      if (gathering || isCallerSpeaking(call.floor) || isSounding(call.floor) || isHeld(call.floor)) {
        if (cut.checks < CUT_CHECK_LIMIT) this.armCutCheck(call);
        else this.dropCut(call, 'the caller has the floor');
        return;
      }
      this.sayCutAgain(call, null, 'a sound no turn came of');
    });
  }

  private dropCut(call: CascadeCall, why: string): void {
    const cut = call.cut;
    if (!cut) return;
    if (cut.timer) clearTimeout(cut.timer);
    call.cut = null;
    call.journal?.output('cascade', 'cut dropped', { why });
  }

  /**
   * The reply a wordless sound stopped, said again from the start of the sentence it was cut in (item 9), with the
   * clerk's question after it when the rest has none. False when there is nothing to say again.
   */
  private sayCutAgain(call: CascadeCall, turn: Turn | null, why: string): boolean {
    const cut = call.cut;
    if (!cut || call.closed || (call.ending && !cut.goodbye)) return false;
    if (cut.timer) clearTimeout(cut.timer);
    call.cut = null;
    // Long ago by now: the call has moved on.
    if (Date.now() - cut.at > CUT_KEPT_MS) {
      call.journal?.output('cascade', 'cut dropped', { why: 'too long ago' });
      return false;
    }
    // Something newer is being said already: that is the reply now.
    if (isPlaying(call.playback) || call.reply?.busy) {
      call.journal?.output('cascade', 'cut dropped', { why: 'a newer reply is being said' });
      return false;
    }
    let text = restFromCut(cut.text, cut.heard);
    if (!text) return false;
    if (!questionIn(text) && !cut.goodbye) {
      const line = this.clerkLine(call, undefined);
      if (line && !text.includes(line)) text = `${text} ${line}`;
    }
    call.journal?.output('cascade', 'said again', { ...(turn ? { turn: turn.turn } : {}), why, heard: cut.heard, text });
    this.clearFiller(call);
    this.clearSilence(call);
    if (turn) {
      turn.times.path ??= 'fixed line';
      turn.times.firstApprovedAt ??= Date.now();
    }
    call.saidAgain = this.sayLine(call, text, cut.goodbye ? 'goodbye' : 'line', turn?.turn ?? cut.turn, turn?.times).id;
    return true;
  }

  /** The acknowledgement played now from the recordings: never over the caller or over something playing. */
  private playAck(call: CascadeCall, turn: Turn, text: string): boolean {
    if (call.closed || call.ending || isPlaying(call.playback) || isCallerSpeaking(call.floor) || isHeld(call.floor) || isSounding(call.floor) || call.ear.trailingSilenceMs < FILLER_QUIET_MS) return false;
    const recorded = this.lines?.get(text);
    if (!recorded) return false;
    this.toPlayback(call, { type: 'recording.played', kind: 'filler', text, bytes: recorded.length }, recorded);
    turn.acked = text;
    turn.times.ackAt = Date.now();
    call.lastAckTurn = turn.turn;
    call.journal?.output('cascade', 'ack', { turn: turn.turn, text });
    return true;
  }

  /** The model failed: one retry, then the question on the table in fixed words; if that is all there is, the call ends with a callback. */
  private async modelFailed(call: CascadeCall, turn: Turn, words: string, judged: Promise<boolean>, error: unknown): Promise<void> {
    this.logger.warn(`Call ${call.callId}: the text model failed on turn ${turn.turn}: ${describe(error)}`);
    (turn.times.broke ??= []).push({ layer: 'reply model', what: `failed: ${describe(error)}` });
    call.journal?.output('text', 'reply failed', { turn: turn.turn, error: describe(error) });
    void this.logEvent(call, CallEventType.PROVIDER_ERROR, { provider: this.model.name, stage: 'reply', message: describe(error) });
    // Asked once more only while the turn's deadline has time left (item 17).
    if (!turn.times.regenerated && Date.now() < (turn.times.wordsAt ?? Date.now()) + MODEL_DEADLINE_MS) {
      turn.times.regenerated = true;
      return this.modelReply(call, turn, words, judged);
    }
    // What they said may hold a detail or a correction no one has saved: the background read still takes it, and the
    // next turn waits for it, so a yes that follows cannot confirm what they had just corrected (fuzz seed 293).
    if (words && !yesOrNo(words) && !turn.reading) void this.extract(call, turn, words, call.state?.nextAction ?? '');
    // The clerk's own line (item 12), with its other wordings and fallbacks: the model is not needed to carry on.
    const line = this.clerkLine(call);
    if (line) return this.sayClerk(call, turn, [FALLBACK_OPENING, line], 'fixed line');
    await this.operate(call, { kind: 'callback', reason: 'The receptionist could not carry on the call: call them back.' });
    return this.goodbye(call, FAILURE_GOODBYE_LINE);
  }

  /* ------------------------------------------------------------------------ */
  /*  Saying things                                                           */
  /* ------------------------------------------------------------------------ */

  private newReply(call: CascadeCall, kind: Reply['kind'], turn: number): Reply {
    call.replyCount += 1;
    // What the clerk had planned when it was said: the state's next action (a judge's reading moves it, not always the plan).
    const asked = (kind === 'model' || kind === 'line') && turn > 0 ? (call.state?.nextAction ?? call.plan?.action) : undefined;
    const reply: Reply = { id: `r${call.replyCount}`, turn, kind, text: '', busy: true, abort: new AbortController(), ended: false, voiceRetries: 1, ...(asked ? { asked } : {}) };
    call.replies.set(reply.id, reply);
    if (kind !== 'filler') call.reply = reply;
    // Something else is being said now: a reply cut before it is not gone back to.
    if (kind !== 'filler' && call.cut) this.dropCut(call, 'a newer reply');
    // The wait for the caller starts again once this has been said (`checkIdle`): a timer set in a gap before it, while
    // the clerk read the turn, ran on under it. Rehearsal b1: "Still there?" 0.7 s after a six-second safety line.
    if (kind !== 'filler') this.clearSilence(call);
    call.history.replyBegun(reply.id);
    return reply;
  }

  /** A sentence approved: to the voice, and the reply's words so far to the ledger. */
  private speak(call: CascadeCall, reply: Reply, said: string): void {
    if (reply.abort.signal.aborted || reply.silenced || call.closed) return;
    const sentence = natural(theirVehicle(said, call.state?.collected?.vehicleType as string | undefined));
    reply.text = reply.text ? `${reply.text} ${sentence}` : sentence;
    call.journal?.output('voice', 'speak', { id: reply.id, text: sentence });
    if (reply.times && reply.kind !== 'filler') reply.times.voiceAskedAt ??= Date.now();
    call.voice?.speak(reply.id, voicedDigits(sentence));
    this.toPlayback(call, { type: 'words.received', key: reply.id, responseId: reply.id, text: reply.text });
  }

  /** No more text for a reply: the voice finishes it. A reply that said nothing leaves no trace. */
  private endReply(call: CascadeCall, reply: Reply): void {
    if (reply.ended) return;
    reply.ended = true;
    if (!reply.text || reply.abort.signal.aborted || reply.silenced) {
      if (reply.text) call.voice?.cancel(reply.id);
      reply.busy = false;
      call.history.heard(reply.id, '');
      call.replies.delete(reply.id);
      if (call.reply === reply) call.reply = null;
      this.checkIdle(call);
      return;
    }
    call.voice?.end(reply.id);
  }

  /** A whole line said for a turn: from the bank of recordings when it is there, else by the voice. */
  private sayText(call: CascadeCall, turn: Turn, said: string, path: StageTimes['path']): void {
    const text = natural(theirVehicle(said, call.state?.collected?.vehicleType as string | undefined));
    if (!this.still(call, turn) && !(path === 'goodbye')) return;
    // The caller went on before this turn was answered: it is half of the answer the next turn reads whole, and that
    // turn answers it. A line for the half was a question about what they were still saying (rehearsal f1).
    if (turn.wentOn && path !== 'goodbye') {
      call.journal?.output('cascade', 'line not said', { turn: turn.turn, text, why: 'the caller went on' });
      (turn.unsaid ??= []).push(text);
      return;
    }
    // The read-back, or "What should I change?", once more than `READ_BACK_LIMIT` times: the caller is not taken round
    // again. Rehearsal e1 read the same details back eight times to a caller who kept saying no, and its simulation
    // went on asking "What should I change?" and "Did I get all that right?" in turn; neither call ended.
    const readBack = text.endsWith(READ_BACK_QUESTION) && text !== READ_BACK_QUESTION && !text.startsWith('As I was saying');
    const whatToChange = text.includes(READ_BACK_NO_LINE);
    if (readBack || whatToChange) {
      if (readBack ? call.readBacksSaid >= READ_BACK_LIMIT : call.readBackNos >= READ_BACK_NO_LIMIT) {
        void this.endUnconfirmed(call, turn);
        return;
      }
      if (readBack) call.readBacksSaid += 1;
      else call.readBackNos += 1;
    }
    turn.times.path ??= path;
    turn.times.firstApprovedAt ??= Date.now();
    if ((readBack && text.split(/\s+/).length > 8) || text.endsWith(READ_BACK_CHANGE_QUESTION)) call.readBackTold = call.state ? savedNow(call.state) : undefined;
    // The acknowledgement goes out with its line, which the voice has ready as it ends. Not before one that opens with its own.
    if (turn.ackOwed) {
      turn.ackOwed = false;
      if (!/^(?:thank you|thanks|sorry|no problem|you're|please)\b/i.test(text) && !this.playAck(call, turn, this.nextAck(call))) call.lastAck = '';
    }
    // A filler was heard on this turn: the line does not open with a second acknowledgement (item 14).
    const line = (turn.filled || turn.acked) && LEADING_ACK.test(text) ? capital(text.replace(LEADING_ACK, '')) : text;
    this.sayLine(call, line, 'line', turn.turn, turn.times);
    this.safetyPut(call, turn, text);
  }

  /**
   * The safety question has gone out: the record has it as put, on this turn, however the plan came to it. One planned
   * by the read of the line, in mid-turn, was never recorded, and was put again to "We're fine." (real call 326e39ac).
   * Talked over before it is heard, it is due again (`ask.unheard`).
   */
  private safetyPut(call: CascadeCall, turn: Turn, text: string): void {
    const planned = call.state?.nextAction === 'HANDLE_SAFETY' ? this.planLine(call) : null;
    if (!planned || !text.includes(planned)) return;
    call.emergencyNumber = /\bcall (\d{3,4})\b/.exec(planned)?.[1] ?? call.emergencyNumber;
    void this.operate(call, { kind: 'safety_said' } as IntakeOperation, { callerTurn: turn.turn });
  }

  private sayLine(call: CascadeCall, text: string, kind: Reply['kind'], turn: number, times?: StageTimes): Reply {
    const reply = this.newReply(call, kind, turn);
    if (times) reply.times = times;
    // A recording starts at once and the floor cannot hold it; over a caller who is talking, the line goes through the voice,
    // whose first audio the floor holds until they stop (`reply.begins`).
    const talking = isCallerSpeaking(call.floor) || isSounding(call.floor) || call.ear.trailingSilenceMs < FILLER_QUIET_MS;
    const recorded = talking && kind !== 'greeting' ? null : (this.lines?.get(text) ?? null);
    if (recorded) {
      call.journal?.output('cascade', 'recorded line', { id: reply.id, kind, text });
      reply.text = text;
      reply.ended = true;
      const effects = this.toPlayback(call, { type: 'recording.played', kind: kind === 'greeting' ? 'greeting' : 'filler', text, bytes: recorded.length, line: kind }, recorded);
      const opened = effects.find((effect): effect is Extract<PlaybackEffect, { type: 'reply.expected' }> => effect.type === 'reply.expected');
      if (opened) {
        reply.itemKey = opened.key;
        call.recordings.set(opened.key, reply.id);
      }
      if (times) times.voiceFirstAudioAt ??= Date.now();
      // A recording is sent whole inside `toPlayback`, before it is known as this reply's: what `audio.send` does for a
      // reply's first frame is done here (LONG RUN Part 3, where most lines are recordings: without it, every turn's
      // words were read again with the next as never answered).
      if (opened && effects.some((effect) => effect.type === 'audio.send' && effect.key === opened.key)) {
        if (times && times.firstFrameAt === undefined && kind !== 'filler') times.stored = true;
        if (times) times.firstFrameAt ??= Date.now();
        if (turn > 0 && kind !== 'filler' && call.unansweredFrom && call.unansweredFrom.turn <= turn && !call.turns.get(`t${turn}`)?.fragment) call.unansweredFrom = null;
      }
      reply.busy = false;
      return reply;
    }
    this.speak(call, reply, text);
    this.endReply(call, reply);
    return reply;
  }

  /** The goodbye: said, heard out, and the line closed. Anything still being said is given up first. */
  private async goodbye(call: CascadeCall, line: string, turn?: Turn): Promise<void> {
    if (call.ending || call.closed) return;
    call.ending = true;
    this.clearSilence(call);
    this.clearFiller(call);
    if (call.reply && call.reply.kind !== 'goodbye') {
      call.reply.abort.abort();
      if (!itemOf(call.playback, call.reply.id)?.bytesPlayed) this.toPlayback(call, { type: 'response.dropped', responseId: call.reply.id });
    }
    if (turn) {
      turn.times.path ??= 'goodbye';
      turn.times.firstApprovedAt ??= Date.now();
    }
    this.sayLine(call, line, 'goodbye', turn?.turn ?? call.turnCount, turn?.times);
    call.goodbyeTimer = this.timer(call, 'goodbye', GOODBYE_LIMIT_MS, () => this.hangUp(call));
  }

  /** A filler from the bank: never over the caller, never over a reply, never one that is not recorded. */
  private playFiller(call: CascadeCall, kind: FillerKind, turn?: Turn): void {
    // Not over the caller: by our detector, the floor, or our own ear on the last frames (the detector is a moment behind it).
    if (call.closed || call.ending || isPlaying(call.playback) || isCallerSpeaking(call.floor) || isHeld(call.floor) || isSounding(call.floor) || call.ear.trailingSilenceMs < FILLER_QUIET_MS) return;
    const lines = kind === 'question' ? QUESTION_FILLERS : FILLER_LINES[kind];
    let text = lines[call.fillerCursor[kind]++ % lines.length]!;
    // Never the same one twice running (item 14).
    if (text === call.lastFiller && lines.length > 1) text = lines[call.fillerCursor[kind]++ % lines.length]!;
    const recorded = this.lines?.get(text);
    if (!recorded) return;
    const effects = this.toPlayback(call, { type: 'recording.played', kind: 'filler', text, bytes: recorded.length }, recorded);
    call.lastFiller = text;
    if (turn) turn.filled = text;
    call.journal?.output('cascade', 'filler', { kind, text, ...(turn?.verdict ? { verdict: turn.verdict.kind } : {}) });
    void effects;
  }

  private armFiller(call: CascadeCall, turn: Turn): void {
    this.clearFiller(call);
    let checks = 0;
    const due = (): void => {
      call.fillerTimer = null;
      if (call.current !== turn || turn.times.voiceFirstAudioAt !== undefined || turn.times.ackAt !== undefined || turn.filled) return;
      // From the turn's verdict and nothing else (item 14). None while it has no words (a sound with none gets no
      // filler), none to a complaint, a greeting or a check of the line, and none before a line that opens with an
      // acknowledgement of its own. A verdict not in yet, or a first guess that is unsure, is waited for a little.
      const verdict = turn.verdict;
      // A question by the word rules may be a complaint ("So why did you not respond to that?"): its sound of thinking
      // waits for the understanding.
      const sure = verdict !== undefined && verdict.confidence >= SURE && verdict.kind !== 'question';
      const settled = verdict !== undefined && verdict.kind !== 'no_words' && (verdict.by === 'model' || sure || !turn.understood);
      if (!settled) {
        if (++checks <= 4) call.fillerTimer = this.timer(call, 'filler', FILLER_RECHECK_MS, due);
        return;
      }
      const kind = fillerFor(verdict);
      if (!kind || turn.ackOwed || (kind === 'turn' && CONFIRMING.has(call.state?.nextAction ?? ''))) return;
      const reply = call.reply;
      if (reply && reply.turn === turn.turn && reply.text && OPENS_WITH_ACK.test(reply.text)) return;
      this.playFiller(call, kind, turn);
    };
    call.fillerTimer = this.timer(call, 'filler', FILLER_AFTER_MS, due);
    call.stalls = 0;
    this.armStall(call, turn);
  }

  /** Nothing of the reply heard well after the turn ended: a stall line; past the limit, the call is given up. */
  private armStall(call: CascadeCall, turn: Turn): void {
    if (call.stallTimer) clearTimeout(call.stallTimer);
    call.stallTimer = this.timer(call, 'stall', REPLY_STALL_MS, () => {
      call.stallTimer = null;
      if (call.current !== turn || turn.times.voiceFirstAudioAt !== undefined || call.closed || call.ending) return;
      if (!call.reply?.busy && !call.extraction) return;
      call.stalls += 1;
      if (call.stalls >= REPLY_STALL_LIMIT) {
        this.fail(call, `no reply ${(REPLY_STALL_MS * call.stalls) / 1000}s after the turn`);
        return;
      }
      this.playFiller(call, 'stall');
      this.armStall(call, turn);
    });
  }

  private clearFiller(call: CascadeCall): void {
    if (call.fillerTimer) clearTimeout(call.fillerTimer);
    call.fillerTimer = null;
    if (call.stallTimer) clearTimeout(call.stallTimer);
    call.stallTimer = null;
  }

  /** The reply on its way that the caller has heard none of is given up: a newer turn is being answered. */
  private dropUnheard(call: CascadeCall): void {
    const reply = call.reply;
    if (!reply || reply.kind === 'goodbye' || reply.kind === 'greeting') return;
    const item = itemOf(call.playback, reply.itemKey ?? reply.id);
    if (item && item.bytesPlayed > 0) return;
    if (reply.text) call.unheard = reply.text;
    this.hush(call, reply);
    reply.busy = false;
    this.toPlayback(call, { type: 'response.dropped', responseId: reply.id });
    call.history.heard(reply.id, '');
    if (call.reply === reply) call.reply = null;
  }

  /**
   * A reply the caller is not to hear any more of: its voice is stopped and nothing more of it is said. Its model
   * request is not aborted: it runs to its end so that its saves, which come after its words, still land (replayed
   * call 7a0baa79: "Thanks, Michael" was cut off by the caller, and the name with it).
   */
  private hush(call: CascadeCall, reply: Reply): void {
    reply.silenced = true;
    call.voice?.cancel(reply.id);
  }

  /** Stops everything not yet heard: the voice, and Twilio's buffer. What was stopped comes back, settled. */
  private stopSpeaking(call: CascadeCall, reason: StopReason): ReplySettledEffect[] {
    const reply = call.reply;
    if (reply && reply.busy) this.hush(call, reply);
    const effects = this.toPlayback(call, { type: 'stop', reason });
    return effects.filter((effect): effect is ReplySettledEffect => effect.type === 'reply.settled');
  }

  /* ------------------------------------------------------------------------ */
  /*  The voice, and playback                                                 */
  /* ------------------------------------------------------------------------ */

  private voiceAudio(call: CascadeCall, id: string, audio: Buffer): void {
    const reply = call.replies.get(id);
    if (!reply || call.closed) return;
    if (reply.times) reply.times.voiceFirstAudioAt ??= Date.now();
    // An earlier reply still coming from the voice: this one waits its turn (item 17).
    const waiting = call.waitingAudio.get(id);
    if (waiting || this.streamingBefore(call, reply)) {
      if (waiting) waiting.push(audio);
      else {
        call.waitingAudio.set(id, [audio]);
        call.journal?.output('cascade', 'audio waits', { reply: id, behind: this.streamingBefore(call, reply)?.id });
      }
      return;
    }
    if (reply.times) reply.times.voiceFirstAudioAt ??= Date.now();
    // A reply that begins while the caller is talking: the floor watches it from its first instant.
    const talkingNow = isCallerTalking(call.floor) || isSounding(call.floor);
    if (((talkingNow && (!isHeld(call.floor) || holdPhase(call.floor) === 'watching')) || (!talkingNow && isCallerSpeaking(call.floor) && holdPhase(call.floor) === null)) && (itemOf(call.playback, id)?.bytesReceived ?? 0) === 0) {
      this.toFloor(call, { type: 'reply.begins' });
    }
    this.toPlayback(call, { type: 'audio.received', key: id, responseId: id, bytes: audio.length, open: Boolean(call.streamSid) && call.socket.readyState === call.socket.OPEN, ...this.awaited(call) }, audio);
  }

  /** An earlier reply, not stopped, whose audio the voice is still making: a later reply's audio waits for it. */
  private streamingBefore(call: CascadeCall, reply: Reply): Reply | undefined {
    return replyStillComing(call.replies.values(), reply, (id) => itemOf(call.playback, id));
  }

  /** Audio that waited for an earlier reply: sent, in order, for every reply no longer behind one. */
  private sendWaitingAudio(call: CascadeCall): void {
    for (const [id, pieces] of [...call.waitingAudio]) {
      const reply = call.replies.get(id);
      if (!reply || reply.silenced || call.closed) {
        call.waitingAudio.delete(id);
        continue;
      }
      if (this.streamingBefore(call, reply)) continue;
      call.waitingAudio.delete(id);
      for (const piece of pieces) this.voiceAudio(call, id, piece);
      // Its voice finished while it waited: done now that its audio is in.
      if (!reply.busy && reply.waitedDone) {
        reply.waitedDone = false;
        this.voiceDone(call, id);
      }
    }
  }

  private voiceDone(call: CascadeCall, id: string): void {
    const reply = call.replies.get(id);
    // Its audio is still waiting behind an earlier reply's: done once that audio is sent.
    if (reply && call.waitingAudio.has(id)) {
      reply.busy = false;
      reply.waitedDone = true;
      return;
    }
    if (reply) reply.busy = false;
    this.toPlayback(call, { type: 'response.done', responseId: id });
    if (reply && !itemOf(call.playback, id) && !reply.itemKey) {
      // Nothing of it ever came: it leaves no trace.
      call.history.heard(id, '');
      call.replies.delete(id);
      if (call.reply === reply) call.reply = null;
      this.checkIdle(call);
    }
  }

  /** The voice failed an utterance: once more, then the call ends through the after-stream apology, with a callback. */
  private voiceFailed(call: CascadeCall, id: string, error: Error): void {
    const reply = call.replies.get(id);
    if (!reply || call.closed) return;
    this.logger.warn(`Call ${call.callId}: the voice failed on ${id}: ${error.message}`);
    if (reply.times) (reply.times.broke ??= []).push({ layer: 'voice', what: `failed: ${error.message}` });
    if (reply.voiceRetries > 0 && reply.text && !itemOf(call.playback, id)?.bytesReceived) {
      reply.voiceRetries -= 1;
      call.voice?.speak(id, voicedDigits(reply.text));
      if (reply.ended) call.voice?.end(id);
      return;
    }
    this.fail(call, `the voice failed (${error.message})`);
  }

  /** What playback needs to know of the turn waiting for its reply. */
  private awaited(call: CascadeCall): { turnEndedAt: number | null; lastSoundAt: number | null; replies: readonly string[] } {
    const turn = call.current;
    const reply = call.reply;
    const waiting = turn && turn.times.voiceFirstAudioAt === undefined;
    return { turnEndedAt: waiting ? turn.endedAt : null, lastSoundAt: waiting ? turn.lastSoundAt : lastSoundAt(call.floor), replies: reply && turn && reply.turn === turn.turn ? [reply.id] : [] };
  }

  private toPlayback(call: CascadeCall, event: Timeless<PlaybackEvent>, arriving?: Buffer): PlaybackEffect[] {
    const { state, effects } = playbackStep(call.playback, { ...event, at: Date.now() } as PlaybackEvent);
    call.playback = state;
    for (const effect of effects) this.afterPlayback(call, effect, arriving);
    // A reply done or stopped may be the one later audio waits behind.
    if (call.waitingAudio.size > 0 && (event.type === 'response.done' || event.type === 'stop' || event.type === 'teardown')) this.sendWaitingAudio(call);
    return effects;
  }

  private afterPlayback(call: CascadeCall, effect: PlaybackEffect, arriving: Buffer | undefined): void {
    switch (effect.type) {
      case 'audio.keep': {
        if (!arriving) return;
        const pieces = call.audio.get(effect.key);
        if (pieces) pieces.push({ from: effect.from, data: arriving });
        else call.audio.set(effect.key, [{ from: effect.from, data: arriving }]);
        return;
      }
      case 'audio.send': {
        if (spokeOverSilence(call.floor) && itemOf(call.playback, effect.key)?.synthetic === false) this.toFloor(call, { type: 'reply.sent' });
        const frame = this.audioOf(call, effect.key, effect.from, effect.to);
        const replyId = call.recordings.get(effect.key) ?? effect.key;
        const reply = call.replies.get(replyId);
        if (reply?.times && effect.from === 0) reply.times.firstFrameAt ??= Date.now();
        // A reply to a turn has begun to reach the caller: the turns up to it are answered.
        if (reply && reply.turn > 0 && reply.kind !== 'filler' && call.unansweredFrom && call.unansweredFrom.turn <= reply.turn && !call.turns.get(`t${reply.turn}`)?.fragment) call.unansweredFrom = null;
        call.journal?.output('twilio', 'media', { item: effect.key, bytes: frame.length });
        call.sentAudio?.push(frame);
        this.send(call, { event: 'media', streamSid: call.streamSid, media: { payload: frame.toString('base64') } });
        return;
      }
      case 'mark.send':
        call.journal?.output('twilio', 'mark', { name: effect.name });
        this.send(call, { event: 'mark', streamSid: call.streamSid, mark: { name: effect.name } });
        return;
      case 'audio.clear':
        if (!call.streamSid) return;
        call.journal?.output('twilio', 'clear', {});
        this.send(call, { event: 'clear', streamSid: call.streamSid });
        return;
      case 'rewind.due':
        this.toPlayback(call, { type: 'rewind' });
        return;
      case 'audio.forget':
        call.audio.delete(effect.key);
        return;
      case 'timing.replyReached':
        this.clearFiller(call);
        if (effect.afterLastSoundMs !== undefined) this.toFloor(call, { type: 'wait.over' });
        return;
      case 'reply.settled':
        this.settled(call, effect);
        return;
      case 'idle.check':
        this.checkIdle(call);
        return;
      default:
        return;
    }
  }

  private audioOf(call: CascadeCall, key: string, from: number, to: number): Buffer {
    const pieces = call.audio.get(key);
    let last = pieces?.[pieces.length - 1];
    if (pieces && last && pieces.length > 1 && from < last.from) {
      last = { from: pieces[0]!.from, data: Buffer.concat(pieces.map((piece) => piece.data)) };
      call.audio.set(key, [last]);
    }
    if (!last) return Buffer.alloc(0);
    return last.data.subarray(from - last.from, to - last.from);
  }

  /** Something the receptionist said is final: what the caller heard of it goes to the history and the transcript. */
  private settled(call: CascadeCall, item: ReplySettledEffect): void {
    const replyId = call.recordings.get(item.key) ?? item.key;
    call.recordings.delete(item.key);
    const reply = call.replies.get(replyId);
    // A line the voice made no sound of was never heard, however it ended (rehearsal f1: "Where are you right now?" came
    // back with no audio, settled as heard, and was counted as asked).
    const heard = item.bytesReceived === 0 && !item.synthetic ? '' : item.stopped ? heardPortion(item.text, item.bytesPlayed, item.bytesReceived) : item.text;
    if (reply) {
      call.history.heard(reply.id, reply.kind === 'filler' ? '' : heard);
      if (reply.kind === 'model' && heard) call.lastHeard = heard;
      if (heard && APOLOGY.test(heard)) call.saidSorry = true;
      if (reply.kind !== 'filler' && heard) call.lastSaid = heard;
      if (reply.kind !== 'filler' && heard) for (const sentence of heard.match(/[^.!?]+[.!?]+/g) ?? []) call.saidSentences.add(sameWords(sentence));
      if (reply.kind !== 'filler' && heard && questionIn(heard)) call.lastQuestion = questionIn(heard)!;
      call.replies.delete(replyId);
      if (call.reply === reply) call.reply = null;
      if (item.stopped === 'stale' && reply.text) call.unheard ||= reply.text;
    }
    // Every question wording heard, word for word: none is said a second time (item 12). Not the read-back's own
    // question or the check on a quiet line, which are said as often as they are due.
    if (heard && reply && reply.kind !== 'filler') {
      for (const question of questionsIn(heard)) {
        if (question.text === READ_BACK_QUESTION || question.text === SILENCE_CHECK_LINE || question.topics.includes('details')) continue;
        call.heardWordings.add(sameWords(question.text));
        // Said with their own word for it, the wording is heard all the same (`theirVehicle`).
        call.heardWordings.add(sameWords(question.text.replace(/\bthe (?:truck|van|minivan|suv|motorcycle|motorhome|rv|bus|trailer)\b/i, 'the car')));
      }
    }
    // The record of what they were asked, for when they ask.
    if (heard && reply && reply.kind !== 'filler') {
      for (const question of questionsIn(heard)) {
        for (const topic of question.topics) {
          const about = topic === 'vehicle' && /\byear\b/i.test(question.text) ? 'year' : topic;
          if (SIMPLE[about] && call.asks.at(-1) !== about) call.asks.push(about);
        }
      }
    }
    // The questions the caller heard, counted as asked by their topics (brief G): not what the clerk planned, what was said.
    if (heard && reply && reply.kind !== 'filler') {
      const topics = [...new Set(questionsIn(heard).flatMap((question) => question.topics))];
      // Model-led: what the caller has now been asked, for the chances they have had to answer it (`fairChances`). A
      // question about nothing the clerk knows still takes the place of the one before it: their next words answer it.
      if (this.settings.lead === 'model' && reply.kind !== 'greeting' && (topics.length > 0 || heard.includes('?'))) {
        call.askedTopics = call.askedOnTurn === reply.turn ? [...new Set([...call.askedTopics, ...topics])] : topics;
        call.askedOnTurn = reply.turn;
      }
      if (topics.length > 0) {
        // After a line that only asked back, complained or chatted, the question put again is not one more ask (A1).
        // Heard, but no fair chance to answer was had if the turn before it asked, complained or greeted (item 11).
        const from = [...call.turns.values()].find((one) => one.turn === reply.turn);
        const uncounted = reply.turn > 0 && noFairChance(from?.verdict);
        // The greeting is not an ask, and a question put again after a check of the line was no chance to answer it:
        // neither is counted, as an ask or as a hearing (item 7; real call 2eb47190 gave up on what they needed after
        // two checks of the line).
        const lineCheck = reply.turn > 0 && from?.verdict?.kind === 'line_check' && from.verdict.answered === null;
        const notAnAsk = lineCheck || from?.confused === true;
        if (reply.kind !== 'greeting') for (const topic of topics) call.heardTopics.add(topic);
        call.journal?.output('cascade', 'asked', { reply: reply.id, turn: reply.turn, topics, ...(uncounted ? { uncounted } : {}), ...(notAnAsk ? { notAnAsk } : {}) });
        if (!notAnAsk) void this.operate(call, { kind: 'question_heard', topics, ...(uncounted ? { uncounted } : {}), ...(reply.kind === 'greeting' ? { greeting: true } : {}) } as IntakeOperation, { callerTurn: reply.turn > 0 ? reply.turn : call.turnCount });
      }
    }
    if (heard && call.businessId && call.callId) {
      const text = item.stopped && item.stopped !== 'stale' ? `${heard} [interrupted]` : heard;
      const { businessId, callId } = call;
      // The greeting is in the transcript already, written as the call started: once (item 4).
      if (reply?.kind !== 'greeting') void this.enqueue(call, () => call.services.callSession.appendAiTranscriptLine(businessId, callId, text)).catch(() => undefined);
      void this.logEvent(call, CallEventType.AI_RESPONSE, { text: item.text, heard, stopped: item.stopped, heardMs: item.heardMs, audioMs: item.audioMs, kind: reply?.kind ?? 'filler', turn: reply?.turn ?? call.turnCount, pipeline: 'cascade', ...(reply?.part ? { part: true } : {}) });
    }
    if (reply?.times && reply.turn > 0) this.recordTiming(call, reply);
    if (reply?.kind === 'goodbye' && item.stopped === 'interrupted' && call.cut?.goodbye && !call.closed) {
      // A sound cut the goodbye: the line is not put down on half of it. Said again if no words come of the sound
      // (`sayCutAgain`); if the caller did speak, their line is read and the call ends (`runTurn`).
      call.hangUpAfterTurn = true;
      return;
    }
    if (reply?.kind === 'goodbye') {
      // The caller is still talking as the goodbye ends: their line is waited for (a few seconds at most) and read for
      // a detail the call lacks before the line is put down (item 4).
      if (!call.closed && (isCallerSpeaking(call.floor) || isSounding(call.floor))) {
        call.journal?.output('cascade', 'goodbye over the caller', { waitMs: LAST_WORDS_WAIT_MS });
        call.hangUpAfterTurn = true;
        call.goodbyeTimer = this.timer(call, 'last words', LAST_WORDS_WAIT_MS, () => this.hangUp(call));
        return;
      }
      this.hangUp(call);
      return;
    }
    this.checkIdle(call);
  }

  /** The turns nothing was ever said to, recorded as the call ends: a turn lost is a turn that failed too. */
  private recordUnanswered(call: CascadeCall): void {
    for (const turn of call.turns.values()) if (turn.turn > 0) this.recordTiming(call, turn);
  }

  /** A turn's stages, once its first reply has settled: journalled, and kept for the call's medians. */
  private recordTiming(call: CascadeCall, of: Reply | Turn): void {
    const turn = [...call.turns.values()].find((one) => one.turn === of.turn);
    if (!turn || (turn.times as { recorded?: boolean }).recorded) return;
    (turn.times as { recorded?: boolean }).recorded = true;
    const from = turn.lastSoundAt;
    const since = (at: number | undefined) => (at === undefined ? undefined : Math.max(0, at - from));
    const t = turn.times;
    const stages: Stages = {
      turnEnd: since(turn.endedAt),
      sttFinal: since(t.sttFinalAt),
      wordsIn: since(t.wordsAt),
      clerkDone: since(t.clerkAt),
      verdictIn: since(t.verdictAt),
      modelAsked: since(t.modelAskedAt),
      modelFirstText: since(t.modelFirstTextAt),
      firstSentenceApproved: since(t.firstApprovedAt),
      voiceAsked: since(t.voiceAskedAt),
      voiceFirstAudio: since(t.voiceFirstAudioAt),
      firstFrameSent: since(t.firstFrameAt),
    };
    const slow = slowLayer(stages);
    const payload = {
      turn: turn.turn,
      pipeline: 'cascade',
      path: t.path,
      // Every stage below is counted from here: this, and they, are the moments themselves.
      lastSoundAt: new Date(from).toISOString(),
      ...(slow ? { slow } : {}),
      ...(t.broke ? { broke: t.broke } : {}),
      fromLastSoundMs: {
        ...stages,
      },
      ...(t.ackAt !== undefined ? { ackPlayed: since(t.ackAt) } : {}),
      ...(t.early ? { early: t.early } : {}),
      ...(t.extractWaitMs !== undefined ? { extractWaitMs: t.extractWaitMs } : {}),
      ...(t.regenerated ? { regenerated: true } : {}),
      ...(t.fallback ? { fallback: true } : {}),
      ...(t.firstFrameAt !== undefined ? { stored: Boolean(t.stored) } : {}),
      words: t.words ?? '',
    };
    call.timings.push(payload);
    call.journal?.output('cascade', 'timing', payload);
    void this.logEvent(call, CallEventType.TURN_TIMING, payload);
    if (slow) this.logger.warn(`Call ${call.callId} turn ${turn.turn}: first sound after ${stages.firstFrameSent} ms; slowest was ${LAYER_NAME[slow.layer]}, ${slow.ms} ms`);
  }

  /* ------------------------------------------------------------------------ */
  /*  Quiet, health and the end                                               */
  /* ------------------------------------------------------------------------ */

  /** Nothing playing, nothing on its way, the caller quiet: the wait for them is timed. */
  private checkIdle(call: CascadeCall): void {
    if (call.closed || call.ending) return;
    if (overlapsWaiting(call.floor)) this.overlapCheck(call, false);
    if (isPlaying(call.playback) || call.reply?.busy || isCallerSpeaking(call.floor) || isHeld(call.floor) || call.silenceTimer) return;
    const patient = isAskingForTime(call.lastWords);
    call.silenceTimer = this.timer(call, 'silence', patient ? PATIENT_NO_INPUT_MS : NO_INPUT_MS, () => this.silence(call));
  }

  private clearSilence(call: CascadeCall): void {
    if (call.silenceTimer) clearTimeout(call.silenceTimer);
    call.silenceTimer = null;
  }

  /** The caller has said nothing for a while: "Still there?", until the clerk says the call is over. */
  private async silence(call: CascadeCall): Promise<void> {
    call.silenceTimer = null;
    if (call.closed || call.ending || isPlaying(call.playback) || call.reply?.busy) return;
    call.lastWords = '';
    const turns = call.turnCount;
    const result = await this.operate(call, { kind: 'silence' });
    if (call.closed || call.ending) return;
    // A call is promised only if the end made a lead or a call back (real call abfbb3e4: promised with nothing made).
    const made = result?.output.leadCreated === true || result?.output.callbackCreated === true || jobExists(call.state);
    if (result?.ended) return this.goodbye(call, made ? SILENCE_GOODBYE_LINE : SILENCE_GOODBYE_NOTHING_LINE);
    // They spoke while the intake counted the quiet: no check-in over them (audit).
    if (call.turnCount !== turns || isCallerSpeaking(call.floor) || isSounding(call.floor)) return;
    // The intake could not count it: the call counts for itself, and lets a quiet caller go (audit).
    if (!result && ++call.silenceChecks > SILENCE_CHECKS_WITHOUT_INTAKE) return this.goodbye(call, jobExists(call.state) ? SILENCE_GOODBYE_LINE : SILENCE_GOODBYE_NOTHING_LINE);
    this.sayLine(call, SILENCE_CHECK_LINE, 'line', call.turnCount);
  }

  /** Once a second: Deepgram's health, journalled; a stall caught and a new connection opened; a transcriber gone for good ends the call. */
  private armHealth(call: CascadeCall): void {
    call.healthTimer = this.timer(call, 'sttHealth', STT_HEALTH_MS, () => {
      call.healthTimer = null;
      const live = call.liveWords;
      if (call.closed || !live) return;
      const health = live.health();
      call.journal?.input('stt', 'health', { ...health, callerMs: call.callerAudioMs });
      if (live.down) {
        // Its connection failed or closed: Deepgram is the only ears, so it is opened again (at most every few seconds).
        if (Date.now() - call.lastReviveAt >= REVIVE_EVERY_MS) {
          call.lastReviveAt = Date.now();
          live.revive(this.recentFrames(call));
          this.logger.warn(`Call ${call.callId}: the transcriber's connection is down; opening it again (${live.reconnects})`);
        }
      } else if (!live.isStalled && live.stallSeen) this.reconnect(call, health.backlogBytes !== null && health.backlogBytes > STALL_BACKLOG_BYTES ? 'backlog' : 'behind');
      else if (live.retryDue) this.reconnect(call, 'not caught up');
      if (live.isStalled || !live.listening) call.stalledSince ??= Date.now();
      else {
        call.stalledSince = null;
        call.lineCutSaid = false;
      }
      // Stalled past waiting while the caller is speaking to us: we cannot hear them.
      if (call.stalledSince !== null && Date.now() - call.stalledSince >= STALL_GIVE_UP_MS && isCallerSpeaking(call.floor)) void this.cannotHear(call);
      this.armHealth(call);
    });
  }

  private reconnect(call: CascadeCall, why: string): void {
    const live = call.liveWords;
    if (!live || call.closed) return;
    live.stalled();
    live.reconnect(this.recentFrames(call));
    this.logger.warn(`Call ${call.callId}: the transcriber has stalled (${why}); connecting again (${live.reconnects})`);
  }

  /** The caller's last 1.5 s of audio: what a new transcriber connection is sent first. */
  private recentFrames(call: CascadeCall): Array<{ frame: Buffer; atMs: number }> {
    // From where the stalled connection last got to, if that is further back (it may have stalled before the caller
    // began), within the audio kept: never less than the last `STALL_REPLAY_MS` (fuzz seed 815: "I'm at 5532" was said
    // between the stall and the replay's start, and no connection was ever sent it).
    const heard = call.liveWords?.heardThrough() ?? null;
    let from = call.callerAudioMs - STALL_REPLAY_MS;
    if (heard !== null) from = Math.min(from, Math.max(heard - STALL_REPLAY_MARGIN_MS, call.callerAudioMs - STALL_REPLAY_MAX_MS));
    return call.frames.filter((kept) => kept.atMs >= from).map((kept) => ({ frame: kept.frame, atMs: kept.atMs }));
  }

  private async teardown(call: CascadeCall): Promise<void> {
    if (call.closed) return;
    call.closed = true;
    this.dropAhead(call);
    for (const timer of [call.silenceTimer, call.fillerTimer, call.stallTimer, call.limitTimer, call.startTimer, call.goodbyeTimer, call.healthTimer]) if (timer) clearTimeout(timer);
    for (const timer of call.floorTimers.values()) clearTimeout(timer);
    call.floorTimers.clear();
    this.stepFloor(call, { type: 'teardown', at: Date.now() });
    call.reply?.abort.abort();
    this.toPlayback(call, { type: 'teardown' });
    // Saves held from a half answer the caller never finished: made, so nothing they said is lost.
    this.releaseHeld(call, { turn: Number.MAX_SAFE_INTEGER } as Turn, null);
    // And its words go in the transcript as they were heard (fuzz seed 940: "It's", then the caller hung up).
    this.writeDownHalves(call, { turn: 0 } as Turn, { turn: Number.MAX_SAFE_INTEGER } as Turn);
    const characters = call.voice?.characters ?? 0;
    call.voice?.close();
    call.liveWords?.close();
    call.ownModels?.close();
    try {
      if (call.businessId && call.callId) {
        const { businessId, callId } = call;
        this.recordUnanswered(call);
        const replyAfter = call.timings.map((one) => (one.fromLastSoundMs as Record<string, number | undefined>).firstFrameSent).filter((ms): ms is number => typeof ms === 'number');
        await this.logEvent(call, CallEventType.AI_USAGE, {
          pipeline: 'cascade',
          transcriber: { name: this.transcriber?.name ?? null, minutes: Math.round((call.callerAudioMs / 60_000) * 100) / 100 },
          model: { name: this.model.name, requests: call.usage.modelRequests, inputTokens: call.usage.inputTokens, cachedInputTokens: call.usage.cachedInputTokens, outputTokens: call.usage.outputTokens },
          voice: { name: this.voice.name, characters },
          callerTurns: call.turnCount,
          ...(median(replyAfter) !== null ? { lastSoundToFirstFrameMs: { median: median(replyAfter), count: replyAfter.length } } : {}),
        });
        const input = call.failure && !call.ending ? ({ kind: 'PROVIDER_ERROR', message: call.failure } as const) : ({ kind: 'HANGUP' } as const);
        await this.enqueue(call, () => call.services.callSession.handleEvent(businessId, callId, input, { phrase: false, trace: { endedBy: call.failure ? 'failure' : call.ending ? 'receptionist' : 'caller hung up', pipeline: 'cascade' } } as never));
        await this.endOfCall(call, businessId, callId);
      }
    } finally {
      this.handOver(call);
    }
  }

  /**
   * The end-of-call pass (C8, `end-of-call.ts`): the reliable model reads the whole transcript once and gives the final
   * details with the words for each; where they differ from the saves, the lead keeps both and the field is marked for a
   * human. Never fails the call's close: it is given `END_OF_CALL_MS`, and an error is only logged. Off with
   * CASCADE_END_OF_CALL=off, and where the call session does not offer it (the simulator's).
   */
  private async endOfCall(call: CascadeCall, businessId: string, callId: string): Promise<void> {
    const session = call.services.callSession;
    if (!session.endOfCallRecord || !session.recordEndOfCallCheck || process.env.CASCADE_END_OF_CALL === 'off') return;
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), END_OF_CALL_MS);
    try {
      const record = await session.endOfCallRecord(businessId, callId);
      call.usage.modelRequests += 1;
      const check = await endOfCallPass(this.checkModel, record, abort.signal);
      call.journal?.output('cascade', 'end of call', check ? { details: check.details, unquoted: check.unquoted, differences: check.differences } : { none: true });
      if (check) await session.recordEndOfCallCheck(businessId, callId, check);
    } catch (error) {
      call.journal?.output('cascade', 'end of call failed', { error: describe(error) });
      this.logger.warn(`Call ${callId}: the end-of-call pass failed: ${describe(error)}`);
    } finally {
      clearTimeout(timer);
    }
  }

  private handOver(call: CascadeCall): void {
    const journal = call.journal;
    if (!journal || !this.journalSink) return;
    try {
      const audio = call.callerAudio;
      const sent = call.sentAudio;
      call.callerAudio = null;
      call.sentAudio = null;
      const written = this.journalSink.write(journal, audio && audio.bytes > 0 ? audio.mulaw() : undefined, sent && sent.bytes > 0 ? sent.mulaw() : undefined);
      if (written) {
        written
          .then(() => this.keepAsTest(call, journal))
          .catch((error: unknown) => this.logger.error(`Call ${call.callId}: its journal could not be kept: ${describe(error)}`));
      }
    } catch (error) {
      this.logger.error(`Call ${call.callId}: its journal could not be kept: ${describe(error)}`);
    }
  }

  /**
   * Every real call becomes a test (C9, `call-to-test.ts`): one that ended without a lead is kept, from its journal, as
   * scoreboard lines and a rehearsal persona. Only from a journal kept on disk; off with CASCADE_CALL_TESTS=off.
   */
  private keepAsTest(call: CascadeCall, journal: CallJournal): void {
    if (!(this.journalSink instanceof FileJournalSink) || process.env.CASCADE_CALL_TESTS === 'off') return;
    try {
      const kept = keepCallTest(join(this.journalSink.dir, defaultJournalFileName(journal)));
      if (kept) this.logger.log(`Call ${call.callId}: kept as a test, ${kept}`);
    } catch (error) {
      this.logger.warn(`Call ${call.callId}: could not be kept as a test: ${describe(error)}`);
    }
  }

  /** For tests and the simulator: the calls' recorded turn timings. */
  static timingsOf(call: unknown): Array<Record<string, unknown>> {
    return (call as CascadeCall).timings;
  }
}

export { bytesToMs };
