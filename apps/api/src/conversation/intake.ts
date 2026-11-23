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
import { nameIn } from '../integrations/realtime/caller-words';
import { resolveFaq } from './faq-resolver';
import { saysNoVehicle, writesNoVehicle } from './no-vehicle';
import { refineLocation, type LocationStatus } from './location';
import {
  ASKED_ONCE,
  askKeys,
  confirmationOverdue,
  determineNextAction,
  locationSettled,
  type NextAction,
  type NextActionOptions,
  type NextActionPlan,
  type Topic,
} from './next-action';
import { ETA_ANSWER, PRICE_ANSWER, askedAbout, type AskedAbout } from './ready-answers';
import { assessRisk, hazardEvidence } from './risk';
import { mergeSlots } from './slot-merge';
import { finish } from './state-machine';
import type { ConversationContext, Effect, FieldSource, FlowConfig, SummaryLine } from './types';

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
  ask: string;
  doNotAsk: Topic[];
  /** The question to ask in the same reply as the save, if the caller answers this ask (`NextActionPlan.ifAnswered`). */
  ifAnswered?: { topic: Topic; sample: string };
  readBack?: SummaryLine[];
  /**
   * Something the caller just said that wants an answer before the required
   * action: a complaint about the call, a question, or a check of the line.
   */
  callerSaid?: { kind: 'complaint' | 'question' | 'line_check'; text: string };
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
    }
  | { kind: 'state' }
  | { kind: 'business_info'; topic: FaqTopic | null; question: string }
  | { kind: 'complete'; callerConfirmed: boolean }
  | { kind: 'callback'; reason: string }
  | { kind: 'end'; reason?: string }
  | { kind: 'silence' }
  | { kind: 'caller_speech'; text: string }
  /**
   * What the judge made of a caller line, arriving after the line itself.
   * The line is applied at once, by the rules, so the call never waits for
   * the judge; this folds the judgment in when it is ready.
   */
  | { kind: 'judgment'; text: string; judgments: CallJudgments; asked?: JudgmentAsked[] }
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
  | { kind: 'ask_unheard'; action: string };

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
        outstanding.has(id) ||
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

