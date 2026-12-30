/**
 * What to say or do next to a caller turn whose words are known (clerk-led cascade): the decisions of the gateway's
 * `answer`, as pure functions. Like the call kernel's machines (`realtime/kernel/own-turns.ts`): what is known goes
 * in, a decision comes out. No socket, no timer, no await, no clock; nothing here saves, speaks or journals.
 *
 * `answer` is a long run of checks, in an order that matters, with waits between them (the verdict, the lost-thread
 * read, the saves, the read of the details). The checks between two waits are one PHASE here, in the order they
 * were in the gateway:
 *
 *   start     before the turn's verdict: the model-led branches, a number put right at the read-back.
 *   words     the verdict is in: the lines the clerk says from the words alone (safety, a name or a number or an odd
 *             answer put to them to check, a callback number).
 *   say-back  the lost-thread read is done: what was said back refused, a name given as one.
 *   plan      the record has had its say (`aboutDetails`): the read-back's yes and no, the number they ring from,
 *             the ready answers, a greeting, a line check, a complaint, a doubtful name, a plain yes or no.
 *   kind      nothing saved by those: "What?", a moment asked for, half a line, a question for the reply model.
 *   read      the details of the line are read and saved: a line that was no answer after all.
 *
 * Each phase gives one `Outcome`: the decision, what it changes in the call's memory (`memory`: the gateway writes
 * it to the call before it carries the decision out), and a line for the journal. `next` is no decision: the
 * gateway goes on to its next wait and the next phase. The gateway keeps every await (`verdictOf`, `threadOf`,
 * `operate`, `extract`) and carries each decision out; the saves that follow a decision, and what is said after
 * them, are the gateway's.
 */

import { doubtfulName, type IntakeSnapshot } from '../../conversation/intake';
import type { ConversationContext } from '../../conversation/types';
import { ASKED_ONCE } from '../../conversation/next-action';
import { askedAbout, ETA_ANSWER, PRICE_ANSWER } from '../../conversation/ready-answers';
import { wordHazard } from '../../conversation/risk';
import { asksToHearAgain, classifyCallerWords, isBackchannel, nameIn } from '../realtime/caller-words';
import { READ_BACK_QUESTION } from '../realtime/spoken-lines';
import { hasPrices, type PromptFacts } from './business-facts';
import { BARE_NO, ROADSIDE_LINES, notSafe } from './cascade-constants';
import { addressDigits, agreesInFull, phoneAsked, yesOrNo } from './cascade-helpers';
import { GREETING_AGAIN_LINE, GREETING_BACK_LINE, HEAR_YOU_LINE, READ_BACK_NO_LINE, TAKE_YOUR_TIME_LINE } from './cascade-prompt';
import { GO_ON_LINE } from './fragments';
import { MISHEARD_LINES, type HeardField } from './hearing';
import { numberYes } from './known-follow-ups';
import { digitCount, saysAYear, type NumberFix } from './phone-words';
import { NUMBER_FROM_START_LINE, allWeHave, askAgainFor, rejectsSayBack, type SaidBackKey } from './say-back';
import { SERVICE_WHAT_LINES, saysSomethingElse } from './service-words';
import { yesNoQuestion, type Understanding } from './understanding';
import { SURE, asksWhatTheySaid, wantsAnswer, type Verdict } from './verdict';

/** An odd answer said back to be checked (`CascadeCall.heardCheck`). */
export interface HeardCheck {
  field: HeardField;
  heard: string;
  question: string;
}

