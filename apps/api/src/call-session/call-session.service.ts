/**
 * Call orchestration: the bridge between the pure conversation engine and the
 * database.
 *
 * The engine decides and returns `Effect[]`; this executes them. Keeping the
 * two apart is what lets a phone call, the text simulator and the test suite
 * drive identical logic — none of them appear anywhere in the engine.
 *
 * It is transport-agnostic on purpose. Twilio's `<Gather>` loop and the media
 * stream gateway both call `startCall` / `handleUtterance` / `endCall` and
 * neither is visible from here.
 */

import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import {
  CallEventType,
  CallOutcome,
  buildLeadFromSlots,
  describeVehicle,
  outstandingRequirements,
  STILL_NEEDED,
  type CallbackDetails,
  type CallOutcome as CallOutcomeType,
  type Lead,
  type SlotValues,
} from '@towai/shared';

import {
  ConversationEngine,
  type EngineTurnResult,
} from '../conversation/conversation-engine';
import { applyIntake, type IntakeOperation } from '../conversation/intake';
import { judgeForTraced } from '../conversation/judge-for';
import { buildLeadNotes } from '../conversation/lead-notes';
import type { NextActionPlan } from '../conversation/next-action';
import { FALLBACK_EMERGENCY_NUMBER, regionForNumber } from '../conversation/region';
import { initialContext, type ConversationContext, type Effect, type TurnInput } from '../conversation/types';
import { DatabaseService, type TenantDatabase } from '../database/database.module';
import {
  callEvents,
  callbackRequests,
  calls,
  leads,
  transcripts,
  type CallRow,
} from '../database/schema';
import { BusinessConfigService, type ReceptionistConfig } from '../modules/businesses/business-config.service';
import { NotificationsService } from '../modules/notifications/notifications.service';
import type { TranscriptTurn } from '../integrations/ai/ai-provider.interface';
import { CALL_JUDGE, type CallJudge, type JudgmentAsked } from '../integrations/judgment/judgment.interface';
import { summariseJudgments } from '../integrations/judgment/judgment-summary';
import { NoopJudge } from '../integrations/judgment/noop.judge';
import { ANSWERED_FLOOR, MOVE_CONFIDENCE_FLOOR } from '../integrations/judgment/typesafe-questions';
import { checkNote, markedSources, type EndOfCallCheck, type EndOfCallInput } from '../integrations/cascade/end-of-call';
import { CallSessionStore } from './call-session.store';

export interface StartCallInput {
  businessId: string;
  fromNumber: string;
  toNumber: string;
  provider?: string;
  providerCallSid?: string;
  /** False when a speech-to-speech model voices the reply itself. */
  phrase?: boolean;
}

export interface IntakeOperationResult {
  /** Facts for the realtime model: the tool result. */
  output: Record<string, unknown>;
  ended: boolean;
  outcome: CallOutcomeType | null;
  /** What the receptionist must do next; null once the call is over. */
  plan: NextActionPlan | null;
}

export interface TurnResult {
  callId: string;
  /** What to say. Empty means the call is over and nothing more is spoken. */
  reply: string;
  ended: boolean;
  state: string;
  outcome: CallOutcomeType | null;
}

/**
 * What the caller had said by the time the call ended, for the callback
 * message. Composed from the saved values only, as the lead message is.
 */
function callbackDetails(context: ConversationContext): { details: CallbackDetails; stillNeeded: string[] } {
  const values: SlotValues = context.values;
  return {
    details: {
      service: values.serviceType ?? null,
      location: values.location ?? null,
      destination: values.destination ?? null,
      vehicle: describeVehicle(values),
      vehicleMovable: values.vehicleMovable ?? null,
      vehicleCondition: values.vehicleCondition ?? null,
      notes: buildLeadNotes(context),
    },
    stillNeeded: outstandingRequirements(values).map((id) => STILL_NEEDED[id]),
  };
}

@Injectable()
export class CallSessionService {
  private readonly logger = new Logger(CallSessionService.name);

  constructor(
    private readonly database: DatabaseService,
    private readonly businessConfig: BusinessConfigService,
    private readonly engine: ConversationEngine,
    private readonly notifications: NotificationsService,
    private readonly store: CallSessionStore,
    @Inject(CALL_JUDGE) private readonly judge: CallJudge,
  ) {}

