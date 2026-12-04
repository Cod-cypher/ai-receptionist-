/**
 * What a caller's reply means, read with the question they were asked (cascade path).
 *
 * Real call abfbb3e4 (4 December 2026): "Yeah." and "I need that too." to "Is it a tow you need, or something else?"
 * were read as no detail, three times: the read was given the question's name (ASK_SERVICE_TYPE), not its words, and
 * asked only for details in the caller's own words. A yes has no details in it; it means what the question offered.
 *
 * The read now returns, for every turn, what the reply does to the question asked (`Understanding`): a yes, a no, the
 * option chosen, the detail asked for, "don't know", or no answer at all; and whether the caller also asked something,
 * complained or made small talk. The clerk's word rules (`understandByRules`) stay as the fast path for the lines they
 * read for certain.
 */

import { SERVICE_LABEL } from '../judgment/typesafe-questions';
import { classifyCallerWords, readYesNo, saysDoesNotKnow, saysUnsure } from '../realtime/caller-words';
import { saysSomethingElse, serviceNamed } from './service-words';
import type { ToolSpec } from './text-model';

/** What a reply does to the question asked. */
export type AnswerKind = 'yes' | 'no' | 'option' | 'detail' | 'dont_know' | 'none';
/** What else the caller did in the same line. */
export type AlsoKind = 'question' | 'complaint' | 'small_talk' | 'none';

export interface Understanding {
  answer: AnswerKind;
  /** The option chosen, in the question's words ("a tow", "dead"), when `answer` is `option`. */
  option?: string;
  also: AlsoKind;
  /** Who read it: the clerk's word rules (fast path) or the model. */
  by: 'rules' | 'model';
}

export const UNDERSTAND_TOOL = 'understand_reply';

export const UNDERSTAND_SPEC: ToolSpec = {
  name: UNDERSTAND_TOOL,
  description: 'What the caller\'s line means as a reply to the question they were just asked, and what else they did in it. Call it once for every line.',
  parameters: {
    type: 'object',
    properties: {
      answer: {
        type: 'string',
        enum: ['yes', 'no', 'option', 'detail', 'dont_know', 'none'],
        description:
          'yes / no: a yes or no to a yes-or-no question ("Yeah", "I need that", "Nope"). option: they chose one of the options the question offered. detail: they gave the detail asked for. dont_know: they do not know or are not sure. none: the line does not answer the question.',
      },
      option: { type: 'string', description: 'With answer "option": the option chosen, in the question\'s words.' },
      also: {
        type: 'string',
        enum: ['question', 'complaint', 'small_talk', 'none'],
        description: 'Besides any answer: they asked something, complained (about the call, the wait, being asked), or made small talk. none if not.',
      },
    },
    required: ['answer', 'also'],
  },
};

const ANSWERS: readonly AnswerKind[] = ['yes', 'no', 'option', 'detail', 'dont_know', 'none'];
const ALSO: readonly AlsoKind[] = ['question', 'complaint', 'small_talk', 'none'];

/** The tool call's arguments as an understanding; null for arguments that do not parse or are not ours. */
export function parseUnderstanding(args: string): Understanding | null {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(args) as Record<string, unknown>;
  } catch {
    return null;
  }
  const answer = ANSWERS.find((one) => one === raw.answer);
  const also = ALSO.find((one) => one === raw.also) ?? 'none';
  if (!answer) return null;
  const option = typeof raw.option === 'string' && raw.option.trim() ? raw.option.trim() : undefined;
  return { answer, also, by: 'model', ...(answer === 'option' && option ? { option } : {}) };
}

/** The question in a line the receptionist said: its last sentence that asks something; null when none does. */
export function questionIn(line: string | null | undefined): string | null {
  if (!line) return null;
  const sentences = line.match(/[^.?!]+[?]/g);
  return sentences ? sentences[sentences.length - 1]!.trim() : null;
}

/** What each question of the plan asks about, for the read's note. */
const TOPIC_OF: Readonly<Record<string, string>> = {
  ASK_SERVICE_TYPE: 'what help they need',
  ASK_LOCATION: 'where the vehicle is',
  ASK_LOCATION_DETAIL: 'where exactly the vehicle is',
  ASK_VEHICLE: 'the vehicle',
  ASK_VEHICLE_YEAR: "the vehicle's year",
  ASK_VEHICLE_CONDITION: "what's wrong with the vehicle",
  ASK_VEHICLE_MOVABLE: 'whether the vehicle can move',
  ASK_CUSTOMER_NAME: "the caller's name",
  CONFIRM_CALLBACK_NUMBER: 'whether the number they are calling from is the one to call back',
  ASK_CALLBACK_NUMBER: 'the number to call back',
  AWAIT_CONFIRMATION: 'whether the details read back are right',
  CONFIRM_DETAILS: 'whether the details read back are right',
  HANDLE_SAFETY: 'whether they are safe',
};

export function topicOf(action: string): string | null {
  return TOPIC_OF[action] ?? null;
}

