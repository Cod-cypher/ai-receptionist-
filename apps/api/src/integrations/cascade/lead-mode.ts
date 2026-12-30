/**
 * The model-led mode of the cascade voice path (CASCADE_LEAD=model, `CascadeSettings.lead`): one lead model writes
 * the whole reply on every caller turn, and the clerk checks it. A separate mode behind one setting, moved out of
 * `telephony/twilio/cascade-voice.gateway.ts` as it was; the gateway still owns the call, the voice and the saves.
 */

import type { Logger } from '@nestjs/common';
import { CallEventType } from '@towai/shared';
import type { IntakeOperation } from '../../conversation/intake';
import { ASKED_AS_ONE, ASK_PHRASINGS, TOPIC_OF_REQUIREMENT, type Topic } from '../../conversation/next-action';
import { checkReply } from '../../conversation/guardrails';
import { questionsIn } from '../../conversation/response-check';
import {
  extractRequestFor,
  FAILURE_GOODBYE_LINE,
  FALLBACK_OPENING,
  LEAD_LATE_LINE,
  leadNote,
  jobExists,
  claimsReady,
  promisesHelp,
  speaksAsCaller,
} from './cascade-prompt';
import type { LineBank } from './line-bank';
import { SentenceCutter, withoutQuestion } from './sentences';
import { questionIn, type Understanding } from './understanding';
import { restatesDetails } from './summary-check';
import { priceFault, saidByBusiness } from './business-facts';
import { asksWhatTheySaid, noFairChance, notForSaving, type Verdict } from './verdict';
import { endsMidPhrase } from './fragments';
import { PHONE_AGAIN_LINES, digitCount, endOfCallerId, phoneSaid, saysAYear, wholeNumber } from './phone-words';
import { locationAnswer, numberYes } from './known-follow-ups';
import type { TextModel, TextModelEvent } from './text-model';
import { asksToHearAgain, isNoise } from '../realtime/caller-words';
import {
  isCallerSpeaking,
  isHeld,
  isSounding,
} from '../realtime/kernel/floor';
import {
  isPlaying,
  type PlaybackEffect,
  type PlaybackEvent,
} from '../realtime/kernel/playback';
import { TOOL, toIntakeOperation } from '../realtime/realtime-tools';
import { type CascadeSettings, SAFETY_SAID, FILLER_QUIET_MS, PHONE_AGAIN_LIMIT, goodbyeLine, APOLOGY, CLERK_READ_WAIT_MS, MODEL_DEADLINE_MS } from './cascade-constants';
import { LEAD_LATE_MS, LEAD_MAX_SENTENCES, asksForNumber, CLOSE_CHANCES, CLOSE_ASKS_MAX, UNDERSTOOD_WAIT_MS, REREAD_MS, LEAD_ASK_OF_TOPIC, NOTE_TOPIC_OF_REQUIREMENT, SLOTS_OF_REQUIREMENT } from './lead-constants';
import { type OperationResult, type Turn, type ReadResult, type StageTimes, type Reply, CascadeCall, type Timeless } from './cascade-call';
import { EarlyReply } from './early-request';
import { describe, withoutPlaceholders, untilAborted, sameWords, phoneAsked, yesOrNo } from './cascade-helpers';

/**
 * What the model-led mode asks of the gateway: its settings and models, and the gateway's own methods, under their
 * own names. The gateway gives it these (`CascadeVoiceGateway.leadHost`); nothing here is a new behaviour.
 */
