/**
 * One verdict per caller turn (cascade path): what kind of turn it was, what it answered if anything, and how sure
 * the reading is.
 *
 * Real call 6ab9104e (9 December 2026): the filler picker read the turn by its question mark ("Good question." to a
 * statement the transcriber ended with "?"), the reply shape by the words' class, the ask counting by a third reading,
 * and the three disagreed. "Hi." was taken for a line check.
 *
 * The understanding request decides (`fromUnderstanding`). The word rules give only a fast first guess
 * (`firstGuess`), which the filler, the acknowledgement and a reply begun early may act on when it is sure of itself,
 * and which the understanding overrules when it comes. The filler picker, the clerk's count of asks and the shape of
 * the reply read `Turn.verdict` and nothing else.
 */

import { confusion, detailBeside } from './slow-down';
import { asksToHearAgain, classifyCallerWords, isBackchannel, readYesNo } from '../realtime/caller-words';
import { asksTheCompany, understandByRules, type AnswerKind, type Understanding } from './understanding';

/** `other`: a remark that is none of the rest ("Okay.", small talk, a request for a moment, half a line). */
export type TurnKind = 'answer' | 'question' | 'complaint' | 'greeting' | 'line_check' | 'correction' | 'no_words' | 'other';

/** What a complaint is about, where it changes what is said next. */
export type ComplaintAbout = 'repetition' | 'pace';

export interface Verdict {
  kind: TurnKind;
  /** What it did to the question asked; null when it answered nothing. */
  answered: Exclude<AnswerKind, 'none'> | null;
  about?: ComplaintAbout;
  /** 0 to 1. */
  confidence: number;
  by: 'rules' | 'model';
  /** A greeting and nothing else ("Hi.", "Hello there."): answered with a fixed line. */
  bare?: boolean;
  /** They have lost the thread of the questions, by the understanding. */
  thread?: Understanding['thread'];
  /** An `other` that is a remark to be met in a sentence (small talk), not an acknowledgement or half a line. */
  remark?: boolean;
}

/** A first guess at least this sure is acted on before the understanding is back. */
export const SURE = 0.8;