/**
 * The clerk's fast path: the lines its word rules read for certain. A bare yes or no (to a question that can take
 * one), "I don't know", a plain question or complaint with no answer in it. Anything else is for the model.
 */
export function understandByRules(action: string, question: string | null, words: string): Understanding | null {
  const line = words.trim();
  if (!line) return null;
  const kind = classifyCallerWords(line);
  const yesNo = readYesNo(line);
  const short = line.split(/\s+/).length <= 4;
  if ((yesNo === 'yes' || yesNo === 'no') && short && !line.includes('?') && question && yesNoQuestion(question)) return { answer: yesNo, also: 'none', by: 'rules' };
  if ((saysDoesNotKnow(line) || saysUnsure(line)) && short && !line.includes('?')) return { answer: 'dont_know', also: 'none', by: 'rules' };
  if (action === 'ASK_SERVICE_TYPE' && saysSomethingElse(line)) return { answer: 'option', option: 'something else', also: 'none', by: 'rules' };
  if (action === 'ASK_SERVICE_TYPE' && short && serviceNamed(line) && kind === 'detail') return { answer: 'option', option: serviceNamed(line)!, also: 'none', by: 'rules' };
  return null;
}

const HELPING_VERB = /^(?:(?:so|and|okay|ok|alright|right|got it|sorry|now|then|great|thanks)[,.]?\s+)*(?:is|are|was|were|do|does|did|can|could|will|would|should|shall|have|has|had|may|might)\b/i;

/**
 * A question a yes or a no answers: a part of it opens with a helping verb ("Is it...", "Sorry, Michael— is this the
 * best number...?", "What's the make and model, do you know?"), or it says back what was heard to be checked
 * ("Sorry, where was that—173rd Street?", "Sorry, what was your name, Taylor?").
 */
export function yesNoQuestion(question: string): boolean {
  const q = question.trim();
  const parts = q
    .split(/\s*(?:[—–]|\s-\s|,|…|\.\.\.)\s*/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.some((part) => HELPING_VERB.test(part))) return true;
  return parts.length > 1 && /\b(?:was|is) (?:that|it)\b|\bwhat was your\b/i.test(q);
}

/**
 * The model's understanding, settled with the clerk's word rules where they are certain (the scoreboard, 4 December
 * 2026: the word classes were right on what else the caller did 94% of the time, the model 87%):
 *  - what else the caller did: a question, a complaint, small talk, by the words' class when it is one of those; none
 *    for a backchannel, half a line or a request for time; for a detail with no question mark, never a question; the
 *    model's otherwise.
 *  - a yes or a no to a question no yes answers ("Yeah, how are you?" to "How can I help?") is no answer, and a choice
 *    from a question that offered none is the detail asked for.
 */
export function settleUnderstanding(understood: Understanding, question: string | null, words: string): Understanding {
  const kind = classifyCallerWords(words);
  let also = understood.also;
  if (kind === 'question' || kind === 'line_check') also = 'question';
  else if (kind === 'complaint') also = 'complaint';
  else if (kind === 'small_talk') also = 'small_talk';
  else if (kind === 'backchannel' || kind === 'unfinished' || kind === 'asking_for_time') also = 'none';
  else if (kind === 'detail' && also === 'question' && !words.includes('?')) also = 'none';
  // A word or a noise on its own ("Ah", "Evening", "I mean") is no question, complaint or chat.
  else if (kind === 'unknown' && words.trim().split(/\s+/).length <= 2) also = 'none';
  const offersChoice = question ? /\bor\b/i.test(question) : false;
  let answer = understood.answer;
  // A yes or a no to a question no yes answers ("Yeah, how are you?" to "How can I help?") is no answer.
  if ((answer === 'yes' || answer === 'no') && question !== null && !yesNoQuestion(question) && !offersChoice) answer = 'none';
  // A question back with no yes or no in its words is no yes ("What did I just say?" to "Do you need a tow, or something
  // else?" was read as a yes, and a tow saved: scoreboard, 4 December 2026).
  if ((answer === 'yes' || answer === 'no') && (kind === 'question' || kind === 'line_check') && readYesNo(words) === null) answer = 'none';
  // A choice from a question that offered none ("It's not moving." to "What's going on with the car?") is the detail asked for.
  if (answer === 'option' && question !== null && !offersChoice) answer = 'detail';
  const { option, ...rest } = understood;
  return { ...rest, answer, also, ...(answer === 'option' && option ? { option } : {}) };
}

