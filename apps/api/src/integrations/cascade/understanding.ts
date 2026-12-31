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
import { asksToHearAgain, classifyCallerWords, readYesNo, saysDoesNotKnow, saysUnsure } from '../realtime/caller-words';
import { saysSomethingElse, serviceNamed } from './service-words';
import type { ToolSpec } from './text-model';

/** What a reply does to the question asked. */
export type AnswerKind = 'yes' | 'no' | 'option' | 'detail' | 'dont_know' | 'none';
/** What else the caller did in the same line. */
export type AlsoKind = 'question' | 'complaint' | 'small_talk' | 'none';
/** What the line did, as the understanding request names it: `also`, and the kinds `verdict.ts` tells apart. */
export type DidKind = AlsoKind | 'greeting' | 'line_check' | 'correction';

/**
 * The caller has lost the thread of the questions, as the request reads it, whatever words they say it in (real call
 * 3008c30e, 17 December 2026: "You said vehicle make and model, something like that, didn't you?", "Do you remember
 * that?" were on no list of phrases, and each was met with a new question).
 */
export type ThreadKind = 'lost' | 'question' | 'earlier' | 'denied';
/** The question they mean, by what it was about. */
export const MEANT_QUESTIONS = ['service', 'location', 'vehicle', 'year', 'condition', 'movable', 'name', 'callback_number'] as const;
export type MeantQuestion = (typeof MEANT_QUESTIONS)[number];

export interface Understanding {
  answer: AnswerKind;
  /** They have lost the thread of the questions, and how. */
  thread?: ThreadKind;
  /** With `thread`: the question they mean. */
  meant?: MeantQuestion;
  /** The option chosen, in the question's words ("a tow", "dead"), when `answer` is `option`. */
  option?: string;
  also: AlsoKind;
  /** What the line did, in the request's own finer kinds (a greeting, a line check, a correction): the turn's verdict is made from it. */
  did?: DidKind;
  /** What a complaint is about, where the request says: being asked the same thing again, or the pace of the call. */
  about?: 'repetition' | 'pace';
  /** How sure the request is of its reading, 0 to 1. */
  confidence?: number;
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
        enum: ['question', 'complaint', 'greeting', 'line_check', 'correction', 'small_talk', 'none'],
        description:
          'Besides any answer, what the line does. question: they asked something. complaint: about the call, the wait, being asked, not being listened to. greeting: "Hi", "Hello", "How is it going?". line_check: only with words about hearing or the line ("Can you hear me?", "Are you there?"); a bare "Hello?" is a greeting. correction: they put right something heard or saved wrongly ("No, I said Trevor"). small_talk: any other remark. none: nothing besides the answer. A statement is not a question because it ends with a question mark.',
      },
      about: { type: 'string', enum: ['repetition', 'pace', 'other'], description: 'With also "complaint": repetition (asked or told the same thing again), pace (too slow, too fast, the wait), or other.' },
      thread: {
        type: 'string',
        enum: ['none', 'lost', 'question', 'earlier', 'denied'],
        description:
          'Whether they have lost the thread of OUR questions. none: they have not (any plain answer, any question about the service or the price). lost: they did not follow, hear or understand what was said or asked. question: they ask, remind us or argue about a question we asked, in any words. earlier: they want the question before the one last named. denied: they say they never said something we saved.',
      },
      meant: { type: 'string', enum: [...MEANT_QUESTIONS], description: 'With thread not none: which question they mean. vehicle is the make and model. Leave it out when they name none and it is the last one.' },
      confidence: { type: 'number', description: 'How sure you are of this reading, from 0 to 1.' },
    },
    required: ['answer', 'also', 'thread'],
  },
};

const ANSWERS: readonly AnswerKind[] = ['yes', 'no', 'option', 'detail', 'dont_know', 'none'];
const DID: readonly DidKind[] = ['question', 'complaint', 'greeting', 'line_check', 'correction', 'small_talk', 'none'];
/** `also` as the clerk's older readers know it: a greeting is small talk, a line check a question, a correction an answer and nothing else. */
const ALSO_OF: Readonly<Record<DidKind, AlsoKind>> = { question: 'question', complaint: 'complaint', small_talk: 'small_talk', none: 'none', greeting: 'small_talk', line_check: 'question', correction: 'none' };