/** What the gateway does next for the turn. Each is carried out by `CascadeVoiceGateway.answer`. */
export type Decision =
  /** Nothing decided by this phase: on to the next wait, and the phase after it. */
  | { type: 'next' }
  /** The plan's own line, word for word (`sayPlan`, a fixed line). */
  | { type: 'say plan' }
  /** One line of the clerk's that is always the same words (`sayText`, a fixed line). */
  | { type: 'say line'; line: string }
  /** The clerk's line for the plan as it stands (`clerkSays`): the question put again, or the next one. */
  | { type: 'clerk says'; path: 'fixed line' | 'known line' }
  /** Lines of the clerk's said as one reply (`sayClerk`); with `thenClerkLine`, the question on the table after them, or `orElse`. */
  | { type: 'clerk says lines'; lines: readonly string[]; thenClerkLine?: { orElse: string } }
  /** The reply model answers in one sentence (`modelReply`). */
  | { type: 'model reply' }
  /** A callback number in the line, or one put together and agreed to: read and saved by the clerk (`numberSaid`). */
  | { type: 'number said'; number: string }
  /** The number put right at the read-back (`numberFixed`). */
  | { type: 'number fixed'; fix: NumberFix }
  /** Model-led: the close is held open for a detail still missing (`LeadMode.heldOpen`). */
  | { type: 'lead held open' }
  /** Model-led: the lead model writes the reply (`LeadMode.leadAnswer`). */
  | { type: 'lead answer' }
  /** Not safe: the read of the line, then the number to ring before the next question (`ringFirstLine`). */
  | { type: 'ring first' }
  /** The name put to them to check is settled: saved, acknowledged, and the next question. */
  | { type: 'save name checked'; name: string }
  /** A yes to an odd answer said back: saved as heard, and the clerk's next line. */
  | { type: 'save odd answer'; check: HeardCheck }
  /** The one detail just said back is wrong: taken off the record, and asked for alone (`takeOff`). */
  | { type: 'take off'; key: SaidBackKey }
  /** A name given as one: saved by the clerk; a short line is answered at once, a longer one goes on to the next phase. */
  | { type: 'save name given'; name: string }
  /** A yes to the read-back: the lead is completed, then the goodbye or the plan's line. */
  | { type: 'complete' }
  /** A yes or no to the number they ring from: saved, then the plan's line. */
  | { type: 'caller id'; confirmed: boolean }
  /** A complaint about the questions or the pace, owned by the clerk (`ownComplaint`). */
  | { type: 'own complaint' }
  /** A name that is no name: saved as not clearly heard, and the plan is the check with the caller. */
  | { type: 'save doubted name'; name: string }
  /** A plain yes, no or choice the rules read: saved as the detail it means (`applyMeaning`); with nothing saved, on to the next phase. */
  | { type: 'apply meaning' };

/** What a decision changes in what the call remembers. The gateway writes these to the call, then carries the decision out. */
export interface MemoryChange {
  toldToRing?: true;
  nameCheckPending?: false;
  phoneCheck?: null;
  heardCheck?: null;
  saidBack?: null;
  serviceWhatSaid?: number;
}

/** The decisions of the given kinds. */
export type Of<T extends Decision['type']> = Extract<Decision, { type: T }>;

/** A decision that is one thing said or handed on, with nothing for the gateway to wait for first (`CascadeVoiceGateway.carryOut`). */
export type Said = Of<'say plan' | 'say line' | 'clerk says' | 'clerk says lines' | 'model reply' | 'number said' | 'number fixed' | 'take off' | 'own complaint'>;

export interface Outcome<D extends Decision = Decision> {
  decision: D;
  memory?: MemoryChange;
  /** The turn's caller had lost the read-back: the question put again is not one more ask (`Turn.confused`). */
  confused?: true;
  /** A line for the call's journal, with the turn's number before its data. */
  journal?: { what: string; data: Record<string, unknown> };
}

const NEXT: Of<'next'> = { type: 'next' };
const SAY_PLAN: Of<'say plan'> = { type: 'say plan' };

/** What every phase knows of the turn. */
export interface Heard {
  /** The caller's words, as answered. */
  words: string;
  /** The clerk's next action when the answer began (`state.nextAction`). */
  action: string;
  /** The question the caller was answering, as the plan had it before their words. */
  askedBefore: string | null;
  /** The clerk's state when the answer began. It is not read again after a wait: what may have moved since is given beside it. */
  state: IntakeSnapshot;
}

/* ------------------------------------------------------------------ start */