export interface LeadHost {
  readonly settings: CascadeSettings;
  readonly leadModel: TextModel;
  readonly extractModel: TextModel;
  readonly lines?: LineBank | null;
  readonly logger: Logger;
  timer(call: CascadeCall, name: string, ms: number, fired: () => void | Promise<unknown>): NodeJS.Timeout;
  logEvent(call: CascadeCall, type: CallEventType, payload: Record<string, unknown>): Promise<void>;
  operate(call: CascadeCall, op: IntakeOperation, meta?: Record<string, unknown>): Promise<OperationResult | null>;
  wordsOf(call: CascadeCall, turn: Turn, from?: Turn): { text: string; final: boolean };
  still(call: CascadeCall, turn: Turn): boolean;
  dropEarly(call: CascadeCall, why: string): void;
  clerkLine(call: CascadeCall, verdict?: Verdict | undefined): string | null;
  sayClerk(call: CascadeCall, turn: Turn, parts: readonly string[], path: StageTimes['path']): void;
  sayPlan(call: CascadeCall, turn: Turn, path: StageTimes['path']): void;
  planLine(call: CascadeCall): string | null;
  endingAfter(call: CascadeCall, turn: Turn, result: OperationResult, tool?: string): Promise<void> | void;
  extract(call: CascadeCall, turn: Turn, words: string, action: string): Promise<ReadResult[]>;
  applyMeaning(call: CascadeCall, turn: Turn, words: string, understood: Understanding, asking: string): Promise<OperationResult | null>;
  counted(call: CascadeCall, event: TextModelEvent): void;
  newReply(call: CascadeCall, kind: Reply['kind'], turn: number): Reply;
  speak(call: CascadeCall, reply: Reply, said: string): void;
  endReply(call: CascadeCall, reply: Reply): void;
  sayText(call: CascadeCall, turn: Turn, said: string, path: StageTimes['path']): void;
  goodbye(call: CascadeCall, line: string, turn?: Turn): Promise<void>;
  toPlayback(call: CascadeCall, event: Timeless<PlaybackEvent>, arriving?: Buffer): PlaybackEffect[];
}


/** The model-led mode of the cascade path: its methods as they were in the gateway, which carries out what they ask through `LeadHost`. */
export class LeadMode {
  constructor(private readonly gateway: LeadHost) {}