  /* ------------------------------------------------------------------------ */
  /*  Lifecycle                                                               */
  /* ------------------------------------------------------------------------ */

  async startCall(input: StartCallInput): Promise<TurnResult> {
    const config = await this.businessConfig.load(input.businessId);

    const call = await this.database.withTenant(input.businessId, async (tx) => {
      const [row] = await tx
        .insert(calls)
        .values({
          businessId: input.businessId,
          provider: input.provider ?? 'twilio',
          providerCallSid: input.providerCallSid ?? null,
          fromNumber: input.fromNumber,
          toNumber: input.toNumber,
          direction: 'inbound',
          status: 'in_progress',
        })
        .returning();
      return row!;
    });

    // The caller ID seeds the phone slot. It still needs confirming — the state
    // machine tracks that separately — but it means the receptionist asks "is
    // this the best number?" instead of "what is your number?".
    const context = initialContext({ customerPhone: input.fromNumber });

    await this.recordEvent(input.businessId, call.id, CallEventType.CALL_STARTED, {
      from: input.fromNumber,
      to: input.toNumber,
      provider: input.provider ?? 'twilio',
    });

    const result = await this.engine.begin(context, {
      config: config.flow,
      recentTurns: [],
      defaultRegionPrefix: config.defaultRegionPrefix,
      phrase: input.phrase,
    });

    return this.commitTurn(config, call, result, []);
  }

  /**
   * One operation from the realtime receptionist: a detail it heard, a question
   * about the business, a request to complete or end the call, or a line of
   * caller speech. The business and call come from the live session, never from
   * the model. Validation and every rule stay here; the result is facts for the
   * model to use, plus whether the call is now over.
   */
  async applyIntakeOperation(
    businessId: string,
    callId: string,
    op: IntakeOperation,
    /**
     * `judge: false` applies the operation by the rules alone, at once. For a
     * caller line on a live call, which is judged beside the call instead
     * (see `judgeCallerLine`) so that no reply waits for the judge.
     */
    meta: { callerTurn?: number; judge?: boolean; callerSaid?: string; callerSaidOther?: string; callerSaidNothing?: boolean; callerSaidInterim?: boolean; callerWordsMissing?: boolean; callerWordsSoFar?: readonly string[]; evidence?: boolean; countAsksWhenHeard?: boolean; cascade?: boolean; dangerRead?: boolean; allQuestions?: boolean; noDetails?: boolean } = {},
  ): Promise<IntakeOperationResult> {
    const { config, call, context, turns } = await this.loadSession(businessId, callId);

    if (call.status !== 'in_progress') {
      // A caller's last words are often transcribed after the lead was created
      // and the call closed. They still belong in the transcript.
      if (op.kind === 'caller_speech') await this.appendTranscriptLine(businessId, callId, 'customer', op.text);
      return {
        output: { callEnded: true, note: 'This call has already been completed.' },
        ended: true,
        outcome: (call.outcome as CallOutcomeType | null) ?? null,
        plan: null,
      };
    }

    // The caller's own country decides how a local number they say is read and
    // which emergency number they are given; the business may be set up for
    // another country.
    const region = regionForNumber(call.fromNumber);
    const defaultRegionPrefix = region?.prefix ?? config.defaultRegionPrefix;
    const knownAreas = config.flow.facts.serviceAreas;
    // Jev reads the location about to be saved, or the line just spoken,
    // before the engine decides. With no judgment the rules decide alone.
    const { judgments, asked } =
      meta.judge === false ? { judgments: {}, asked: [] } : await judgeForTraced(this.judge, context, op, { knownAreas, defaultRegionPrefix, ...(meta.cascade ? { cascade: true } : {}) });
    const result = applyIntake(context, op, config.flow, {
      defaultRegionPrefix,
      callerTurn: meta.callerTurn,
      callerSaid: meta.callerSaid,
      callerSaidOther: meta.callerSaidOther,
      callerSaidNothing: meta.callerSaidNothing,
      callerSaidInterim: meta.callerSaidInterim,
      callerWordsMissing: meta.callerWordsMissing,
      callerWordsSoFar: meta.callerWordsSoFar,
      evidence: meta.evidence,
      countAsksWhenHeard: meta.countAsksWhenHeard,
      cascade: meta.cascade,
      dangerRead: meta.dangerRead,
      allQuestions: meta.allQuestions,
      noDetails: meta.noDetails,
      emergencyNumber: region?.emergencyNumber ?? FALLBACK_EMERGENCY_NUMBER,
      knownAreas,
      judgments,
      judged: asked,
    });

    const turn = await this.commitTurn(
      config,
      call,
      { context: result.context, effects: result.effects, reply: '' },
      turns,
      op.kind === 'caller_speech' ? { speaker: 'customer', text: op.text } : undefined,
      { turn: meta.callerTurn },
    );

    return { output: result.output, ended: result.ended || turn.ended, outcome: turn.outcome, plan: result.plan };
  }

