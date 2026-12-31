/**
 * One cascade call as the gateway keeps it: the call, its turns, its replies and the times of their stages.
 * Moved from `telephony/twilio/cascade-voice.gateway.ts` as they were.
 */

import { CallSessionService } from '../../call-session/call-session.service';
import type { IntakeSnapshot } from '../../conversation/intake';
import type { NextActionPlan, Topic } from '../../conversation/next-action';
import { BusinessConfigService } from '../../modules/businesses/business-config.service';
import { newGauge, type GaugeState } from '../audio/speech-gauge';
import { CascadeHistory } from './history';
import type { Doubt, HeardField } from './hearing';
import type { Layer } from './stages';
import type { Meaning, Understanding } from './understanding';
import type { PromptFacts } from './business-facts';
import type { Verdict } from './verdict';
import type { NumberFix } from './phone-words';
import type {
  SaidBack,
  SaidBackKey,
} from './say-back';
import type { TextModelEvent } from './text-model';
import type { VoiceSession } from './voice';
import type { AskedAbout } from './slow-down';
import { CallerAudio } from '../realtime/journal/caller-audio';
import { CallJournal } from '../realtime/journal/call-journal';
import {
  initialFloor,
  type FloorState,
  type FloorTimer,
} from '../realtime/kernel/floor';
import { initialOwnTurns, type OpenedBy, type OwnTurnsState } from '../realtime/kernel/own-turns';
import {
  initialPlayback,
  type PlaybackState,
} from '../realtime/kernel/playback';
import { LiveWords } from '../realtime/live-words';
import type { FillerKind } from '../realtime/filler-bank';
import type { OwnTurnModels } from '../realtime/turn-models';
import type { MediaSocket } from '../telephony/twilio/media-socket';
import { StreamGate } from '../telephony/twilio/stream-gate';
import type { BegunEarly, EarlyReply, EarlySentence } from './early-request';
import type { OwnVoice } from './own-voice';
import type { PreparedVoice, VoiceAheadSession } from './voice-ahead';

export type Collaborators = {
  callSession: Pick<CallSessionService, 'applyIntakeOperation' | 'logCallEvent' | 'appendAiTranscriptLine' | 'handleEvent' | 'judgeCallerLine'> &
    Partial<Pick<CallSessionService, 'recordLateDetail' | 'endOfCallRecord' | 'recordEndOfCallCheck'>>;
  businessConfig: Pick<BusinessConfigService, 'load'>;
  gate?: Pick<StreamGate, 'admit'>;
};

export type OperationResult = Awaited<ReturnType<CallSessionService['applyIntakeOperation']>>;

/** One caller turn, as our detector ended it. */
export interface Turn {
  turn: number;
  /** CASCADE_STAY_ON_QUESTION: the question after its reply was led back to on a turn of chat: heard, not counted as a try at it. */
  bridge?: boolean;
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
  /** The ready answer owed to a question in this turn's words has been said, or the reply model has the turn (`owed`). */
  owedSaid?: boolean;
  /** Another place in this turn's words was not saved over the one heard clearly: that one is said back (`heldAsMisheard`). */
  placeKept?: boolean;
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
  /** CASCADE_REACT: the turn's words are settled and whole, so a reaction to them may be said (`reactNow`). */
  reactReady?: boolean;
  /** CASCADE_REACT: the reaction said on this turn, in the acknowledgement's place. */
  reacted?: string;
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
export interface ReadResult {
  name: string;
  result: OperationResult | null;
}

export type ReadKind = 'extract' | 'understand';

/** When each stage of a turn was done, on the clock: turn end, words in, clerk done, model's first text, first sentence approved, voice's first audio, first frame sent. */
export interface StageTimes {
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
  /** The reply's first audio was made ahead (CASCADE_VOICE_AHEAD): how long before it was wanted the voice was asked, at most the time it took to make. */
  voiceAheadMs?: number;
}

/** One thing the receptionist says: a reply of the model's, a line, the greeting, a goodbye. */
export interface Reply {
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
  /** Its first sentence's audio, if the voice was asked ahead for the early reply it is made from (CASCADE_VOICE_AHEAD). */
  prepared?: () => PreparedVoice | undefined;
}

export class CascadeCall {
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
  /** Sound isolation: the bar a sound must reach to be this caller's, worked out from the levels it was last read from (`soundBar`). */
  soundBar: { levels: readonly number[]; bar: number | null } | null = null;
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
  /** What has played to the line, and when, in the caller's audio clock: its echo is taken out of the caller's words (`own-voice.ts`). */
  ownVoice: OwnVoice = [];
  /** The own words already written in the journal as removed, so each is written once. */
  readonly ownNoted = new Set<string>();
  /** The reply begun at the latest turn's end, not yet adopted or given up (brief B). */
  early: EarlyReply | null = null;
  /** CASCADE_REACT: the reaction to the turn's words being written (`beginReaction`). */
  reaction: EarlySentence | null = null;
  /** CASCADE_REACT: the reply a reaction was said in, open until the clerk's line has been said after it (`sayText`). */
  reacting: Reply | null = null;
  /** CASCADE_REACT: the reactions said on this call, oldest first, and the turn of the last. */
  reactions: string[] = [];
  /** CASCADE_STAY_ON_QUESTION (`small-talk.ts`): chat turns in a row, the question open through them (with what was saved), and how often it was put. */
  chatRun = 0;
  /** What was saved as the caller's last turn opened. */
  savedAtTurn: string | null = null;
  chatQuestion: string | null = null;
  chatHearings = 0;
  /** The door has been left open in words once (`DOOR_LINE`). */
  doorSaid = false;
  lastReactionTurn: number | null = null;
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
  /** The reply begun in the quiet after the line, the turn still open (CASCADE_REPLY_AHEAD): kept at the turn's end if its request is the same. */
  aheadReply: { key: string; read: BegunEarly } | null = null;
  /** The last sound of listening played into a caller's pause, and the turn it was on (CASCADE_LISTENING_SOUNDS). */
  listened: { at: number; turn: number } | null = null;
  /** The voice session as it takes audio made ahead (CASCADE_VOICE_AHEAD); null with the setting off. */
  aheadVoice: VoiceAheadSession | null = null;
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
  /** The caller's words a place was kept against: an unsure hearing of another place, with a clear one saved (`heldAsMisheard`). */
  placeKeptWords = '';
  /** Times each ready answer (the arrival time, the price) has been said on this call: the second time in other words. */
  readonly readySaid = new Map<string, number>();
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
export type Timeless<E> = E extends unknown ? Omit<E, 'at'> : never;

/** The read-back has been said and its yes is awaited: the clerk's plan, or the call's status, says so. */
export function awaitingYes(call: CascadeCall): boolean {
  return call.plan?.action === 'AWAIT_CONFIRMATION' || call.state?.nextAction === 'AWAIT_CONFIRMATION' || call.state?.status === 'awaiting_confirmation';
}