/** What the caller has asked that the towing team must come back to them on. */
function withAsked(ctx: ConversationContext, asked: readonly AskedAbout[]): ConversationContext {
  const fresh = asked.filter((topic) => !ctx.callerAsked?.includes(topic));
  return fresh.length > 0 ? { ...ctx, callerAsked: [...(ctx.callerAsked ?? []), ...fresh] } : ctx;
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
    phoneConfirmed: ctx.phoneConfirmed,
    urgent: ctx.urgency?.level === 'high',
    acknowledgeUrgency: ctx.urgency?.level === 'high' && (ctx.urgencyNotedTurn === undefined || ctx.urgencyNotedTurn === turn),
    callbackRaised: ctx.callbackRaised,
    nextAction: plan.action,
    ask: plan.ask,
    doNotAsk: plan.doNotAsk,
    ...(plan.ifAnswered ? { ifAnswered: { topic: plan.ifAnswered.topic, sample: plan.ifAnswered.sample } } : {}),
    ...(plan.summary ? { readBack: plan.summary } : {}),
    ...(plan.summary && plan.action === 'AWAIT_CONFIRMATION' && ctx.pendingConfirmation?.cutAfter !== undefined
      ? { readBackHeard: ctx.pendingConfirmation.cutAfter }
      : {}),
  };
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
function issue(original: ConversationContext, plan: NextActionPlan, turn: number): ConversationContext {
  // What was put, and on the first plan of a new turn what the caller is
  // answering on it: the last plan put before it (`nameFromSpeech`).
  const put = original.lastPut;
  const before: ConversationContext = {
    ...original,
    lastPut: { action: plan.action, turn },
    ...(put && put.turn < turn ? { answering: put } : {}),
  };
  // Every ask is counted, once per caller turn, so that none can go on for ever.
  const asked = { ...(before.asked ?? {}) };
  for (const key of askKeys(plan, before.values)) {
    const earlier = asked[key];
    if (earlier?.turn !== turn) asked[key] = { count: (earlier?.count ?? 0) + 1, turn };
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
      return ctx.locationDetailLastTurn === turn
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
function finishCall(original: ConversationContext, reason?: string): Step {
  const named = withHeardName(original);
  const ctx = named.context;
  const decision = finish(ctx, { spoken: true, reason });
  const leadCreated = decision.effects.some((e) => e.type === 'CREATE_LEAD');
  const context = { ...decision.context, leadCreated: ctx.leadCreated || leadCreated, pendingConfirmation: null };
  const outcome = decision.effects.find((e) => e.type === 'END_CALL');
  return ended(context, [...named.effects, ...decision.effects], {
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
    op.kind !== 'caller_speech' && op.kind !== 'silence' && op.kind !== 'judgment' && op.kind !== 'read_back_cut' && op.kind !== 'ask_unheard';
  const state = describeIntake(step.context, plan, options.callerTurn);
  let context = delivered ? issue(step.context, plan, turn) : step.context;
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
  const risk = riskFound(ctx, step.context, spokenIn(op));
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
): string | undefined {
  const { accepted } = validateSlots(op.slots, { defaultRegionPrefix });
  return accepted.location ? refineLocation(ctx.values.location, accepted.location) : undefined;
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
      "ok(?:ay)?|yes|yeah|yep|yup|yea|no|nope|nah|right|sure|alright|all right|fine|good|great|cool|perfect|correct|exactly|of course",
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

/** Keeps a judgment on the context. A judgment about other text is harmless: nothing reads it. */
function withJudgments(ctx: ConversationContext, judgments: CallJudgments | undefined): ConversationContext {
  if (!judgments || Object.values(judgments).every((judgment) => judgment === undefined)) return ctx;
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
    case 'state':
      // The read-back has been asked about on turn after turn without a yes.
      // A fifth "were those details right?" is not going to get one: the
      // details go to the towing team as unconfirmed, and the call ends.
      return confirmationOverdue(ctx, turn)
        ? finishCall(ctx, 'The caller did not confirm the details after they were read back.')
        : { context: ctx, effects: [], output: {}, ended: false };
    case 'update':
      return update(ctx, op, turn, options);
    case 'business_info':
      return businessInfo(ctx, op.topic, op.question, config);
    case 'complete':
      return complete(ctx, op.callerConfirmed, turn, planOptions);
    case 'callback':
      return callback(ctx, op.reason);
    case 'end':
      return finishCall(ctx, op.reason);
    case 'silence':
      return silence(ctx, config);
    case 'caller_speech':
      // Without the gateway's count, the line being applied opens the next turn.
      return callerSpeech(ctx, op.text, config, turn, options.judgments, options.callerTurn ?? ctx.turnCount + 1);
    case 'judgment':
      return foldJudgment(ctx, op.text, stamped(op.judgments, turn), turn, planOptions);
    case 'read_back_cut': {
      const pending = ctx.pendingConfirmation;
      const current = pending?.kind === 'details' && pending.fieldVersion === (ctx.fieldVersion ?? 0);
      const context = current ? { ...ctx, pendingConfirmation: { ...pending!, cutAfter: op.heard, resumeTurn: undefined } } : ctx;
      return { context, effects: [], output: {}, ended: false };
    }
    case 'ask_unheard':
      return { context: unask(ctx, op.action, turn), effects: [], output: {}, ended: false };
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
): Step {
  let next = withJudgments(ctx, judgments);
  next = { ...next, ...assessRisk(next, text) };
  const service = serviceFromSpeech(next);
  const step: Step = { context: service.context, effects: service.effects, output: {}, ended: false };
  return confirmedByJudge(step, turn, planOptions) ?? step;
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
  const done = finishCall({ ...ctx, detailsConfirmed: true });
  return { ...done, effects: [...step.effects, log(CallEventType.CONFIRMATION_JUDGED, evidence), ...done.effects] };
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

function dropPlaceholders(accepted: Partial<SlotValues>): Array<{ field: string; reason: string }> {
  const dropped: Array<{ field: string; reason: string }> = [];
  for (const [key, value] of Object.entries(accepted)) {
    if (typeof value !== 'string' || !PLACEHOLDER.test(value.trim())) continue;
    delete (accepted as Record<string, unknown>)[key];
    dropped.push({ field: key, reason: `"${value}" is not something the caller said. Leave a field out when you did not hear it, and ask the caller again.` });
  }
  return dropped;
}

function update(
  ctx: ConversationContext,
  op: Extract<IntakeOperation, { kind: 'update' }>,
  turn: number,
  options: IntakeOptions,
): Step {
  const { accepted, rejected } = validateSlots(op.slots, { defaultRegionPrefix: options.defaultRegionPrefix });
  const placeholders = dropPlaceholders(accepted);
  // Dropped without a word to the model: told a detail was refused, it asks
  // for it again, and there is nothing here to ask for. The trail says why.
  const answerAsNote = accepted.additionalNotes && onlyAnAnswer(accepted.additionalNotes) ? accepted.additionalNotes : undefined;
  if (answerAsNote) delete accepted.additionalNotes;
  const vehicleYear = yearOfVehicle(accepted, ctx, op.vehicleYear);
  if (accepted.location) accepted.location = previewLocation(ctx, op, options.defaultRegionPrefix);
  // Before the help is looked at: a remark saved as the condition would stand behind a guessed kind of help.
  const remarks = remarkAsCondition(accepted);
  const guessed = [...remarks, ...unfoundedService(accepted, ctx, op, turn, options.callerSaid)];
  const service = problemAsService(accepted, ctx, options.judgments?.service);
  const refused = [...placeholders, ...vehicleYear.refused, ...refuse(accepted), ...guessed, ...service.refused];
  const movable = movableFromCondition(accepted, ctx);
  const towed = !movable && !op.unsure?.includes('vehicleMovable') && towFromMovability(accepted, ctx, turn);
  const inferred: SlotKey[] = [
    ...(op.inferred ?? []),
    ...(service.inferred || towed ? (['serviceType'] as const) : []),
    ...(movable ? (['vehicleMovable'] as const) : []),
  ];

  const merged = mergeSlots(ctx, accepted, rejected, { preferSpecific: true });
  // Where a value did not come from the caller's own words, the trail says so.
  const sourceOf: Partial<Record<SlotKey, string>> = {};
  for (const key of op.inferred ?? []) sourceOf[key] = 'inferred by the model';
  if (service.inferred) sourceOf.serviceType = 'inferred: the problem described was saved as the help needed';
  if (movable) sourceOf.vehicleMovable = `inferred from the condition "${accepted.vehicleCondition ?? ctx.values.vehicleCondition}"`;
  if (towed) sourceOf.serviceType = 'inferred: asked whether it can move or needs to be towed, the caller said it cannot move';
  for (const key of op.unsure ?? []) sourceOf[key] = 'not clearly heard';
  const effects = withSources(merged.effects, sourceOf);
  if (answerAsNote) {
    effects.push(log(CallEventType.FIELD_REJECTED, { field: 'additionalNotes', value: answerAsNote, reason: "only the caller's answer to a question, with nothing to pass on: not kept as a note" }));
  }
  const rejectedOut: Array<{ field: string; reason: string }> = [
    ...rejected.map((r) => ({ field: r.key as string, reason: r.reason })),
    ...refused,
  ];
  let next = withJudgments(merged.context, options.judgments);
  const year = withVehicleYear(next, vehicleYear.year, merged.changed.length === 0);
  next = year.context;
  effects.push(...year.effects);

  // Where each value came from. Re-sending a value the model was unsure of,
  // without flagging it again, means the caller has now confirmed it.
  const sources: Partial<Record<SlotKey, FieldSource>> = { ...(next.fieldSources ?? {}) };
  for (const key of Object.keys(accepted) as SlotKey[]) {
    if (merged.ignored.includes(key)) continue;
    if (op.unsure?.includes(key)) sources[key] = 'unsure';
    else if (inferred.includes(key)) sources[key] = 'inferred';
    // Sent by the model, in the caller's words: a value that was only inferred
    // before has now been said.
    else if (merged.changed.includes(key) || sources[key] === 'unsure' || sources[key] === 'inferred') sources[key] = 'stated';
  }
  next = { ...next, fieldSources: sources };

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
    } else {
      const reason =
        pending?.kind === 'callback_number'
          ? 'The caller has not answered yet. Wait for their answer before saving it.'
          : 'You have not asked the caller about this number yet. Ask when it is the next action.';
      effects.push(log(CallEventType.CONFIRMATION_REJECTED, { kind: 'callback_number', reason }));
      rejectedOut.push({ field: 'callerIdConfirmed', reason });
    }
  } else if (op.callerIdConfirmed === false && !merged.changed.includes('customerPhone')) {
    next = { ...next, phoneConfirmed: false, phoneNeedsCollection: true, pendingConfirmation: null };
  }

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
  const put = ctx.lastPut;
  const heard = put && put.turn < saidOn ? put : put?.turn === saidOn ? ctx.answering : undefined;
  if (heard?.action !== 'ASK_CUSTOMER_NAME' || heard.turn !== saidOn - 1) return ctx;
  const name = nameIn(text);
  return name ? { ...ctx, heardName: { name, said: text } } : ctx;
}

/** At the end of a call with no name saved: the one the caller was heard to give, if any. */
function withHeardName(ctx: ConversationContext): { context: ConversationContext; effects: Effect[] } {
  if (ctx.values.customerName || !ctx.heardName) return { context: ctx, effects: [] };
  const { name, said } = ctx.heardName;
  return {
    context: { ...ctx, values: { ...ctx.values, customerName: name }, fieldSources: { ...(ctx.fieldSources ?? {}), customerName: 'stated' } },
    effects: [log(CallEventType.FIELD_EXTRACTED, { field: 'customerName', value: name, source: `the caller's answer to the name question, saved by nobody before the call ended: "${said}"` })],
  };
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

function complete(ctx: ConversationContext, callerConfirmed: boolean, turn: number, planOptions: NextActionOptions): Step {
  const plan = determineNextAction(ctx, planOptions);
  if (plan.action !== 'CONFIRM_DETAILS' && plan.action !== 'AWAIT_CONFIRMATION') {
    const reason = plan.action === 'HANDLE_SAFETY' ? 'Give the safety advice first: it is the required action.' : 'Not everything needed is saved yet.';
    return { context: ctx, effects: [], output: { success: false, reason }, ended: false };
  }

  const pending = ctx.pendingConfirmation;
  const current = pending?.kind === 'details' && pending.fieldVersion === (ctx.fieldVersion ?? 0);
  const judged = current ? latestConfirmation(ctx, turn) : null;
  if (callerConfirmed && current && turn > pending!.callerTurn && (!judged || isConfirmation(judged))) {
    const again = confirmedAfterCorrection(ctx);
    if (again) return { context: again.context, effects: [again.effect], output: { success: false, needsConfirmation: true, reason: again.reason }, ended: false };
    return finishCall({ ...ctx, detailsConfirmed: true });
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

function callerSpeech(ctx: ConversationContext, text: string, config: FlowConfig, turn: number, judgments?: CallJudgments, saidOn: number = turn): Step {
  let next: ConversationContext = withJudgments({ ...ctx, silenceStreak: 0, turnCount: ctx.turnCount + 1 }, stamped(judgments, turn));
  next = withAsked(next, askedAbout(text));
  next = { ...next, ...assessRisk(next, text) };
  const service = serviceFromSpeech(next);
  const movable = movableFromSpeech(service.context, text);
  const year = yearFromSpeech(movable.context, text, saidOn);
  next = nameFromSpeech(year.context, text, saidOn);
  const effects = [log(CallEventType.CUSTOMER_SPEECH, { transcript: text }), ...service.effects, ...movable.effects, ...year.effects];

  if (next.turnCount >= config.maxTurns) {
    const result = finishCall(next, 'Call ran long without completing intake.');
    return { ...result, effects: [...effects, ...result.effects] };
  }

  return { context: next, effects, output: {}, ended: false };
}