/** The tool call's arguments as an understanding; null for arguments that do not parse or are not ours. */
export function parseUnderstanding(args: string): Understanding | null {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(args) as Record<string, unknown>;
  } catch {
    return null;
  }
  const answer = ANSWERS.find((one) => one === raw.answer);
  const did = DID.find((one) => one === raw.also) ?? 'none';
  const also = ALSO_OF[did];
  if (!answer) return null;
  const thread = (['lost', 'question', 'earlier', 'denied'] as const).find((one) => one === raw.thread);
  const meant = thread ? MEANT_QUESTIONS.find((one) => one === raw.meant) : undefined;
  const option = typeof raw.option === 'string' && raw.option.trim() ? raw.option.trim() : undefined;
  const about = raw.about === 'repetition' || raw.about === 'pace' ? raw.about : undefined;
  const confidence = typeof raw.confidence === 'number' && raw.confidence >= 0 && raw.confidence <= 1 ? raw.confidence : undefined;
  return {
    answer,
    also,
    by: 'model',
    ...(thread ? { thread } : {}),
    ...(meant ? { meant } : {}),
    ...(answer === 'option' && option ? { option } : {}),
    ...(did !== also ? { did } : {}),
    ...(did === 'complaint' && about ? { about } : {}),
    ...(confidence !== undefined ? { confidence } : {}),
  };
}