export interface StartInput extends Heard {
  /** Who leads (`CascadeSettings.lead`). */
  lead: 'clerk' | 'model';
  /** Model-led: a required detail is missing at the close, and the caller has not had their fair chances (`LeadMode.missingAtClose`). */
  missingAtClose: boolean;
  /** What the line makes of the number saved, at the read-back (`Turn.numberFix`). */
  numberFix?: NumberFix;
}

export type StartDecision = Of<'next' | 'lead held open' | 'say plan' | 'lead answer' | 'number fixed'>;

/** Before the turn's verdict: the model-led branches, and a number put right at the read-back. */
export function decideAtStart(input: StartInput): Outcome<StartDecision> {
  const { lead, action, state } = input;
  // MODEL-LED: the last detail came in this turn's words: the clerk's read-back at once, with no wait for the understanding.
  // MODEL-LED: no call closes with a required detail missing while the caller has not had two fair chances to give it (item 3).
  if (lead === 'model' && action === 'CONFIRM_DETAILS' && input.missingAtClose) return { decision: { type: 'lead held open' } };
  if (lead === 'model' && action === 'CONFIRM_DETAILS' && state.readBack && state.tookFromWords?.length) return { decision: SAY_PLAN };
  // MODEL-LED: the lead model writes the reply to every turn but the read-back's and the closing's, which stay the clerk's.
  if (lead === 'model' && !['CONFIRM_DETAILS', 'AWAIT_CONFIRMATION', 'CLOSE'].includes(action)) return { decision: { type: 'lead answer' } };
  if (input.numberFix) return { decision: { type: 'number fixed', fix: input.numberFix } };
  return { decision: NEXT };
}

/* ------------------------------------------------------------------ words */

export interface WordsInput extends Heard {
  /** The safety question is asked only because they are stopped by a road (`onlyByTheRoad`). */
  onlyByTheRoad: boolean;
  /** A caller who was not safe has been told to ring the emergency number (`CascadeCall.toldToRing`). */
  toldToRing: boolean | undefined;
  /** A doubted name was put to the caller to check (`CascadeCall.nameCheckPending`). */
  nameCheckPending: boolean;
  /** The name saved as the record stands now. */
  nameNow: unknown;
  /** A number put together from two lines, put to the caller to check (`CascadeCall.phoneCheck`). */
  phoneCheck: string | null;
  /** An odd answer said back to be checked (`CascadeCall.heardCheck`). */
  heardCheck: HeardCheck | null;
  /** Digits of a callback number that is not whole yet (`CascadeCall.phonePart`). */
  phonePart: string;
  /** A whole number in any line is the callback number (`CascadeCall.phoneOpen`). */
  phoneOpen: boolean;
}

export type WordsDecision = Of<'next' | 'say plan' | 'ring first' | 'save name checked' | 'number said' | 'say line' | 'save odd answer'>;

