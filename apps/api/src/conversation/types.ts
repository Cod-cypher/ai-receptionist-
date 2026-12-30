/**
 * The conversation engine's internal contract.
 *
 * Nothing in this file imports NestJS, a database, or a provider SDK. The
 * reducer in `state-machine.ts` is a pure function over these types, which is
 * what makes the whole workflow testable without a phone, a model, or a socket.
 */

import type {
  BusinessFacts,
  CallEventType,
  CallOutcome,
  ConversationState,
  ExtractionResult,
  Requirement,
  RequirementId,
  SlotKey,
  SlotValues,
} from '@towai/shared';

/* -------------------------------------------------------------------------- */
/*  Context                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Everything the engine remembers about a call in progress.
 *
 * Serialised to Redis between turns, so it must stay JSON-safe: no Dates, no
 * class instances, no functions.
 */
export interface ConversationContext {
  state: ConversationState;
  values: SlotValues;

  /** Consecutive turns the customer said nothing intelligible. */
  unclearStreak: number;
  /** Consecutive no-input timeouts. */
  silenceStreak: number;
  /** How many times each requirement has been asked. Guards against loops. */
  askAttempts: Partial<Record<RequirementId, number>>;

  /** Total customer turns handled. Bounds runaway calls. */
  turnCount: number;
  /** FAQs answered so far; a caller who only wants FAQs never becomes a lead. */
  faqCount: number;

  /**
   * Set when the customer rejects the read-back summary. The next informative
   * utterance is treated as a correction rather than as new information.
   */
  awaitingCorrection: boolean;

  /**
   * The caller ID seeds `values.customerPhone`, so the phone requirement would
   * otherwise be satisfied the instant the call connects and never be confirmed.
   * Confirmation is tracked here rather than in the slot values.
   */
  phoneConfirmed: boolean;
  /** Set when the caller says the number they are calling from is not the best one. */
  phoneNeedsCollection: boolean;
  /**
   * The caller said no to the number they are calling from (cascade path only): it is never read back to them or
   * taken as confirmed, and a lead with no other number says so plainly (real call df64611e: refused, then read back).
   */
  callerIdRefused?: boolean;
  /**
   * The call is on the cascade path. Its stricter rules hang on this (`assessLocation`, `readBack`), so the older
   * pipelines' calls are read exactly as before.
   */
  cascade?: boolean;
  /**
   * Danger is read from the caller's line by the extraction request (cascade path, 10 December 2026), not by a single
   * word of it: the hazard word list is not run on spoken words, only on what has been saved (real call 2eb47190: "Crash
   * or a tow or something.", said in anger, was met with the safety line).
   */
  dangerRead?: boolean;
  /**
   * The caller heard the greeting's own question ("How can I help?") on the cascade path. It moves the wording of the
   * next question on, but it is not an ask: what they need is asked twice more before it is given up or put off
   * (10 December 2026, real call 2eb47190).
   */
  greetingHeard?: boolean;
  /**
   * The whole set of questions is asked (cascade path): is everyone safe, whatever the place; the one thing each kind of
   * help turns on (a spare for a flat, which fuel, where a tow goes); and the caller's number read out to be checked.
   */
  allQuestions?: boolean;
  /** Whether they have a usable spare, once they have said. */
  spare?: boolean;
  /** The fuel it takes, as they said it. */
  fuelKind?: string;
  /** Questions asked once that the caller's next line did not answer (it corrected or asked something): due once more. */
  reopened?: Partial<Record<string, number>>;
  /** A doubtful name was checked with the caller (cascade path, `doubtfulName` in intake.ts): never twice. */
  nameChecked?: boolean;

  /** Populated when the call is heading for a callback rather than a lead. */
  escalationReason: string | null;

  /**
   * A callback request has already been created for this call. Without this, a
   * caller who asks something unanswerable and later hangs up produced two
   * identical callbacks — and two WhatsApp messages to the operator.
   */
  callbackRaised: boolean;

  /** True once a lead or callback has been emitted; makes FINALIZE idempotent. */
  finalised: boolean;

