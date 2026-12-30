/**
 * The intake as facts and permitted actions, for a receptionist that runs its
 * own conversation.
 *
 * `reduce()` answers "what should be said next" for the templated pipelines.
 * The realtime model phrases its own replies, so it gets something different:
 * what is known, what is missing, and — from the priority engine — the one
 * thing it must do next. Every operation is pure, uses the same slot
 * validation and the same `finish()` as the state machine, and returns effects
 * for `CallSessionService` to execute, so a lead or callback is created exactly
 * as on every other pipeline.
 *
 * Confirmations are the backend's call, not the model's: a "yes" only counts
 * when the caller has spoken since the question was put to them. On a real
 * call the model read the details back and confirmed them itself in the same
 * breath; the caller turn counter comes from the audio, which the model cannot
 * fake.
 */

import {
  CallEventType,
  ConversationState,
  REQUIREMENTS,
  REQUIREMENTS_BY_ID,
  outstandingRequirements,
  validateSlots,
  type FaqTopic,
  type RequirementId,
  type SlotKey,
  type SlotValues,
} from '@towai/shared';

import type { CallJudgments, ConfirmationJudgment, JudgmentAsked, ServiceJudgment } from '../integrations/judgment/judgment.interface';
import {
  ANSWERED_FLOOR,
  CONFIRMATION_FLOOR,
  CORRECTION_FLOOR,
  MOVE_CONFIDENCE_FLOOR,
  NAMES_A_SERVICE,
  SERVICE_CONFIDENCE_FLOOR,
  SERVICE_LABEL,
} from '../integrations/judgment/typesafe-questions';
import {
  asksToHearAgain,
  borneOutBy,
  classifyCallerWords,
  comparable,
  givesDetail,
  nameIn,
  readYesNo,
  saysAskedAlready,
  saysDoesNotKnow,
  saysUnsure,
  spelledName,
} from '../integrations/realtime/caller-words';
import { wholeNumber } from '../integrations/cascade/phone-words';
import { resolveFaq } from './faq-resolver';
import { saysNoVehicle, writesNoVehicle } from './no-vehicle';
import { assessLocation, placeOnly, refineLocation, type LocationStatus, samePlace } from './location';
import {
  ASKED_ONCE,
  askKeys,
  confirmationOverdue,
  determineNextAction,
  locationSettled,
  readBack,
  type NextAction,
  type NextActionOptions,
  type NextActionPlan,
  type Topic,
  TOPIC_OF_REQUIREMENT,
  MAX_ASKS,
  MAX_LOCATION_DETAIL_ATTEMPTS,
} from './next-action';
import { ETA_ANSWER, PRICE_ANSWER, askedAbout, type AskedAbout } from './ready-answers';
import { helpThatFollows } from '../integrations/cascade/service-words';
import { assessRisk, hazardEvidence } from './risk';
import { mergeSlots } from './slot-merge';
import { finish, pointless } from './state-machine';
import type { ConversationContext, Effect, FieldSource, FlowConfig, SummaryLine } from './types';
import { readVehicle } from './vehicle-names';

export type IntakeStatus = 'collecting' | 'awaiting_confirmation' | 'submitted' | 'ended';

export interface IntakeSnapshot {
  status: IntakeStatus;
  collected: SlotValues;
  /** The vehicle's model year, when the caller has said it (`ConversationContext.vehicleYear`). */
  vehicleYear?: string;
  /** Required details still missing or too vague, in the order they are needed. */
  missing: RequirementId[];
  locationStatus: LocationStatus;
  phoneConfirmed: boolean;
  urgent: boolean;
  /** Acknowledge the urgency in this reply: only on the turn it is first noted. */
  acknowledgeUrgency: boolean;
  callbackRaised: boolean;
  /** The one thing to do next, decided here rather than by the model. */
  nextAction: NextAction;
  /** What it is about, when it is a question about one thing. */
  topic?: Topic;
  /**
   * Every detail still to get, in the order the towing team needs them, each
   * with how often the caller has heard it asked for. The model is given the
   * list and may ask for any of them, in its own words: `nextAction` is the
   * one the backend would ask for, not the only one allowed.
   */
  needed?: Array<{ topic: Topic; asked: number }>;
  /** Caller turns before this one on which the caller heard this question put, counted or not. */
  putBefore?: number;
  /**
   * The caller's words on this turn settled something by themselves, read
   * here before the reply was chosen (`readWords`): what, in a few words.
   * The required action already follows from it.
   */
  tookFromWords?: string[];
  ask: string;
  doNotAsk: Topic[];
  /** The lead was made without the caller's yes to the read-back: never "You're all set". */
  unconfirmed?: boolean;
  /** The question to ask in the same reply as the save, if the caller answers this ask (`NextActionPlan.ifAnswered`). */
  ifAnswered?: { topic: Topic; sample: string };
  readBack?: SummaryLine[];
  /**
   * Something the caller just said that wants an answer before the required
   * action: a complaint about the call, a question, or a check of the line.
   */
  callerSaid?: { kind: 'complaint' | 'question' | 'line_check'; text: string };
  /** Details saved that were not clearly heard: for the lead model's note (model-led mode). */
  unsure?: SlotKey[];
  /**
   * The caller spoke over the read-back: this is as much of it as they
   * heard. With `readBack`, what is left of it to say.
   */
  readBackHeard?: string;
}

export type IntakeOperation =
  | {
      kind: 'update';
      slots: Partial<Record<SlotKey, unknown>>;
      /** True: the number they are calling from is right. False: they want another. */
      callerIdConfirmed?: boolean | null;
      /** The vehicle's model year as the model sent it ("2016"). Not a slot: see `ConversationContext.vehicleYear`. */
      vehicleYear?: string;
      /** Fields the model filled in rather than heard ("Ford" from "Mustang"). */
      inferred?: SlotKey[];
      /** Fields the model is not sure it heard correctly. */
      unsure?: SlotKey[];
      /**
       * Fields whose values are what the caller's answer means to the question they were asked, not their words: "Yeah."
       * to "Is it a tow you need, or something else?" is a tow (the cascade path's understanding of a reply). Held to the
       * question, not to the words: never refused for not being said.
       */
      meant?: { keys: SlotKey[]; question: string };
    }
  /** `holdClose`: a read-back asked about too often does not end the call on this read; what the line means is still being read. */
  | { kind: 'state'; holdClose?: boolean }
  /** The question asked once that their last line did not answer (it put something right, or asked something). */
  | { kind: 'still_open'; action: string }
  /** What their answer to "do you have a spare?" meant, read by the model where no word rule knew it. */
  | { kind: 'spare'; has: boolean }
  | { kind: 'business_info'; topic: FaqTopic | null; question: string }
  /**
   * `disputed`: two settled transcripts of the caller's answer disagree on
   * whether it was a yes. The read-back is not taken as confirmed on such a
   * turn, whoever reports the yes: they are asked once more.
   */
  | { kind: 'complete'; callerConfirmed: boolean; disputed?: true; agreed?: true }
  /** The line corrected the callback number and nothing else, and the clerk has said the number back (real call 1cb61224). */
  | { kind: 'number_settled' }
  | { kind: 'callback'; reason: string }
  /**
   * The cascade path's understanding of a reply, where it closes the question asked the way the clerk's word rules do
   * for the words they know: "don't know" (`callerUnsure`), and no more of where they are (`locationDetailDeclined`).
   * "Not a clue, it's my wife's car." is read by the model, not the rules.
   */
  | { kind: 'understood'; answer: 'dont_know' | 'no_more' }
  | { kind: 'end'; reason?: string }
  | { kind: 'silence' }
  /**
   * `disputed`: another settled transcript of the same turn reads it
   * differently. `text` is still the line the call keeps, and what it says
   * of the caller's safety is still read from it; but no detail is taken
   * from its words alone (whether the vehicle moves, its year, a name).
   */
  | { kind: 'caller_speech'; text: string; disputed?: true; heard?: TurnHeard }
  /**
   * What the judge made of a caller line, arriving after the line itself.
   * The line is applied at once, by the rules, so the call never waits for
   * the judge; this folds the judgment in when it is ready.
   */
  /**
   * `disputed`: the line has two settled transcripts that differ, and the
   * judge read text, never the audio: it cannot say which was spoken.
   * `words`: a service the judge read from one of them is kept as not
   * clearly heard, and checked with the caller. `answer`: they also
   * disagree on whether the caller said yes or no, and a yes the judge
   * found is not acted on.
   */
  | { kind: 'judgment'; text: string; judgments: CallJudgments; asked?: JudgmentAsked[]; disputed?: 'words' | 'answer' }
  /**
   * The caller spoke over the read-back and it was stopped. `heard` is the
   * part that had played. Only the gateway knows this: it is what tracks
   * playback.
   */
  | { kind: 'read_back_cut'; heard: string }
  /**
   * A reply under `action` was stopped before the caller heard its question.
   * It was counted as asked when the plan was delivered; it was not asked.
   */
  | { kind: 'ask_unheard'; action: string }
  /**
   * The caller has heard the receptionist ask about these topics (the
   * questions in what played of a reply): each is counted as one ask, once a
   * turn. Used with `countAsksWhenHeard`, where planning a question does not
   * count it (the cascade path: the model may ask something else, or the
   * reply may never play).
   */
  | { kind: 'question_heard'; topics: Topic[]; uncounted?: boolean; greeting?: boolean }
  /** Model-led mode: the lead model checked the caller is safe in its own words, on this turn. */
  | { kind: 'safety_said' }
  /**
   * The caller complained of being asked the same thing, or of the pace (cascade path): the question on the table is
   * set aside, a different one is asked, and this one is picked up once more before the read-back.
   */
  | { kind: 'set_aside' }
  /** The caller says they never said it: the details are taken off the record, to be asked again (cascade path). */
  | { kind: 'retract'; fields: SlotKey[] }
  /**
   * The caller lost the thread on this question (cascade path): less of it will do (the kind of vehicle, the place as
   * it is). `giveUp`: plain words did not help either; it is left for the towing team.
   * `year`: it is the year that is put again, and the next line is read for it (`yearFromSpeech`).
   */
  | { kind: 'keep_simple'; topic: Topic; giveUp?: boolean; year?: boolean }
  /**
   * Details saved on the caller's latest turn turned out to rest on a turn
   * two settled transcripts disagree on (the second came after the save).
   * They are kept as not clearly heard from here: checked with the caller
   * once, and marked on the lead if never confirmed. `readings`: the two
   * transcripts, for the trail.
   */
  | { kind: 'heard_two_ways'; fields: SlotKey[]; readings: [string, string] }
  /**
   * Details just saved rest on words that were probably misheard (`hearing.ts` on the cascade path), asked once more
   * and still doubtful: kept as not clearly heard, so the read-back checks them and the lead says so. `why`: for the
   * trail.
   */
  | { kind: 'heard_unclearly'; fields: SlotKey[]; why: string };

/**
 * What a second transcriber made of a caller turn, beside the line the call
 * keeps (`caller_speech.text`, the session's own transcript): kept with the
 * line so that both readings can be looked at afterwards. A record, and
 * nothing decides from it here.
 */
export interface TurnHeard {
  /**
   * The session's own transcript of the turn, where the line kept is the
   * live transcriber's (AI_REALTIME_TRANSCRIPT=deepgram): the reading that
   * would otherwise be nowhere. Left out where the line kept is this one.
   */
  openai?: string;
  /** The live transcriber's words for the turn. */
  live: string;
  /** Settled, or still a running text when the line was written. */
  liveFinal: boolean;
  /** How sure it said it was, 0 to 1, on its own scale. */
  liveConfidence?: number;
  /** How its words were put to the turn: by where in the audio they lie, or by when they arrived. */
  placedBy?: 'audio' | 'arrival';
  /** Whose words the call went by for the turn. */
  source: 'openai' | 'live';
  /** Both readings settled, and different in substance. */
  disputed: boolean;
}

export interface IntakeOptions {
  defaultRegionPrefix?: string;
  /**
   * Caller turns so far, counted by the voice gateway from committed audio.
   * Falls back to the transcribed turns when absent (tests, non-voice callers).
   */
  callerTurn?: number;
  /**
   * What the caller said on this turn, as the voice gateway has it. With the
   * live transcriber a save can arrive before the judge has read the line.
   */
  callerSaid?: string;
  /** The other transcript of that turn, where two were made and they differ. */
  callerSaidOther?: string;
  /**
   * The caller's turn has been transcribed and has no words in it. With no
   * `callerSaid`, a save is then held to the words of the turns before it
   * (`unfoundedStated`); without this, their words are not known yet, and
   * nothing is held to them.
   */
  callerSaidNothing?: boolean;
  /** `callerSaid` is a live transcriber's running text, which it may still change: nothing is held to it. */
  callerSaidInterim?: boolean;
  /**
   * A turn of the call has no words known though the caller may have said
   * some: its transcript failed, never came, or was in another script, and no
   * live transcriber had it. A save the call's words do not bear out is then
   * kept as not clearly heard, not refused (`unfoundedStated`).
   */
  callerWordsMissing?: boolean;
  /**
   * Every reading the gateway has of every caller turn on the call. A turn's
   * line reaches the intake when it is written, and one whose reply was
   * overtaken, or whose transcript was lost, may not have been: its words
   * still bear out a save.
   */
  callerWordsSoFar?: readonly string[];
  /** Keep, for each detail saved, the turn and the words it came from (`ConversationContext.fieldEvidence`), for the lead. */
  evidence?: boolean;
  /**
   * The questions for details (ASK_*, the callback number, a check of an
   * unclear detail) are counted when the caller hears them (`question_heard`),
   * not when the plan is delivered. Read-backs and safety advice are counted
   * as before.
   */
  countAsksWhenHeard?: boolean;
  /**
   * The cascade path's own rules (VOICE_PIPELINE=cascade, December 2026): a location never takes the same piece
   * twice, and the others named where they are read. Off on the older pipelines, which behave as before.
   */
  cascade?: boolean;
  /** See `ConversationContext.dangerRead`. */
  dangerRead?: boolean;
  /** See `ConversationContext.allQuestions`. */
  allQuestions?: boolean;
  /**
   * The caller's line on this turn is a complaint, a check of the line or a question about the call itself: nothing is
   * saved from its words, and no hazard is read from them (10 December 2026, real call 2eb47190).
   */
  noDetails?: boolean;
  emergencyNumber?: string;
  knownAreas?: readonly string[];
  /**
   * What the judge made of this operation (see `judgeFor`), kept on the
   * context so later turns decide from it without asking again.
   */
  judgments?: CallJudgments;
  /** The questions put to the judge for this operation, for the event trail. */
  judged?: JudgmentAsked[];
}

export interface IntakeResult {
  context: ConversationContext;
  effects: Effect[];
  /** Returned to the model as the tool result. Facts only, never a script. */
  output: Record<string, unknown>;
  /** The call is over; the receptionist should say goodbye. */
  ended: boolean;
  /** What the receptionist must do now. */
  plan: NextActionPlan;
}

const log = (event: CallEventType, payload?: Record<string, unknown>): Effect =>
  payload ? { type: 'LOG_EVENT', event, payload } : { type: 'LOG_EVENT', event };

/** In requirement order; a vague location and an unconfirmed number count as missing. */
function missingRequirements(ctx: ConversationContext, plan: NextActionPlan): RequirementId[] {
  const outstanding = new Set(outstandingRequirements(ctx.values));
  return REQUIREMENTS.filter((r) => r.required)
    .sort((a, b) => a.order - b.order)
    .map((r) => r.id)
    .filter(
      (id) =>
        (outstanding.has(id) && !pointless(ctx, id)) ||
        (id === 'location' && !locationSettled(ctx, plan.location)) ||
        (id === 'customerPhone' && !ctx.phoneConfirmed),
    );
}

/**
 * A complaint, question or line check from the caller's latest turn or the
 * one before it. Older than that and the conversation has moved on.
 */
function callerSaid(ctx: ConversationContext, turn: number | undefined): IntakeSnapshot['callerSaid'] {
  const judged = ctx.judgments?.move;
  if (!judged || turn === undefined || judged.confidence < MOVE_CONFIDENCE_FLOOR) return undefined;
  if (judged.move !== 'complaint' && judged.move !== 'question' && judged.move !== 'line_check') return undefined;
  // A line with no English letters at all ("그런데 못 먹어.") is the transcriber
  // guessing at unclear audio, not words to answer: the model hears the audio
  // itself, and asked to answer the transcript it would answer a guess.
  if (!/[a-z]/i.test(judged.text)) return undefined;
  // Only a line known to have gone unanswered. The judgment of a line arrives
  // after the reply to it has been asked for, and the model hears the caller
  // itself: reminded without knowing this, it answered the same question on
  // the caller's next turn, when they had said "yes" to something else.
  if (judged.answered === undefined || judged.answered >= ANSWERED_FLOOR) return undefined;
  if (turn - judged.callerTurn > 2 || turn < judged.callerTurn) return undefined;
  // Told once. On any later turn the model has had its chance to answer.
  if (judged.deliveredTurn !== undefined && judged.deliveredTurn !== turn) return undefined;
  return { kind: judged.move, text: judged.text };
}

/** Caller turns before `turn` on which the plan's question was put: the asks counted, and the times it was put again uncounted (`talkedOver`). */
function putBefore(ctx: ConversationContext, plan: NextActionPlan, turn: number | undefined): number {
  const [key] = askKeys(plan, ctx.values);
  const asked = key ? ctx.asked?.[key] : undefined;
  if (!asked) return 0;
  const counted = turn !== undefined && asked.turn === turn ? asked.count - 1 : asked.count;
  return Math.max(0, counted) + (ctx.talkedOver?.[plan.action] ?? 0);
}

/** The question each missing detail is asked with, for its count of asks. The location's is its own, or the request for more of one that is saved. */
function askOf(ctx: ConversationContext, id: RequirementId): string {
  if (id === 'customerPhone') return ctx.phoneNeedsCollection || !ctx.values.customerPhone ? 'ASK_CALLBACK_NUMBER' : 'CONFIRM_CALLBACK_NUMBER';
  if (id === 'location') return ctx.values.location ? 'ASK_LOCATION_DETAIL' : 'ASK_LOCATION';
  const actions: Record<Exclude<RequirementId, 'customerPhone' | 'location'>, string> = {
    serviceType: 'ASK_SERVICE_TYPE',
    vehicle: 'ASK_VEHICLE',
    vehicleCondition: 'ASK_VEHICLE_CONDITION',
    vehicleMovable: 'ASK_VEHICLE_MOVABLE',
    customerName: 'ASK_CUSTOMER_NAME',
  };
  return actions[id];
}

/** The details still to get that have not been given up on or answered with "I don't know", in order, each with how often the caller has heard it asked. */
function stillNeeded(ctx: ConversationContext, plan: NextActionPlan, turn: number | undefined): Array<{ topic: Topic; asked: number }> {
  return missingRequirements(ctx, plan)
    .filter((id) => !plan.settled.includes(TOPIC_OF_REQUIREMENT[id]) || TOPIC_OF_REQUIREMENT[id] === plan.topic)
    .map((id) => {
      const action = askOf(ctx, id);
      const asked = ctx.asked?.[action];
      const counted = asked ? (turn !== undefined && asked.turn === turn ? asked.count - 1 : asked.count) : 0;
      // On the cascade path a question put again only because the caller talked of something else is no ask (`heardAsked`).
      return { topic: TOPIC_OF_REQUIREMENT[id], asked: Math.max(0, counted) + (ctx.cascade ? 0 : (ctx.talkedOver?.[action] ?? 0)) };
    });
}