/** A part of a line that can ask something, with or without the transcriber's question mark. */
const CAN_ASK =
  /\?|(?:^|[.!,;]\s*|\b(?:and|but|so|okay|well|yeah|yes|no|sorry|wait|like)\s+)(?:what|who|whose|where|when|why|how|which|is|isn't|are|aren't|was|were|do|don't|does|doesn't|did|didn't|can|can't|could|will|won't|would|should|have you|has|huh|pardon)\b|\b(?:wondering|want(?:ed)? to know|tell me|question|asking|ask you|curious|any idea)\b|\b(?:right|huh|eh)[.\s]*$/i;

/**
 * The line has something in it that could ask. With no question mark and no words that ask, it asks nothing, whatever
 * the request calls it (real call 3008c30e: "It's Michael.", "It's it's a Ford.", "I said it's all good." were each
 * called a question, so each got a slower reply from the model and the clerk's line after it: told twice).
 */
export function couldAsk(words: string): boolean {
  return CAN_ASK.test(words.replace(/[‘’]/g, "'"));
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
  ASK_VEHICLE_DETAIL: 'the make and model',
  ASK_SPARE: 'whether they have a good spare tire',
  ASK_FUEL: 'which fuel it takes',
  ASK_DESTINATION: 'where the vehicle is to be towed to (the destination, not where it is now)',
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
/** "Um, hi, so" before the question itself. */
const LEADS_IN = /^(?:(?:um+|uh+|hi|hello|hey|yeah|yes|okay|ok|so|well|and|but|oh|wait|sorry|actually)[\s,.!]+)+/i;
/** Asks, whatever the transcriber ended it with. */
const ASKS_COMPANY = /^(?:do you (?:guys )?(?!have my|know my|remember)|are you (?:guys )?(?!there|listening)|how much\b|what are your\b|what do you (?:guys )?(?:charge|cover|take)\b)/i;
/** Asks, when it ends in a question mark. */
const ASKS_WITH_MARK = /^(?:what(?:'s| is| areas| time| kind)?\b|where (?:are|is|do|would|will)\b|when (?:do|are|is|will|can)\b|how (?:long|soon|far|do|can)\b|will\b|is (?:there|it free|this)\b|can i\b|do i\b|who\b)/i;

/**
 * A question to the company, and nothing else: "How much is a tow?", "Do you tow motorcycles?". The word lists saw "tow"
 * or "gas" in it and read it as the answer to "How can I help?", so the caller was asked where they were in place of
 * being answered (common-questions test, 17 December 2026). "Can you give me a tow?" is a request, and is left to them.
 */
export function asksTheCompany(said: string): boolean {
  const words = said.trim().replace(/[‘’]/g, "'").replace(LEADS_IN, '');
  return ASKS_COMPANY.test(words) || (/\?\s*$/.test(words) && ASKS_WITH_MARK.test(words));
}

/**
 * "No, that's it.", "Nope, that's all I have.", "That's all.": nothing to add to what they gave. "Now that's it." is the
 * first as the transcriber wrote it (real call 18120637). Haiku 5.5 read "No, that's it." to "Where on West Avenue 29th
 * Street, a house number or a cross street?" as no answer on two runs of the 324 lines (17 and 30 December 2026), and
 * examples in its instructions fixed as many lines as they broke: the words are read here, the same every time.
 */
const NOTHING_MORE = /^(?:(?:no|nope|nah|now)[,.!\s]+)?that(?:'s| is) (?:it|all)(?: i (?:have|got|know|can see))?[.!\s]*$/i;

export function saysNothingMore(words: string): boolean {
  return NOTHING_MORE.test(words.trim().replace(/[‘’]/g, "'"));
}

/** "I don't have that.", "Yeah. I don't have any of that.": asked for a sign, a number or a landmark, they have none to give. */
const HAS_NONE = /^(?:(?:yeah|yes|yep|no|nope|nah|sorry)[,.!\s]+)?i (?:don't|do not) have (?:that|any(?: of that)?|one|anything)[.!\s]*$/i;

/**
 * "It's Trevor.", "My name is Ali.", "Yeah. It's Michael.": a word or two given as the name, and nothing else. Odd ones
 * too ("It's travel." is Trevor as the transcriber wrote it, real call 579edadd): Haiku 5.5 called that no answer on
 * both runs of 30 December 2026, so the name was asked for again as if they had not answered. Read here as the detail
 * asked for, the save takes it or the clerk says it back to be checked (`oddLine`). Not a remark in the same shape
 * ("It's fine.", "It's ridiculous."), which is left to the model.
 */
const GIVES_NAME = /^(?:(?:yeah|yes|yep|um+|uh+|oh|so|well|okay|ok|sure|hi|hello|hey)[,.!]*\s+)*(?:it's|it is|this is|my name is|my name's|the name is|the name's|name's|call me)\s+([\p{L}'-]+)(?:\s+([\p{L}'-]+))?[.!]*$/iu;
const NOT_A_NAME =
  /^(?:a|an|the|my|your|me|him|her|it|that|this|not|no|none|nothing|something|anything|everything|just|so|very|really|too|still|all|fine|good|okay|ok|alright|great|bad|terrible|awful|ridiculous|annoying|stupid|crazy|weird|funny|urgent|important|private|personal|irrelevant|unnecessary|complicated|simple|obvious|late|cold|hot|dark|broken|dead|flat|empty|true|right|wrong|correct|over|enough|mine|yours|time|work|home|now|here|there|going|calling|driving|stuck|lost|done|ready|sure|in|on|at|with|from|for|about|because|like|what|who|why|how|where|when|under|is|are|was)$/i;

export function givesName(words: string): boolean {
  const line = words.trim().replace(/[‘’]/g, "'");
  const found = GIVES_NAME.exec(line);
  if (!found || [found[1], found[2]].some((word) => word !== undefined && NOT_A_NAME.test(word))) return false;
  // Two words are a name only when both are written as names ("Sarah Jones"; not "taking forever", "pretty bad"); one
  // word in small letters may be a name misheard ("travel"), but not a word in -ing ("It's raining.").
  if (found[2] !== undefined ? !/^\p{Lu}/u.test(found[1]!) || !/^\p{Lu}/u.test(found[2]) : /^\p{Ll}.*ing$/u.test(found[1]!)) return false;
  const kind = classifyCallerWords(line);
  return kind !== 'complaint' && kind !== 'small_talk' && kind !== 'question' && kind !== 'line_check';
}

export function understandByRules(action: string, question: string | null, words: string): Understanding | null {
  if (asksTheCompany(words)) return null;
  const line = words.trim();
  if (!line) return null;
  // Asked for more of the place, they have no more: a no, which closes the question (`meaningOf`: no_more).
  if (action === 'ASK_LOCATION_DETAIL' && (saysNothingMore(line) || HAS_NONE.test(line.replace(/[‘’]/g, "'")))) return { answer: 'no', also: 'none', by: 'rules' };
  const kind = classifyCallerWords(line);
  const yesNo = readYesNo(line);
  const short = line.split(/\s+/).length <= 4;
  if ((yesNo === 'yes' || yesNo === 'no') && short && !line.includes('?') && question && yesNoQuestion(question)) return { answer: yesNo, also: 'none', by: 'rules' };
  if ((saysDoesNotKnow(line) || saysUnsure(line)) && short && !line.includes('?')) return { answer: 'dont_know', also: 'none', by: 'rules' };
  if (action === 'ASK_SERVICE_TYPE' && saysSomethingElse(line)) return { answer: 'option', option: 'something else', also: 'none', by: 'rules' };
  if (action === 'ASK_SERVICE_TYPE' && short && serviceNamed(line) && kind === 'detail') return { answer: 'option', option: serviceNamed(line)!, also: 'none', by: 'rules' };
  // The name, given as one ("It's travel."), however odd the word.
  if (action === 'ASK_CUSTOMER_NAME' && givesName(line)) return { answer: 'detail', also: 'none', by: 'rules' };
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
 * The model's understanding, with the guard rails its saves are held to. What else the caller did (`also`) is the
 * model's to say (Part 2, 9 December 2026: the understanding decides, and the word rules are only a first guess it
 * overrules; before, the words' class replaced the model's reading here, and a statement the transcriber ended with a
 * question mark was a question). What stays with the words is plain fact about them:
 *  - a word or two with no question mark ("Ah", "Evening", "Trevor") is no question, complaint or chat;
 *  - a yes or a no to a question no yes answers ("Yeah, how are you?" to "How can I help?") is no answer, and a choice
 *    from a question that offered none is the detail asked for.
 */
export function settleUnderstanding(understood: Understanding, question: string | null, words: string): Understanding {
  const kind = classifyCallerWords(words);
  let also = understood.also;
  const did = understood.did;
  const few = words.trim().split(/\s+/).length <= 2 && !words.includes('?');
  if (also !== 'none' && few && did === undefined && (kind === 'unknown' || kind === 'detail' || kind === 'backchannel')) also = 'none';
  const named = did ?? understood.also;
  if (also === 'question' && named === 'question' && !couldAsk(words)) also = 'none';
  const offersChoice = question ? /\bor\b/i.test(question) : false;
  let answer = understood.answer;
  // A yes or a no to a question no yes answers ("Yeah, how are you?" to "How can I help?") is no answer.
  if ((answer === 'yes' || answer === 'no') && question !== null && !yesNoQuestion(question) && !offersChoice) answer = 'none';
  // A question back with no yes or no in its words is no yes ("What did I just say?" to "Do you need a tow, or something
  // else?" was read as a yes, and a tow saved: scoreboard, 4 December 2026).
  if ((answer === 'yes' || answer === 'no') && (kind === 'question' || kind === 'line_check') && readYesNo(words) === null) answer = 'none';
  // A choice from a question that offered none ("It's not moving." to "What's going on with the car?") is the detail asked for.
  if (answer === 'option' && question !== null && !offersChoice) answer = 'detail';
  // A yes, then a question or a complaint of their own, is still a yes ("Yeah. So what's what's the holdup?" to "Is it
  // a tow you need, or something else?" was read as a complaint and no answer, and no tow saved: 324 lines, 30 December 2026).
  if (answer === 'none' && understood.thread === undefined && (also === 'question' || also === 'complaint') && question !== null && yesNoQuestion(question) && yesThenMore(words)) answer = 'yes';
  // A complaint that ends on its own yes ("Are you dumb or what? Obviously." to "Should we call you back on this number?"
  // was a yes on one run of the 324 lines and no answer on the next, 30 December 2026): the yes stands.
  if (answer === 'none' && understood.thread === undefined && also === 'complaint' && question !== null && yesNoQuestion(question) && ENDS_ON_YES.test(words.trim())) answer = 'yes';
  const { option, thread, meant, ...rest } = understood;
  // A plain answer has lost nothing, whatever the request says: only a line that asks, objects or talks of the talk.
  const astray = thread !== undefined && (couldAsk(words) || TALKS_OF_THE_TALK.test(words.replace(/[‘’]/g, "'")));
  // A yes or a no from a line that has lost the thread of the questions answers nothing ("No. I asked you how I can help
  // you..." to "Is it a tow you need, or something else?" was a no, and "something else" saved: fresh lines, 30 December 2026).
  if ((answer === 'yes' || answer === 'no') && astray) answer = 'none';
  return { ...rest, answer, also, ...(astray ? { thread, ...(meant ? { meant } : {}) } : {}), ...(answer === 'option' && option ? { option } : {}) };
}

/** A sentence of its own that says yes, last in the line: "... or what? Obviously.", "Why do you keep asking? Yes." */
const ENDS_ON_YES = /[.?!]\s+(?:obviously|of course|yes|yeah|yep|yup)[.!]*$/i;

/** A yes that ends its sentence, before more: "Yeah. So", "Yes! Why". Not "Yeah, but", where the rest takes the yes back. */
const YES_SENTENCE = /^(?:(?:um+|uh+|oh|well|okay|ok)[,.!]*\s+)*(?:yes|yeah|yep|yup|yea|ya|yah|sure)[.!]+\s+(\S.*)$/i;

/**
 * The line opens with a yes of its own sentence and goes on to something else: "Yeah. So what's the holdup?". Not when
 * what follows takes the yes back or turns it ("but", "not", "no"), nor when it only asks to hear the question again
 * ("Yeah. What?") or talks of what was asked ("Yeah. What did you just ask me?"): then the yes is not to the question.
 */
export function yesThenMore(words: string): boolean {
  const rest = YES_SENTENCE.exec(words.trim().replace(/[‘’]/g, "'"))?.[1];
  if (!rest || readYesNo(words) !== 'yes_but') return false;
  return !/\b(?:but|not|no|nope|never|neither)\b|n't\b/i.test(rest) && !asksToHearAgain(rest) && !TALKS_OF_THE_TALK.test(rest);
}

/** Words about what was said, asked or understood. */
export const TALKS_OF_THE_TALK = /\b(?:you|your)\b.*\b(?:sa(?:y|id|ying)|ask\w*|question\w*|mean\w*|remember\w*|told)\b|\b(?:question|before that|confus\w*|lost|understand|follow|catch|(?:didn't|never|haven't) (?:say|said|tell|told))\b/i;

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
  | { kind: 'spare'; has: boolean }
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
  if (action === 'ASK_SPARE' && (answer === 'yes' || answer === 'no')) return { kind: 'spare', has: answer === 'yes' };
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