  /**
   * Bumped whenever a slot value changes. Optional so contexts saved before it
   * existed still load.
   */
  fieldVersion?: number;
  /**
   * The `fieldVersion` the caller last had read back to them (realtime pipeline).
   * A confirmation only counts when nothing has changed since.
   */
  summaryVersion?: number;
  /** A lead was created for this call (realtime pipeline). */
  leadCreated?: boolean;

  // Realtime pipeline only. All optional so contexts saved before they
  // existed still load.

  /**
   * The vehicle's model year, four digits ("2016"), when the caller has said
   * it. Kept here, not among the slot values: the lead has no column for it,
   * and gets it as a line of its notes (`buildLeadNotes`). The read-back says
   * it with the vehicle ("the 2016 Hyundai Sonata"). Absent when they did not
   * say, or did not know: it is asked for once (`ASK_VEHICLE_YEAR`).
   */
  vehicleYear?: string;
  /** Where each saved value came from. Absent means stated by the caller. */
  fieldSources?: Partial<Record<SlotKey, FieldSource>>;
  /** Times the caller was asked to narrow down a partial location. */
  locationDetailAttempts?: number;
  /** The caller turn at which that was last asked, so one turn counts once. */
  locationDetailLastTurn?: number;
  urgency?: { level: 'high' | 'normal'; reasons: string[] };
  /**
   * The caller turn on which the model was told to acknowledge the urgency.
   * Told on that turn only: told on every turn, it said "I understand this is
   * urgent" three turns running on a real call.
   */
  urgencyNotedTurn?: number;
  /** A hazard was detected; `issuedAtTurn` is when the caller was told what to do. */
  safety?: { hazard: string; issuedAtTurn: number | null };
  /**
   * A question whose answer must come from the caller, not the model. A
   * confirmation only counts once the caller has spoken after it was asked.
   */
  pendingConfirmation?: PendingConfirmation | null;
  /**
   * Questions put to the caller to check a detail that was not clearly heard
   * (`CLARIFY_FIELD`): how many so far on this call, and the caller turn of
   * the last. A call has `MAX_CLARIFICATIONS_PER_CALL` of them and no more.
   */
  clarifications?: { count: number; turn: number };
  /**
   * What the judge (TypeSafe Jev) made of the location and the caller's last
   * words. Each is tagged with the text it judged, so a stale one is ignored.
   */
  judgments?: import('../integrations/judgment/judgment.interface').CallJudgments;
  /**
   * How many caller turns each thing has been asked on, and the last of them.
   * What stops the receptionist asking the same thing for ever: on a real
   * call it asked the caller to confirm a location four times running, after
   * they had said "yep" and "yes".
   */
  asked?: Record<string, { count: number; turn: number }>;
  /** The last plan put to the model, and the caller turn it was put on. */
  lastPut?: { action: string; turn: number };
  /**
   * The last plan put before the caller turn `lastPut` is on: what the caller
   * was answering on that turn. Kept because the plan for a turn is put as the
   * turn begins, before the caller's words on it are known.
   */
  answering?: { action: string; turn: number };
  /**
   * A name the caller gave in answer to the name question, read from their
   * words, kept in case nobody saves it. Used only if the call ends without
   * one (`finishCall`); while it goes on, the model's save is the one that counts.
   */
  heardName?: { name: string; said: string };
  /** For each thing asked, how many times the caller asked to hear it again and the try was not counted (`notCaught` in intake.ts). */
  notCaught?: Record<string, number>;
  /** How many times the caller has answered the question about their vehicle with "I don't know" (`vehicleNotKnown` in intake.ts). */
  vehicleNotKnown?: number;
  /**
   * The caller turn whose words have been read for what they settle
   * (`readWords` in intake.ts). A turn's words reach the intake twice: with
   * the read of the turn's state, before its reply is chosen, and again when
   * the line is written to the transcript. The readers that count something
   * count it once.
   */
  wordsReadOn?: number;
  /**
   * Every reading of every line the caller has spoken on this call, as the
   * lines reached the intake. A value the model saves as said must be borne
   * out by them (`unfoundedStated` in intake.ts): on real calls a tow was
   * saved after "Oh" and after "Thank you".
   */
  callerLines?: string[];
  /**
   * For each saved detail, the caller turn and the words it was saved from:
   * shown on the lead. Kept only where the pipeline asks for it
   * (`IntakeOptions.evidence`: VOICE_PIPELINE=cascade).
   */
  fieldEvidence?: Partial<Record<import('@towai/shared').SlotKey, { turn: number; words: string }>>;
  /**
   * Details the caller said they do not know, or are not sure of, when asked
   * for them (`callerUnsure` in intake.ts): not asked for again, and on the
   * lead as "caller unsure".
   */
  callerUnsure?: RequirementId[];
  /**
   * For each question, the caller turns on which it was put again after the
   * caller had asked or said something else, and so not counted as an ask
   * (`UNCOUNTED_LIMIT` in intake.ts). It moves the wording on all the same:
   * a question is never put twice in the same words.
   */
  talkedOver?: Record<string, number>;
  /**
   * Details whose question was set aside (cascade path, 9 December 2026): the caller complained of being asked the
   * same thing, or of the pace, so a different question is asked, and this one is picked up once more before the
   * read-back (`set_aside` in intake.ts).
   */
  setAside?: RequirementId[];
  /** The caller turn `talkedOver` was last counted on: once a turn, however often its state is read. */
  talkedOverTurn?: number;
  /**
   * An ask counted on a read of a turn's state that had no caller words with
   * it yet. When the words come and the state is read again with them, that
   * count is taken back and the ask is counted afresh, by what they said.
   */
  askedBlind?: { key: string; turn: number };
  /** What the caller asked that they were told the towing team would come back to them on. */
  callerAsked?: Array<import('./ready-answers').AskedAbout>;
  /** The caller said yes to the read-back (realtime pipeline). Absent on a lead made when the call ended first. */
  detailsConfirmed?: boolean;
}