/** What the caller has asked that the towing team must come back to them on. */
function withAsked(ctx: ConversationContext, asked: readonly AskedAbout[]): ConversationContext {
  const fresh = asked.filter((topic) => !ctx.callerAsked?.includes(topic));
  return fresh.length > 0 ? { ...ctx, callerAsked: [...(ctx.callerAsked ?? []), ...fresh] } : ctx;
}

/** The details saved as not clearly heard. */
function unsureOf(ctx: ConversationContext): SlotKey[] {
  return (Object.entries(ctx.fieldSources ?? {}) as Array<[SlotKey, FieldSource]>).filter(([key, source]) => source === 'unsure' && ctx.values[key] !== undefined).map(([key]) => key);
}

export function describeIntake(
  ctx: ConversationContext,
  plan: NextActionPlan = determineNextAction(ctx),
  /** The caller's current turn, when known. */
  turn?: number,
): IntakeSnapshot {
  let status: IntakeStatus = 'collecting';
  if (ctx.state === ConversationState.ENDED) status = ctx.leadCreated ? 'submitted' : 'ended';
  else if (plan.action === 'AWAIT_CONFIRMATION') status = 'awaiting_confirmation';
  const said = status === 'collecting' || status === 'awaiting_confirmation' ? callerSaid(ctx, turn) : undefined;

  return {
    ...(said ? { callerSaid: said } : {}),
    status,
    collected: { ...ctx.values },
    ...(ctx.vehicleYear ? { vehicleYear: ctx.vehicleYear } : {}),
    missing: missingRequirements(ctx, plan),
    locationStatus: plan.location.status,
    ...(ctx.cascade && status === 'submitted' && !ctx.detailsConfirmed ? { unconfirmed: true } : {}),
    phoneConfirmed: ctx.phoneConfirmed,
    urgent: ctx.urgency?.level === 'high',
    acknowledgeUrgency: ctx.urgency?.level === 'high' && (ctx.urgencyNotedTurn === undefined || ctx.urgencyNotedTurn === turn),
    callbackRaised: ctx.callbackRaised,
    nextAction: plan.action,
    ...(plan.topic ? { topic: plan.topic } : {}),
    ...(putBefore(ctx, plan, turn) > 0 ? { putBefore: putBefore(ctx, plan, turn) } : {}),
    ...(status === 'collecting' && stillNeeded(ctx, plan, turn).length > 0 ? { needed: stillNeeded(ctx, plan, turn) } : {}),
    ask: plan.ask,
    doNotAsk: plan.doNotAsk,
    ...(plan.ifAnswered ? { ifAnswered: { topic: plan.ifAnswered.topic, sample: plan.ifAnswered.sample } } : {}),
    ...(plan.summary ? { readBack: plan.summary } : {}),
    ...(unsureOf(ctx).length > 0 ? { unsure: unsureOf(ctx) } : {}),
    ...(plan.summary && plan.action === 'AWAIT_CONFIRMATION' && ctx.pendingConfirmation?.cutAfter !== undefined
      ? { readBackHeard: ctx.pendingConfirmation.cutAfter }
      : {}),
  };
}

/** The asks counted when heard under `countAsksWhenHeard`: questions for a detail, the number, a check of an unclear detail. */
const COUNTED_WHEN_HEARD = /^(?:ASK_|CONFIRM_CALLBACK_NUMBER$|CLARIFY_FIELD)/;

/**
 * Questions the caller has heard, by topic, each counted as one ask on this
 * turn: the plan's own ask when it is about that topic (a check of an unclear
 * detail is kept by its value), else the ask for the detail of that topic.
 */
function heardAsked(ctx: ConversationContext, topics: readonly Topic[], turn: number, planOptions: NextActionOptions, uncounted = false): ConversationContext {
  const plan = determineNextAction(ctx, planOptions);
  const asked = { ...(ctx.asked ?? {}) };
  let changed = false;
  // Put again only because the caller's last line asked, complained or chatted instead of answering: not one more ask
  // (`talkedOfSomethingElse`, for this path). Rehearsal p, 4 December 2026: "Goddamn, straight to the business." and
  // "Why are you asking me so directly where I am?" used up both asks for the location, and the lead went without it.
  let talkedOver = ctx.talkedOver;
  if (uncounted && ctx.talkedOverTurn !== turn) {
    for (const topic of new Set(topics)) {
      const keys = plan.topic === topic ? askKeys(plan, ctx.values) : [];
      for (const key of keys) {
        const earlier = asked[key];
        if (!earlier || earlier.turn === turn || (talkedOver?.[key] ?? 0) >= UNCOUNTED_LIMIT) continue;
        asked[key] = { count: earlier.count, turn };
        talkedOver = { ...(talkedOver ?? {}), [key]: (talkedOver?.[key] ?? 0) + 1 };
        changed = true;
      }
    }
  }
  for (const topic of new Set(topics)) {
    let keys: string[];
    if (plan.topic === topic) keys = askKeys(plan, ctx.values);
    else {
      const id = (Object.keys(TOPIC_OF_REQUIREMENT) as RequirementId[]).find((one) => TOPIC_OF_REQUIREMENT[one] === topic);
      keys = id ? [askOf(ctx, id)] : [];
    }
    for (const key of keys) {
      if (!COUNTED_WHEN_HEARD.test(key) || asked[key]?.turn === turn) continue;
      asked[key] = { count: (asked[key]?.count ?? 0) + 1, turn };
      changed = true;
    }
  }
  if (!changed) return ctx;
  return talkedOver !== ctx.talkedOver ? { ...ctx, asked, talkedOver, talkedOverTurn: turn } : { ...ctx, asked };
}

/** Asks and read-backs a question asked once can take the place of, within a turn (`issue`). */
const DISPLACED = /^(?:ASK_(?!VEHICLE$|VEHICLE_DETAIL$|VEHICLE_YEAR$|LOCATION_DETAIL$)|CONFIRM_|AWAIT_)/;

/** The detail each of those asks is for: one the caller has since given was put, and answered. */
const ASKS_FOR: Readonly<Record<string, RequirementId>> = {
  ASK_SERVICE_TYPE: 'serviceType',
  ASK_LOCATION: 'location',
  ASK_VEHICLE_CONDITION: 'vehicleCondition',
  ASK_VEHICLE_MOVABLE: 'vehicleMovable',
  ASK_CUSTOMER_NAME: 'customerName',
};

/**
 * Records that the model has been told to do `plan`: the question it is about
 * to ask, so the answer can be checked against it later.
 */
function issue(original: ConversationContext, plan: NextActionPlan, turn: number, uncounted = false, blind = false, heardCounting = false): ConversationContext {
  // What was put, and on the first plan of a new turn what the caller is
  // answering on it: the last plan put before it (`nameFromSpeech`).
  const put = original.lastPut;
  const before: ConversationContext = {
    ...original,
    lastPut: { action: plan.action, turn },
    ...(put && put.turn < turn ? { answering: put } : {}),
  };
  // A check of something not clearly heard is one of the call's few (`MAX_CLARIFICATIONS_PER_CALL`): counted once per caller turn.
  if (plan.action === 'CLARIFY_FIELD' && before.clarifications?.turn !== turn) {
    before.clarifications = { count: (before.clarifications?.count ?? 0) + 1, turn };
  }
  // Every ask is counted, once per caller turn, so that none can go on for ever.
  const asked = { ...(before.asked ?? {}) };
  for (const key of askKeys(plan, before.values)) {
    // Counted when the caller hears it (`question_heard`), not here.
    if (heardCounting && COUNTED_WHEN_HEARD.test(key)) continue;
    const earlier = asked[key];
    if (earlier?.turn === turn) continue;
    // Put again on this turn, but not as one more ask: the turn it was last put on moves, the count does not.
    if (uncounted && earlier) asked[key] = { count: earlier.count, turn };
    else {
      asked[key] = { count: (earlier?.count ?? 0) + 1, turn };
      // Counted without the caller's words: taken back if they come and the state is read again with them.
      if (blind) before.askedBlind = { key, turn };
    }
  }
  if (uncounted && before.talkedOverTurn !== turn) {
    before.talkedOver = { ...(before.talkedOver ?? {}), [plan.action]: (before.talkedOver?.[plan.action] ?? 0) + 1 };
    before.talkedOverTurn = turn;
  }
  // A question asked once comes of what the caller has just said: a kind of
  // vehicle is followed by its make and model, and a make and model given
  // late by its year. If the turn opened with another question, still
  // unanswered, that one was counted when the turn's first note was
  // delivered, and the caller will now not hear it this turn: its count is
  // taken back, or it would be "asked before" the first time it is put, and
  // given up on one ask early. Not a question the caller has answered, and
  // not the vehicle's own asks, which the wording of these reads.
  let displaced = false;
  if (ASKED_ONCE.includes(plan.action)) {
    for (const [key, counted] of Object.entries(asked)) {
      if (counted.turn !== turn || !DISPLACED.test(key)) continue;
      const detail = ASKS_FOR[key];
      if (detail && REQUIREMENTS_BY_ID[detail].isSatisfied(before.values)) continue;
      displaced = true;
      // Counted when heard: what was heard stays counted.
      if (heardCounting && COUNTED_WHEN_HEARD.test(key)) continue;
      if (counted.count > 1) asked[key] = { count: counted.count - 1, turn: turn - 1 };
      else delete asked[key];
    }
  }
  // Nor is the caller waiting to say yes to it: a question about the number
  // or the read-back that was put on this turn, and not heard, is not
  // pending. Left pending, a "yes" to the year would confirm the number.
  const unput = displaced && before.pendingConfirmation?.callerTurn === turn;
  const ctx: ConversationContext = unput ? withoutConfirmationJudgment({ ...before, asked, pendingConfirmation: null }) : { ...before, asked };

  switch (plan.action) {
    case 'HANDLE_SAFETY':
      return ctx.safety && ctx.safety.issuedAtTurn === null ? { ...ctx, safety: { ...ctx.safety, issuedAtTurn: turn } } : ctx;
    case 'ASK_LOCATION_DETAIL':
      return ctx.locationDetailLastTurn === turn || uncounted
        ? ctx
        : { ...ctx, locationDetailAttempts: (ctx.locationDetailAttempts ?? 0) + 1, locationDetailLastTurn: turn };
    case 'CONFIRM_CALLBACK_NUMBER':
      return ctx.pendingConfirmation?.kind === 'callback_number'
        ? ctx
        : withoutConfirmationJudgment({
            ...ctx,
            pendingConfirmation: { kind: 'callback_number', fieldVersion: ctx.fieldVersion ?? 0, callerTurn: turn },
          });
    case 'CONFIRM_DETAILS':
      return withoutConfirmationJudgment({
        ...ctx,
        state: ConversationState.CONFIRM_INFORMATION,
        pendingConfirmation: { kind: 'details', fieldVersion: ctx.fieldVersion ?? 0, callerTurn: turn },
      });
    case 'AWAIT_CONFIRMATION': {
      // Told to finish a cut read-back: that holds for this caller turn, and no later one.
      const pending = ctx.pendingConfirmation;
      return pending?.cutAfter !== undefined && pending.resumeTurn === undefined
        ? { ...ctx, pendingConfirmation: { ...pending, resumeTurn: turn } }
        : ctx;
    }
    default:
      return ctx;
  }
}

/** A new question is being put to the caller: what they said to the last one no longer answers it. */
function withoutConfirmationJudgment(ctx: ConversationContext): ConversationContext {
  if (!ctx.judgments?.confirmation) return ctx;
  const { confirmation: _dropped, ...rest } = ctx.judgments;
  return { ...ctx, judgments: rest };
}

/**
 * What the judge made of the caller's latest line, if it was about the
 * question now pending. `turn` is the caller's current turn: a judgment about
 * an earlier line is not taken for the answer, and a line whose transcript
 * has not arrived yet leaves the decision to the turn count, as before.
 */
function latestConfirmation(ctx: ConversationContext, turn: number): ConfirmationJudgment | null {
  const judged = ctx.judgments?.confirmation;
  return judged && judged.callerTurn === turn ? judged : null;
}

const isConfirmation = (judged: ConfirmationJudgment) => judged.confirms >= CONFIRMATION_FLOOR && judged.corrects < CORRECTION_FLOOR;

function notConfirmed(judged: ConfirmationJudgment, what: string): string {
  return judged.corrects >= CORRECTION_FLOOR
    ? `The caller's last words were "${judged.text}": they are correcting something or asking for something else. Deal with that first, then confirm again.`
    : `The caller's last words were "${judged.text}", which does not confirm ${what}. Wait for a clear yes.`;
}

interface Step {
  context: ConversationContext;
  effects: Effect[];
  output: Record<string, unknown>;
  ended: boolean;
}

function ended(ctx: ConversationContext, effects: Effect[], extra: Record<string, unknown>): Step {
  return { context: ctx, effects, output: { ...extra, callEnded: true }, ended: true };
}

/** Finishes the call through the state machine's own terminal transition. */
function finishCall(ctx: ConversationContext, reason?: string): Step {
  // A name heard and saved by nobody is used by `finish` itself, as on every other way a call ends.
  const decision = finish(ctx, { spoken: true, reason });
  const leadCreated = decision.effects.some((e) => e.type === 'CREATE_LEAD');
  const context = { ...decision.context, leadCreated: ctx.leadCreated || leadCreated, pendingConfirmation: null };
  const outcome = decision.effects.find((e) => e.type === 'END_CALL');
  return ended(context, decision.effects, {
    outcome: outcome?.type === 'END_CALL' ? outcome.outcome : null,
    leadCreated: context.leadCreated,
    callbackCreated: decision.effects.some((e) => e.type === 'CREATE_CALLBACK'),
  });
}

export function applyIntake(
  ctx: ConversationContext,
  op: IntakeOperation,
  config: FlowConfig,
  options: IntakeOptions = {},
): IntakeResult {
  if (options.cascade && !ctx.cascade) ctx = { ...ctx, cascade: true };
  if (options.dangerRead && !ctx.dangerRead) ctx = { ...ctx, dangerRead: true };
  if (options.allQuestions && !ctx.allQuestions) ctx = { ...ctx, allQuestions: true };
  const turn = options.callerTurn ?? ctx.turnCount;
  const planOptions: NextActionOptions = {
    emergencyNumber: options.emergencyNumber,
    knownAreas: options.knownAreas ?? config.facts.serviceAreas,
    callerTurn: turn,
  };

  const step =
    ctx.state === ConversationState.ENDED && op.kind !== 'state'
      ? ended(ctx, [], { note: 'This call has already been completed.' })
      : run(ctx, op, config, options, turn, planOptions);

  const plan = determineNextAction(step.context, planOptions);
  // Only a plan the model actually receives counts as asked: tool results and
  // the per-turn state note. Transcripts, silence ticks and what the gateway
  // reports about playback are not sent to it.
  const delivered =
    op.kind !== 'caller_speech' &&
    op.kind !== 'silence' &&
    op.kind !== 'judgment' &&
    op.kind !== 'read_back_cut' &&
    op.kind !== 'number_settled' &&
    op.kind !== 'still_open' &&
    op.kind !== 'spare' &&
    op.kind !== 'ask_unheard' &&
    op.kind !== 'question_heard' &&
    op.kind !== 'safety_said' &&
    op.kind !== 'heard_two_ways' &&
    op.kind !== 'heard_unclearly';
  const described = describeIntake(step.context, plan, options.callerTurn);
  const took = op.kind === 'state' ? (step.output.tookFromWords as string[] | undefined) : undefined;
  const state: IntakeSnapshot = took && took.length > 0 ? { ...described, tookFromWords: took } : described;
  const blind = op.kind === 'state' && !options.callerSaid?.trim();
  const heardCounting = options.countAsksWhenHeard === true;
  let context = delivered
    ? issue(step.context, plan, turn, !heardCounting && op.kind === 'state' && talkedOfSomethingElse(step.context, plan, options.callerSaid, turn), blind && !heardCounting, heardCounting)
    : step.context;
  // Noted on the turn it is first delivered; the snapshot above, built before
  // this, still asks for the acknowledgement on that turn.
  if (delivered && context.urgency?.level === 'high' && context.urgencyNotedTurn === undefined) {
    context = { ...context, urgencyNotedTurn: turn };
  }
  if (delivered && state.callerSaid && context.judgments?.move && context.judgments.move.deliveredTurn === undefined) {
    context = { ...context, judgments: { ...context.judgments, move: { ...context.judgments.move, deliveredTurn: turn } } };
  }

  // The trail of decisions: what the judge found, what the model asked and
  // what it was told, what it changed, then what the model must do next and
  // why. The tool call and next action only for a plan the model receives.
  const judged = (op.kind === 'judgment' ? op.asked : options.judged) ?? [];
  const trail = [
    ...judged.map((asked) => log(CallEventType.JUDGMENT, { ...asked })),
    ...(delivered && TOOL_KINDS.has(op.kind) ? [log(CallEventType.TOOL_CALL, { kind: op.kind, args: argsOf(op), output: step.output })] : []),
  ];
  const risk = riskFound(ctx, step.context, spokenIn(op) ?? (op.kind === 'state' ? options.callerSaid : undefined));
  const effects = delivered
    ? [
        ...trail,
        ...step.effects,
        ...risk,
        log(CallEventType.NEXT_ACTION, {
          after: op.kind,
          action: plan.action,
          topic: plan.topic,
          because: plan.because,
          doNotAsk: plan.doNotAsk,
        }),
      ]
    : [...trail, ...step.effects, ...risk];

  return { context, effects, output: { ...step.output, state }, ended: step.ended, plan };
}

/** Times one question may be put again without being counted, because the caller asked or said something else instead of answering it. */
export const UNCOUNTED_LIMIT = 2;

/**
 * Whether the question about to be put is put again only because the caller
 * talked of something else: a question of their own, a complaint, small
 * talk, a check of the line. That is not a try at getting an answer, and is
 * not counted as one. On real calls (ae4aa49a, 116f03e7) a caller who chatted
 * used up the asks for what they needed, and the question was given up
 * before they had been asked it in earnest. Not for ever (`UNCOUNTED_LIMIT`),
 * and not "What?", which has its own count (`notCaught`).
 */
function talkedOfSomethingElse(ctx: ConversationContext, plan: NextActionPlan, said: string | undefined, turn: number): boolean {
  if (!said?.trim() || !/^(?:ASK_|CONFIRM_CALLBACK_NUMBER$)/.test(plan.action) || asksToHearAgain(said)) return false;
  const kind = classifyCallerWords(said);
  if (kind !== 'question' && kind !== 'complaint' && kind !== 'small_talk' && kind !== 'line_check') return false;
  // Only a question they have already heard: the first time it is put is an ask.
  const [key] = askKeys(plan, ctx.values);
  const earlier = key ? ctx.asked?.[key] : undefined;
  if (!earlier || earlier.turn === turn) return false;
  return (ctx.talkedOver?.[plan.action] ?? 0) < UNCOUNTED_LIMIT;
}