  /**
   * What the judge makes of a line the caller spoke, as the operation that
   * folds it into the call. Reads the call and changes nothing: the caller of
   * this applies the operation in the call's own order. Null when there is no
   * judge, no judgment, or the call is over. Never throws.
   */
  async judgeCallerLine(businessId: string, callId: string, text: string): Promise<IntakeOperation | null> {
    if (this.judge instanceof NoopJudge) return null;
    try {
      const { config, call, context } = await this.loadSession(businessId, callId);
      if (call.status !== 'in_progress') return null;
      const { judgments, asked } = await judgeForTraced(this.judge, context, { kind: 'caller_speech', text }, { knownAreas: config.flow.facts.serviceAreas });
      // A judgment that found nothing is still folded in, so the trail shows it was asked.
      return Object.keys(judgments).length > 0 || asked.length > 0 ? { kind: 'judgment', text, judgments, asked } : null;
    } catch (error) {
      this.logger.warn(`Call ${callId}: could not judge a caller line: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  /**
   * Whether what the receptionist said on `callerTurn` answered the caller,
   * as the operation that folds it into the call. Asked only when the
   * caller's line on that turn was a question, a complaint or a check of the
   * line, and has not been found answered already. Reads the call and changes
   * nothing. Null when there is nothing to judge. Never throws.
   */
  async judgeReply(businessId: string, callId: string, reply: string, callerTurn: number): Promise<IntakeOperation | null> {
    if (this.judge instanceof NoopJudge) return null;
    try {
      const { call, context } = await this.loadSession(businessId, callId);
      if (call.status !== 'in_progress') return null;
      const said = context.judgments?.move;
      if (!said || said.callerTurn !== callerTurn || said.confidence < MOVE_CONFIDENCE_FLOOR) return null;
      if (said.move !== 'question' && said.move !== 'complaint' && said.move !== 'line_check') return null;
      if (said.answered !== undefined && said.answered >= ANSWERED_FLOOR) return null;

      const started = Date.now();
      const judgments = await this.judge.judgeReply(said.text, reply);
      const asked: JudgmentAsked[] = [{ about: 'reply', text: reply, ms: Date.now() - started, found: judgments ? summariseJudgments(judgments) : [] }];
      return { kind: 'judgment', text: said.text, judgments: judgments ?? {}, asked };
    } catch (error) {
      this.logger.warn(`Call ${callId}: could not judge a reply: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  /**
   * A detail the caller gave after the call's record was made (the cascade path; real call df64611e: "I need help with
   * the towing, obviously." after the callback had gone in). Added to the callback's reason, or to the lead's notes, in
   * the caller's words, and recorded as an event. While the call is still in progress (its goodbye going out), saved
   * as any other detail.
   */
  async recordLateDetail(businessId: string, callId: string, words: string, slots: Record<string, string>): Promise<boolean> {
    const { call } = await this.loadSession(businessId, callId);
    if (call.status === 'in_progress') {
      const saved = await this.applyIntakeOperation(businessId, callId, { kind: 'update', slots } as IntakeOperation, { callerSaid: words, cascade: true, evidence: true });
      return Object.keys((saved.output as { saved?: object }).saved ?? {}).length > 0;
    }
    const detail = Object.entries(slots).map(([key, value]) => `${key}: ${value}`).join(', ');
    const note = `After the call was closed the caller said: "${words}"${detail ? ` (${detail})` : ''}.`;
    await this.database.withTenant(businessId, async (tx) => {
      if (call.outcome === CallOutcome.CALLBACK_CREATED) {
        await tx
          .update(callbackRequests)
          .set({ reason: sql`${callbackRequests.reason} || ${'\n' + note}`, updatedAt: new Date() })
          .where(eq(callbackRequests.callId, callId));
      } else if (call.outcome === CallOutcome.LEAD_CREATED) {
        await tx
          .update(leads)
          .set({ additionalNotes: sql`coalesce(${leads.additionalNotes} || ${'\n'}, '') || ${note}` })
          .where(eq(leads.callId, callId));
      }
    });
    await this.recordEvent(businessId, callId, CallEventType.FIELD_EXTRACTED, { ...slots, source: 'said after the call was closed', words });
    return true;
  }

  /**
   * What the end-of-call pass reads (C8, `end-of-call.ts`): the whole transcript, the caller ID, and what was saved turn
   * by turn.
   */
  async endOfCallRecord(businessId: string, callId: string): Promise<EndOfCallInput & { outcome: string | null }> {
    const { call, context, turns } = await this.loadSession(businessId, callId);
    return {
      lines: turns.map((turn) => ({ who: turn.speaker === 'customer' ? ('caller' as const) : ('receptionist' as const), text: turn.text })),
      callerId: call.fromNumber ?? null,
      saved: { ...context.values, ...(context.vehicleYear ? { vehicleYear: context.vehicleYear } : {}) },
      callerIdFromCaller: context.fieldSources?.customerPhone === 'caller_id',
      outcome: call.outcome ?? null,
    };
  }

  /**
   * The end-of-call pass's result, kept: an event with all of it, and on the call's lead each field it disagreed on
   * marked for a human to check, with both values, and a note saying so. Nothing saved is replaced.
   */
  async recordEndOfCallCheck(businessId: string, callId: string, check: EndOfCallCheck): Promise<void> {
    const note = checkNote(check.differences);
    if (note) {
      await this.database.withTenant(businessId, async (tx) => {
        const [lead] = await tx.select({ id: leads.id, fieldSources: leads.fieldSources }).from(leads).where(eq(leads.callId, callId)).limit(1);
        if (!lead) return;
        await tx
          .update(leads)
          .set({
            fieldSources: markedSources(lead.fieldSources ?? {}, check.differences),
            additionalNotes: sql`coalesce(${leads.additionalNotes} || ${'\n'}, '') || ${note}`,
            updatedAt: new Date(),
          })
          .where(eq(leads.id, lead.id));
      });
    }
    await this.recordEvent(businessId, callId, CallEventType.END_OF_CALL_CHECK, { details: check.details, unquoted: check.unquoted, differences: check.differences });
  }

  /** Records a call event raised outside a turn, e.g. by a voice gateway. */
  async logCallEvent(
    businessId: string,
    callId: string,
    type: CallEventType,
    payload?: Record<string, unknown>,
  ): Promise<void> {
    await this.recordEvent(businessId, callId, type, payload);
  }

  /** A line the receptionist actually spoke, recorded as it happened. */
  async appendAiTranscriptLine(businessId: string, callId: string, text: string): Promise<void> {
    await this.appendTranscriptLine(businessId, callId, 'ai', text);
  }

  private async appendTranscriptLine(
    businessId: string,
    callId: string,
    speaker: 'ai' | 'customer',
    text: string,
  ): Promise<void> {
    const spoken = text.trim();
    if (!spoken) return;

    await this.database.withTenant(businessId, async (tx) => {
      const rows = await tx
        .select({ turnIndex: transcripts.turnIndex })
        .from(transcripts)
        .where(eq(transcripts.callId, callId))
        .orderBy(desc(transcripts.turnIndex))
        .limit(1);
      await this.appendTranscript(tx, businessId, callId, (rows[0]?.turnIndex ?? -1) + 1, speaker, spoken);
    });
  }

  /** One caller utterance. */
  async handleUtterance(
    businessId: string,
    callId: string,
    transcript: string,
    confidence?: string,
  ): Promise<TurnResult> {
    const { config, call, context, turns } = await this.loadSession(businessId, callId);

    if (call.status !== 'in_progress') {
      return this.terminalResult(call);
    }

    const result = await this.engine.handleUtterance(context, transcript, {
      config: config.flow,
      recentTurns: turns,
      defaultRegionPrefix: config.defaultRegionPrefix,
    });

    return this.commitTurn(config, call, result, turns, {
      speaker: 'customer',
      text: transcript,
      confidence,
    });
  }

  /**
   * The call a media stream may carry: one that exists in this tenant and is
   * in progress, with the caller's number and the greeting already spoken,
   * so the gateway takes neither from the socket.
   */
  async findLiveCall(
    businessId: string,
    callId: string,
  ): Promise<{ providerCallSid: string | null; fromNumber: string; greeting: string | null } | null> {
    return this.database.withTenant(businessId, async (tx) => {
      const [call] = await tx
        .select({ status: calls.status, providerCallSid: calls.providerCallSid, fromNumber: calls.fromNumber })
        .from(calls)
        .where(and(eq(calls.id, callId), eq(calls.businessId, businessId)))
        .limit(1);
      if (!call || call.status !== 'in_progress') return null;

      const [first] = await tx
        .select({ text: transcripts.text })
        .from(transcripts)
        .where(and(eq(transcripts.callId, callId), eq(transcripts.speaker, 'ai')))
        .orderBy(asc(transcripts.turnIndex))
        .limit(1);
      return { providerCallSid: call.providerCallSid, fromNumber: call.fromNumber, greeting: first?.text ?? null };
    });
  }

  /**
   * The call a telephony provider's own id refers to, within one tenant.
   * Needed for callbacks, such as Twilio's call status, whose URL is fixed per
   * phone number and so cannot carry our call id.
   */
  async findCallIdByProviderSid(
    businessId: string,
    providerCallSid: string,
  ): Promise<string | null> {
    const rows = await this.database.withTenant(businessId, (tx) =>
      tx
        .select({ id: calls.id })
        .from(calls)
        .where(and(eq(calls.businessId, businessId), eq(calls.providerCallSid, providerCallSid)))
        .limit(1),
    );
    return rows[0]?.id ?? null;
  }

  /** Silence, hang-up, timeout — anything that is not speech. */
  async handleEvent(
    businessId: string,
    callId: string,
    input: Exclude<TurnInput, { kind: 'UTTERANCE' }>,
    /** `trace`: how the stream ended, kept on the CALL_ENDED event. */
    options: { phrase?: boolean; trace?: Record<string, unknown> } = {},
  ): Promise<TurnResult> {
    const { config, call, context, turns } = await this.loadSession(businessId, callId);

    if (call.status !== 'in_progress') {
      return this.terminalResult(call);
    }

    const result = await this.engine.handleEvent(context, input, {
      config: config.flow,
      recentTurns: turns,
      defaultRegionPrefix: config.defaultRegionPrefix,
      phrase: options.phrase,
    });

    return this.commitTurn(config, call, result, turns, undefined, {
      error: input.kind === 'PROVIDER_ERROR' ? input.message : undefined,
      trace: { ended: input.kind, ...(options.trace ?? {}) },
    });
  }

  /**
   * Whether the call ended because the receptionist failed, rather than
   * because the caller or the receptionist finished. The voice webhook asks
   * once the media stream has closed, to say sorry only when it is due. The
   * gateway records the failure before it closes the stream, so the answer
   * is known even while the call is still being finalised.
   */
  async endedInFailure(businessId: string, callId: string): Promise<boolean> {
    return this.database.withTenant(businessId, async (tx) => {
      const [row] = await tx.select({ error: calls.error }).from(calls).where(eq(calls.id, callId)).limit(1);
      if (row?.error) return true;
      const fatal = await tx
        .select({ id: callEvents.id })
        .from(callEvents)
        .where(
          and(
            eq(callEvents.callId, callId),
            eq(callEvents.type, CallEventType.PROVIDER_ERROR),
            sql`${callEvents.payload} ->> 'stage' = 'fatal'`,
          ),
        )
        .limit(1);
      return fatal.length > 0;
    });
  }

  /* ------------------------------------------------------------------------ */
  /*  Persistence                                                             */
  /* ------------------------------------------------------------------------ */

  /**
   * Persist one turn and run its effects.
   *
   * Transcript, events, and any lead or callback go in a single transaction, so
   * a crash mid-turn cannot leave a lead without the call it came from. Delivery
   * of the WhatsApp notification happens *after* the commit — see
   * `NotificationsService` for why that ordering is the whole guarantee.
   */
  private async commitTurn(
    config: ReceptionistConfig,
    call: CallRow,
    result: Pick<EngineTurnResult, 'context' | 'effects' | 'reply'>,
    priorTurns: TranscriptTurn[],
    customerTurn?: { speaker: 'customer'; text: string; confidence?: string },
    /**
     * `error`: the technical failure this turn ends the call with, kept on the call row.
     * `turn`: the caller turn, stamped on every event. `trace`: added to CALL_ENDED.
     */
    extra: { error?: string; turn?: number; trace?: Record<string, unknown> } = {},
  ): Promise<TurnResult> {
    const businessId = call.businessId;
    const notificationIds: string[] = [];

    const finishedElsewhere = await this.database.withTenant(businessId, async (tx) => {
      // The call row is locked until this commits. A call has two finalisers,
      // the stream's teardown and Twilio's status callback, and they can
      // arrive within milliseconds of each other; each had read the call as
      // in progress before the other committed, and both made a lead. The
      // second to get the lock now sees the call finished, and creates nothing.
      const [current] = await tx
        .select({ status: calls.status, outcome: calls.outcome, finalState: calls.finalState })
        .from(calls)
        .where(eq(calls.id, call.id))
        .for('update');
      if (current && current.status !== 'in_progress') {
        // The caller's words still belong in the transcript.
        if (customerTurn) {
          await this.appendTranscript(tx, businessId, call.id, priorTurns.length, 'customer', customerTurn.text, customerTurn.confidence);
        }
        return current;
      }

      let turnIndex = priorTurns.length;

      if (customerTurn) {
        await this.appendTranscript(tx, businessId, call.id, turnIndex++, 'customer', customerTurn.text, customerTurn.confidence);
      }
      if (result.reply) {
        await this.appendTranscript(tx, businessId, call.id, turnIndex++, 'ai', result.reply);
      }

      const outcome = await this.applyEffects(tx, config, call, result, {
        onNotification: (id) => notificationIds.push(id),
        turn: extra.turn,
        trace: extra.trace,
      });

      await tx
        .update(calls)
        .set({
          finalState: result.context.state,
          collectedData: result.context.values as Record<string, unknown>,
          ...(extra.error ? { error: extra.error.slice(0, 1000) } : {}),
          ...(outcome
            ? {
                outcome,
                status: 'completed' as const,
                endedAt: new Date(),
                durationSeconds: Math.max(
                  0,
                  Math.round((Date.now() - call.startedAt.getTime()) / 1000),
                ),
              }
            : {}),
        })
        .where(eq(calls.id, call.id));
      return null;
    });

    if (finishedElsewhere) {
      return this.terminalResult({ ...call, ...finishedElsewhere });
    }

    if (result.context.state === 'ENDED') {
      // The audit trail is in Postgres; the live context has nothing more to do.
      await this.store.clear(call.id);
    } else {
      await this.store.save(call.id, result.context);
    }

    // Fire and forget: the sweeper will retry anything that fails, so a slow
    // WhatsApp API must not hold up the caller's next question. Each row
    // carries its own template variables, so a callback is never sent with
    // the lead's, and a retry sends what the first attempt did.
    for (const id of notificationIds) {
      void this.notifications.deliver(businessId, id).catch((error) => {
        this.logger.warn(
          `Immediate notification delivery failed for ${id}; leaving it to the sweeper: ${
            error instanceof Error ? error.message : error
          }`,
        );
      });
    }

    const ended = result.context.state === 'ENDED';

    return {
      callId: call.id,
      reply: result.reply,
      ended,
      state: result.context.state,
      outcome: ended ? this.outcomeFromEffects(result.effects) : null,
    };
  }

  /**
   * Execute the engine's effects.
   * Returns the call outcome when the call is finishing, otherwise null.
   */
  private async applyEffects(
    tx: TenantDatabase,
    config: ReceptionistConfig,
    call: CallRow,
    result: Pick<EngineTurnResult, 'context' | 'effects'>,
    hooks: {
      onNotification: (id: string) => void;
      turn?: number;
      trace?: Record<string, unknown>;
    },
  ): Promise<CallOutcomeType | null> {
    const businessId = call.businessId;
    let outcome: CallOutcomeType | null = null;
    let sequence = await this.nextSequence(tx, call.id);

    // Events raised while handling an effect are appended after the effect's
    // own event, so the trail reads in the order things actually happened
    // (LEAD_CREATED then WHATSAPP_QUEUED, not the reverse).
    const deferredEvents: Array<{ type: string; payload: Record<string, unknown> }> = [];

    for (const effect of result.effects) {
      switch (effect.type) {
        case 'LOG_EVENT':
          await tx.insert(callEvents).values({
            businessId,
            callId: call.id,
            type: effect.event,
            sequence: sequence++,
            payload: stampTurn(effect.payload, hooks.turn),
          });
          break;

        case 'CREATE_LEAD': {
          const payload = buildLeadFromSlots({
            businessId,
            callId: call.id,
            values: result.context.values,
            priority: result.context.urgency?.level ?? 'normal',
            fieldSources: result.context.fieldSources ?? {},
            additionalNotes: buildLeadNotes(result.context),
          });

          const [row] = await tx.insert(leads).values(payload).returning();
          const lead = this.toLead(row!);

          if (config.whatsappNumber) {
            const notification = await this.notifications.createLeadNotification(tx, {
              businessId,
              lead,
              businessName: config.business.name,
              timezone: config.business.timezone,
              whatsappNumber: config.whatsappNumber,
            });
            hooks.onNotification(notification.id);
            deferredEvents.push({
              type: CallEventType.WHATSAPP_QUEUED,
              payload: { notificationId: notification.id },
            });
          } else {
            // The lead is safe either way; the operator just will not be paged.
            this.logger.warn(
              `Business ${businessId} has no WhatsApp number configured; lead ${lead.id} saved without notification`,
            );
          }
          break;
        }

        case 'CREATE_CALLBACK': {
          const transcriptText = await this.renderTranscript(tx, call.id);

          const [row] = await tx
            .insert(callbackRequests)
            .values({
              businessId,
              callId: call.id,
              customerName: result.context.values.customerName ?? null,
              customerPhone: result.context.values.customerPhone ?? call.fromNumber,
              reason: effect.reason,
              transcriptSnapshot: transcriptText,
            })
            .returning();

          if (config.whatsappNumber) {
            const notification = await this.notifications.createCallbackNotification(tx, {
              businessId,
              callbackRequestId: row!.id,
              customerName: row!.customerName,
              customerPhone: row!.customerPhone,
              reason: row!.reason,
              createdAt: row!.createdAt,
              ...callbackDetails(result.context),
              businessName: config.business.name,
              timezone: config.business.timezone,
              whatsappNumber: config.whatsappNumber,
            });
            hooks.onNotification(notification.id);
          }
          break;
        }

        case 'END_CALL':
          outcome = effect.outcome;
          deferredEvents.push({
            type: CallEventType.CALL_ENDED,
            payload: { outcome, state: result.context.state, reason: effect.reason ?? null, ...(hooks.trace ?? {}) },
          });
          break;
      }
    }

    for (const event of deferredEvents) {
      await tx.insert(callEvents).values({
        businessId,
        callId: call.id,
        type: event.type,
        sequence: sequence++,
        payload: stampTurn(event.payload, hooks.turn),
      });
    }

    return outcome;
  }

  /* ------------------------------------------------------------------------ */
  /*  Helpers                                                                 */
  /* ------------------------------------------------------------------------ */

  private async loadSession(businessId: string, callId: string) {
    const config = await this.businessConfig.loadForCall(businessId);

    const { call, turns } = await this.database.withTenant(businessId, async (tx) => {
      const [callRow] = await tx.select().from(calls).where(eq(calls.id, callId)).limit(1);
      if (!callRow) throw new Error(`Call ${callId} not found for business ${businessId}`);

      const rows = await tx
        .select({ speaker: transcripts.speaker, text: transcripts.text })
        .from(transcripts)
        .where(eq(transcripts.callId, callId))
        .orderBy(asc(transcripts.turnIndex));

      return {
        call: callRow,
        turns: rows
          .filter((r) => r.speaker !== 'system')
          .map((r) => ({ speaker: r.speaker as 'ai' | 'customer', text: r.text })),
      };
    });

    // Redis holds the live context; the database holds the audit trail. On a
    // cache miss the context is rebuilt from what was collected so far, so a
    // restart mid-call costs conversational nuance but not the caller's answers.
    const context =
      (await this.store.load(callId)) ??
      this.rebuildContext(call);

    return { config, call, context, turns };
  }

  private rebuildContext(call: CallRow): ConversationContext {
    const values = (call.collectedData ?? {}) as ConversationContext['values'];
    return {
      ...initialContext(values),
      state: (call.finalState as ConversationContext['state']) ?? 'GREETING',
    };
  }

  private async appendTranscript(
    tx: TenantDatabase,
    businessId: string,
    callId: string,
    turnIndex: number,
    speaker: 'ai' | 'customer' | 'system',
    text: string,
    confidence?: string,
  ): Promise<void> {
    await tx
      .insert(transcripts)
      .values({
        businessId,
        callId,
        turnIndex,
        speaker,
        text,
        confidence: confidence ?? null,
      })
      // A retried webhook must not blow up the call on a unique-index clash.
      .onConflictDoNothing();
  }

  private async nextSequence(tx: TenantDatabase, callId: string): Promise<number> {
    // A call now leaves dozens of events: read the highest, not every row.
    const [row] = await tx
      .select({ last: sql<number | null>`max(${callEvents.sequence})` })
      .from(callEvents)
      .where(eq(callEvents.callId, callId));
    return (row?.last === null || row?.last === undefined ? -1 : Number(row.last)) + 1;
  }

  private async renderTranscript(tx: TenantDatabase, callId: string): Promise<string> {
    const rows = await tx
      .select({ speaker: transcripts.speaker, text: transcripts.text })
      .from(transcripts)
      .where(eq(transcripts.callId, callId))
      .orderBy(asc(transcripts.turnIndex));

    return rows
      .map((r) => `${r.speaker === 'ai' ? 'Receptionist' : 'Caller'}: ${r.text}`)
      .join('\n');
  }

  private outcomeFromEffects(effects: Effect[]): CallOutcomeType | null {
    for (const effect of effects) {
      if (effect.type === 'END_CALL') return effect.outcome;
    }
    return null;
  }

  private terminalResult(call: CallRow): TurnResult {
    return {
      callId: call.id,
      reply: '',
      ended: true,
      state: call.finalState ?? 'ENDED',
      outcome: (call.outcome as CallOutcomeType | null) ?? CallOutcome.ABANDONED,
    };
  }

  private toLead(row: typeof leads.$inferSelect): Lead {
    return {
      id: row.id,
      businessId: row.businessId,
      callId: row.callId,
      customerName: row.customerName,
      customerPhone: row.customerPhone,
      service: row.service,
      location: row.location,
      destination: row.destination,
      vehicleMake: row.vehicleMake,
      vehicleModel: row.vehicleModel,
      vehicleType: row.vehicleType,
      vehicleCondition: row.vehicleCondition,
      vehicleMovable: row.vehicleMovable,
      additionalNotes: row.additionalNotes,
      priority: row.priority,
      fieldSources: row.fieldSources,
      source: 'ai_receptionist',
      status: row.status,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  private async recordEvent(
    businessId: string,
    callId: string,
    type: CallEventType,
    payload?: Record<string, unknown>,
  ): Promise<void> {
    const insert = () =>
      this.database.withTenant(businessId, async (tx) => {
        const sequence = await this.nextSequence(tx, callId);
        await tx.insert(callEvents).values({ businessId, callId, type, sequence, payload: payload ?? null });
      });
    try {
      await insert();
    } catch (error) {
      // Two writers took the same sequence number (the stream's teardown and
      // Twilio's status callback can finalise at once): the next one is free.
      if ((error as { code?: string }).code !== '23505') throw error;
      await insert();
    }
  }
}

/** An event's payload with the caller turn it happened on, so the trail can be read turn by turn. */
function stampTurn(payload: Record<string, unknown> | undefined | null, turn: number | undefined): Record<string, unknown> | null {
  if (turn === undefined) return payload ?? null;
  return { ...(payload ?? {}), turn };
}