/** The verdict is in. Lines the clerk says itself, from the words alone. */
export function decideOnWords(input: WordsInput): Outcome<WordsDecision> {
  const { words, action, askedBefore } = input;
  // Lines the clerk says itself, from the words alone.
  if (action === 'HANDLE_SAFETY' && !input.onlyByTheRoad) return { decision: SAY_PLAN };
  // "No, my wife is bleeding.": not safe, so the number to ring comes before the next question, once. Anything else
  // answers the safety question, and it is not put again.
  if (askedBefore === 'HANDLE_SAFETY' && !input.toldToRing && notSafe(words)) return { decision: { type: 'ring first' }, memory: { toldToRing: true } };
  const memory: MemoryChange = {};
  // The answer to that check: a yes keeps the name, as heard; another name is saved in its place. Read by the clerk,
  // so the next question never goes out before it.
  if (input.nameCheckPending && input.nameNow) {
    memory.nameCheckPending = false;
    const other = nameIn(words);
    const answer = yesOrNo(words);
    const name = other && other.toLowerCase() !== String(input.nameNow).toLowerCase() ? other : answer === 'yes' ? String(input.nameNow) : null;
    if (name) return { decision: { type: 'save name checked', name }, memory };
  }
  // A callback number, read by the clerk itself (item 3): saved as said, from any country; one that does not come
  // through is asked for again slowly, in other words. Real call df64611e: "032893111114." was refused after the
  // reply had gone out, and the caller heard the same question again, word for word.
  // Two lines' digits put together: a yes saves the number, a bare no begins it again, another number is read as one.
  if (input.phoneCheck) {
    const number = input.phoneCheck;
    memory.phoneCheck = null;
    const answer = yesOrNo(words) ?? (numberYes(words) ? 'yes' : null);
    if (answer === 'yes') return { decision: { type: 'number said', number }, memory };
    if (answer === 'no' && digitCount(words) < 4) return { decision: { type: 'say line', line: NUMBER_FROM_START_LINE }, memory };
  }
  if (input.heardCheck) {
    const check = input.heardCheck;
    memory.heardCheck = null;
    const answer = yesOrNo(words);
    if (answer === 'yes') return { decision: { type: 'save odd answer', check }, memory };
    // A no with what they did say in it ("No, Trevor.") is read as any answer.
    if (answer === 'no' && BARE_NO.test(words)) return { decision: { type: 'say line', line: MISHEARD_LINES[check.field] }, memory };
  }
  const digits = digitCount(words);
  const numberDue = !addressDigits(words) && ((input.phonePart !== '' && digits > 0) || (phoneAsked(askedBefore) ? digits >= 4 : input.phoneOpen && digits >= 9));
  if (numberDue && !saysAYear(words)) return { decision: { type: 'number said', number: words }, memory };
  return { decision: NEXT, memory };
}

/**
 * What a caller who is not safe is told first (`ring first`), once the line has been read: the next question follows
 * it. Chosen after that read, on the question the caller last heard as it is then.
 */
export function ringFirstLine(input: { words: string; lastQuestion: string; emergencyNumber: string | undefined }): string {
  // Asked only because they are by a road: what to do first is get clear of it.
  if (!wordHazard(input.words) && ROADSIDE_LINES.includes(input.lastQuestion)) {
    return `Okay. Get well away from the traffic if you can, and call ${input.emergencyNumber ?? '911'} if you're in danger.`;
  }
  return `Please call ${input.emergencyNumber ?? '911'} right now, before anything else.`;
}

/* --------------------------------------------------------------- say-back */

export interface SayBackInput extends Heard {
  /** The turn's number. */
  turn: number;
  /** What was last said back, and the turn it was said on (`CascadeCall.saidBack`). */
  saidBack: { keys: SaidBackKey[]; turn: number } | null;
  /** The last question the caller heard, word for word (`CascadeCall.lastQuestion`). */
  lastQuestion: string;
}

export type SayBackDecision = Of<'next' | 'take off' | 'say line' | 'save name given'>;

