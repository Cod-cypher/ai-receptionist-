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

/** A question a yes or a no answers: it opens with a helping verb ("Is it...", "Can you...", "Should I..."). */
export function yesNoQuestion(question: string): boolean {
  return /^(?:(?:so|and|okay|ok|alright|right|got it)[,.]?\s+)?(?:is|are|was|were|do|does|did|can|could|will|would|should|shall|have|has|had|may|might)\b/i.test(question.trim());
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
export function meaningOf(action: string, question: string | null, understood: Understanding): Meaning | null {
  const { answer } = understood;
  if (answer === 'dont_know') return { kind: 'dont_know' };
  if (action === 'ASK_SERVICE_TYPE') {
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