/** The words a caller spoke in this operation, which the risk rules read. */
function spokenIn(op: IntakeOperation): string | undefined {
  return op.kind === 'caller_speech' || op.kind === 'judgment' ? op.text : undefined;
}

/** Urgency or a hazard the operation found, and what found it. Nothing when nothing changed. */
function riskFound(before: ConversationContext, after: ConversationContext, spoken: string | undefined): Effect[] {
  const known = new Set(before.urgency?.reasons ?? []);
  const reasonsAdded = (after.urgency?.reasons ?? []).filter((reason) => !known.has(reason));
  const hazardFound = after.safety?.hazard && after.safety.hazard !== before.safety?.hazard ? after.safety.hazard : null;
  if (reasonsAdded.length === 0 && !hazardFound) return [];
  return [
    log(CallEventType.RISK_ASSESSED, {
      urgency: after.urgency?.level ?? 'normal',
      ...(reasonsAdded.length > 0 ? { reasonsAdded } : {}),
      ...(hazardFound ? { hazard: hazardFound, foundBy: hazardEvidence(after, spoken) } : {}),
    }),
  ];
}

/** Operations the model makes by calling a tool, as opposed to the gateway's own. */
const TOOL_KINDS = new Set<IntakeOperation['kind']>(['update', 'business_info', 'complete', 'callback', 'end']);

/** A tool call's arguments, for the trail: the operation without its kind. */
function argsOf(op: IntakeOperation): Record<string, unknown> {
  const { kind: _kind, ...args } = op as IntakeOperation & Record<string, unknown>;
  return args;
}

/**
 * The location text an update would save, after the same validation and
 * refinement `update()` applies. What the judge is asked about, so that its
 * judgment is about exactly the value that ends up in the context.
 */
export function previewLocation(
  ctx: ConversationContext,
  op: Extract<IntakeOperation, { kind: 'update' }>,
  defaultRegionPrefix?: string,
  cascade = false,
): string | undefined {
  const { accepted } = validateSlots(op.slots, { defaultRegionPrefix });
  // The place, without "I'm in" before it; nothing for "my car is stuck", which says where nobody is (`placeOnly`).
  const place = accepted.location ? placeOnly(accepted.location) : null;
  return place ? refineLocation(ctx.values.location, place, { noRepeats: cascade }) : undefined;
}

/** A note that describes the caller, rather than passing on something they said. */
const COMMENTARY = /^(?:the\s+)?(?:caller|customer|client|user|they|he|she)\b/i;

/** A model year: four digits, 1900 to 2099. */
const YEAR = /^(?:19|20)\d{2}$/;

/**
 * The year as the model sent it, as four digits: "2016", "a 2016", "'16".
 * Undefined for anything else ("not sure", "unknown"): a caller who does not
 * know the year is not asked again, and nothing is saved for it.
 */