/** The lost-thread read is done, and they had not lost it: what was said back refused, a name given as one. */
export function decideOnSayBack(input: SayBackInput): Outcome<SayBackDecision> {
  const { words, askedBefore, state } = input;
  const memory: MemoryChange = {};
  // What was just said back is wrong, and they have not said what is right: asked for it alone. A bare "No." means
  // that only when the question said after it is not one a no answers.
  if (input.saidBack && input.saidBack.turn >= input.turn - 1) {
    const { keys } = input.saidBack;
    const no = rejectsSayBack(words);
    memory.saidBack = null;
    if (no === 'plain' || (no === 'bare no' && askedBefore !== 'ASK_DESTINATION' && !yesNoQuestion(input.lastQuestion || ''))) {
      const journal = { what: 'say-back refused', data: { keys } };
      if (keys.length === 1) return { decision: { type: 'take off', key: keys[0]! }, memory, journal };
      return { decision: { type: 'say line', line: askAgainFor(keys) }, memory, journal };
    }
  }
  // A name given as one ("Hi. This is Ali.") is saved by the clerk; with nothing else in the line, answered at once
  // (real call 84f64230: 5.9 s, while the read of it was late).
  if (!state.collected?.customerName && /\b(?:my name(?:'s| is)|this is)\b/i.test(words)) {
    const name = nameIn(words.replace(/^(?:(?:hi|hello|hey|yes|yeah|okay)\b[\s,.!]*)+/i, ''));
    if (name && !doubtfulName(name, { values: state.collected ?? {} } as ConversationContext)) return { decision: { type: 'save name given', name }, memory };
  }
  return { decision: NEXT, memory };
}

/* ------------------------------------------------------------------- plan */

export interface PlanInput extends Heard {
  /** The turn's verdict (`verdict.ts`). */
  verdict: Verdict;
  /** The clerk's fast reading of the reply, where its rules are certain of it (`understandByRules`). */
  rules: Understanding | null;
  /** Times "what do you need help with?" followed "something else" (`CascadeCall.serviceWhatSaid`). */
  serviceWhatSaid: number;
  /** A detail changed since the caller heard the details read back, and is to be said first (`readBackChange`). */
  readBackChanged: boolean;
  /** What the business has written down (`CascadeCall.facts`): with a price in it, the model says the price. */
  facts: PromptFacts | null;
}

export type PlanDecision = Of<'next' | 'say line' | 'say plan' | 'complete' | 'caller id' | 'clerk says lines' | 'own complaint' | 'save doubted name' | 'apply meaning'>;

/** The record has had its say: the read-back's yes and no, the number they ring from, ready answers, greetings, complaints, names, a plain yes or no. */
export function decideOnPlan(input: PlanInput): Outcome<PlanDecision> {
  const { words, action, askedBefore, state, verdict, rules } = input;
  // "Something else." to the question of what help they need: asked what, in plain words (item 4). Real call
  // df64611e heard "What's your vehicle location?" here, and the help was never settled.
  if (action === 'ASK_SERVICE_TYPE' && askedBefore === 'ASK_SERVICE_TYPE' && saysSomethingElse(words)) {
    const line = SERVICE_WHAT_LINES[input.serviceWhatSaid % SERVICE_WHAT_LINES.length]!;
    return { decision: { type: 'say line', line }, memory: { serviceWhatSaid: input.serviceWhatSaid + 1 } };
  }
  if (action === 'CONFIRM_DETAILS' && state.readBack) {
    // The last detail came in this turn's words (the clerk's readers took it), or the words are a plain answer
    // with nothing in them to reply to: the read-back, word for word. A question or a complaint goes to the model first.
    if (state.tookFromWords?.length || yesOrNo(words) || verdict.kind === 'answer' || verdict.kind === 'correction' || (verdict.kind === 'other' && !verdict.remark)) return { decision: SAY_PLAN };
  }
  if (action === 'AWAIT_CONFIRMATION' || action === 'CONFIRM_DETAILS') {
    const answer = yesOrNo(words) ?? (action === 'AWAIT_CONFIRMATION' && agreesInFull(words) ? 'yes' : null);
    // A yes to details they have not all been told: the one that changed since is said first.
    if (answer === 'yes' && action === 'AWAIT_CONFIRMATION' && input.readBackChanged) return { decision: SAY_PLAN };
    if (answer === 'yes' && action === 'AWAIT_CONFIRMATION') return { decision: { type: 'complete' } };
    if (answer === 'no' && action === 'AWAIT_CONFIRMATION') return { decision: { type: 'say line', line: READ_BACK_NO_LINE } };
  }
  // Not a yes or no to another question, the one put once that this plan has just moved on from: "No." to "where should
  // it go?" is no word on the number.
  if (action === 'CONFIRM_CALLBACK_NUMBER' && !(ASKED_ONCE as readonly string[]).includes(askedBefore ?? '')) {
    // A bare yes or no, or a yes in a few more words with no other number in it (brief D: the read-back follows).
    const answer = yesOrNo(words) ?? (numberYes(words) ? 'yes' : null);
    if (answer) return { decision: { type: 'caller id', confirmed: answer === 'yes' } };
  }
  // A question about the arrival time or the price, and nothing else: the ready answer, then the question on the table.
  const asked = askedAbout(words);
  // With a price written down, the model says it (`priceFault` holds it to the figures there): it was never told before 17 December 2026.
  const priced = asked.includes('price') && hasPrices(input.facts);
  if (asked.length > 0 && !priced && verdict.kind === 'question' && words.split(/\s+/).length <= 12) {
    const answers = asked.map((about) => (about === 'eta' ? ETA_ANSWER : PRICE_ANSWER));
    return { decision: { type: 'clerk says lines', lines: answers, thenClerkLine: { orElse: '' } } };
  }
  // A greeting and nothing else, or a check of the line: the clerk's own answer, then the question on the table
  // (item 7; real call 6ab9104e: "Hi." was read as a line check and told "Yes, I can hear you.").
  if (verdict.kind === 'greeting' && verdict.bare) return { decision: { type: 'clerk says lines', lines: [GREETING_BACK_LINE], thenClerkLine: { orElse: GREETING_AGAIN_LINE } } };
  if (verdict.kind === 'line_check') return { decision: { type: 'clerk says lines', lines: [HEAR_YOU_LINE], thenClerkLine: { orElse: GREETING_AGAIN_LINE } } };
  // A complaint about being asked the same thing, or about the pace (item 13): an apology, once a call, and a
  // different question; the one on the table is set aside and picked up before the read-back.
  // "What was my name? I told you my name." is a question too, and the answer is what they want (real call e29a3bb9).
  if (verdict.kind === 'complaint' && verdict.about && verdict.answered === null && /^ASK_/.test(action) && !asksWhatTheySaid(words)) return { decision: { type: 'own complaint' } };
  // A name that is a vehicle word, or no name (real call df64611e: "Sudan." for "sedan", item 6): the clerk saves it
  // itself, as not clearly heard, and its plan is then the check with the caller. Never the next question over it.
  if (action === 'ASK_CUSTOMER_NAME' && askedBefore === 'ASK_CUSTOMER_NAME' && !state.collected?.customerName) {
    // As the name reader has it, or the whole of a short answer ("Sudan." is no name it knows, and still the answer).
    const bare = words.replace(/[.!]+$/, '').trim();
    const name = nameIn(words) ?? (!words.includes('?') && bare.split(/\s+/).length <= 3 && /^[\p{L}' -]+$/u.test(bare) ? bare : null);
    if (name && doubtfulName(name, { values: state.collected ?? {} } as ConversationContext)) return { decision: { type: 'save doubted name', name } };
  }
  // A plain yes, no or choice the rules read, that means a detail of the question asked ("Yeah." to "Is it a tow you
  // need, or something else?"): saved now, and the clerk's next line (real call abfbb3e4).
  if (rules && (rules.answer === 'yes' || rules.answer === 'no' || rules.answer === 'option')) return { decision: { type: 'apply meaning' } };
  return { decision: NEXT };
}

/* ------------------------------------------------------------------- kind */

export interface KindInput extends Heard {
  /** The turn's verdict (`verdict.ts`). */
  verdict: Verdict;
  /** The number they ring from (`CascadeCall.callerId`). */
  callerId: string;
}

export type KindDecision = Of<'next' | 'clerk says lines' | 'clerk says' | 'model reply'>;

/**
 * THE CLERK LEADS (LONG RUN Part 3). Only a question, a complaint or small talk goes to the reply model, which
 * answers in one sentence and asks nothing (item 13); the clerk's own line follows it. Anything else (an answer, a
 * detail, an acknowledgement) is the clerk's: its line is chosen after the turn's details are saved (item 12).
 */
export function decideOnKind(input: KindInput): Outcome<KindDecision> {
  const { words, action, state, verdict } = input;
  const kind = classifyCallerWords(words);
  // "What?" to the read-back: the details again, all of them, not the bare question (real call 3008c30e: "Is all that
  // right?" to a caller who had not caught one of them).
  if (asksToHearAgain(words) && (action === 'AWAIT_CONFIRMATION' || action === 'CONFIRM_DETAILS')) {
    return { decision: { type: 'clerk says lines', lines: [allWeHave(state, input.callerId), READ_BACK_QUESTION] }, confused: true };
  }
  // "What?": the question put again, in other words, by the clerk (the intake does not count it as a try).
  if (asksToHearAgain(words)) return { decision: { type: 'clerk says', path: 'known line' } };
  if (verdict.kind === 'other' && kind === 'asking_for_time') return { decision: { type: 'clerk says lines', lines: [TAKE_YOUR_TIME_LINE] } };
  if (verdict.kind === 'other' && kind === 'unfinished') return { decision: { type: 'clerk says lines', lines: [GO_ON_LINE] } };
  if (wantsAnswer(verdict)) return { decision: { type: 'model reply' } };
  return { decision: NEXT };
}

/* ------------------------------------------------------------------- read */

export interface ReadInput {
  /** The caller's words, as answered. */
  words: string;
  /** The clerk's next action when the answer began. */
  action: string;
  /** The clerk's next action now, with the turn's details saved. */
  actionNow: string | undefined;
  /** The line was a plain answer the clerk's own readers took, or a location it saved itself: its line was not kept waiting for the read. */
  fast: boolean;
  /** The verdict now, with the understanding in: it overrules the first guess the turn was begun on. */
  final: Verdict;
  /** The read is in, and saved nothing. */
  savedNothing: boolean;
}

export type ReadDecision = Of<'next' | 'clerk says lines' | 'model reply'>;

/**
 * The details of the line are read and saved.
 *
 * A line of no kind the readers know ("Ugh, this is taking forever."), with nothing in it saved and the plan where it
 * was: not an answer, so not met with the question again bare. The model answers it in one sentence, the clerk's
 * line after it (the read is in: it is not made again).
 *
 * The read's understanding, where it has one: they also asked, complained or made small talk, so the model answers
 * that in one sentence and the clerk's line follows (whatever was saved). Without one, the words' kind decides.
 */
export function decideAfterRead(input: ReadInput): Outcome<ReadDecision> {
  const { words, action, fast, final, savedNothing } = input;
  const kind = classifyCallerWords(words);
  // No understanding came back (the request failed): a line of no kind the rules know, with nothing saved, is answered.
  const unread = final.by === 'rules' && final.confidence < SURE && kind === 'unknown' && savedNothing && input.actionNow === action && !yesOrNo(words) && !isBackchannel(words);
  if (!fast && (wantsAnswer(final) || unread)) {
    const journal = { what: 'not an answer', data: { words, kind: final.kind, by: final.by } };
    if (final.kind === 'greeting' && final.bare) return { decision: { type: 'clerk says lines', lines: [GREETING_BACK_LINE], thenClerkLine: { orElse: GREETING_AGAIN_LINE } }, journal };
    return { decision: { type: 'model reply' }, journal };
  }
  if (!fast && final.kind === 'line_check') return { decision: { type: 'clerk says lines', lines: [HEAR_YOU_LINE], thenClerkLine: { orElse: GREETING_AGAIN_LINE } } };
  return { decision: NEXT };
}

/* ----------------------------------------------------------- decideAnswer */

/** What is known at each phase of the answer. */
export interface AnswerInputs {
  start: StartInput;
  words: WordsInput;
  'say-back': SayBackInput;
  plan: PlanInput;
  kind: KindInput;
  read: ReadInput;
}

/** What each phase can decide. */
export interface AnswerOutcomes {
  start: Outcome<StartDecision>;
  words: Outcome<WordsDecision>;
  'say-back': Outcome<SayBackDecision>;
  plan: Outcome<PlanDecision>;
  kind: Outcome<KindDecision>;
  read: Outcome<ReadDecision>;
}

export type AnswerPhase = keyof AnswerInputs;

const PHASES: { [P in AnswerPhase]: (input: AnswerInputs[P]) => AnswerOutcomes[P] } = {
  start: decideAtStart,
  words: decideOnWords,
  'say-back': decideOnSayBack,
  plan: decideOnPlan,
  kind: decideOnKind,
  read: decideAfterRead,
};

/** Given this turn's words, verdict, state and the call's memory, what to say or do next: one phase of `answer`. */
export function decideAnswer<P extends AnswerPhase>(input: { phase: P } & AnswerInputs[P]): AnswerOutcomes[P] {
  return (PHASES[input.phase] as (input: AnswerInputs[P]) => AnswerOutcomes[P])(input);
}