export type FieldSource = 'stated' | 'inferred' | 'caller_id' | 'unsure';

export interface PendingConfirmation {
  kind: 'callback_number' | 'details';
  /** The details it covers; any change since makes it stale. */
  fieldVersion: number;
  /** The caller turn it was asked at. */
  callerTurn: number;
  /**
   * The caller spoke before the read-back had finished; this is as much of
   * it as they heard. The rest is read once more, after what they said has
   * been answered.
   */
  cutAfter?: string;
  /** The caller turn on which the model was told to finish a cut read-back. It is told on that turn only. */
  resumeTurn?: number;
  /**
   * The caller turn on which they said something in the read-back was wrong,
   * with no detail changed since (a change makes this read-back stale, and a
   * new one is put). A yes that follows is not a yes to these details.
   */
  correctedTurn?: number;
  /** The turn whose correction was of the callback number, read and said back by the clerk: not outstanding any more. */
  numberSettledTurn?: number;
}

export function initialContext(seed?: Partial<SlotValues>): ConversationContext {
  return {
    state: 'GREETING',
    values: { ...seed },
    unclearStreak: 0,
    silenceStreak: 0,
    askAttempts: {},
    turnCount: 0,
    faqCount: 0,
    awaitingCorrection: false,
    phoneConfirmed: false,
    phoneNeedsCollection: false,
    escalationReason: null,
    callbackRaised: false,
    finalised: false,
  };
}

/* -------------------------------------------------------------------------- */
/*  Turn input                                                                */
/* -------------------------------------------------------------------------- */

export type TurnInput =
  /** The call has just connected; produce the greeting. */
  | { kind: 'START' }
  /** The customer said something and it has been extracted and validated. */
  | {
      kind: 'UTTERANCE';
      transcript: string;
      extraction: ExtractionResult;
      accepted: SlotValues;
      rejected: Array<{ key: SlotKey; reason: string }>;
    }
  /** No speech within the no-input window. */
  | { kind: 'SILENCE' }
  /** The customer hung up. */
  | { kind: 'HANGUP' }
  /** A provider failed in a way the turn cannot recover from. */
  | { kind: 'PROVIDER_ERROR'; message: string }
  /** The call has run past its configured maximum length. */
  | { kind: 'MAX_DURATION' };