  /**
   * MODEL-LED: the lead request begun at our turn end, on the words Deepgram has so far (item 5). Its text is only
   * kept in memory: nothing is checked, voiced or counted as said until the turn's own request turns out to be the
   * same, word for word (`leadReply`). A newer turn, words that changed, a save that changed the note: given up.
   */
  beginEarlyLead(call: CascadeCall, turn: Turn, from: Turn, why = 'a newer turn'): void {
    this.gateway.dropEarly(call, why);
    const state = call.state;
    if (!state || !call.leadSystem || process.env.CASCADE_LEAD_EARLY === 'off') return;
    // The read-back, its answer and the closing are the clerk's own lines; a turn with no words yet has nothing to answer.
    if (['CONFIRM_DETAILS', 'AWAIT_CONFIRMATION', 'CLOSE'].includes(state.nextAction)) return;
    const words = this.gateway.wordsOf(call, turn, from).text;
    if (!words || isNoise(words) || endsMidPhrase(words) || /,\s*$/.test(words)) return;
    const messages = call.history.messagesIfCaller(words, this.leadNoteFor(call, words));
    call.usage.modelRequests += 1;
    call.journal?.output('text', 'request', { turn: turn.turn, kind: 'lead early', words });
    const early = new EarlyReply(
      turn,
      from,
      words,
      null,
      (signal) => this.gateway.leadModel.stream({ system: call.leadSystem, messages, tools: [], maxTokens: this.gateway.settings.maxReplyTokens, signal }),
      (event) => this.gateway.counted(call, event),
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

  /**
   * MODEL-LED. A turn whose words are known: what the clerk's rules read for certain is saved at once, in the process
   * (a yes or a no to the question asked, a callback number, a whole address), so the note is right; then the lead
   * model writes the reply. Nothing else waits in front of it (item 11): the read of the details and the understanding
   * of the line run beside the reply, and what they save reaches the lead model on the caller's next turn.
   */
  async leadAnswer(call: CascadeCall, turn: Turn, words: string, rules: Understanding | null, askedBefore: string | null): Promise<void> {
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
        if (call.refused.at(-1)?.field === 'callback number' && call.phoneAgainSaid < PHONE_AGAIN_LIMIT && this.gateway.still(call, turn)) {
          call.refused.pop();
          turn.times.clerkAt = Date.now();
          const line = PHONE_AGAIN_LINES[call.phoneAgainSaid % PHONE_AGAIN_LINES.length]!;
          call.phoneAgainSaid += 1;
          return this.gateway.sayText(call, turn, line, 'fixed line');
        }
      }
      else if (numberAnswer) {
        done = await this.gateway.operate(call, { kind: 'update', slots: {}, callerIdConfirmed: numberAnswer === 'yes' }, options);
        byRules = true;
      } else if (rules && (rules.answer === 'yes' || rules.answer === 'no' || rules.answer === 'option')) {
        done = await this.gateway.applyMeaning(call, turn, words, rules, asking);
        byRules = done !== null;
      } else if (askedBefore && /^ASK_LOCATION(?:_DETAIL)?$/.test(askedBefore) && action === askedBefore) {
        const location = locationAnswer(words);
        if (location) done = await this.gateway.operate(call, { kind: 'update', slots: { location } } as IntakeOperation, { ...options, judge: false });
      }
    }
    turn.times.clerkAt = Date.now();
    if (!this.gateway.still(call, turn)) return;
    if (done?.ended) return this.gateway.endingAfter(call, turn, done);
    const now = call.state?.nextAction;
    // The closing and the read-back stay the clerk's fixed lines (item 10).
    if (now === 'CLOSE') return void this.gateway.goodbye(call, goodbyeLine(call.state ?? undefined), turn);
    if (done && (now === 'CONFIRM_DETAILS' || now === 'AWAIT_CONFIRMATION') && !this.missingAtClose(call)) return this.gateway.sayPlan(call, turn, 'fixed line');
    // Beside the reply, never before it: the details of the line and what it means. Not for a bare yes or no the rules read.
    if (!byRules) void this.gateway.extract(call, turn, words, asking);
    return this.leadReply(call, turn, words);
  }