const GREETING_WORDS = /^(?:(?:hi|hello|hey|hiya|howdy|yo|good (?:morning|afternoon|evening|day))(?:\s+there)?[\s,.!?]*)+$/i;
const OPENS_WITH_GREETING = /^(?:hi|hello|hey|hiya|howdy|good (?:morning|afternoon|evening|day))\b/i;
const HOW_ARE_YOU = /\bhow(?:'s| is| are| you)\b.*\b(?:going|doing|you|things|it)\b|\bwhat'?s up\b/i;
/** Words about hearing, or about the line: without them nothing is a line check (item 7). */
const ABOUT_HEARING = /\b(?:hear(?:ing)?|heard|listening|audible|you (?:still )?there|anyone there|anybody there|still on(?: the line)?|is this (?:thing )?(?:on|working)|line (?:dead|cut|dropped))\b/i;
const REPETITION = /\b(?:repeat(?:ed|ing)?|again|already|keep (?:asking|saying)|kept (?:asking|saying)|same (?:question|thing)|just (?:told|said|asked)|how many times|twice|told you|said that)\b/i;
const PACE = /\b(?:slow(?:ly|er)?|fast(?:er)?|hurry|rush(?:ing)?|taking (?:so long|forever|ages)|hold ?up|so long|quick(?:ly|er)?|get on with it|waiting)\b/i;
const CORRECTS = /^(?:no|nope|not)\b.{0,40}\b(?:i said|it'?s|i meant|it is)\b|\bi (?:said|meant)\b|\bnot\b[^.?!]{1,30},? (?:it'?s|but)\b|^(?:actually|sorry,? i meant)\b/i;

/**
 * A question or remark about the call itself, or about the receptionist: what was said, whether they are heard, why
 * something was asked. Real call 2eb47190: "What did I ask you?", "You haven't even asked me what's wrong."
 */
const ABOUT_THE_CALL =
  /\bwhat did (?:i|you) (?:just )?(?:ask|say|tell)\b|\bwhat (?:was|is) (?:my|the) (?:last )?(?:question|message|thing i (?:said|asked))\b|\bwhy (?:did|do|are|would) you (?:ask|say|repeat|ignor|need to ask)|\bdid you (?:even )?(?:hear|get|understand) (?:me|that|what)\b|\bare you (?:even )?listening\b|\byou (?:didn'?t|haven'?t|did not|have not|never) (?:even )?(?:ask(?:ed)?|answer(?:ed)?|respond(?:ed)?|listen(?:ed)?|acknowledge(?:d)?)\b|\bwhat (?:the \w+ )?do you mean\b|\bis my voice\b/i;
/** Words of anger at the receptionist: with words about the call, a complaint the rules are sure of. */
const ANGRY = /\b(?:fuck\w*|shit\w*|damn\w*|goddamn|bullshit|what the hell|stupid|idiot|useless|ridiculous)\b/i;

export function aboutTheCall(words: string): boolean {
  return ABOUT_THE_CALL.test(words.replace(/[‘’]/g, "'")) || asksWhatTheySaid(words);
}

/** They ask for something they said themselves: "What was my name?", "What have I told you so far?" (real call e29a3bb9). */
const WHAT_THEY_SAID =
  /\bwhat(?:'s| is| was) my (?:own )?(?:name|number|address|location)\b|\bwhat (?:did|have) i (?:just |already )?(?:say|said|tell|told|give|given)\b|\b(?:do you|did you|can you) (?:still |even )?(?:have|remember|know|catch|get) my (?:name|number|address|location)\b/i;

export function asksWhatTheySaid(words: string): boolean {
  return WHAT_THEY_SAID.test(words.replace(/[‘’]/g, "'"));
}

/**
 * Nothing is saved from this turn (10 December 2026): a complaint, a check of the line, or a question about the call
 * itself, that answers nothing asked. Real call 2eb47190: "You haven't even asked me what's wrong... Crash or a tow or
 * something." saved a tow, a vehicle that cannot move and a problem, and raised the safety line.
 */
export function notForSaving(verdict: Verdict | undefined, words: string): boolean {
  // "No. What do you mean?" answers nothing, whatever it begins with (real call ef773841: saved as "can't move").
  if (confusion(words)) return true;
  // Nor does one the understanding says has lost the thread (real call 3008c30e: "No. You said vehicle make and model...").
  if (verdict?.thread && verdict.answered !== 'detail' && verdict.answered !== 'option' && !detailBeside(words)) return true;
  if (!verdict || verdict.answered !== null) return false;
  if (verdict.kind === 'complaint' || verdict.kind === 'line_check') return true;
  // "It's a Ford. No. No. What did you ask me?": the Ford is theirs all the same (real call 3008c30e: lost).
  return verdict.kind === 'question' && aboutTheCall(words) && !detailBeside(words);
}

/** A question whether they can be heard, in any line: "Can you hear me?", "Is my voice okay? Can you hear me properly?" */
export function asksIfHeard(words: string): boolean {
  return aboutHearing(words) && words.includes('?') && /\b(?:can|do|did|are|could) you\b|\bis my voice\b/i.test(words);
}

/** A greeting and nothing else. */
export function bareGreeting(words: string): boolean {
  return GREETING_WORDS.test(words.trim());
}

/** The line has words about hearing or the line itself. */
export function aboutHearing(words: string): boolean {
  return ABOUT_HEARING.test(words);
}

/** What a complaint is about, by its words; undefined when neither. */
export function complaintAbout(words: string): ComplaintAbout | undefined {
  if (REPETITION.test(words)) return 'repetition';
  if (PACE.test(words)) return 'pace';
  return undefined;
}

function answeredOf(answer: AnswerKind | undefined): Verdict['answered'] {
  return answer && answer !== 'none' ? answer : null;
}

/**
 * The fast first guess, by the word rules. Sure of itself (`SURE`) only for what the rules read for certain: no words,
 * a bare greeting, a bare yes or no to a yes-or-no question, a plain line check, "What?".
 */
export function firstGuess(action: string | null | undefined, question: string | null, said: string): Verdict {
  const words = said.trim();
  if (!words) return { kind: 'no_words', answered: null, confidence: 1, by: 'rules' };
  if (bareGreeting(words)) return { kind: 'greeting', answered: null, confidence: 0.95, by: 'rules', bare: true };
  if (asksToHearAgain(words)) return { kind: 'question', answered: null, confidence: 0.95, by: 'rules' };
  // A check of the line in a longer line ("No. Is my voice proper? Like, can you properly hear me?").
  if (asksIfHeard(words)) return { kind: 'line_check', answered: null, confidence: 0.9, by: 'rules' };
  // Words about the call itself ("What did I ask you?", "You haven't even asked me what's wrong."): a question, or with
  // anger or no question in it a complaint, whatever job words are in it.
  if (aboutTheCall(words)) {
    const about = complaintAbout(words);
    // "Why did you repeat that?" asks nothing: probably a complaint, which the understanding must confirm.
    if (about && words.includes('?') && !ANGRY.test(words)) return { kind: 'complaint', answered: null, confidence: 0.6, by: 'rules', about };
    if (ANGRY.test(words) || !words.includes('?')) return { kind: 'complaint', answered: null, confidence: 0.85, by: 'rules', ...(about ? { about } : {}) };
    return { kind: 'question', answered: null, confidence: 0.85, by: 'rules' };
  }
  // A question to the company is one, whatever job words are in it. A complaint in a question's words is left as it was.
  if (asksTheCompany(words) && !complaintAbout(words) && classifyCallerWords(words) !== 'small_talk' && !HOW_ARE_YOU.test(words) && !ANGRY.test(words)) return { kind: 'question', answered: null, confidence: 0.85, by: 'rules' };
  const rules = action ? understandByRules(action, question, words) : null;
  if (rules) return { kind: 'answer', answered: answeredOf(rules.answer), confidence: 0.95, by: 'rules' };
  const kind = classifyCallerWords(words);
  const asks = words.includes('?');
  switch (kind) {
    case 'line_check':
      // "Hello?" is a greeting; a line check has words about hearing.
      if (aboutHearing(words)) return { kind: 'line_check', answered: null, confidence: 0.9, by: 'rules' };
      return { kind: 'greeting', answered: null, confidence: 0.7, by: 'rules', bare: OPENS_WITH_GREETING.test(words) && words.split(/\s+/).length <= 2 };
    case 'complaint': {
      const about = complaintAbout(words);
      return { kind: 'complaint', answered: null, confidence: 0.8, by: 'rules', ...(about ? { about } : {}) };
    }
    case 'question': {
      // "Why did you repeat that?" asks nothing: probably a complaint, which the understanding must confirm.
      const about = complaintAbout(words);
      if (about) return { kind: 'complaint', answered: null, confidence: 0.6, by: 'rules', about };
      return { kind: 'question', answered: null, confidence: asks ? 0.85 : 0.7, by: 'rules' };
    }
    case 'small_talk':
      if (OPENS_WITH_GREETING.test(words) || HOW_ARE_YOU.test(words)) return { kind: 'greeting', answered: null, confidence: 0.8, by: 'rules' };
      return { kind: 'other', answered: null, confidence: 0.7, by: 'rules', remark: true };
    case 'detail': {
      const yesNo = readYesNo(words);
      const answered: Verdict['answered'] = yesNo === 'yes' || yesNo === 'no' ? yesNo : 'detail';
      if (CORRECTS.test(words)) return { kind: 'correction', answered: 'detail', confidence: 0.6, by: 'rules' };
      // A detail the transcriber ended with a question mark: probably said with a rising tone, perhaps a question too.
      return { kind: 'answer', answered, confidence: asks ? 0.5 : 0.8, by: 'rules' };
    }
    case 'backchannel':
    case 'asking_for_time':
    case 'unfinished':
      return { kind: 'other', answered: null, confidence: 0.85, by: 'rules' };
    default:
      if (isBackchannel(words)) return { kind: 'other', answered: null, confidence: 0.85, by: 'rules' };
      // A question mark alone decides nothing (real call 6ab9104e): a guess the understanding must settle.
      return { kind: asks ? 'question' : 'other', answered: null, confidence: asks ? 0.5 : 0.4, by: 'rules' };
  }
}

/**
 * The verdict the understanding request gives. Two things are held to the words whatever it says (item 7): a bare
 * greeting is a greeting, and nothing is a line check without words about hearing.
 */
export function fromUnderstanding(understood: Understanding, said: string): Verdict {
  const words = said.trim();
  const answered = answeredOf(understood.answer);
  const confidence = understood.confidence ?? (understood.by === 'rules' ? 0.95 : 0.85);
  const by = understood.by;
  if (bareGreeting(words)) return { kind: 'greeting', answered: null, confidence: 0.95, by: 'rules', bare: true };
  // A question whether they can be heard is a check of the line, whatever else the model calls it (real call 2eb47190:
  // "Hi. Can you hear me?" was called small talk, and the question put again after it counted as heard).
  if (answered === null && asksIfHeard(words)) return { kind: 'line_check', answered: null, confidence: 0.9, by: 'rules' };
  let kind: TurnKind;
  switch (understood.did ?? understood.also) {
    case 'question':
      kind = 'question';
      break;
    case 'complaint':
      kind = 'complaint';
      break;
    case 'greeting':
      kind = 'greeting';
      break;
    case 'line_check':
      kind = aboutHearing(words) ? 'line_check' : OPENS_WITH_GREETING.test(words) ? 'greeting' : 'question';
      break;
    case 'correction':
      kind = 'correction';
      break;
    case 'small_talk':
      kind = OPENS_WITH_GREETING.test(words) || HOW_ARE_YOU.test(words) ? 'greeting' : 'other';
      break;
    default:
      kind = answered ? 'answer' : 'other';
  }
  const about = kind === 'complaint' ? (understood.about ?? complaintAbout(words)) : undefined;
  const remark = kind === 'other' && (understood.did ?? understood.also) === 'small_talk';
  return { kind, answered: kind === 'correction' ? (answered ?? 'detail') : answered, confidence, by, ...(about ? { about } : {}), ...(remark ? { remark } : {}), ...(understood.thread ? { thread: understood.thread } : {}) };
}

/** The turn is answered before anything is asked: a question, a complaint, or a remark that is not an acknowledgement. */
export function wantsAnswer(verdict: Verdict): boolean {
  return verdict.kind === 'question' || verdict.kind === 'complaint' || (verdict.kind === 'greeting' && !verdict.bare) || (verdict.kind === 'other' && verdict.remark === true);
}

/**
 * Not a fair chance to answer the question on the table (item 11): the caller asked, complained, greeted or checked
 * the line instead, and answered nothing. The question put again after it is heard once more, but is not one more try.
 */
export function noFairChance(verdict: Verdict | undefined): boolean {
  if (!verdict || verdict.answered !== null) return false;
  return verdict.kind === 'question' || verdict.kind === 'complaint' || verdict.kind === 'greeting' || verdict.kind === 'line_check' || verdict.kind === 'no_words';
}

/** The sound of listening that fits the turn, by its verdict alone (item 14); null for none. */
export type FillerFor = 'question' | 'turn' | null;
export function fillerFor(verdict: Verdict | undefined): FillerFor {
  if (!verdict) return null;
  if (verdict.kind === 'question') return 'question';
  if (verdict.kind === 'answer' || verdict.kind === 'correction') return 'turn';
  return null;
}

/** A line that opens with an acknowledgement: no filler goes before it. */
export const OPENS_WITH_ACK = /^(?:got it|okay|ok|alright|all right|right|thanks|thank you|great|sure|perfect|understood|mm-hm|uh-huh|yes|yeah|hi|sorry|fair enough|you'?re right|i understand|i hear you)\b/i;

const SENTENCES = /[^.!?]+[.!?]+|[^.!?]+$/g;

/**
 * What is said again of a reply a wordless sound cut (item 9): from the start of the sentence the caller was hearing
 * when it stopped, to the end. Empty when they had heard all of it.
 */
export function restFromCut(text: string, heard: string): string {
  const whole = text.trim();
  const heardLength = heard.trim().length;
  if (heardLength >= whole.length) return '';
  let at = 0;
  for (const sentence of whole.match(SENTENCES) ?? [whole]) {
    const start = whole.indexOf(sentence, at);
    const end = start + sentence.length;
    if (end > heardLength) return whole.slice(start).trim();
    at = end;
  }
  return whole;
}