/** A year said in two figures as people say one: "'16", "’08", "oh eight", "an 08". */
const SAID_AS_A_SHORT_YEAR = /['‘’]\s?\d{2}\b|\boh[\s-](?:one|two|three|four|five|six|seven|eight|nine|\d)\b|\b(?:an?|the|my)\s+0\d\b/i;

export function asVehicleYear(raw: string | undefined): string | undefined {
  const text = raw?.trim();
  if (!text) return undefined;
  const numbers = text.match(/\d+/g) ?? [];
  if (numbers.length !== 1) return undefined;
  const digits = numbers[0]!;
  if (YEAR.test(digits)) return digits;
  // "'16", "an '08": two digits, as people say a year. Up to '39 it is this century.
  return digits.length === 2 && /(?:^|['‘’\s])\d{2}$|^\d{2}$/.test(text) ? `${Number(digits) < 40 ? '20' : '19'}${digits}` : undefined;
}

/**
 * The year, taken out of where the model put it. Seen on a real call: asked
 * for the model of the Honda, the caller said "it's twenty-twenty-two", and
 * the lead went out as a Honda 2022. On another (61fb40a9) "Sonata 2016" was
 * read back as "the Hyundai Sonata 2016". The make and model are kept without
 * it; the year goes to the context (`vehicleYear`), from where the read-back
 * and the lead's notes say it. Sent in its own field (`vehicleYear`), that
 * one counts. A year sent as the model, with no model saved, is refused as
 * the model: the vehicle is still asked about.
 */
function yearOfVehicle(
  accepted: SlotValues,
  ctx: ConversationContext,
  sent: string | undefined,
): { year: string | undefined; refused: Array<{ field: string; reason: string }> } {
  const refused: Array<{ field: string; reason: string }> = [];
  let year: string | undefined;

  const bare = accepted.vehicleModel?.match(YEAR)?.[0];
  if (bare) {
    year = bare;
    delete accepted.vehicleModel;
    if (!ctx.values.vehicleModel && !ctx.values.vehicleType && !accepted.vehicleType) {
      refused.push({
        field: 'vehicleModel',
        reason: `${bare} is the year, which has been saved as the year. The model is still needed: ask for it, or for what kind of vehicle it is (car, SUV, pickup).`,
      });
    }
  }
  // The year said with the make or the model: "Sonata 2016", "2016 Sonata", "2016 Hyundai".
  for (const key of ['vehicleModel', 'vehicleMake'] as const) {
    const withYear = accepted[key]?.match(/^(?:((?:19|20)\d{2})\s+(\S.*)|(.*\S)\s+((?:19|20)\d{2}))$/);
    if (!withYear) continue;
    year ??= withYear[1] ?? withYear[4]!;
    accepted[key] = (withYear[2] ?? withYear[3])!.trim();
  }
  return { year: asVehicleYear(sent) ?? year, refused };
}

/**
 * Words that answer a question and say nothing a driver needs: a yes, an
 * okay, "they're safe", "that's it", "I don't know". Every part of the note
 * must be one of these for the note to count as only an answer.
 */
const ONLY_AN_ANSWER = new RegExp(
  '^(?:' +
    [
      // A yes, a no, an acknowledgement, thanks.
      "ok(?:ay)?|yes|yeah|yep|yup|yea|ya|yah|yeh|no|nope|nah|right|sure|alright|all right|fine|good|great|cool|perfect|correct|exactly|of course",
      "got it|i see|thanks|thank you|please|sorry|uh-?huh|mm+-?hm+|m+hm+|no problem|no worries|sounds good|will do",
      // Everyone is all right: the answer to the safety question, which the lead's safety note already covers.
      "(?:we|they|you|i|he|she|everyone|everybody|all of us|all of them|both of us)(?:'re|'s|'m| are| is| am)?(?: all| both)? (?:safe|okay|ok|fine|alright|all right|good|unhurt|not hurt|not injured|out of the (?:car|vehicle|truck|road|way)|off the road)(?: now)?",
      "(?:no ?one|nobody)(?:'s| is| was| got)? (?:hurt|injured)|no injuries|no one else|safe(?: now)?|unhurt|not hurt",
      // Nothing to add.
      "that'?s (?:it|all|everything|about it)|that is (?:it|all|everything)|nothing else|nothing more|i think that'?s (?:it|all)",
      // Not known.
      "i don'?t know|i do not know|not sure|i'?m not sure|no idea",
    ].join('|') +
    ')$',
  'i',
);

/**
 * A note that only repeats the caller's answer to a question, with nothing
 * in it for the driver. On a real call (42eea36e) the caller answered the
 * safety check with "Yeah. Okay. And they're safe.", the model had no field
 * for it, and it went out on the lead as the caller's note. A note with
 * anything else in it ("we're okay, the car is in a parking garage, level
 * 2") is kept whole.
 */
export function onlyAnAnswer(note: string): boolean {
  const parts = note
    .replace(/[‘’ʼ]/g, "'")
    .split(/[.!?;,]+|\s+(?:and|but|so)\s+/i)
    .map((part) => part.trim().replace(/^(?:(?:and|but|so|well|oh|um+|uh+)\b[\s,]*)+/i, '').trim())
    .filter(Boolean);
  return parts.length > 0 && parts.every((part) => ONLY_AN_ANSWER.test(part));
}

/**
 * Values that are well-formed but do not belong where the model put them.
 * They are taken out of `accepted` and returned with the reason, which goes
 * back to the model in the tool result.
 */
function refuse(accepted: SlotValues): Array<{ field: string; reason: string }> {
  const refused: Array<{ field: string; reason: string }> = [];

  // Seen on a real call: the notes were rewritten every turn with commentary
  // ("Caller feels they are being cut off"), and ended as "Caller confirmed
  // they are safe", which the lead's safety note already says.
  if (accepted.additionalNotes && COMMENTARY.test(accepted.additionalNotes)) {
    delete accepted.additionalNotes;
    refused.push({
      field: 'additionalNotes',
      reason:
        'Notes are only for a message the caller asked you to pass on to the driver. This is your own observation: it was not saved. Do not save observations.',
    });
  }
  return refused;
}

/** A note this short, saved from the answer to the name question, is that answer. A longer one may be a message for the driver as well. */
const NAME_NOTE_MAX_WORDS = 6;

/**
 * A note saved from the caller's answer to the name question, with no name
 * saved beside it: the model did not take what it heard for a name, and kept
 * the words. On a real call (579edadd) "It's Trevor" was transcribed "It's
 * travel.", and "It's travel." went to the towing team as the caller's note.
 * Taken out of `accepted`, with the reason for the model.
 */
function nameNote(accepted: SlotValues, ctx: ConversationContext, turn: number): Array<{ field: string; reason: string }> {
  const note = accepted.additionalNotes;
  if (!note || accepted.customerName || note.trim().split(/\s+/).length > NAME_NOTE_MAX_WORDS) return [];
  if (questionAnswered(ctx, turn)?.action !== 'ASK_CUSTOMER_NAME') return [];
  delete accepted.additionalNotes;
  return [
    {
      field: 'additionalNotes',
      reason: "That was their answer to your question about their name, not a message for the driver: it was not kept as a note. Save it as customerName, as you heard it.",
    },
  ];
}

/** Kinds of vehicle a transcriber may hand back as a name ("Sudan" for "sedan" on real call df64611e). */
const VEHICLE_KINDS = ['sedan', 'coupe', 'truck', 'pickup', 'suv', 'van', 'minivan', 'hatchback', 'wagon', 'jeep', 'convertible', 'motorcycle'];
/** Words that are no one's name. */
const NOT_A_NAME = new Set(['yes', 'yeah', 'no', 'nope', 'okay', 'ok', 'hello', 'hi', 'sorry', 'what', 'the', 'it', "it's", 'its', 'is', 'a', 'tow', 'towing', 'street', 'road', 'highway', 'help', 'nothing', 'none', 'unknown', 'me', 'my', 'name', 'caller', 'thanks', 'thank', 'you']);

/** Letters apart, at most one: "sudan" and "sedan". */
function nearlySame(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1 || Math.min(a.length, b.length) < 4) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i += 1;
  const rest = (x: string, skip: number) => x.slice(i + skip);
  return rest(a, 1) === rest(b, 1) || rest(a, 1) === rest(b, 0) || rest(a, 0) === rest(b, 1);
}

/**
 * A name worth checking with the caller before it is kept (real call df64611e, item 6): one that is, or sounds
 * like, a vehicle word said on the call ("Sudan" beside the sedan), or that is not name-like at all (a figure, a
 * common word, a sentence).
 */
export function doubtfulName(name: string, ctx: ConversationContext, accepted: Partial<SlotValues> = {}): boolean {
  const words = name.toLowerCase().replace(/[‘’]/g, "'").match(/[a-z0-9']+/g) ?? [];
  if (words.length === 0 || words.length > 3 || /\d/.test(name)) return true;
  if (words.every((word) => NOT_A_NAME.has(word))) return true;
  const vehicle = [accepted.vehicleType, accepted.vehicleMake, accepted.vehicleModel, ctx.values.vehicleType, ctx.values.vehicleMake, ctx.values.vehicleModel]
    .flatMap((value) => (value ? String(value).toLowerCase().match(/[a-z]+/g) ?? [] : []))
    .concat(VEHICLE_KINDS);
  return words.some((word) => vehicle.some((said) => nearlySame(word, said)));
}

/** Keeps a judgment on the context. A judgment about other text is harmless: nothing reads it. */
/**
 * A yes to the read-back with a question after it is not a correction. On a
 * real call (4dbce454) the caller answered "Did I get all that right?" with
 * "Yeah, but how soon will he call me back?"; the judge read the "but" as a
 * correction (0.79), the note said they had found something wrong, their
 * next "Okay." was refused, and the details were read out a second time
 * before a third yes was taken. The judge itself had the line as a question
 * about the wait (0.98). Where the line opens with a yes and the judge is
 * sure it asks how long or how much, nothing in the details is being put
 * right: the question is answered, and the next yes stands.
 */
function withoutFalseCorrection(judgments: CallJudgments): CallJudgments {
  const { confirmation, move } = judgments;
  if (!confirmation || !move || confirmation.corrects < CORRECTION_FLOOR) return judgments;
  const asksAboutTheJob = move.text === confirmation.text && move.move === 'question' && move.confidence >= MOVE_CONFIDENCE_FLOOR && (move.topic === 'eta' || move.topic === 'price');
  const answer = readYesNo(confirmation.text);
  if (!asksAboutTheJob || (answer !== 'yes' && answer !== 'yes_but')) return judgments;
  return { ...judgments, confirmation: { ...confirmation, corrects: 0 } };
}

function withJudgments(ctx: ConversationContext, given: CallJudgments | undefined): ConversationContext {
  if (!given || Object.values(given).every((judgment) => judgment === undefined)) return ctx;
  const judgments = withoutFalseCorrection(given);
  const { reply, move: said, ...others } = judgments;
  // A line that wants no answer does not replace one still owed an answer
  // and not yet put to the model. On a real call "I.", said over the
  // receptionist, replaced "So you don't want to talk to me, is that it?",
  // which had been talked past, and the model was never told.
  const owed = ctx.judgments?.move;
  const keepOwed =
    said !== undefined &&
    owed !== undefined &&
    wantsAnswer(owed) &&
    !wantsAnswer(said) &&
    owed.deliveredTurn === undefined &&
    (owed.answered === undefined || owed.answered < ANSWERED_FLOOR);
  const rest = said && !keepOwed ? { ...others, move: said } : others;
  let next: ConversationContext = Object.keys(rest).length > 0 ? { ...ctx, judgments: { ...ctx.judgments, ...rest } } : ctx;

  // A reply is judged against the line it replied to. A turn can have more
  // than one reply (a few words, a lookup, then the answer): answered by any
  // of them is answered.
  const move = next.judgments?.move;
  if (reply && move && move.text === reply.text) {
    next = { ...next, judgments: { ...next.judgments, move: { ...move, answered: Math.max(move.answered ?? 0, reply.answered) } } };
  }
  // The caller said something in the read-back was wrong. Only the latest
  // judgment of a line is kept, so the next line's would be all that is left
  // of this one: it is noted on the read-back itself (confirmedAfterCorrection).
  const corrected = judgments.confirmation;
  const pending = next.pendingConfirmation;
  if (
    corrected &&
    corrected.corrects >= CORRECTION_FLOOR &&
    pending?.kind === 'details' &&
    pending.correctedTurn === undefined &&
    corrected.callerTurn !== pending.numberSettledTurn &&
    pending.fieldVersion === (next.fieldVersion ?? 0) &&
    corrected.callerTurn > pending.callerTurn
  ) {
    next = { ...next, pendingConfirmation: { ...pending, correctedTurn: corrected.callerTurn } };
  }
  const topic = (said ?? next.judgments?.move)?.topic;
  return topic === 'eta' || topic === 'price' ? withAsked(next, [topic]) : next;
}

/**
 * A yes to a read-back the caller has corrected, with no detail changed
 * since, is not a yes to the details as they stand. On a simulated call the
 * caller cut the read-back short with "No, wait, it's a Honda Accord, not a
 * Civic.", the model said "Alright." and saved nothing, and their next
 * "yes" completed the request: a confirmed lead for a Civic. The yes is not
 * taken, and the details are read back once more, so that what they are
 * saying yes to is what they have just heard. Null when no correction is
 * outstanding.
 */
function confirmedAfterCorrection(ctx: ConversationContext, said?: string): { context: ConversationContext; effect: Effect; reason: string } | null {
  const pending = ctx.pendingConfirmation;
  if (pending?.kind !== 'details' || pending.correctedTurn === undefined) return null;
  const reason = `The caller said something in the details was wrong on turn ${pending.correctedTurn}, and nothing has been changed since. Read the details back again, then wait for a clear yes.`;
  return {
    context: withoutConfirmationJudgment({ ...ctx, pendingConfirmation: null }),
    effect: log(CallEventType.CONFIRMATION_REJECTED, { kind: 'details', reason, ...(said ? { judged: said } : {}) }),
    reason,
  };
}

/** A complaint, question or check of the line the judge is sure of: the receptionist owes it an answer. */
function wantsAnswer(judged: { move: string; confidence: number }): boolean {
  return judged.confidence >= MOVE_CONFIDENCE_FLOOR && (judged.move === 'complaint' || judged.move === 'question' || judged.move === 'line_check');
}

/** A line belongs to one caller turn; what was judged about it is only about that turn. */
function stamped(judgments: CallJudgments | undefined, turn: number): CallJudgments | undefined {
  if (!judgments) return judgments;
  return {
    ...judgments,
    ...(judgments.confirmation ? { confirmation: { ...judgments.confirmation, callerTurn: turn } } : {}),
    ...(judgments.move ? { move: { ...judgments.move, callerTurn: turn } } : {}),
  };
}

/**
 * The words that would be saved as the help the caller needs, when they
 * describe a problem ("won't start") rather than name a service ("a tow").
 * Those are the ones worth a judgment.
 */
export function previewProblemAsService(op: Extract<IntakeOperation, { kind: 'update' }>): string | undefined {
  const { accepted } = validateSlots({ serviceType: op.slots.serviceType });
  return accepted.serviceType && !NAMES_A_SERVICE.test(accepted.serviceType) ? accepted.serviceType : undefined;
}

/**
 * The caller said what is wrong, the model saved it as what they want. With
 * a judgment about those words: the problem is kept as the vehicle's
 * condition; the help is saved if the judge is sure of it, marked as inferred,
 * and otherwise left open, for the receptionist to offer the likeliest two.
 */
function problemAsService(
  accepted: SlotValues,
  ctx: ConversationContext,
  judged: ServiceJudgment | undefined,
): { inferred: boolean; refused: Array<{ field: string; reason: string }> } {
  const said = accepted.serviceType;
  if (!said || !judged || judged.text !== said || NAMES_A_SERVICE.test(said)) return { inferred: false, refused: [] };

  if (!accepted.vehicleCondition && !ctx.values.vehicleCondition) accepted.vehicleCondition = said;
  if (judged.service !== 'unclear' && judged.confidence >= SERVICE_CONFIDENCE_FLOOR) {
    accepted.serviceType = SERVICE_LABEL[judged.service];
    return { inferred: true, refused: [] };
  }
  delete accepted.serviceType;
  return {
    inferred: false,
    refused: [
      {
        field: 'serviceType',
        reason: `"${said}" is what is wrong with the vehicle, and was saved as that. What help they want is still open: do the required action.`,
      },
    ],
  };
}

/**
 * What is wrong with the vehicle, saved as a remark about the caller. On a
 * real call (a0b7d66e) "I don't have a car." was saved as the condition
 * "caller doesn't have a car", and the read-back said "the problem is caller
 * doesn't have a car". A value that says there is no vehicle, or that
 * describes the caller with no problem in it, is not a condition.
 */
function remarkAsCondition(accepted: SlotValues): Array<{ field: string; reason: string }> {
  const condition = accepted.vehicleCondition;
  if (!condition) return [];
  const aboutTheCaller = COMMENTARY.test(condition) && !problemIn(condition) && !IMMOBILE.test(condition);
  if (!writesNoVehicle(condition) && !aboutTheCaller) return [];
  delete accepted.vehicleCondition;
  return [
    {
      field: 'vehicleCondition',
      reason: `"${condition}" is about the caller, not what is wrong with a vehicle, so it was not saved. Reply to what they said, like a person would.`,
    },
  ];
}

/**
 * A kind of help the model filled in itself, with nothing the caller said
 * behind it. On a real call (09ba2f2a) "I don't have a car." was saved as a
 * tow, marked as the model's own guess; the judge had read the same line as
 * unclear, and the call went on as a towing job. A guess is kept when
 * something says what is wrong: a condition saved or sent with it, a vehicle
 * that cannot move, or words in the caller's line that name a kind of help
 * or a problem. Left as the model sent it when the caller's words on this
 * turn are not known yet. Refused, the help is still open and gets asked.
 */
function unfoundedService(
  accepted: SlotValues,
  ctx: ConversationContext,
  op: Extract<IntakeOperation, { kind: 'update' }>,
  turn: number,
  /** The caller's words on this turn as the voice gateway has them, when the judge has not read the line yet. */
  saidNow?: string,
): Array<{ field: string; reason: string }> {
  if (!accepted.serviceType || ctx.values.serviceType) return [];
  if (op.meant?.keys.includes('serviceType')) return [];
  const said = ctx.judgments?.move;
  const line = saidNow?.trim() || (said && said.callerTurn === turn ? said.text : undefined);
  if (!line) return [];
  // A caller with no vehicle has asked for no kind of help, whether or not
  // the model marked the help as its own guess. On a real call (a0b7d66e) it
  // did not mark it, and sent the line as what was wrong with the vehicle.
  if (!saysNoVehicle(line)) {
    if (!op.inferred?.includes('serviceType')) return [];
    if (accepted.vehicleCondition || ctx.values.vehicleCondition || accepted.vehicleMovable === false || ctx.values.vehicleMovable === false) return [];
    const judged = ctx.judgments?.service;
    const readByJudge = judged !== undefined && judged.text === line && judged.service !== 'unclear';
    if (readByJudge || NAMES_A_SERVICE.test(line) || IMMOBILE.test(line) || problemIn(line)) return [];
  }
  delete accepted.serviceType;
  return [
    {
      field: 'serviceType',
      reason: `The caller said "${line}", which doesn't say what help they need, so nothing was saved for it. Don't fill it in: reply to what they said, and ask.`,
    },
  ];
}

/** The context with the readings of a caller's line added to the call's lines (`callerLines`), each once. */
function withCallerLines(ctx: ConversationContext, readings: readonly string[]): ConversationContext {
  const known = ctx.callerLines ?? [];
  const added = readings.map((reading) => reading.trim()).filter((reading) => reading && !known.includes(reading));
  return added.length === 0 ? ctx : { ...ctx, callerLines: [...known, ...added] };
}

/** The details whose words are the caller's own words, said back as they were said: a name, a make, a model, a number. */
const SAID_WORD_FOR_WORD: ReadonlySet<SlotKey> = new Set<SlotKey>(['customerName', 'vehicleMake', 'vehicleModel', 'customerPhone']);

/** The question a detail said word for word answers, where the model, which heard the audio, may have it right when the transcripts do not. */
const ASKED_BY: Partial<Record<SlotKey, readonly string[]>> = {
  customerName: ['ASK_CUSTOMER_NAME'],
  vehicleMake: ['ASK_VEHICLE', 'ASK_VEHICLE_DETAIL'],
  vehicleModel: ['ASK_VEHICLE', 'ASK_VEHICLE_DETAIL'],
  customerPhone: ['ASK_CALLBACK_NUMBER', 'CONFIRM_CALLBACK_NUMBER'],
};

/** Words that say nothing of a detail by themselves: a value sharing only these with the caller's words is not borne out by them. */
const NO_DETAIL_WORDS = new Set([
  ...['the', 'a', 'an', 'and', 'or', 'but', 'of', 'to', 'at', 'in', 'on', 'by', 'near', 'from', 'with', 'for', 'it', 'its', 'is', 'was', 'be'],
  ...['i', 'am', 'me', 'my', 'you', 'your', 'we', 'our', 'they', 'this', 'that', 'there', 'here', 'just', 'not', 'no', 'yes', 'ok', 'so'],
  ...['car', 'vehicle', 'caller', 'customer', 'needs', 'need', 'wants', 'said', 'says'],
]);

/**
 * A value the model sent as the caller's own words ("stated": not marked as
 * its guess, nor as not clearly heard) that nothing the caller said on this
 * call bears out. On real calls a tow was saved after "Oh" (151e1a32), after
 * "Thank you" (6cbdb924), and after a turn whose only transcript was the
 * transcriber's own prompt (f2024525): each time the model was asked to
 * save, and saved something.
 *
 * Held to every reading of every line on the call (`callerLines`), with this
 * turn's as the gateway has it, and only once this turn's words are known
 * (`callerSaid`, or `callerSaidNothing`): before then there is nothing to
 * hold it to, and it is left as it was sent.
 *
 *   - The help: borne out by a line that names a kind of help or a problem.
 *   - A name, a make, a model, a number: every word, or every digit, of it.
 *     Not borne out on a turn whose words answer the question for it, it is
 *     kept as not clearly heard and checked in the read-back: the model heard
 *     the audio, and a transcriber can write "Travel" for Trevor (579edadd).
 *   - Anything else (where, what is wrong, a note): every number in it, and
 *     at least one word that says something.
 *
 * Refused, it is left out and the model is told why; the detail is still
 * missing and is asked for.
 */
function unfoundedStated(
  accepted: Partial<SlotValues>,
  ctx: ConversationContext,
  sent: Readonly<Record<string, unknown>>,
  notStated: readonly SlotKey[],
  turn: number,
  options: IntakeOptions,
): { refused: Array<{ field: string; reason: string }>; unsure: SlotKey[] } {
  const now = [options.callerSaid, options.callerSaidOther].filter((reading): reading is string => Boolean(reading?.trim()));
  const none = { refused: [], unsure: [] };
  // A running text may yet become anything: "need a tow." was all a live transcriber had of "My car won't start. I need a tow."
  if ((now.length === 0 && !options.callerSaidNothing) || options.callerSaidInterim) return none;
  const lines = [...(ctx.callerLines ?? []), ...(options.callerWordsSoFar ?? []), ...now];
  // Each line as written and with its numbers in figures: a number said as words ("five five five") is borne out too.
  const all = lines.map((line) => `${line} \n ${comparable(line).join(' ')}`).join(' \n ');
  // With each group of figures as written too: `comparable` runs "5522 10" together as one number.
  const said = new Set(lines.flatMap((line) => [...withNumbersJoined(comparable(line.replace(/['’]/g, ''))), ...(line.match(/\d+/g) ?? [])]));
  const answering = questionAnswered(ctx, turn)?.action;
  const refused: Array<{ field: string; reason: string }> = [];
  const unsure: SlotKey[] = [];
  for (const key of Object.keys(accepted) as SlotKey[]) {
    const value = accepted[key];
    if (typeof value !== 'string' || !value.trim() || notStated.includes(key)) continue;
    if (String(ctx.values[key] ?? '').toLowerCase() === value.toLowerCase()) continue;
    // What the model sent, before the backend added anything to it (a place's region).
    const raw = typeof sent[key] === 'string' ? (sent[key] as string) : value;
    if (borneOutOnCall(key, raw, lines, all, said, ctx)) continue;
    // Words of some turn on the call never came (a transcript lost, failed, or in another script): what the model
    // heard there may be it. Kept, as not clearly heard, and checked with the caller.
    const answersIt = SAID_WORD_FOR_WORD.has(key) && now.length > 0 && answering !== undefined && ASKED_BY[key]?.includes(answering);
    if (answersIt || options.callerWordsMissing) {
      unsure.push(key);
      continue;
    }
    delete accepted[key];
    refused.push({
      field: key,
      reason: `Nothing the caller has said on this call has "${raw}" in it, so it was not saved. Save only what they said. If it is still needed, ask for it.`,
    });
  }
  return { refused, unsure };
}

/** The words of a line, with every run of numbers side by side also as one number: "thirty-one fourteen" is 3114 too. */
function withNumbersJoined(tokens: readonly string[]): string[] {
  const joined: string[] = [...tokens];
  for (let i = 0; i < tokens.length; i++) {
    let run = '';
    for (let j = i; j < Math.min(tokens.length, i + 4) && /^\d+$/.test(tokens[j]!); j++) {
      run += tokens[j];
      if (j > i) joined.push(run);
    }
  }
  return joined;
}

/** Whether the caller's lines bear out a value saved as said (`unfoundedStated`). */
function borneOutOnCall(key: SlotKey, value: string, lines: readonly string[], all: string, said: ReadonlySet<string>, ctx: ConversationContext): boolean {
  if (key === 'serviceType') {
    if (lines.some((line) => borneOutBy(value.replace(/_/g, ' '), line) || NAMES_A_SERVICE.test(line) || IMMOBILE.test(line) || problemIn(line) !== undefined)) return true;
    const judged = ctx.judgments?.service;
    return judged !== undefined && judged.service !== 'unclear' && lines.includes(judged.text);
  }
  if (key === 'vehicleType') {
    // A kind of vehicle is often the model's word for a named one ("SUV" for a Jeep Cherokee).
    return comparable(value).some((token) => said.has(token)) || Boolean(ctx.values.vehicleMake || ctx.values.vehicleModel);
  }
  if (SAID_WORD_FOR_WORD.has(key)) {
    if (borneOutBy(value, all)) return true;
    // Spelled out ("T-R-E-V-O-R") or given in a sentence: the name the line gives.
    return key === 'customerName' && lines.some((line) => [spelledName(line), nameIn(line)].some((name) => name !== null && borneOutBy(value, name)));
  }
  const tokens = comparable(value.replace(/['’_]/g, ' '));
  const numbers = tokens.filter((token) => /\d/.test(token));
  if (numbers.some((number) => !said.has(number))) return false;
  return tokens.some((token) => (/\d/.test(token) || (token.length > 2 && !NO_DETAIL_WORDS.has(token))) && said.has(token));
}

/**
 * From a line the caller spoke, with no help saved yet: "it's stuck, it's not
 * moving" is a tow, and asking "what kind of help do you need?" a fourth time
 * is what the real call did. Saved only if the judge is sure, as inferred.
 *
 * A line the judge read the help from says what is wrong with the vehicle,
 * and that is now asked for. "It broke down." followed later by "what's wrong
 * with it?" is a receptionist that was not listening, so the caller's words
 * are kept as the condition, as inferred, when none is saved: also when the
 * judge could not tell which help ("it won't start"), and also when the model
 * saved the help first. Not a request ("I need a tow"): that says nothing of
 * what is wrong, and the question is still asked.
 */
function serviceFromSpeech(ctx: ConversationContext): { context: ConversationContext; effects: Effect[] } {
  const judged = ctx.judgments?.service;
  if (!judged) return { context: ctx, effects: [] };
  const service =
    !ctx.values.serviceType && judged.service !== 'unclear' && judged.confidence >= SERVICE_CONFIDENCE_FLOOR ? SERVICE_LABEL[judged.service] : undefined;
  const readProblem = judged.service !== 'unclear' || judged.alternatives.length > 0;
  const condition = !ctx.values.vehicleCondition?.trim() && readProblem ? problemIn(judged.text) : undefined;
  if (!service && !condition) return { context: ctx, effects: [] };

  const merged = mergeSlots(ctx, { ...(service ? { serviceType: service } : {}), ...(condition ? { vehicleCondition: condition } : {}) }, [], {
    preferSpecific: true,
  });
  return {
    context: {
      ...merged.context,
      fieldSources: {
        ...(merged.context.fieldSources ?? {}),
        ...(service ? { serviceType: 'inferred' as const } : {}),
        // In the caller's own words, so it is stated: marked inferred, the lead told
        // the towing team the caller had not said it.
        ...(condition ? { vehicleCondition: 'stated' as const } : {}),
      },
    },
    effects: withSources(merged.effects, {
      ...(service ? { serviceType: `inferred: the judge read "${judged.text}" as ${judged.service} (${judged.confidence.toFixed(2)})` } : {}),
      ...(condition ? { vehicleCondition: `what is wrong, in the caller's words, from "${judged.text}"` } : {}),
    }),
  };
}

/** Words before the point: "Hi, yeah, so my car died" is "my car died". */
const OPENER = /^(?:(?:hi|hello|hey|yeah|yes|yep|so|um+|uh+|er+|well|okay|ok|oh|look|listen|basically)\b[\s,]*)+/i;

/** A clause that asks for help rather than saying what is wrong: "I need a tow", "can you send someone". */
const REQUEST =
  /\b(?:need|needs|needed|want|wants|wanted|get|send|call(?:ed|ing)?|looking for)\b.*\b(?:tow(?:ed|ing)?|jump(?:[- ]?start)?|boost|lock-?out|unlock|winch(?:[- ]?out)?|help|assistance|someone|somebody)\b/i;

/** Where it happened, which the location holds: "broke down on I-95" is "broke down". */
const WHERE = /\s+(?:on|at|near|by|outside|off|in front of|next to)\s+(?:the|a|an|my|this|that|i-?\d|highway|interstate|route|exit|mile|\d).*$/i;

/** Words for what can be wrong with a vehicle, besides those that say it cannot move (`IMMOBILE`). */
const PROBLEM =
  /\b(?:broke(?:n)? down|break ?down|broke|flat|blow-?out|blew|punctur\w*|dead|died|batter(?:y|ies)|stall\w*|overheat\w*|smok\w*|leak\w*|locked|keys?|ditch|mud|snow|accident|crash\w*|wreck\w*|collision|hit|engine|brakes?|transmission|axle|tire|tyre|out of (?:gas|fuel|petrol|diesel))\b/i;

/**
 * Only whether it moves, which has its own question: "it won't move" says
 * nothing of what is wrong, and a caller who said only that is still asked.
 */
const MOVES_ONLY = /\b(?:won'?t|will not|doesn'?t|does not|can'?t|cannot|couldn'?t|isn'?t|not|no longer) (?:mov|driv|go|roll|budg)\w*\b/gi;

/** Long enough for "the engine died on the way to work", short enough to read back. */
const MAX_PROBLEM_WORDS = 10;

/**
 * The part of a caller's line that says what is wrong, short enough to read
 * back ("the problem is my car broke down"). Undefined when no part does.
 */
export function problemIn(text: string): string | undefined {
  const saysWhatIsWrong = (part: string) => {
    const rest = part.replace(MOVES_ONLY, '');
    return PROBLEM.test(rest) || IMMOBILE.test(rest);
  };
  const clause = text
    .replace(/[‘’ʼ]/g, "'")
    .split(/[.!?;,]+|\s+(?:and|but|so|because)\s+/i)
    .map((part) => part.trim().replace(OPENER, '').replace(WHERE, '').trim())
    .find((part) => part && !REQUEST.test(part) && saysWhatIsWrong(part));
  if (!clause) return undefined;
  const words = clause.split(/\s+/).slice(0, MAX_PROBLEM_WORDS).join(' ');
  return /^I\b/.test(words) ? words : words.charAt(0).toLowerCase() + words.slice(1);
}

/**
 * Words that say the vehicle is not going anywhere. On a real call the caller
 * said "it won't start" and was then asked whether it could still move: the
 * model saves what it is asked for, and movability was only ever asked for.
 * Read from the condition the model saved, and from the caller's own line.
 * Not a dead battery on its own: a dead battery rolls.
 */
const IMMOBILE =
  /\b(?:won'?t|will not|doesn'?t|does not|can'?t|cannot|couldn'?t|isn'?t|not|no longer) (?:start|turn over|mov|driv|run|go|roll)\w*\b|\b(?:engine|motor) (?:died|blew|seized|quit|cut out|is dead|has died)\b|\b(?:blowout|blown[- ]out tire|blown tyre|flat tire|flat tyre|two flats?)\b|\bin (?:a|the) ditch\b|\bstuck\b|\baccident\b|\bcrash\w*\b|\bwreck\w*\b|\broll(?:ed)? over\b|\bout of (?:gas|fuel|petrol|diesel)\b/i;

/**
 * The condition being saved, or the one already saved, says the vehicle
 * cannot move: that is saved too, as inferred, so the caller is not asked
 * what they have just said. The read-back then says "it can't move", which
 * they can correct, and the lead notes that it was inferred.
 */
function movableFromCondition(accepted: SlotValues, ctx: ConversationContext): boolean {
  if (accepted.vehicleMovable !== undefined || ctx.values.vehicleMovable !== undefined) return false;
  const condition = accepted.vehicleCondition ?? ctx.values.vehicleCondition;
  if (!condition || !IMMOBILE.test(condition)) return false;
  accepted.vehicleMovable = false;
  return true;
}

/**
 * "Can it still move, or does it need to be towed?" answered "it needs to be
 * towed" says what help they need too. On a real call ("It needs to be told",
 * as transcribed) only movability was saved, and the read-back had no service
 * in it. The question comes after the service in the order, so this is only
 * ever a service that was skipped or given up on; the read-back lets the
 * caller correct it.
 */
function towFromMovability(accepted: SlotValues, ctx: ConversationContext, turn: number): boolean {
  if (accepted.vehicleMovable !== false || accepted.serviceType || ctx.values.serviceType) return false;
  if (ctx.asked?.ASK_VEHICLE_MOVABLE?.turn !== turn) return false;
  accepted.serviceType = SERVICE_LABEL.tow;
  return true;
}

/** The same, from a line the caller spoke, for when the model saved no condition. */
function movableFromSpeech(ctx: ConversationContext, text: string): { context: ConversationContext; effects: Effect[] } {
  if (ctx.values.vehicleMovable !== undefined || !IMMOBILE.test(text)) return { context: ctx, effects: [] };
  const merged = mergeSlots(ctx, { vehicleMovable: false }, []);
  return {
    context: { ...merged.context, fieldSources: { ...(merged.context.fieldSources ?? {}), vehicleMovable: 'inferred' } },
    effects: withSources(merged.effects, { vehicleMovable: `inferred from the caller's words "${text}"` }),
  };
}

function run(
  ctx: ConversationContext,
  op: IntakeOperation,
  config: FlowConfig,
  options: IntakeOptions,
  turn: number,
  planOptions: NextActionOptions,
): Step {
  switch (op.kind) {
    case 'state': {
      // The read-back has been asked about on turn after turn without a yes.
      // A fifth "were those details right?" is not going to get one: the
      // details go to the towing team as unconfirmed, and the call ends.
      // Never on a turn whose words say no or correct a detail: a "no" to the read-back always gets its reply.
      const saidNo = [options.callerSaid, options.callerSaidOther].some((said) => said !== undefined && readYesNo(said) === 'no');
      // Nor on words that put something right or ask something (real call 1cb61224: "The phone number, it should be 845
      // 555-0124." closed the call, and the caller heard "You're all set").
      const corrects = [options.callerSaid, options.callerSaidOther].some((said) => /\d{3}|\?|\b(?:wrong|incorrect|should be|change|actually|instead|missing|sorry|not)\b/i.test(said ?? ''));
      if (!op.holdClose && confirmationOverdue(ctx, turn) && !saidNo && !(ctx.cascade && corrects)) return finishCall(ctx, 'The caller did not confirm the details after they were read back.');
      // The caller's words on this turn, where the gateway has them: read
      // before the plan is made, so that the reply is chosen from a state
      // that has their answer in it. Read after it, "I don't know" was
      // followed by the same question (real call d16a64b4).
      const readings = [options.callerSaid, options.callerSaidOther].filter((reading): reading is string => Boolean(reading?.trim()));
      if (readings.length === 0 || options.noDetails) return { context: ctx, effects: [], output: {}, ended: false };
      const from = withoutBlindAsk(ctx, turn);
      const read = readWords({ ...from, ...assessRisk(from, readings[0]) }, readings[0]!, readings, turn);
      // "Taken" only where it changed what comes next: the note then says the answer is saved. A detail read
      // in passing (that it will not move, from "my car won't start") leaves the question on the table as it was.
      const moved = determineNextAction(read.context, planOptions).action !== determineNextAction(from, planOptions).action;
      const took = moved ? whatWasTaken(from, read.context) : [];
      return { context: read.context, effects: read.effects, output: took.length > 0 ? { tookFromWords: took } : {}, ended: false };
    }
    case 'update':
      return update(ctx, op, turn, options);
    case 'business_info':
      return businessInfo(ctx, op.topic, op.question, config);
    case 'complete':
      return complete(ctx, op.callerConfirmed, turn, planOptions, op.disputed === true, op.agreed === true);
    case 'callback':
      return callback(ctx, op.reason);
    case 'end':
      return finishCall(ctx, op.reason);
    case 'understood': {
      // The plainest words of that answer, through the same rules.
      const said = op.answer === 'dont_know' ? "I don't know." : "No, that's all.";
      let next = op.answer === 'dont_know' ? vehicleNotKnown(callerUnsure(ctx, [said], turn), said, turn) : ctx;
      next = locationDetailDeclined(next, [said], turn);
      return { context: next, effects: [], output: next !== ctx ? { closed: true } : {}, ended: false };
    }
    case 'silence':
      return silence(ctx, config);
    case 'caller_speech':
      // Without the gateway's count, the line being applied opens the next turn.
      return callerSpeech(ctx, op.text, config, turn, options.judgments, options.callerTurn ?? ctx.turnCount + 1, op.disputed === true, op.heard, options.noDetails === true);
    case 'judgment':
      return foldJudgment(ctx, op.text, stamped(op.judgments, turn), turn, planOptions, op.disputed);
    case 'number_settled': {
      const pending = ctx.pendingConfirmation;
      if (pending?.kind !== 'details') return { context: ctx, effects: [], output: {}, ended: false };
      const { correctedTurn, ...rest } = pending;
      const left = correctedTurn === undefined || correctedTurn === turn ? {} : { correctedTurn };
      return { context: { ...ctx, pendingConfirmation: { ...rest, ...left, numberSettledTurn: turn } }, effects: [], output: {}, ended: false };
    }
    case 'read_back_cut': {
      const pending = ctx.pendingConfirmation;
      const current = pending?.kind === 'details' && pending.fieldVersion === (ctx.fieldVersion ?? 0);
      const context = current ? { ...ctx, pendingConfirmation: { ...pending!, cutAfter: op.heard, resumeTurn: undefined } } : ctx;
      return { context, effects: [], output: {}, ended: false };
    }
    case 'ask_unheard':
      return { context: unask(ctx, op.action, turn), effects: [], output: {}, ended: false };
    case 'set_aside': {
      const plan = determineNextAction(ctx, planOptions);
      const id = (Object.keys(TOPIC_OF_REQUIREMENT) as RequirementId[]).find((one) => TOPIC_OF_REQUIREMENT[one] === plan.topic);
      if (!id || id === 'customerPhone' || !plan.action.startsWith('ASK_') || ctx.setAside?.includes(id)) return { context: ctx, effects: [], output: {}, ended: false };
      return { context: { ...ctx, setAside: [...(ctx.setAside ?? []), id] }, effects: [], output: { setAside: id }, ended: false };
    }
    case 'retract': {
      const values = { ...ctx.values };
      const fields = op.fields.filter((key) => values[key] !== undefined && key !== 'customerPhone');
      if (fields.length === 0) return { context: ctx, effects: [], output: {}, ended: false };
      for (const key of fields) delete values[key];
      const { vehicleYear, ...rest } = ctx;
      const vehicle = fields.some((key) => key === 'vehicleMake' || key === 'vehicleModel' || key === 'vehicleType');
      const context = { ...(vehicle ? rest : ctx), values, pendingConfirmation: null, fieldVersion: (ctx.fieldVersion ?? 0) + 1 } as ConversationContext;
      const effects = fields.map((field) => log(CallEventType.FIELD_REJECTED, { field, value: String(ctx.values[field]), reason: 'the caller says they did not say it' }));
      return { context, effects, output: { retracted: fields }, ended: false };
    }
    case 'keep_simple': {
      if (op.year) {
        const asked = ctx.asked?.ASK_VEHICLE_YEAR;
        return { context: asked ? { ...ctx, asked: { ...ctx.asked, ASK_VEHICLE_YEAR: { ...asked, turn } } } : ctx, effects: [], output: {}, ended: false };
      }
      const id = (Object.keys(TOPIC_OF_REQUIREMENT) as RequirementId[]).find((one) => TOPIC_OF_REQUIREMENT[one] === op.topic);
      let next = ctx;
      if (op.topic === 'vehicle' && !next.vehicleNotKnown) next = { ...next, vehicleNotKnown: 1 };
      if (op.topic === 'location' && next.values.location) next = { ...next, locationDetailAttempts: MAX_LOCATION_DETAIL_ATTEMPTS, locationDetailLastTurn: undefined };
      if (op.giveUp && id && id !== 'customerPhone' && !next.callerUnsure?.includes(id)) next = { ...next, callerUnsure: [...(next.callerUnsure ?? []), id] };
      return { context: next, effects: [], output: {}, ended: false };
    }
    case 'spare':
      return { ...withSpare(ctx, op.has, options.callerSaid ?? ''), output: { spare: op.has }, ended: false };
    case 'still_open': {
      const asked = ctx.asked?.[op.action];
      if (!(ASKED_ONCE as readonly string[]).includes(op.action) || !asked || asked.turn >= turn || ctx.reopened?.[op.action]) return { context: ctx, effects: [], output: {}, ended: false };
      return { context: { ...ctx, reopened: { ...ctx.reopened, [op.action]: asked.count } }, effects: [], output: { reopened: op.action }, ended: false };
    }
    case 'safety_said': {
      if (!ctx.safety || ctx.safety.issuedAtTurn !== null) return { context: ctx, effects: [], output: {}, ended: false };
      // Counted as put, so one the caller talked over is said in other words.
      const before = ctx.asked?.HANDLE_SAFETY;
      const count = before?.turn === turn ? before.count : (before?.count ?? 0) + 1;
      return { context: { ...ctx, safety: { ...ctx.safety, issuedAtTurn: turn }, asked: { ...(ctx.asked ?? {}), HANDLE_SAFETY: { count, turn } } }, effects: [], output: {}, ended: false };
    }
    case 'question_heard':
      return { context: { ...heardAsked(ctx, op.topics, turn, planOptions, op.uncounted === true), ...(op.greeting ? { greetingHeard: true } : {}) }, effects: [], output: {}, ended: false };
    case 'heard_two_ways':
    case 'heard_unclearly': {
      // Only what was saved as heard: a value already in doubt stays so, and the number they rang from was never heard at all.
      const fields = op.fields.filter((key) => ctx.values[key] !== undefined && (ctx.fieldSources?.[key] === 'stated' || ctx.fieldSources?.[key] === 'inferred'));
      if (fields.length === 0) return { context: ctx, effects: [], output: {}, ended: false };
      const fieldSources = { ...(ctx.fieldSources ?? {}) };
      for (const key of fields) fieldSources[key] = 'unsure';
      const source =
        op.kind === 'heard_two_ways' ? `not clearly heard: two transcripts of the turn disagree ("${op.readings[0]}" / "${op.readings[1]}")` : `not clearly heard: ${op.why}`;
      return {
        context: { ...ctx, fieldSources },
        effects: fields.map((key) => log(CallEventType.FIELD_EXTRACTED, { field: key, value: ctx.values[key], source })),
        output: {},
        ended: false,
      };
    }
  }
}

/** Caller turns on which safety advice is given, when the caller did not hear it the time before. One for each wording of it (`HANDLE_SAFETY` in next-action.ts). */
export const SAFETY_ADVICE_TRIES = 2;

/** Takes back the ask counted for `action` on `turn`, if that is the last one counted. */
function unask(ctx: ConversationContext, action: string, turn: number): ConversationContext {
  // Safety advice is due on one caller turn, the one it is issued on. A
  // caller who talked over it never heard it, and their talking began the
  // next turn: the advice was not due any more, the intake moved on, and the
  // lead said it had been given. It becomes due again instead. The count is
  // kept, so it is said in other words, and it is tried no more often than
  // there are words for it: someone who talks over it twice is not asked a
  // third time.
  if (action === 'HANDLE_SAFETY') {
    const tries = ctx.asked?.HANDLE_SAFETY?.count ?? 0;
    return ctx.safety && ctx.safety.issuedAtTurn === turn && tries < SAFETY_ADVICE_TRIES ? { ...ctx, safety: { ...ctx.safety, issuedAtTurn: null } } : ctx;
  }
  // A check the caller never heard was not one of the call's few, nor the one check its detail gets: both
  // counts are given back. Its asks are kept by detail and value (`askKeys`), not under the action's name.
  if (action === 'CLARIFY_FIELD') {
    const kept: NonNullable<ConversationContext['asked']> = {};
    let any = false;
    for (const [key, counted] of Object.entries(ctx.asked ?? {})) {
      if (!key.startsWith('CLARIFY_FIELD:') || counted.turn !== turn) kept[key] = counted;
      else {
        any = true;
        if (counted.count > 1) kept[key] = { count: counted.count - 1, turn };
      }
    }
    const checks = ctx.clarifications;
    const back = checks && checks.turn === turn && checks.count > 0;
    if (!any && !back) return ctx;
    return { ...ctx, asked: kept, ...(back ? { clarifications: { count: checks.count - 1, turn: turn - 1 } } : {}) };
  }
  const asked = ctx.asked?.[action];
  if (!asked || asked.turn !== turn) return ctx;
  const { [action]: _counted, ...rest } = ctx.asked!;
  const next: ConversationContext = { ...ctx, asked: asked.count > 1 ? { ...rest, [action]: { count: asked.count - 1, turn } } : rest };
  // A vague location is accepted as the best there is after two requests for
  // more: a request the caller never heard is not one of the two either.
  if (action === 'ASK_LOCATION_DETAIL' && ctx.locationDetailLastTurn === turn && (ctx.locationDetailAttempts ?? 0) > 0) {
    return { ...next, locationDetailAttempts: ctx.locationDetailAttempts! - 1, locationDetailLastTurn: undefined };
  }
  return next;
}

/** Field events for values that did not come from the caller's own words, marked with where they came from. */
function withSources(effects: Effect[], sourceOf: Partial<Record<SlotKey, string>>): Effect[] {
  return effects.map((effect) => {
    if (effect.type !== 'LOG_EVENT' || (effect.event !== CallEventType.FIELD_EXTRACTED && effect.event !== CallEventType.FIELD_CORRECTED)) return effect;
    const source = sourceOf[effect.payload?.field as SlotKey];
    return source ? { ...effect, payload: { ...effect.payload, source } } : effect;
  });
}

/** A judgment about a line already applied: danger, urgency and the help needed are read from it now. */
function foldJudgment(
  ctx: ConversationContext,
  text: string,
  judgments: CallJudgments | undefined,
  turn: number,
  planOptions: NextActionOptions,
  disputed?: 'words' | 'answer',
): Step {
  let next = withJudgments(ctx, judgments);
  next = { ...next, ...assessRisk(next, text) };
  const service = notClearlyHeard(next, serviceFromSpeech(next), disputed !== undefined);
  const step: Step = { context: service.context, effects: service.effects, output: {}, ended: false };
  // A yes found in one of two transcripts that disagree on it is nobody's to act on: the caller is asked.
  if (disputed === 'answer') return step;
  return confirmedByJudge(step, turn, planOptions) ?? step;
}

/**
 * A service the judge has just read from a line whose two transcripts
 * disagree is kept as not clearly heard: checked with the caller once
 * (`CLARIFY_FIELD`), and marked so on the lead if it is never confirmed.
 * The judge read one of two readings of a sound it never had.
 */
function notClearlyHeard(
  before: ConversationContext,
  read: { context: ConversationContext; effects: Effect[] },
  disputed: boolean,
): { context: ConversationContext; effects: Effect[] } {
  if (!disputed || before.values.serviceType || !read.context.values.serviceType) return read;
  return { ...read, context: { ...read.context, fieldSources: { ...(read.context.fieldSources ?? {}), serviceType: 'unsure' } } };
}

/**
 * The caller clearly said yes to the question pending, and the model has not
 * acted on it. On two real calls the caller said "Yes." to "is the number
 * you're calling from the best one?" three times, the judge was sure each
 * time, and the model saved nothing and asked again. The backend now takes
 * the answer itself, by the same rules as when the model reports it: a yes
 * on a later turn than the question, judged a confirmation and not a
 * correction. Null when there is nothing to act on.
 */
function confirmedByJudge(step: Step, turn: number, planOptions: NextActionOptions): Step | null {
  const ctx = step.context;
  const judged = ctx.judgments?.confirmation;
  const pending = ctx.pendingConfirmation;
  if (!judged || !pending || judged.callerTurn !== turn || turn <= pending.callerTurn || !isConfirmation(judged)) return null;
  // Not a yes to a read-back they spoke over and heard none of.
  if (pending.kind === 'details' && pending.cutAfter === '') return null;
  const evidence = { kind: pending.kind, text: judged.text, confirms: judged.confirms, corrects: judged.corrects, turn };

  if (pending.kind === 'callback_number') {
    // Only while the number is the question being asked: a yes to the safety
    // advice is not a yes to the number.
    if (ctx.phoneConfirmed || determineNextAction(ctx, planOptions).action !== 'CONFIRM_CALLBACK_NUMBER') return null;
    const confirmed = confirmCallerId(ctx, `caller_id_confirmed: the caller said "${judged.text}"`);
    return {
      ...step,
      context: confirmed.context,
      effects: [...step.effects, log(CallEventType.CONFIRMATION_JUDGED, evidence), ...confirmed.effects],
    };
  }

  // The details: only a read-back the caller heard in full, and still current.
  const current = pending.fieldVersion === (ctx.fieldVersion ?? 0);
  const heardInFull = pending.cutAfter === undefined || (pending.resumeTurn !== undefined && turn > pending.resumeTurn);
  const plan = determineNextAction(ctx, planOptions).action;
  if (!current || !heardInFull || (plan !== 'CONFIRM_DETAILS' && plan !== 'AWAIT_CONFIRMATION')) return null;
  const again = confirmedAfterCorrection(ctx, judged.text);
  if (again) return { ...step, context: again.context, effects: [...step.effects, again.effect] };
  const heard = heardInTheReadBack(ctx, judged.text);
  const done = finishCall({ ...heard.context, detailsConfirmed: true });
  return { ...done, effects: [...step.effects, log(CallEventType.CONFIRMATION_JUDGED, evidence), ...heard.effects, ...done.effects] };
}

/** The saved details each line of the read-back says aloud (`readBack`, `buildSummary`). */
const SAID_IN_THE_READ_BACK: ReadonlyArray<readonly [label: string, keys: readonly SlotKey[]]> = [
  ['Service', ['serviceType']],
  ['Location', ['location']],
  ['Destination', ['destination']],
  ['Vehicle', ['vehicleMake', 'vehicleModel', 'vehicleType']],
  // Read digit by digit when they dictated it; "this number" for the one they rang from, which is never in doubt.
  ['Callback number', ['customerPhone']],
];

/**
 * A detail kept as not clearly heard, said back to the caller in the
 * read-back, and answered with a plain yes: they have heard it and said it is
 * right, so it is no longer in doubt, and the lead does not ask the towing
 * team to confirm it. Only what the read-back said aloud: their name and
 * whether the vehicle moves are not in it, and stay marked. Only on a yes
 * that is nothing but a yes: one with a question after it ("Yep. And how long
 * will it take?") confirms the request and is left at that, and where the
 * words of the yes are not known nothing is cleared. The value is not
 * touched; that it was once in doubt, and why, is on the trail where it was
 * recorded, and this is recorded after it.
 */
function heardInTheReadBack(ctx: ConversationContext, said: string | undefined): { context: ConversationContext; effects: Effect[] } {
  if (!said || said.includes('?') || readYesNo(said) !== 'yes') return { context: ctx, effects: [] };
  const read = new Set(readBack(ctx).map((line) => line.label));
  const keys = SAID_IN_THE_READ_BACK.filter(([label]) => read.has(label))
    .flatMap(([, fields]) => fields)
    .filter((key) => ctx.fieldSources?.[key] === 'unsure' && ctx.values[key] !== undefined);
  if (keys.length === 0) return { context: ctx, effects: [] };
  const fieldSources = { ...(ctx.fieldSources ?? {}) };
  for (const key of keys) fieldSources[key] = 'stated';
  return {
    context: { ...ctx, fieldSources },
    effects: keys.map((key) =>
      log(CallEventType.FIELD_EXTRACTED, { field: key, value: ctx.values[key], source: `confirmed: read back to the caller, who said "${said}"; it had been kept as not clearly heard` }),
    ),
  };
}

/** The number the caller is ringing from is the one to call back on. */
function confirmCallerId(ctx: ConversationContext, source: string): { context: ConversationContext; effects: Effect[] } {
  return {
    context: {
      ...ctx,
      phoneConfirmed: true,
      phoneNeedsCollection: false,
      pendingConfirmation: null,
      fieldSources: { ...(ctx.fieldSources ?? {}), customerPhone: 'caller_id' },
    },
    effects: [log(CallEventType.FIELD_EXTRACTED, { field: 'customerPhone', value: ctx.values.customerPhone, source })],
  };
}

/**
 * A word that stands for "I did not catch it" is not a detail. On a real call
 * "Corolla" was heard as "Rula", and the model saved the vehicle type as
 * "unsure": that satisfied the vehicle question, so it was never asked again,
 * and the read-back said "the Rula unsure". Such a value is refused, the
 * question stays open, and the model is told to ask rather than fill it in.
 */
const PLACEHOLDER = /^(?:unsure|not sure|unknown|unclear|unspecified|not specified|not given|not provided|n\/?a|none|null|undefined|tbd|\?+|-+)$/i;

/**
 * A yes, a no or an "okay" is an answer to a yes-or-no question, and no
 * place, name or vehicle. On a real call (ada4611e) the caller muttered
 * something as they drew breath, it was transcribed "No.", and the model
 * saved the location as "No": the location question was then taken as
 * answered in part, its two follow-ups were used up while the caller gave
 * the address, and the call went on to the vehicle with "No" for where they
 * were.
 */
const A_YES_OR_A_NO = /^(?:yes|yeah|yep|yup|no|nope|nah|ok|okay|sure|right|alright|all right|mm-?hm+|uh-?huh)[.!,]*$/i;
const NEVER_ONLY_AN_ANSWER: readonly SlotKey[] = ['location', 'customerName', 'vehicleMake', 'vehicleModel', 'vehicleType'];

function dropPlaceholders(accepted: Partial<SlotValues>): Array<{ field: string; reason: string }> {
  const dropped: Array<{ field: string; reason: string }> = [];
  for (const [key, value] of Object.entries(accepted)) {
    if (typeof value !== 'string') continue;
    const said = value.trim();
    if (PLACEHOLDER.test(said)) {
      delete (accepted as Record<string, unknown>)[key];
      dropped.push({ field: key, reason: `"${value}" is not something the caller said. Leave a field out when you did not hear it, and ask the caller again.` });
    } else if (NEVER_ONLY_AN_ANSWER.includes(key as SlotKey) && A_YES_OR_A_NO.test(said)) {
      delete (accepted as Record<string, unknown>)[key];
      dropped.push({ field: key, reason: `"${value}" is a yes or a no, not an answer to this question. Save nothing for it, and ask the question again.` });
    }
  }
  return dropped;
}

/**
 * The make and model as they name a vehicle (`readVehicle`): a model said
 * alone is given its make, a make that is no make is replaced by the model's,
 * and words that name no vehicle are not saved at all. On a real call
 * (d16a64b4) "Pizza Corolla" was saved, read back and sent to the towing
 * team. Refused, the vehicle stays missing, and is asked for once more in
 * other words.
 */
function vehicleByName(accepted: Partial<SlotValues>, ctx: ConversationContext): { refused: Array<{ field: string; reason: string }>; makeFilledIn: boolean } {
  const nothing = { refused: [], makeFilledIn: false };
  // On the cascade path the kind is a kind of vehicle and nothing else: "rental Kia Sorento" and "Rental" were saved
  // as kinds and read back as "the Kia Sorento rental kia sorento" (rehearsal f1). The kind word in it, or none.
  if (ctx.cascade && typeof accepted.vehicleType === 'string') {
    const kind = VEHICLE_KIND.exec(accepted.vehicleType);
    if (kind) accepted.vehicleType = KIND_AS_SAVED[kind[1]!.toLowerCase()] ?? kind[1]!.toLowerCase();
    else delete accepted.vehicleType;
  }
  if (accepted.vehicleMake === undefined && accepted.vehicleModel === undefined) return nothing;
  // A make sent alone is read alone: it may be the caller putting the make right, and the model saved before
  // must not turn it back. A model sent alone is read with the make that is saved.
  const read = readVehicle(accepted.vehicleMake ?? ctx.values.vehicleMake, accepted.vehicleModel ?? (accepted.vehicleMake === undefined ? ctx.values.vehicleModel : undefined), { spoken: Boolean(ctx.cascade) });
  if (read.known) {
    const droppedModel = accepted.vehicleModel !== undefined && read.model === undefined ? accepted.vehicleModel : undefined;
    accepted.vehicleMake = read.make;
    if (read.model !== undefined) accepted.vehicleModel = read.model;
    else delete accepted.vehicleModel;
    return {
      refused: droppedModel ? [{ field: 'vehicleModel', reason: `"${droppedModel}" is not a model we know. Never say it to the caller.` }] : [],
      makeFilledIn: !read.makeGiven,
    };
  }
  const said = [accepted.vehicleMake, accepted.vehicleModel].filter(Boolean).join(' ');
  delete accepted.vehicleMake;
  delete accepted.vehicleModel;
  // A kind of vehicle sent as its make or model is the kind.
  const kind = VEHICLE_KIND.exec(said);
  if (kind && !accepted.vehicleType && !ctx.values.vehicleType) {
    accepted.vehicleType = KIND_AS_SAVED[kind[1]!.toLowerCase()] ?? kind[1]!.toLowerCase();
    return nothing;
  }
  return {
    refused: [{ field: 'vehicle', reason: `"${said}" is not a make or model we know, so it was not saved. Never say it to the caller.` }],
    makeFilledIn: false,
  };
}

/**
 * On the cascade path a destination the model only guessed at, while no place the vehicle is has been given, is that
 * place: the one place a caller names is where they are far more often than where they are going, and a wrong guess
 * is read back as "at ..." for them to put right, where a lost pickup ended the call without one. Rehearsal f2, last
 * run: "I need a tow to 300 Reunion Boulevard in Dallas, in the hotel car park." saved as the destination (marked
 * inferred), the location asked for, "I don't know.", and a callback in place of a lead.
 */
function guessedDestinationAsLocation(ctx: ConversationContext, op: Extract<IntakeOperation, { kind: 'update' }>, options: IntakeOptions): Extract<IntakeOperation, { kind: 'update' }> {
  const slots = op.slots as Record<string, unknown>;
  if (!options.cascade || !slots.destination || slots.location || ctx.values.location || !op.inferred?.includes('destination')) return op;
  const { destination, ...rest } = slots;
  return { ...op, slots: { ...rest, location: destination } as typeof op.slots, inferred: op.inferred.filter((key) => key !== 'destination') };
}

function update(
  ctx: ConversationContext,
  sent: Extract<IntakeOperation, { kind: 'update' }>,
  turn: number,
  options: IntakeOptions,
): Step {
  const op = guessedDestinationAsLocation(ctx, sent, options);
  const { accepted, rejected } = validateSlots(op.slots, { defaultRegionPrefix: options.defaultRegionPrefix, ...(options.cascade ? { anyCountry: true } : {}) });
  // On the cascade path a number is kept only when it is whole: part of one, or a garbled one, never takes the place of
  // the number they ring from (rehearsal o2: "8 Weaven Scene 4098408" saved as 84098408 over the confirmed caller ID).
  if (ctx.cascade && accepted.customerPhone !== undefined && !wholeNumber(String(op.slots.customerPhone ?? ''))) {
    delete accepted.customerPhone;
    rejected.push({ key: 'customerPhone', reason: 'not a whole phone number: part of one, or not clearly heard' });
  }
  const placeholders = dropPlaceholders(accepted);
  // Dropped without a word to the model: told a detail was refused, it asks
  // for it again, and there is nothing here to ask for. The trail says why.
  const answerAsNote = accepted.additionalNotes && onlyAnAnswer(accepted.additionalNotes) ? accepted.additionalNotes : undefined;
  if (answerAsNote) delete accepted.additionalNotes;
  const nameAsNote = nameNote(accepted, ctx, turn);
  // A name saved as it was spelled ("T-R-E-V-O-R") is the name it spells.
  if (accepted.customerName) accepted.customerName = spelledName(accepted.customerName) ?? accepted.customerName;
  const vehicleYear = yearOfVehicle(accepted, ctx, op.vehicleYear);
  // On the cascade path a two-figure year is taken only as people say one ("'16", "oh eight", "an 08"). Rehearsal g2:
  // "twenty seventeen" was heard as "20 team", sent as the year "20", saved as 2020 and read back.
  if (ctx.cascade && vehicleYear.year && op.vehicleYear && !/\d{4}/.test(op.vehicleYear) && typeof options.callerSaid === 'string' && !SAID_AS_A_SHORT_YEAR.test(options.callerSaid)) {
    vehicleYear.year = undefined;
  }
  const named = vehicleByName(accepted, ctx);
  const notAPlace: Array<{ field: string; reason: string }> = [];
  if (accepted.location) {
    const place = previewLocation(ctx, op, options.defaultRegionPrefix, options.cascade);
    if (place) accepted.location = place;
    else {
      notAPlace.push({ field: 'location', reason: `"${accepted.location}" says nothing of where they are, so it was not saved as the location. Ask where they are.` });
      delete accepted.location;
    }
  }
  // Before the help is looked at: a remark saved as the condition would stand behind a guessed kind of help.
  const remarks = remarkAsCondition(accepted);
  const guessed = [...remarks, ...unfoundedService(accepted, ctx, op, turn, options.callerSaid)];
  const service = problemAsService(accepted, ctx, options.judgments?.service);
  // The help that can only follow from what is wrong is not asked for (real call 1cb61224: "stuck in the mud", and the
  // caller was asked what was going on). Said back like any detail, so a wrong one is put right there.
  // A flat with no spare is a tow, whichever of the two was said first.
  if (ctx.spare === false && ctx.values.serviceType !== SERVICE_LABEL.tow && FLAT_TIRE.test(accepted.serviceType ?? ctx.values.serviceType ?? accepted.vehicleCondition ?? '')) {
    accepted.serviceType = SERVICE_LABEL.tow;
    service.inferred = true;
  } else if (ctx.spare === false && FLAT_TIRE.test(accepted.serviceType ?? '')) delete accepted.serviceType;
  if (ctx.cascade && !accepted.serviceType && !ctx.values.serviceType) {
    const help = helpThatFollows(accepted.vehicleCondition ?? ctx.values.vehicleCondition);
    if (help) {
      accepted.serviceType = help;
      service.inferred = true;
    }
  }
  const refused = [...placeholders, ...nameAsNote, ...vehicleYear.refused, ...named.refused, ...notAPlace, ...refuse(accepted), ...guessed, ...service.refused];
  const movable = movableFromCondition(accepted, ctx);
  const towed = !movable && !op.unsure?.includes('vehicleMovable') && towFromMovability(accepted, ctx, turn);
  const inferred: SlotKey[] = [
    ...(op.inferred ?? []),
    ...(named.makeFilledIn ? (['vehicleMake'] as const) : []),
    ...(service.inferred || towed ? (['serviceType'] as const) : []),
    ...(movable ? (['vehicleMovable'] as const) : []),
  ];
  // What is sent as said, held to what the caller has said on the call.
  const stated = unfoundedStated(accepted, ctx, op.slots as Readonly<Record<string, unknown>>, [...inferred, ...(op.unsure ?? []), ...(op.meant?.keys ?? [])], turn, options);
  // A name that is a vehicle word, or no name at all, is checked with the caller once before it is kept (cascade path).
  const nameDoubted = Boolean(options.cascade && accepted.customerName && !ctx.nameChecked && doubtfulName(accepted.customerName, ctx, accepted));
  if (nameDoubted && !stated.unsure.includes('customerName')) stated.unsure.push('customerName');

  // On the cascade path a destination that is the place the vehicle already is was misheard ("a tow to 300 Reunion
  // Boulevard" said of where they were): not saved. Rehearsal f1, last run: read back "at 300 Reunion Boulevard, going
  // to 300 Reunion Boulevard...".
  const had = assessLocation(ctx).road;
  const pickup = accepted.location ?? ctx.values.location;
  if (ctx.cascade && accepted.destination && pickup && samePlace(accepted.destination, pickup)) {
    rejected.push({ key: 'destination', reason: 'the same place as where the vehicle is, so not where it is going' });
    delete accepted.destination;
  }
  const merged = mergeSlots(ctx, accepted, rejected, { preferSpecific: true });
  // Where a value did not come from the caller's own words, the trail says so.
  const sourceOf: Partial<Record<SlotKey, string>> = {};
  for (const key of op.inferred ?? []) sourceOf[key] = 'inferred by the model';
  if (named.makeFilledIn) sourceOf.vehicleMake = `inferred: the make of the ${accepted.vehicleModel ?? 'model'}`;
  if (service.inferred) sourceOf.serviceType = 'inferred: the problem described was saved as the help needed';
  if (movable) sourceOf.vehicleMovable = `inferred from the condition "${accepted.vehicleCondition ?? ctx.values.vehicleCondition}"`;
  if (towed) sourceOf.serviceType = 'inferred: asked whether it can move or needs to be towed, the caller said it cannot move';
  for (const key of op.meant?.keys ?? []) sourceOf[key] = `meant by the caller's answer to "${op.meant!.question}"`;
  for (const key of op.unsure ?? []) sourceOf[key] = 'not clearly heard';
  for (const key of stated.unsure) sourceOf[key] = "not clearly heard: the caller's words on the call do not have it";
  const effects = withSources(merged.effects, sourceOf);
  for (const { field, reason } of stated.refused) {
    effects.push(log(CallEventType.FIELD_REJECTED, { field, value: String((op.slots as Record<string, unknown>)[field] ?? ''), reason: "sent as the caller's words, and nothing the caller said on the call has it" }));
  }
  if (answerAsNote) {
    effects.push(log(CallEventType.FIELD_REJECTED, { field: 'additionalNotes', value: answerAsNote, reason: "only the caller's answer to a question, with nothing to pass on: not kept as a note" }));
  }
  const rejectedOut: Array<{ field: string; reason: string }> = [
    ...rejected.map((r) => ({ field: r.key as string, reason: r.reason })),
    ...refused,
    ...stated.refused,
  ];
  // The words the gateway had for the turn are the caller's too, a running text among them: the turn's line may
  // never be written (its transcript lost), and what is held to the call's words later is held to these.
  let next = withJudgments(withCallerLines(merged.context, [options.callerSaid ?? '', options.callerSaidOther ?? '']), options.judgments);
  const year = withVehicleYear(next, vehicleYear.year, merged.changed.length === 0);
  next = year.context;
  effects.push(...year.effects);
  // Another road than the one more was asked about: the question is owed for the new one, unless they said they have no
  // more to give (real call 1cb61224: "It's Mill Creek Road, not Miller." was taken for the cross street).
  const roadNow = assessLocation(next).road;
  if (ctx.cascade && merged.changed.includes('location') && (ctx.locationDetailAttempts ?? 0) === 1 && roadNow && had && !samePlace(roadNow, had)) {
    const { ASK_LOCATION_DETAIL: _asked, ...asked } = next.asked ?? {};
    next = { ...next, asked, locationDetailAttempts: 0, locationDetailLastTurn: undefined };
  }
  // The other order (rehearsal f1, last run): "a tow to 300 Reunion Boulevard" saved as the destination, then the same
  // place given as where they are. The destination was where they are, misheard: taken off.
  if (ctx.cascade && merged.changed.includes('location') && next.values.destination && next.values.location && samePlace(next.values.destination, next.values.location)) {
    const { destination, ...values } = next.values;
    next = { ...next, values };
    effects.push(log(CallEventType.FIELD_REJECTED, { field: 'destination', value: String(destination), reason: 'the same place as where the vehicle is, so not where it is going' }));
  }

  // Where each value came from. Re-sending a value the model was unsure of,
  // without flagging it again, means the caller has now confirmed it.
  const sources: Partial<Record<SlotKey, FieldSource>> = { ...(next.fieldSources ?? {}) };
  for (const key of Object.keys(accepted) as SlotKey[]) {
    if (merged.ignored.includes(key)) continue;
    if (op.unsure?.includes(key) || stated.unsure.includes(key)) sources[key] = 'unsure';
    else if (inferred.includes(key)) sources[key] = 'inferred';
    // Sent by the model, in the caller's words: a value that was only inferred
    // before has now been said.
    else if (merged.changed.includes(key) || sources[key] === 'unsure' || sources[key] === 'inferred') sources[key] = 'stated';
  }
  next = { ...next, fieldSources: sources, ...(nameDoubted ? { nameChecked: true } : {}) };
  // Where each detail came from, for the lead: only where the pipeline asks, so other leads are as they were.
  const heardWords = (options.callerSaid ?? '').trim();
  if (options.evidence && heardWords && merged.changed.length > 0) {
    const evidence = { ...(next.fieldEvidence ?? {}) };
    for (const key of merged.changed) evidence[key] = { turn, words: heardWords };
    next = { ...next, fieldEvidence: evidence };
  }

  if (merged.changed.includes('customerPhone') && next.pendingConfirmation?.kind === 'callback_number') {
    next = { ...next, pendingConfirmation: null };
  }

  if (op.callerIdConfirmed === true && !next.phoneConfirmed) {
    const pending = next.pendingConfirmation;
    const judged = pending?.kind === 'callback_number' ? latestConfirmation(next, turn) : null;
    if (judged && !isConfirmation(judged)) {
      const reason = notConfirmed(judged, 'the number');
      effects.push(log(CallEventType.CONFIRMATION_REJECTED, { kind: 'callback_number', reason, judged: judged.text }));
      rejectedOut.push({ field: 'callerIdConfirmed', reason });
    } else if (pending?.kind === 'callback_number' && turn > pending.callerTurn) {
      const confirmed = confirmCallerId({ ...next, fieldSources: sources }, 'caller_id_confirmed');
      next = confirmed.context;
      effects.push(...confirmed.effects);
    } else if (next.phoneNeedsCollection && next.values.customerPhone && questionAnswered(next, turn)?.action === 'ASK_CALLBACK_NUMBER') {
      // Asked which number to call back on, they said the one they are calling from: that is an answer, and it is
      // this number. On a real call (073065aa) "it's this one", said three times, was refused each time as a number
      // "not asked about yet", and the question went round until it ran out of tries.
      const confirmed = confirmCallerId({ ...next, fieldSources: sources }, 'caller_id_confirmed: asked for a number, the caller said the one they are calling from');
      next = confirmed.context;
      effects.push(...confirmed.effects);
    } else {
      const reason =
        pending?.kind === 'callback_number'
          ? 'The caller has not answered yet. Wait for their answer before saving it.'
          : 'You have not asked the caller about this number yet. Ask when it is the next action.';
      effects.push(log(CallEventType.CONFIRMATION_REJECTED, { kind: 'callback_number', reason }));
      rejectedOut.push({ field: 'callerIdConfirmed', reason });
    }
  } else if (op.callerIdConfirmed === false && !merged.changed.includes('customerPhone')) {
    // "Not this number" is an answer to the question about the number, and to nothing else. On a real call
    // (073065aa) the model sent it with a save of the make and model, three questions before the number had been
    // mentioned: the caller was then asked for "the best number to call you back on" as if they had refused this
    // one. Sent before the question has been put and answered, it is left out, as a yes to it is.
    const pending = next.pendingConfirmation;
    if (pending?.kind === 'callback_number' && turn > pending.callerTurn) {
      next = { ...next, phoneConfirmed: false, phoneNeedsCollection: true, pendingConfirmation: null, ...(options.cascade ? { callerIdRefused: true } : {}) };
    } else {
      effects.push(log(CallEventType.CONFIRMATION_REJECTED, { kind: 'callback_number', reason: 'A no to the number, sent before the caller had been asked about it: left out.' }));
    }
  }

  // What the caller's own words on this turn settle, whatever the model sent with them (`callerIdFromWords`,
  // `locationDetailDeclined`): read here as well as from the line itself, which is often written after the reply.
  const said = [options.callerSaid, options.callerSaidOther].filter((reading): reading is string => Boolean(reading?.trim()));
  if (said.length > 0 && op.callerIdConfirmed !== false && !merged.changed.includes('customerPhone')) {
    const number = callerIdFromWords(next, said, turn);
    next = number.context;
    effects.push(...number.effects);
  }
  if (said.length > 0 && !merged.changed.includes('location')) next = locationDetailDeclined(next, said, turn);

  next = { ...next, ...assessRisk(next) };

  // Nothing new: what the caller said was taken for a detail when it was not.
  const nothingNew =
    merged.changed.length === 0 &&
    vehicleYear.year === undefined &&
    merged.ignored.length === 0 &&
    rejectedOut.length === 0 &&
    next.phoneConfirmed === ctx.phoneConfirmed &&
    next.phoneNeedsCollection === ctx.phoneNeedsCollection &&
    (Object.keys(accepted) as SlotKey[]).every((key) => sources[key] === ctx.fieldSources?.[key]);

  return {
    context: next,
    effects,
    output: {
      // The year is named as saved whenever it was sent, also when the backend had it already: it was a detail.
      saved: { ...Object.fromEntries(merged.changed.map((key) => [key, next.values[key]])), ...(vehicleYear.year ? { vehicleYear: next.vehicleYear } : {}) },
      ...(merged.ignored.length > 0
        ? { keptMoreSpecific: Object.fromEntries(merged.ignored.map((key) => [key, next.values[key]])) }
        : {}),
      rejected: rejectedOut,
      ...(nothingNew ? { note: NOTHING_NEW } : {}),
    },
    ended: false,
  };
}

/**
 * Keeps the vehicle's year on the context. A year that changes what is saved
 * makes a read-back already given stale, like any other detail, so the
 * version of the details moves on (`bump`: unless the same update already
 * moved it).
 */
function withVehicleYear(ctx: ConversationContext, year: string | undefined, bump: boolean, source?: string): { context: ConversationContext; effects: Effect[] } {
  if (!year || year === ctx.vehicleYear) return { context: ctx, effects: [] };
  const before = ctx.vehicleYear;
  return {
    context: { ...ctx, vehicleYear: year, ...(bump ? { fieldVersion: (ctx.fieldVersion ?? 0) + 1 } : {}) },
    effects: [
      before === undefined
        ? log(CallEventType.FIELD_EXTRACTED, { field: 'vehicleYear', value: year, ...(source ? { source } : {}) })
        : log(CallEventType.FIELD_CORRECTED, { field: 'vehicleYear', from: before, to: year, ...(source ? { source } : {}) }),
    ],
  };
}

/** Words that make a number in the same line part of an address, not a year. */
const ON_A_ROAD = /\b(?:street|st|avenue|ave|road|rd|boulevard|blvd|drive|dr|lane|ln|way|court|ct|highway|hwy|route|interstate|exit|mile|suite|unit|apt|apartment)\b\.?/i;

/**
 * The year, from the caller's own answer to "what year is it?". The model is
 * asked to save it, and has been known to save nothing for an answer it has
 * no habit of saving; the question is never asked twice, so a year it did
 * not save would be lost. Only on the turn after the question was put, and
 * only from a line with one number in it that is a year: "It's a 2016.",
 * not "2016 or 2017", and not a line that names a road, where the number is
 * a house number ("I'm at 2016 Holloway Street").
 */
function yearFromSpeech(ctx: ConversationContext, text: string, saidOn: number): { context: ConversationContext; effects: Effect[] } {
  const asked = ctx.asked?.ASK_VEHICLE_YEAR;
  if (ctx.vehicleYear || !asked || saidOn !== asked.turn + 1) return { context: ctx, effects: [] };
  const numbers = text.match(/\d+/g) ?? [];
  if (numbers.length !== 1 || !YEAR.test(numbers[0]!) || ON_A_ROAD.test(text)) return { context: ctx, effects: [] };
  return withVehicleYear(ctx, numbers[0]!, true, `the caller's answer to the year question: "${text}"`);
}

const FLAT_TIRE = /\bflat\b|\bt[iy]re\b/i;
const NO_SPARE = /\b(?:no|not have an?|don'?t have (?:an? |any |the )?|haven'?t got (?:an? )?|without an?|isn'?t an?|missing (?:an?|the|my)) ?(?:good |working |usable )?spare\b|\bspare(?:'s| is| was)? (?:also |too |as well )?(?:flat|gone|missing|bad|no good|shot)\b/i;
const HAS_SPARE = /\b(?:have|got|there'?s|there is|with) (?:an? |the |my )?(?:good |full-size |full size |working )?spare\b/i;

/**
 * The answer the help turns on, from their words, whenever they say it: no spare makes a flat a tow (real call bcdd5768:
 * the caller had to work that out), and the fuel an empty tank takes.
 */
function jobFromSpeech(ctx: ConversationContext, said: string, pending: string | undefined): { context: ConversationContext; effects: Effect[] } {
  const none = { context: ctx, effects: [] as Effect[] };
  if (!ctx.allQuestions) return none;
  const words = said.replace(/[‘’]/g, "'");
  const fuel = /\b(diesel|regular|premium|unleaded)\b/i.exec(words)?.[1]?.toLowerCase() ?? (pending === 'ASK_FUEL' && /\b(?:gas|gasoline|petrol)\b/i.test(words) ? 'regular' : undefined);
  if (fuel && !ctx.fuelKind && (pending === 'ASK_FUEL' || /\bfuel\b/i.test(ctx.values.serviceType ?? ''))) return { context: { ...ctx, fuelKind: fuel }, effects: [] };
  const plain = pending === 'ASK_SPARE' ? readYesNo(words) : null;
  const asks = words.includes('?');
  const answer =
    plain ??
    (pending !== 'ASK_SPARE' || asks ? null : /\b(?:don'?t|do not|haven'?t|doesn'?t|isn'?t|nah|nope|none)\b/i.test(words) ? 'no' : /^\W*(?:yes|yeah|yep|yup|sure|i do|i have|i've got|there is|there's one)\b(?!.*\b(?:but|not|no)\b)/i.test(words) ? 'yes' : null);
  const spare = NO_SPARE.test(words) ? false : HAS_SPARE.test(words) && !words.includes('?') ? true : answer === 'no' ? false : answer === 'yes' ? true : undefined;
  return spare === undefined ? none : withSpare(ctx, spare, said);
}

/** Whether there is a spare, kept; a flat without one becomes a tow. */
function withSpare(ctx: ConversationContext, spare: boolean, said: string): { context: ConversationContext; effects: Effect[] } {
  if (spare === ctx.spare) return { context: ctx, effects: [] };
  const next: ConversationContext = { ...ctx, spare };
  if (spare || ctx.values.serviceType === SERVICE_LABEL.tow || !FLAT_TIRE.test(ctx.values.serviceType ?? ctx.values.vehicleCondition ?? '')) return { context: next, effects: [] };
  const merged = mergeSlots(next, { serviceType: SERVICE_LABEL.tow }, []);
  return {
    context: { ...merged.context, fieldSources: { ...(merged.context.fieldSources ?? {}), serviceType: 'inferred' } },
    effects: withSources(merged.effects, { serviceType: `a flat with no spare has to be towed: "${said}"` }),
  };
}

/** "This one", "this number", "the one I'm calling from", "same number": the number they are ringing from, said as people say it. */
const THIS_NUMBER =
  /\b(?:this (?:one|number|phone)|the (?:one|number) (?:i'?m|i am|we'?re) calling (?:from|on)|(?:the )?same (?:one|number)|it'?s this\b|this is (?:it|fine|good|the (?:one|(?:right|best|correct|same) (?:one|number))))/i;
/** A yes to "is this the best number?" that the yes-and-no reader does not take for one: "Obviously.", "Of course.", "That's right." */
const NUMBER_YES = /\b(?:obviously|of course|definitely|absolutely|for sure|that'?s (?:right|correct|fine|the one)|(?:right|correct|best|good) (?:one|number))\b/i;
/** Anything in a line that makes it not a plain yes to this number: a no, another number. */
const NOT_THIS_NUMBER = /\b(?:not|different|another|other)\b/i;

/**
 * Asked which number to call back on, they said "this one". The model is
 * meant to save that, and has no number to save: on a real call (073065aa)
 * "Is this one?", "Yeah, it's this one, as I said." and "I said it's this
 * one." all went by, the last with a save of "the number they're calling
 * from", refused as no phone number. The number they are ringing from is
 * known, and saying so settles it. Only as an answer to that question, and
 * not from a line two transcripts read differently.
 */
function callerIdFromSpeech(ctx: ConversationContext, text: string, saidOn: number): { context: ConversationContext; effects: Effect[] } {
  return callerIdFromWords(ctx, [text], saidOn);
}

/**
 * The same, from every reading there is of the turn, and for the yes-or-no
 * form of the question too ("Is this the best number to reach you on?").
 *
 * Whether the number is settled was left to the model: it is told to send
 * `callerIdConfirmed` when they say yes. On a real call (7a0baa79) it did
 * not, four turns running. They said "Yeah." (one transcriber wrote "here"):
 * the model saved nothing, twice, and asked again. They said "Obviously.":
 * read as a question, answered, asked again. "Why do you ask me that?":
 * asked again. "But I did say that this is the right number to call me
 * back": given up on as "asked 3 times without a clear answer". A yes to
 * that question is the caller's to give and this side's to read. Read from
 * either transcript, where neither has a no or another number in it: the
 * number is read back to them before the request is sent, so a yes misheard
 * is one they can still correct.
 */
function callerIdFromWords(ctx: ConversationContext, readings: readonly string[], saidOn: number): { context: ConversationContext; effects: Effect[] } {
  const nothing = { context: ctx, effects: [] as Effect[] };
  if (ctx.phoneConfirmed || !ctx.values.customerPhone || readings.length === 0) return nothing;
  const asked = questionAnswered(ctx, saidOn)?.action;
  const pending = ctx.pendingConfirmation;
  const confirming = asked === 'CONFIRM_CALLBACK_NUMBER' || (pending?.kind === 'callback_number' && saidOn > pending.callerTurn);
  if (!confirming && asked !== 'ASK_CALLBACK_NUMBER') return nothing;
  if (readings.some((said) => readYesNo(said) === 'no' || NOT_THIS_NUMBER.test(said) || said.replace(/\D/g, '').length >= 4)) return nothing;
  const yes = readings.find((said) => THIS_NUMBER.test(said) || (confirming && (readYesNo(said) === 'yes' || NUMBER_YES.test(said))));
  if (yes === undefined) return nothing;
  return confirmCallerId(ctx, `caller_id_confirmed: asked about the number, the caller said "${yes}"`);
}

/** "No.", "No, that's it.", "That's all I know.", "There's no number.": nothing more of where they are is coming. */
const NO_MORE_OF_IT =
  /^(?:no|nope|nah)\b[\s,.!]*(?:that'?s (?:it|all)\b.*|nothing(?: else)?|not really|i don'?t(?: know)?)?[\s.!]*$|\bthat'?s (?:it|all)\b|\b(?:no|don'?t (?:see|have|know)|can'?t see) (?:a |an |any |the )?(?:house |street |cross )?(?:number|street|sign|address)/i;

/**
 * Asked for more of where they are (a house number, a cross street), they
 * said they have none: "No. That's it.", "I don't know." That is an answer,
 * and the question is not put again. On a real call (7a0baa79) "No. That's
 * it." (one transcriber wrote "No dashes.") was followed by "What's the
 * nearest cross street on 173rd Street?", and the caller swore: a request
 * for more was counted as unanswered until it had been made twice, whatever
 * they said to the first. Read from either transcript; not from a turn that
 * has a figure in it, which may be the house number.
 */
function locationDetailDeclined(ctx: ConversationContext, readings: readonly string[], saidOn: number): ConversationContext {
  if (questionAnswered(ctx, saidOn)?.action !== 'ASK_LOCATION_DETAIL') return ctx;
  // Not knowing the street is no reason not to ask the town: without either, nobody can find it.
  if (ctx.allQuestions && assessLocation(ctx).which && (ctx.locationDetailAttempts ?? 0) < MAX_LOCATION_DETAIL_ATTEMPTS) return ctx;
  if ((ctx.locationDetailAttempts ?? 0) >= MAX_LOCATION_DETAIL_ATTEMPTS) return ctx;
  if (readings.some((said) => /\d/.test(said))) return ctx;
  if (!readings.some((said) => saysDoesNotKnow(said) || NO_MORE_OF_IT.test(said.trim()))) return ctx;
  return { ...ctx, locationDetailAttempts: MAX_LOCATION_DETAIL_ATTEMPTS, locationDetailLastTurn: undefined };
}

/** A kind of vehicle, named in so many words. */
const VEHICLE_KIND = /\b(suv|sedan|coupe|hatchback|minivan|van|pickup truck|pickup|truck|motorcycle|motorbike|rv|motorhome|crossover|convertible|station wagon|car)\b/i;
/** Words just in front of it that make it not theirs: "it's not a truck", "I don't have a car". */
const NOT_THAT_KIND = /\b(?:not|isn'?t|ain'?t|no|without|don'?t have|do not have)\s+(?:an?\s+|the\s+|my\s+)?$/i;
/** As it is saved, where that is not as it is said. */
const KIND_AS_SAVED: Readonly<Record<string, string>> = { suv: 'SUV', rv: 'RV' };

/**
 * The kind of vehicle, from the caller's own answer to the vehicle question,
 * when nothing of the vehicle is saved: "It's an SUV.", "A pickup truck.".
 * The model saves it, when it is asked for a reply that quotes those words.
 * On a real call (c2f3acef) the caller said "An SUV." and the reply made of
 * it was not the one that quoted it; twice before, "It's an SUV. I don't know
 * the make and model." had been written by one transcriber as "I can
 * actually bearded on the make and model.". The vehicle was never saved, and
 * the towing team was sent a callback "to ask what you're driving". Only on
 * the turn after the vehicle was asked about, so "my car" in answer to
 * anything else says nothing of what kind it is; and not from a line two
 * transcripts read differently (`callerSpeech`).
 */
function vehicleKindFromSpeech(ctx: ConversationContext, text: string, saidOn: number): { context: ConversationContext; effects: Effect[] } {
  const nothing = { context: ctx, effects: [] as Effect[] };
  if (ctx.values.vehicleType || ctx.values.vehicleMake || ctx.values.vehicleModel) return nothing;
  const heard = questionAnswered(ctx, saidOn);
  if (heard?.action !== 'ASK_VEHICLE' && heard?.action !== 'ASK_VEHICLE_DETAIL') return nothing;
  const named = VEHICLE_KIND.exec(text);
  if (!named || NOT_THAT_KIND.test(text.slice(0, named.index))) return nothing;
  const said = named[1]!.toLowerCase();
  const merged = mergeSlots(ctx, { vehicleType: KIND_AS_SAVED[said] ?? said }, []);
  return { context: merged.context, effects: withSources(merged.effects, { vehicleType: `the caller's answer to the vehicle question: "${text}"` }) };
}

/**
 * The name, from the caller's own answer to "who am I speaking with?", when
 * nobody has saved it. The model saves it, usually before the line's words
 * are even transcribed. But when the next question is asked before the save
 * (speak first), or a model asks it and skips the save, a caller who hangs up
 * during that question took their name with them: on simulated calls "My name
 * is Ali." was followed by "What year is the Corolla?", the caller hung up,
 * and the towing team got a callback with the name missing instead of a lead.
 * Only from a line said on the turn straight after the name question was the
 * last thing put, so "It's a Honda City." in answer to the vehicle question
 * is never taken for one, and only a line that plainly gives a name
 * (`nameIn`). Kept aside, and used only if the call ends with no name
 * (`withHeardName`): saved at once, it was saved twice, and the model, told
 * its own save of the same name was "nothing new", lost its way on simulated
 * calls. The model's save, from the audio, is the one that counts.
 */
function nameFromSpeech(ctx: ConversationContext, text: string, saidOn: number): ConversationContext {
  if (ctx.values.customerName) return ctx;
  if (questionAnswered(ctx, saidOn)?.action !== 'ASK_CUSTOMER_NAME') return ctx;
  const name = nameIn(text);
  return name ? { ...ctx, heardName: { name, said: text } } : ctx;
}

/**
 * The question a caller's line on turn `saidOn` answers: the one put to them
 * on the turn before. The plan for a turn is put as the turn begins, so this
 * turn's may already be the next one; the one before it is then kept as
 * `answering`. Undefined when nothing was put on the turn before.
 */
function questionAnswered(ctx: ConversationContext, saidOn: number): { action: string; turn: number } | undefined {
  const put = ctx.lastPut;
  const heard = put && put.turn < saidOn ? put : put?.turn === saidOn ? ctx.answering : undefined;
  return heard?.turn === saidOn - 1 ? heard : undefined;
}

/** Times one question may go uncounted because the caller asked to hear it again: a line too bad to hear on does not go round for ever. */
export const NOT_CAUGHT_LIMIT = 2;

/**
 * "What?", "Sorry?": the caller did not catch the question put to them on
 * the turn before (`asksToHearAgain`), so it does not count as a try. The
 * reply puts it again, plainly, and a question is given up on only after
 * the tries the caller heard. On a real call (ca8243f5) two "What?"s were
 * counted as tries at finding out what help the caller needed; it was given
 * up on before they said "My car is stuck", and the call became a callback
 * without it.
 *
 * The line usually comes after this turn's state was read, which has
 * already counted the question once more for this turn: that count stands,
 * and the one before it goes. For safety advice it is due again (`unask`).
 */
function notCaught(ctx: ConversationContext, text: string, saidOn: number): ConversationContext {
  if (!asksToHearAgain(text)) return ctx;
  const heard = questionAnswered(ctx, saidOn);
  if (!heard) return ctx;
  const { action } = heard;
  const taken = ctx.notCaught?.[action] ?? 0;
  if (taken >= NOT_CAUGHT_LIMIT) return ctx;
  const notCaughtNow = { ...(ctx.notCaught ?? {}), [action]: taken + 1 };
  if (action === 'HANDLE_SAFETY') {
    const due = unask(ctx, action, heard.turn);
    return due === ctx ? ctx : { ...due, notCaught: notCaughtNow };
  }
  const asked = ctx.asked?.[action];
  // Tries counted before this turn: put again on it already, this turn's own count stays.
  const before = asked ? (asked.turn === saidOn ? asked.count - 1 : asked.count) : 0;
  if (!asked || before < 1) return ctx;
  const { [action]: _counted, ...rest } = ctx.asked!;
  const next: ConversationContext = {
    ...ctx,
    asked: asked.count > 1 ? { ...rest, [action]: { count: asked.count - 1, turn: asked.turn } } : rest,
    notCaught: notCaughtNow,
  };
  // A vague location is accepted after two requests for more: one not caught is not one of them.
  const attempts = ctx.locationDetailAttempts ?? 0;
  if (action === 'ASK_LOCATION_DETAIL' && attempts > (asked.turn === saidOn ? 1 : 0)) return { ...next, locationDetailAttempts: attempts - 1 };
  return next;
}

/**
 * "I'm not sure.", "No, I don't know." in answer to what they are driving:
 * an answer, counted (`ConversationContext.vehicleNotKnown`). On a real call
 * (4dbce454) the caller said it twice, then "It's a SUV", and was asked for
 * the make and model a fourth time: a caller's "I don't know" was no
 * different from saying nothing, so each question ran out its tries. After
 * one, only the kind of vehicle is asked for and the make and model never
 * again; after two, the vehicle is left for the towing team (next-action.ts).
 */
function vehicleNotKnown(ctx: ConversationContext, text: string, saidOn: number): ConversationContext {
  if (!saysDoesNotKnow(text) && !saysUnsure(text)) return ctx;
  const heard = questionAnswered(ctx, saidOn);
  if (heard?.action !== 'ASK_VEHICLE' && heard?.action !== 'ASK_VEHICLE_DETAIL') return ctx;
  return { ...ctx, vehicleNotKnown: (ctx.vehicleNotKnown ?? 0) + 1 };
}

/**
 * On a real call "So how's the weather over there?" was saved as the caller's
 * number, already saved, and the reply after it ignored the question. The
 * required action is not named by its label: the note's labels are the
 * note's to change.
 */
const NOTHING_NEW = "Nothing new was saved: that wasn't a new detail. Reply to what they actually said, then carry on with the required action.";

function businessInfo(ctx: ConversationContext, topic: FaqTopic | null, question: string, config: FlowConfig): Step {
  const resolution = resolveFaq(topic, question, config.facts);

  if (resolution.resolved) {
    return {
      context: { ...ctx, faqCount: ctx.faqCount + 1 },
      effects: [log(CallEventType.FAQ_ANSWERED, { question })],
      output: { answered: true, fact: resolution.fact, rule: 'Answer using only this fact. Add nothing to it.' },
      ended: false,
    };
  }

  // How soon and how much: there is a ready answer, and the lead carries the
  // promise it makes. No callback is raised for these: the lead is followed
  // up anyway, and on a real call each repeat of the question raised another.
  const asked: AskedAbout[] = topic === 'eta' ? ['eta'] : topic === 'pricing' ? ['price'] : askedAbout(question);
  if (asked.length > 0) {
    return {
      context: withAsked(ctx, asked),
      effects: [log(CallEventType.FAQ_ANSWERED, { question, answered: false, noted: asked })],
      output: {
        answered: false,
        reason: resolution.reason,
        rule: `Say this, once, and then carry on from where you were: "${asked.map((a) => (a === 'eta' ? ETA_ANSWER : PRICE_ANSWER)).join(' ')}"`,
      },
      ended: false,
    };
  }

  const raised = callback(ctx, question);
  return {
    ...raised,
    output: {
      answered: false,
      reason: resolution.reason,
      rule: 'You cannot answer this. Say so in one short sentence, and that the towing team will go over it when they call. Do not guess. Then carry on from where you were.',
      callbackRaised: true,
    },
  };
}

function complete(ctx: ConversationContext, callerConfirmed: boolean, turn: number, planOptions: NextActionOptions, disputed = false, agreed = false): Step {
  const plan = determineNextAction(ctx, planOptions);
  if (plan.action !== 'CONFIRM_DETAILS' && plan.action !== 'AWAIT_CONFIRMATION') {
    const reason = plan.action === 'HANDLE_SAFETY' ? 'Give the safety advice first: it is the required action.' : 'Not everything needed is saved yet.';
    return { context: ctx, effects: [], output: { success: false, reason }, ended: false };
  }
  if (callerConfirmed && disputed) {
    const reason = 'One transcript of what the caller just said has a yes and the other a no. Ask once more, in a few words: "Was that a yes?"';
    return {
      context: ctx,
      effects: [log(CallEventType.CONFIRMATION_REJECTED, { kind: 'details', reason })],
      output: { success: false, needsConfirmation: true, reason },
      ended: false,
    };
  }

  const pending = ctx.pendingConfirmation;
  const current = pending?.kind === 'details' && pending.fieldVersion === (ctx.fieldVersion ?? 0);
  // `agreed`: the number put to them alone, said again in full. That is their yes, whatever the line is judged to be.
  const judged = current && !agreed ? latestConfirmation(ctx, turn) : null;
  // They spoke over the read-back and heard none of it: whatever they said, it was not a yes to details
  // nobody had read to them. It is read to them first (`AWAIT_CONFIRMATION`, cut).
  if (callerConfirmed && current && pending!.cutAfter === '') {
    const reason = 'The caller spoke over the read-back and heard none of it. Read the details to them first, then wait for their answer.';
    return { context: ctx, effects: [log(CallEventType.CONFIRMATION_REJECTED, { kind: 'details', reason })], output: { success: false, needsConfirmation: true, reason }, ended: false };
  }
  if (callerConfirmed && current && turn > pending!.callerTurn && (!judged || isConfirmation(judged))) {
    const again = confirmedAfterCorrection(ctx);
    if (again) return { context: again.context, effects: [again.effect], output: { success: false, needsConfirmation: true, reason: again.reason }, ended: false };
    // The words of their yes, where the judge has read the line: the model's word that they said yes is not their words.
    const heard = heardInTheReadBack(ctx, judged?.text);
    const done = finishCall({ ...heard.context, detailsConfirmed: true });
    return { ...done, effects: [...heard.effects, ...done.effects] };
  }

  if (callerConfirmed) {
    const reason = judged
      ? notConfirmed(judged, 'the details')
      : current
        ? 'The caller has not answered the read-back yet. Wait for them to confirm.'
        : 'These details have not been read back to the caller yet. Read them back first.';
    return {
      context: ctx,
      effects: [log(CallEventType.CONFIRMATION_REJECTED, { kind: 'details', reason })],
      output: { success: false, needsConfirmation: true, reason },
      ended: false,
    };
  }
  return { context: ctx, effects: [], output: { success: false, needsConfirmation: true }, ended: false };
}

function callback(ctx: ConversationContext, reason: string): Step {
  if (ctx.callbackRaised) {
    return {
      context: ctx,
      effects: [],
      output: { callbackRaised: true, note: 'A callback is already arranged for this call.' },
      ended: false,
    };
  }

  return {
    context: { ...ctx, callbackRaised: true, escalationReason: reason },
    effects: [{ type: 'CREATE_CALLBACK', reason }, log(CallEventType.CALLBACK_CREATED, { reason })],
    output: { callbackRaised: true },
    ended: false,
  };
}

function silence(ctx: ConversationContext, config: FlowConfig): Step {
  const silenceStreak = ctx.silenceStreak + 1;
  const counted = { ...ctx, silenceStreak };

  if (silenceStreak >= config.maxSilenceStreak) {
    const result = finishCall(counted, 'Caller went silent before intake finished.');
    return { ...result, effects: [log(CallEventType.CUSTOMER_SILENCE, { streak: silenceStreak }), ...result.effects] };
  }

  return {
    context: counted,
    effects: [log(CallEventType.CUSTOMER_SILENCE, { streak: silenceStreak })],
    output: { silenceStreak },
    ended: false,
  };
}

/**
 * Everything the caller's own words on a turn settle, read here and not left
 * to the model: whether the vehicle moves, its year, its kind, a yes to the
 * number they are ringing from, their name (kept aside), that there is no
 * more of the location to give, that they did not catch the question, that
 * they do not know, and that they have answered already.
 *
 * `readings`: every reading there is of the turn, the one the call goes by
 * first. Two transcripts that differ are not a reason to read nothing: each
 * detail is read from the first reading that has it. Held back on such
 * turns, "I don't know" and "an SUV" went unread and the question was asked
 * again (real calls c2f3acef, d16a64b4). What is read this way is said in
 * the read-back, where the caller can put it right.
 *
 * Called twice for a turn: with the read of its state, before the reply is
 * chosen, and when its line is written (`callerSpeech`), often after the
 * reply and from a later transcript. What is saved is saved once, by its
 * nature; what is counted is counted once (`wordsReadOn`).
 */
function readWords(ctx: ConversationContext, text: string, given: readonly string[], saidOn: number): { context: ConversationContext; effects: Effect[] } {
  const all = [...new Set(given)];
  // A question or a complaint gives no detail unless it also answers the question pending (`givesDetail`).
  const pending = questionAnswered(ctx, saidOn)?.action;
  const readings = all.filter((said) => givesDetail(said, pending));
  const firstTo = (read: (ctx: ConversationContext, said: string) => { context: ConversationContext; effects: Effect[] }, from: ConversationContext) => {
    for (const said of readings) {
      const made = read(from, said);
      if (made.context !== from) return made;
    }
    return { context: from, effects: [] as Effect[] };
  };
  // Not where the readings give different answers ("No, it won't move." against "Yeah, it moves."): then nobody
  // knows from the words, and the model, which heard them, saves it.
  const moves = new Set(readings.map((said) => movableFromSpeech(ctx, said).context.values.vehicleMovable).filter((value) => value !== undefined));
  const movable = moves.size > 1 ? { context: ctx, effects: [] as Effect[] } : firstTo((c, said) => movableFromSpeech(c, said), ctx);
  const year = firstTo((c, said) => yearFromSpeech(c, said, saidOn), movable.context);
  const kind = firstTo((c, said) => vehicleKindFromSpeech(c, said, saidOn), year.context);
  // A yes to the number is read from every reading: it acts only as the answer to the number question, and on
  // real calls it came wrapped in one ("Are you dumb or what? Obviously.", 7a0baa79; "I said it's this one.", 073065aa).
  const number = callerIdFromWords(kind.context, all, saidOn);
  const job = firstTo((c, said) => jobFromSpeech(c, said, pending), number.context);
  let next = firstTo((c, said) => ({ context: nameFromSpeech(c, said, saidOn), effects: [] }), job.context).context;
  next = locationDetailDeclined(next, readings, saidOn);
  // The two that count are run once a turn, and the turn is marked only when one of them counted: a running
  // text read first ("I don't") must not keep the whole line ("I don't know.") from being read when it comes.
  if (ctx.wordsReadOn !== saidOn) {
    const before = next;
    next = notCaught(next, text, saidOn);
    next = firstTo((c, said) => ({ context: vehicleNotKnown(c, said, saidOn), effects: [] }), next).context;
    if (next !== before) next = { ...next, wordsReadOn: saidOn };
  }
  // These two close a question, and closing it twice changes nothing.
  next = callerUnsure(next, all, saidOn);
  next = noOtherNumber(next, all, saidOn);
  next = saidAlready(next, all, saidOn);
  return { context: next, effects: [...movable.effects, ...year.effects, ...kind.effects, ...number.effects, ...job.effects] };
}

/** The questions a plain "I don't know" closes, by the detail each asks for. The vehicle's and the location's follow-ups have rules of their own. */
const UNSURE_CLOSES: Readonly<Record<string, RequirementId>> = {
  ASK_SERVICE_TYPE: 'serviceType',
  ASK_LOCATION: 'location',
  ASK_VEHICLE_CONDITION: 'vehicleCondition',
  ASK_VEHICLE_MOVABLE: 'vehicleMovable',
  ASK_CUSTOMER_NAME: 'customerName',
};

/**
 * "I don't know.", "I'm not sure what's wrong with it.": an answer to the
 * question on the table, whichever it is. The detail is closed as "caller
 * unsure": not asked for again, and left for the towing team with that
 * said. Before this only the vehicle question knew what "I don't know"
 * meant; to every other it was no answer, and the question ran out its
 * tries (real call d16a64b4: "I don't know what is going on with the car",
 * then "Do you need a tow, or something else?", then "What did I just say?").
 */
function callerUnsure(ctx: ConversationContext, readings: readonly string[], saidOn: number): ConversationContext {
  if (!readings.some((said) => saysUnsure(said))) return ctx;
  const heard = questionAnswered(ctx, saidOn);
  const id = heard ? UNSURE_CLOSES[heard.action] : undefined;
  if (!id || ctx.callerUnsure?.includes(id) || REQUIREMENTS_BY_ID[id].isSatisfied(ctx.values)) return ctx;
  return { ...ctx, callerUnsure: [...(ctx.callerUnsure ?? []), id] };
}

/** "I don't have another one.", "That's the only number.", "No other number." */
const HAS_NO_OTHER_NUMBER = /\b(?:(?:don'?t|do not) have (?:an?other|any other|a different|one)|no other (?:number|phone|one)|(?:that'?s|it'?s) the only (?:one|number|phone)|only (?:have|got) (?:this|that|the) one)\b/i;

/**
 * Asked for another number after saying no to the one they called from, they have none (cascade path only: the
 * refusal is marked there, `callerIdRefused`). The question is closed, not asked again; the lead says no number was
 * confirmed, and the refused one is never read back.
 */
function noOtherNumber(ctx: ConversationContext, readings: readonly string[], saidOn: number): ConversationContext {
  if (!ctx.callerIdRefused || ctx.phoneConfirmed || ctx.callerUnsure?.includes('customerPhone')) return ctx;
  if (questionAnswered(ctx, saidOn)?.action !== 'ASK_CALLBACK_NUMBER') return ctx;
  if (!readings.some((said) => HAS_NO_OTHER_NUMBER.test(said) || saysUnsure(said))) return ctx;
  return { ...ctx, callerUnsure: [...(ctx.callerUnsure ?? []), 'customerPhone'] };
}

/**
 * "What did I just say?", "Why are you asking again?", "I already told
 * you." (`saysAskedAlready`): the question on the table is not put again.
 * Its asks are counted as used up, so the plan moves to the next thing
 * missing; what they said to it is the model's to save from what it heard
 * (the save that follows the reply is told so), and if nobody has it the
 * towing team asks.
 */
function saidAlready(ctx: ConversationContext, readings: readonly string[], saidOn: number): ConversationContext {
  // Not on the cascade path: there "What did I just tell you?" is a question back, not an answer (A1; rehearsal p,
  // 5 December 2026: the location, never given, was given up on at it, and the call ended as a callback). The question
  // stays, put again uncounted (`talkedOfSomethingElse`), with a word on why it is asked again.
  if (ctx.cascade) return ctx;
  if (!readings.some((said) => saysAskedAlready(said))) return ctx;
  const heard = questionAnswered(ctx, saidOn);
  if (!heard || !/^(?:ASK_|CONFIRM_CALLBACK_NUMBER$)/.test(heard.action)) return ctx;
  const { action } = heard;
  if (action === 'ASK_LOCATION_DETAIL') {
    return (ctx.locationDetailAttempts ?? 0) >= MAX_LOCATION_DETAIL_ATTEMPTS ? ctx : { ...ctx, locationDetailAttempts: MAX_LOCATION_DETAIL_ATTEMPTS, locationDetailLastTurn: undefined };
  }
  const asked = ctx.asked?.[action];
  if (asked && asked.count >= MAX_ASKS) return ctx;
  return { ...ctx, asked: { ...(ctx.asked ?? {}), [action]: { count: MAX_ASKS, turn: asked?.turn ?? heard.turn } } };
}

/**
 * The context without the ask counted on this turn before the caller's
 * words were here (`askedBlind`). The words have come: the ask is counted
 * again by what they said. Left counted, a caller's question was a wasted
 * try at the receptionist's, and "I already told you" could not close a
 * question whose count had just gone up.
 */
function withoutBlindAsk(ctx: ConversationContext, turn: number): ConversationContext {
  const blind = ctx.askedBlind;
  if (!blind || blind.turn !== turn) return ctx;
  const counted = ctx.asked?.[blind.key];
  const { askedBlind: _taken, ...rest } = ctx;
  if (!counted || counted.turn !== turn) return rest;
  const { [blind.key]: _counted, ...others } = ctx.asked!;
  let next: ConversationContext = { ...rest, asked: counted.count > 1 ? { ...others, [blind.key]: { count: counted.count - 1, turn: turn - 1 } } : others };
  if (blind.key === 'ASK_LOCATION_DETAIL' && ctx.locationDetailLastTurn === turn && (ctx.locationDetailAttempts ?? 0) > 0) {
    next = { ...next, locationDetailAttempts: ctx.locationDetailAttempts! - 1, locationDetailLastTurn: undefined };
  }
  return next;
}

/** What a read of the caller's words changed, in a few words each, for the note and the trail. Empty when it changed nothing a reply depends on. */
function whatWasTaken(before: ConversationContext, after: ConversationContext): string[] {
  const took: string[] = [];
  for (const key of Object.keys(after.values) as SlotKey[]) if (after.values[key] !== before.values[key]) took.push(`${key} saved`);
  if (after.vehicleYear !== before.vehicleYear) took.push('the year saved');
  if (after.phoneConfirmed && !before.phoneConfirmed) took.push('the callback number confirmed');
  if ((after.callerUnsure?.length ?? 0) > (before.callerUnsure?.length ?? 0)) took.push(`the caller is not sure of ${after.callerUnsure!.at(-1)}: not asked again`);
  if ((after.vehicleNotKnown ?? 0) > (before.vehicleNotKnown ?? 0)) took.push('the caller does not know the make and model');
  if ((after.locationDetailAttempts ?? 0) > (before.locationDetailAttempts ?? 0)) took.push('no more of the location to give');
  if (after.asked !== before.asked) took.push('the caller says they answered already: not asked again');
  return took;
}

function callerSpeech(
  ctx: ConversationContext,
  text: string,
  config: FlowConfig,
  turn: number,
  judgments?: CallJudgments,
  saidOn: number = turn,
  disputed = false,
  heard?: TurnHeard,
  noDetails = false,
): Step {
  let next: ConversationContext = withJudgments({ ...ctx, silenceStreak: 0, turnCount: ctx.turnCount + 1 }, stamped(judgments, turn));
  next = withAsked(next, askedAbout(text));
  const readings = [text, heard?.openai, heard?.live].filter((reading): reading is string => Boolean(reading?.trim()));
  // A complaint, a check of the line or a question about the call: its words are kept, and nothing is read from them.
  if (!noDetails) next = { ...next, ...assessRisk(next, text) };
  const service = noDetails ? { context: next, effects: [] as Effect[] } : notClearlyHeard(next, serviceFromSpeech(next), disputed);
  const read = noDetails ? { context: service.context, effects: [] as Effect[] } : readWords(service.context, text, readings, saidOn);
  next = withCallerLines(read.context, readings);
  const effects = [log(CallEventType.CUSTOMER_SPEECH, { transcript: text, ...(heard ? { heard } : {}) }), ...service.effects, ...read.effects];

  if (next.turnCount >= config.maxTurns) {
    const result = finishCall(next, 'Call ran long without completing intake.');
    return { ...result, effects: [...effects, ...result.effects] };
  }

  return { context: next, effects, output: {}, ended: false };
}