  /**
   * MODEL-LED: what the caller was last asked, as the clerk names its asks. The clerk's own item when the lead model's
   * last line asked for it or asked nothing the clerk knows; else the ask of the detail the lead model did ask for
   * (its own order is allowed: the reading of the answer follows the question that was heard).
   */
  leadAsked(call: CascadeCall): string | null {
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
      return call.state?.phoneConfirmed ? null : this.gateway.operate(call, { kind: 'update', slots: {}, callerIdConfirmed: true }, options);
    }
    const saved = number ? await this.gateway.operate(call, { kind: 'update', slots: { customerPhone: number } } as IntakeOperation, { ...options, refusalSaid: true }) : null;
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
      if (!this.gateway.still(call, turn)) return;
      if (call.state?.nextAction === 'CONFIRM_DETAILS' && !this.missingAtClose(call)) return this.gateway.sayPlan(call, turn, 'fixed line');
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
    const reply = this.gateway.newReply(call, 'model', turn.turn);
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
      source = this.gateway.leadModel.stream({ system: call.leadSystem, messages, tools: [], maxTokens: this.gateway.settings.maxReplyTokens, signal: reply.abort.signal });
    }

    // The one neutral line, only when nothing has been approved well after the turn ended (item 12).
    if (!retryBecause && !turn.filled) {
      if (call.fillerTimer) clearTimeout(call.fillerTimer);
      call.fillerTimer = this.gateway.timer(call, 'late line', Math.max(0, turn.endedAt + LEAD_LATE_MS - Date.now()), () => {
        call.fillerTimer = null;
        if (call.current !== turn || turn.times.firstApprovedAt !== undefined || turn.filled) return;
        if (call.closed || call.ending || isPlaying(call.playback) || isCallerSpeaking(call.floor) || isHeld(call.floor) || isSounding(call.floor) || call.ear.trailingSilenceMs < FILLER_QUIET_MS) return;
        const recorded = this.gateway.lines?.get(LEAD_LATE_LINE);
        if (!recorded) return;
        this.gateway.toPlayback(call, { type: 'recording.played', kind: 'filler', text: LEAD_LATE_LINE, bytes: recorded.length }, recorded);
        call.lastFiller = LEAD_LATE_LINE;
        turn.filled = LEAD_LATE_LINE;
        call.journal?.output('cascade', 'filler', { kind: 'late', text: LEAD_LATE_LINE });
      });
    }
    let late = false;
    const deadlineAt = (turn.times.wordsAt ?? Date.now()) + MODEL_DEADLINE_MS;
    const deadline = this.gateway.timer(call, 'model deadline', Math.max(0, deadlineAt - Date.now()), () => {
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
        this.gateway.speak(call, reply, sentence);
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
      void this.gateway.logEvent(call, CallEventType.GUARDRAIL_TRIPPED, { pipeline: 'cascade', sentence, why, first: said === 0 });
      if (said === 0) failedFirst = why;
      else laterRefused = true;
      stop = true;
    };

    try {
      for await (const event of untilAborted(source, reply.abort.signal)) {
        this.gateway.counted(call, event);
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
        this.gateway.endReply(call, reply);
        this.gateway.logger.warn(`Call ${call.callId}: the lead model failed on turn ${turn.turn}: ${describe(error)}`);
        void this.gateway.logEvent(call, CallEventType.PROVIDER_ERROR, { provider: this.gateway.leadModel.name, stage: 'lead', message: describe(error) });
        if (!turn.times.regenerated && Date.now() < deadlineAt) {
          turn.times.regenerated = true;
          return this.leadReply(call, turn, words);
        }
        turn.times.fallback = true;
        const line = this.gateway.clerkLine(call);
        if (line) return this.gateway.sayClerk(call, turn, [FALLBACK_OPENING, line], 'fixed line');
        await this.gateway.operate(call, { kind: 'callback', reason: 'The receptionist could not carry on the call: call them back.' });
        return this.gateway.goodbye(call, FAILURE_GOODBYE_LINE);
      }
    }
    clearTimeout(deadline);
    call.journal?.input('text', 'done', { reply: reply.id, text: reply.text, ...(raw.trim() !== reply.text ? { wrote: raw.trim().slice(0, 300) } : {}) });
    if (reply.silenced || !this.gateway.still(call, turn)) {
      this.gateway.endReply(call, reply);
      return;
    }
    if (!reply.text) {
      // Nothing approved: written once more, then the clerk's own line stands in.
      this.gateway.endReply(call, reply);
      if (failedFirst && !retryBecause && !late && Date.now() < deadlineAt) {
        turn.times.regenerated = true;
        return this.leadReply(call, turn, words, failedFirst);
      }
      turn.times.fallback = true;
      // The close held open: the clerk's question for the missing detail, never the read-back.
      return this.gateway.sayClerk(call, turn, [FALLBACK_OPENING, (open ? this.closeLine(call, open.topic) : this.gateway.clerkLine(call)) ?? ''], 'lead');
    }
    call.refused = [];
    call.unheard = '';

    // THE CLERK CHECKS (item 10). Two replies in a row that neither ask anything nor answer a caller question: its own short question.
    const callerAsked = turn.verdict?.kind === 'question' || words.includes('?');
    call.leadIdle = reply.text.includes('?') || callerAsked ? 0 : call.leadIdle + 1;
    // A later sentence was refused and what was said asks nothing: the clerk's question now, not a turn later.
    if (laterRefused && !reply.text.includes('?')) call.leadIdle = 2;
    // The lead model checked they are safe, in its own words: the clerk's safety step is done, and not asked for again.
    if (SAFETY_SAID.test(reply.text)) void this.gateway.operate(call, { kind: 'safety_said' } as IntakeOperation, { callerTurn: turn.turn });

    // The read beside the reply, once the reply is on its way to the voice: a save that ended the call still ends it,
    // and when it was the last detail, the clerk's read-back follows the lead model's words.
    const reading = turn.reading;
    let results: ReadResult[] | null = null;
    if (reading) {
      const left = Math.max(0, (turn.times.wordsAt ?? Date.now()) + CLERK_READ_WAIT_MS - Date.now());
      await Promise.race([reading.then((one) => (results = one)), new Promise((resolve) => setTimeout(resolve, left))]);
    }
    const ending = (results as ReadResult[] | null)?.find((one) => one.result?.ended);
    if (reply.silenced || !this.gateway.still(call, turn)) {
      this.gateway.endReply(call, reply);
      if (ending?.result && !call.ending && !call.closed) return this.gateway.endingAfter(call, turn, ending.result, ending.name);
      return;
    }
    if (ending?.result) {
      this.gateway.endReply(call, reply);
      return this.gateway.endingAfter(call, turn, ending.result, ending.name);
    }
    if (call.state?.nextAction === 'CLOSE') {
      this.gateway.endReply(call, reply);
      return this.gateway.goodbye(call, goodbyeLine(call.state), turn);
    }
    // The clerk's own question, after two idle replies or a refused later sentence: put only now, with this turn's
    // words read and saved. Put before the read, it asked for the name the caller had just given (rehearsals f, g, i, m, p).
    let clerkAsked = false;
    // Told to ask nothing, and it asked nothing: the clerk's question follows whatever the read of this turn made the next item.
    const owed = clerkAsksNext && !reply.text.includes('?');
    if ((call.leadIdle >= 2 || owed) && /^(?:ASK_|CONFIRM_CALLBACK_NUMBER$|CLARIFY_FIELD$)/.test(call.state?.nextAction ?? '')) {
      const line = this.gateway.clerkLine(call);
      if (line) {
        call.journal?.output('cascade', 'clerk adds its question', { turn: turn.turn, reply: reply.id, line });
        call.lastClerkLine = line;
        this.gateway.speak(call, reply, line);
        call.leadIdle = 0;
        clerkAsked = true;
      }
    }
    // The callback number is the clerk's to ask (item 1): its own line, right after the lead model's words.
    if (!clerkAsked && !reply.text.includes('?') && /^(?:CONFIRM|ASK)_CALLBACK_NUMBER$/.test(call.state?.nextAction ?? '')) {
      const line = this.gateway.clerkLine(call);
      if (line) {
        call.journal?.output('cascade', 'clerk asks the number', { turn: turn.turn, reply: reply.id, line });
        call.lastClerkLine = line;
        this.gateway.speak(call, reply, line);
        call.leadIdle = 0;
      }
    }
    if (call.state?.nextAction === 'CONFIRM_DETAILS' && call.state.readBack && !reply.text.includes('?') && !clerkAsked) {
      // Before the read-back the clerk checks the list (item 3): a required detail missing is read for in the whole
      // call once, then asked for, and the read-back waits.
      if (this.missingAtClose(call) && !call.reread) {
        await this.rereadMissing(call, turn);
        if (reply.silenced || !this.gateway.still(call, turn)) {
          this.gateway.endReply(call, reply);
          return;
        }
      }
      const missing = call.state.nextAction === 'CONFIRM_DETAILS' ? this.missingAtClose(call) : null;
      const line = missing ? this.closeLine(call, missing.topic) : call.state.nextAction === 'CONFIRM_DETAILS' ? this.gateway.planLine(call) : null;
      if (missing && line) {
        call.closeTopic = missing.topic;
        call.closeAsks.set(missing.topic, (call.closeAsks.get(missing.topic) ?? 0) + 1);
        call.journal?.output('cascade', 'close held open', { turn: turn.turn, missing: missing.topic, chances: missing.chances, line });
      }
      if (line) {
        call.lastClerkLine = line;
        this.gateway.speak(call, reply, line);
      }
    }
    this.gateway.endReply(call, reply);
  }

  /**
   * MODEL-LED (item 3): the first required detail still missing when the read-back is due, for which the caller has
   * not yet had `CLOSE_CHANCES` fair chances. Null when nothing is missing, or every missing detail has had its
   * chances (or been asked for `CLOSE_ASKS_MAX` times at the close): then the clerk's read-back goes ahead. The
   * callback number is not here: it is the clerk's own question.
   */
  missingAtClose(call: CascadeCall): { topic: Topic; requirement: string; chances: number } | null {
    const state = call.state;
    if (this.gateway.settings.lead !== 'model' || !state || state.nextAction !== 'CONFIRM_DETAILS') return null;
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
  async heldOpen(call: CascadeCall, turn: Turn, words: string, rules: Understanding | null, askedBefore: string | null): Promise<void> {
    call.journal?.output('cascade', 'close check', { turn: turn.turn, missing: this.missingAtClose(call)?.topic });
    // A line the word rules took for a complaint or a question may also give the detail: the understanding says.
    if (notForSaving(turn.verdict, words) && turn.verdict?.by === 'rules' && turn.understood) {
      await Promise.race([turn.understood.catch(() => undefined), new Promise((resolve) => setTimeout(resolve, UNDERSTOOD_WAIT_MS))]);
      if (!this.gateway.still(call, turn)) return;
    }
    if (!notForSaving(turn.verdict, words) && !turn.fragment) {
      const asked = askedBefore ?? 'CONFIRM_DETAILS';
      if (rules && (rules.answer === 'yes' || rules.answer === 'no' || rules.answer === 'option')) await this.gateway.applyMeaning(call, turn, words, rules, asked);
      else if (/^ASK_LOCATION(?:_DETAIL)?$/.test(asked)) {
        const location = locationAnswer(words);
        if (location) await this.gateway.operate(call, { kind: 'update', slots: { location } } as IntakeOperation, { callerTurn: turn.turn, callerSaid: words, judge: false });
      }
      const reading = turn.reading ?? this.gateway.extract(call, turn, words, asked);
      const left = Math.max(0, (turn.times.wordsAt ?? Date.now()) + CLERK_READ_WAIT_MS - Date.now());
      await Promise.race([reading.catch(() => null), new Promise((resolve) => setTimeout(resolve, left))]);
    }
    turn.times.clerkAt = Date.now();
    if (!this.gateway.still(call, turn)) return;
    const now = call.state?.nextAction;
    if (now === 'CLOSE') return void this.gateway.goodbye(call, goodbyeLine(call.state ?? undefined), turn);
    // They gave it: the clerk's read-back, at once.
    if (now === 'CONFIRM_DETAILS' && !this.missingAtClose(call)) return this.gateway.sayPlan(call, turn, 'fixed line');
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
      for await (const event of this.gateway.extractModel.stream({ ...extractRequestFor(this.gateway.extractModel, content), signal: abort.signal })) {
        this.gateway.counted(call, event);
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
        const result = await this.gateway.operate(call, op, { callerTurn: turn.turn, callerSaid: said.join(' ') });
        saved.push(...Object.keys((result?.output.saved as Record<string, unknown> | undefined) ?? {}));
      }
    } catch (error) {
      if (!abort.signal.aborted) this.gateway.logger.warn(`Call ${call.callId}: the read of the whole call for missing details failed: ${describe(error)}`);
    } finally {
      clearTimeout(timer);
    }
    call.journal?.output('cascade', 'reread', { turn: turn.turn, missing, saved, ...(abort.signal.aborted ? { late: true } : {}) });
  }
}