/* -------------------------------------------------------------------------- */
/*  Directive — what to say                                                   */
/* -------------------------------------------------------------------------- */

/**
 * The instruction handed to the language model for phrasing. The model chooses
 * words; it never chooses which directive it receives.
 */
/**
 * What the receptionist does after handling an interjection (an FAQ, an
 * apology). Carrying it on the directive means one spoken turn can answer a
 * question *and* return to intake, instead of stalling for a turn.
 */
export type Continuation =
  | { kind: 'ask'; requirement: Requirement }
  | { kind: 'summary'; summary: SummaryLine[] }
  | { kind: 'none' };

export type Directive =
  | { kind: 'GREET' }
  | { kind: 'ASK'; requirement: Requirement; attempt: number }
  /** The customer's answer did not fill the slot; ask again more concretely. */
  | { kind: 'REASK'; requirement: Requirement; attempt: number }
  /** They said the calling number is not the best one; take a different one. */
  | { kind: 'ASK_ALTERNATE_PHONE' }
  /** Speech arrived but meant nothing. */
  | { kind: 'DID_NOT_UNDERSTAND'; requirement: Requirement | null }
  /** Silence. */
  | { kind: 'PROMPT_AFTER_SILENCE'; requirement: Requirement | null }
  /** Answer drawn from configured business data, then continue intake. */
  | {
      kind: 'ANSWER_FAQ';
      question: string;
      /** The exact fact from configuration. The model may rephrase, not extend. */
      fact: string;
      then: Continuation;
    }
  /** Nothing configured covers the question; a callback is being raised. */
  | { kind: 'CANNOT_ANSWER'; question: string; then: Continuation }
  | { kind: 'CONFIRM_SUMMARY'; summary: SummaryLine[] }
  | { kind: 'ACKNOWLEDGE_CORRECTION'; requirement: Requirement | null }
  /** Out of scope, or repeated failure: promise a callback. */
  | { kind: 'ESCALATE'; reason: string }
  | { kind: 'CLOSE'; outcome: CallOutcome }
  /** Terminal, nothing more is said (customer already gone). */
  | { kind: 'SILENT_END' };

export interface SummaryLine {
  label: string;
  value: string;
}

/* -------------------------------------------------------------------------- */
/*  Effects — what to do                                                      */
/* -------------------------------------------------------------------------- */

/**
 * Side effects the engine requests. The reducer only describes them; the
 * orchestrator performs them, which keeps the reducer pure and lets tests assert
 * on intent rather than on database rows.
 */
export type Effect =
  | { type: 'CREATE_LEAD' }
  | { type: 'CREATE_CALLBACK'; reason: string }
  | { type: 'END_CALL'; outcome: CallOutcome; /** Why the call ended, for the event trail. */ reason?: string }
  | { type: 'LOG_EVENT'; event: CallEventType; payload?: Record<string, unknown> };

export interface TurnDecision {
  context: ConversationContext;
  directive: Directive;
  effects: Effect[];
}

/* -------------------------------------------------------------------------- */
/*  Engine configuration                                                      */
/* -------------------------------------------------------------------------- */

export interface FlowConfig {
  facts: BusinessFacts;
  /** The tenant's configured opening line, or null to use the default. */
  greeting: string | null;
  /** Fallback when the receptionist cannot help. */
  fallbackBehavior: 'callback' | 'emergency_contact';
  /** Re-asks for one requirement before giving up on it. */
  maxAskAttempts: number;
  /** Consecutive unintelligible turns before escalating. */
  maxUnclearStreak: number;
  /** Consecutive silences before ending the call. */
  maxSilenceStreak: number;
  /** Hard ceiling on customer turns. */
  maxTurns: number;
}

export const DEFAULT_FLOW_LIMITS = {
  maxAskAttempts: 3,
  maxUnclearStreak: 3,
  maxSilenceStreak: 2,
  maxTurns: 40,
} as const;