/** Open questions for a detail, which a short line answers whatever its tone. */
const DETAIL_ASKS = /^ASK_(?:CUSTOMER_NAME|LOCATION|LOCATION_DETAIL|VEHICLE|VEHICLE_DETAIL|VEHICLE_YEAR)$/;
/** First words of a line that does ask something back. */
const ASKING_START = /^(?:what|what's|who|who's|where|where's|when|why|how|how's|which|is|isn't|are|aren't|was|were|do|does|did|don't|can|could|will|would|should|have|has|you|so|and|really|huh|sorry|pardon|excuse|hello|hi|right|okay|ok|eh|me|mine)\b/i;

/**
 * The line's question mark is only how it was said: a short answer to an open question for a detail, ending in "?"
 * with no question in its words ("Michael?" to "And who am I speaking with?", rehearsal m2: sent to the reply model as
 * a question, which said "Yes, this is Michael."). Read as the statement it is.
 */
export function intonationOnly(action: string | null | undefined, words: string): boolean {
  const line = words.trim();
  if (!action || !DETAIL_ASKS.test(action) || !/\?\s*$/.test(line)) return false;
  if ((line.match(/\?/g) ?? []).length > 1) return false;
  const bare = line.replace(/[?.!,]+/g, ' ').trim();
  const count = bare.split(/\s+/).length;
  return count >= 1 && count <= 4 && !ASKING_START.test(bare) && !/\byou\b/i.test(bare);
}

/**
 * The line answered nothing: it only asked something back or complained. The question put again after
 * it is not one more ask (rehearsal p, 4 December 2026: two complaints used up the location's asks). Read by the
 * understanding when there is one, else by the words' class with no yes or no in them.
 */
export function talkedOfSomethingElse(understood: Understanding | undefined, words: string | undefined): boolean {
  if (!words?.trim()) return false;
  // Small talk is not one of them: a caller who only chats is asked twice and the call moves on (item 2, 4 December).
  if (understood) return understood.answer === 'none' && (understood.also === 'question' || understood.also === 'complaint');
  const kind = classifyCallerWords(words);
  return (kind === 'question' || kind === 'complaint' || kind === 'line_check') && readYesNo(words) === null;
}

/** What the reply means for the plan: the slots it fills, a yes or no to the number, or one of the clerk's own moves. */
export type Meaning =
  | { kind: 'save'; slots: Record<string, unknown>; callerIdConfirmed?: boolean; keys: string[] }
  | { kind: 'number'; confirmed: boolean }
  | { kind: 'read_back'; confirmed: boolean }
  | { kind: 'something_else' }
  | { kind: 'dont_know' }
  | { kind: 'no_more' };

/** Words of an option that say the vehicle cannot move: "dead", "stuck where it is", "won't start". */
const CANNOT_MOVE = /\b(?:dead|stuck|won'?t|can'?t|cannot|not|no|tow(?:ed)?|broken|undrivable)\b/i;

/**
 * What a yes, a no or an option means as the answer to the question asked; null when the answer is the detail itself
 * (saved by the read in the caller's words) or nothing.
 */
export function meaningOf(action: string, question: string | null, understood: Understanding, words?: string): Meaning | null {
  const { answer } = understood;
  if (answer === 'dont_know') return { kind: 'dont_know' };
  if (action === 'ASK_SERVICE_TYPE') {
    // The help the caller names in their own words is what they chose, whatever the choice was read as ("It's a flat
    // tire" to "Do you need a tow, or something else?" was read as "a tow": scoreboard, 4 December 2026).
    const theirs = words ? serviceNamed(words) : null;
    if ((answer === 'option' || answer === 'yes') && theirs) return { kind: 'save', slots: { serviceType: theirs }, keys: ['serviceType'] };
    if (answer === 'option') {
      const chosen = understood.option ?? '';
      if (saysSomethingElse(chosen)) return { kind: 'something_else' };
      const named = serviceNamed(chosen);
      return named ? { kind: 'save', slots: { serviceType: named }, keys: ['serviceType'] } : null;
    }
    // "Is it a tow you need, or something else?": a yes is the help the question names first; a no is something else.
    const offered = question ? serviceNamed(question.split(/,?\s+or\b/i)[0] ?? '') : null;
    if (answer === 'yes' && offered) return { kind: 'save', slots: { serviceType: offered }, keys: ['serviceType'] };
    if (answer === 'no' && question && /\bsomething else\b/i.test(question)) return { kind: 'something_else' };
    return null;
  }
  if (action === 'CONFIRM_CALLBACK_NUMBER' && (answer === 'yes' || answer === 'no')) return { kind: 'number', confirmed: answer === 'yes' };
  if (action === 'AWAIT_CONFIRMATION' && (answer === 'yes' || answer === 'no')) return { kind: 'read_back', confirmed: answer === 'yes' };
  if (action === 'ASK_VEHICLE_MOVABLE') {
    if (answer === 'yes' || answer === 'no') {
      // "Does it still start and drive, or is it dead?": a yes is to the first part, that it drives.
      return { kind: 'save', slots: { vehicleMovable: answer === 'yes' }, keys: ['vehicleMovable'] };
    }
    if (answer === 'option' && understood.option) return { kind: 'save', slots: { vehicleMovable: !CANNOT_MOVE.test(understood.option) }, keys: ['vehicleMovable'] };
    return null;
  }
  if (action === 'ASK_LOCATION_DETAIL' && answer === 'no') return { kind: 'no_more' };
  return null;
}

/** The help a service option names, as saved; for tests and the scoreboard. */
export const TOW = SERVICE_LABEL.tow;
