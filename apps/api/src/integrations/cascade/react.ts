/**
 * React first, then ask (CASCADE_REACT=on; off by default, and off changes nothing).
 *
 * The clerk leads: a caller's detail, story or answer was met with a recorded "Okay." or "Got it." and the clerk's next
 * question, so "I'm stuck on the highway with my kids and the car died" heard "Got it. Where are you right now?". With
 * the setting on, the reply model is asked for a few words that show the caller was heard, said in the
 * acknowledgement's place; the clerk's own question follows it unchanged. The code still decides what is asked, saved,
 * priced and promised: the model words a reaction and nothing else.
 *
 * Pure functions, as `decide-answer.ts`: what is known goes in, a decision comes out. No socket, no timer, no clock.
 * The request, its deadline and what is voiced are the gateway's (`CascadeVoiceGateway.beginReaction`, `reactNow`).
 */

import { wordHazard } from '../../conversation/risk';
import { asksToHearAgain, isBackchannel, isNoise } from '../realtime/caller-words';
import { CONFIRMING, notSafe } from './cascade-constants';
import { addressDigits, phoneAsked, sameWords, yesOrNo } from './cascade-helpers';
import { plainAnswer } from './cascade-prompt';
import { digitCount } from './phone-words';
import { TALKS_OF_THE_TALK } from './understanding';
import { wantsAnswer, type Verdict } from './verdict';

/** How long the clerk's question, ready to be said, waits for a reaction still being written. Past it, the recorded acknowledgement, as before. */
export const REACT_BUDGET_MS = 300;
/**
 * How long a fixed line that answers a feeling (`WordedLine`) waits, once it is due, for the model's wording of it. The
 * request began at the turn's end, so it has had the wait for the words as well. Past it, the fixed line.
 */
export const WORDED_BUDGET_MS = 600;
/**
 * A reaction asked for at the turn's end, on the words so far, is kept when the settled words only add this many
 * words or fewer to them ("…and the car" became "…and the car died."); 0: it is asked for again on any change, as at
 * first. The transcriber's last word or two come about 0.4 s after the turn ends, and the recorded acknowledgement
 * plays 0.7 s after that: asked again, a model whose first sentence takes 0.67 s (Claude Haiku, 1 January 2027) made
 * it about half the time. Kept, it has had about 1.1 s. The gate and every check are run on the settled words.
 */
export const REACT_KEEP_EXTRA_WORDS = 4;
/** A reaction of more words than this is not said: the prompt asks for three to nine. */
export const REACT_MOST_WORDS = 12;
/** A line of at least this many words is worth a request whatever it is about. */
export const REACT_LONG_WORDS = 9;
/** The openings of this many past reactions go in the note, so the next one does not open the same way. */
export const REACT_OPENINGS_KEPT = 3;
/** The most tokens a reaction may run to: a dozen words and no more. */
export const REACT_MAX_TOKENS = 40;
/** The words in the note that mark a request as one for a reaction (the simulator's scripted model reads them). */
export const REACTION_MARK = 'WRITE A REACTION';

/**
 * Words of feeling or circumstance: who is with them, the weather, the hour, being late, how often it has happened,
 * how they feel. A line with one of these is worth a reaction. Where they are and what the vehicle did ("on the
 * highway", "it died") are details the clerk says back itself, and are not here (comparison of 1 January 2027: every
 * model said them back as its reaction).
 */
const MATTERS =
  /\b(?:kids?|child(?:ren)?|baby|toddler|daughter|son|wife|husband|mom|mum|mother|dad|father|grand(?:ma|pa|mother|father)|elderly|pregnant|dog|alone|by myself|on my own|nobody|no one)\b|\b(?:cold|freezing|snow(?:ing)?|rain(?:ing)?|pouring|storm|dark|night|midnight|heat|boiling)\b|\b(?:late|boss|supposed to be|shift|flight|appointment|interview|hospital|funeral|wedding|recital|school|pick(?:ing)? (?:up|them up))\b|\b(?:again|third|fourth|second time|twice|every (?:week|month|time)|this (?:week|month|year)|all (?:day|night|morning)|for (?:an hour|(?:\w+ )?hours|ages))\b|\b(?:stuck|stranded|middle of nowhere)\b|\b(?:scared|afraid|worried|nervous|shak(?:ing|en|y)|anxious|stress(?:ed|ful)?|panick?(?:ing|ed)?|upset|mad|furious|tired|exhausted|sick of|fed up|hate|nightmare|worst|awful|terrible|horrible|rough|ugh|damn|unbelievable|of course|just my luck|catch a break)\b/i;
/** A long line with none of those is worth one only when it is about the job: a vehicle, a place, the day they are having. */
const TOPIC = /\b(?:car|truck|van|suv|vehicle|pickup|bike|motorcycle|trailer|tire|tyre|wheel|engine|battery|brakes?|tow(?:ed|ing)?|road|street|highway|freeway|parking|driveway|garage|home|work|boss|driver|deliver(?:y|ies))\b/i;
/** The questions a plain detail answers: a long answer to one of them is the detail, however many words it took. */
const DETAIL_ASK = /^ASK_(?!SERVICE_TYPE$|VEHICLE_CONDITION$)/;
/** Of the call itself (what was heard, asked or said): the complaint's path answers it, never a reaction. */
const OF_THE_CALL = /\b(?:hear(?:d|ing)? me|ask(?:ed|ing)? you|told you|tell(?:ing)? you|listen(?:ing)?|repeat(?:ing|ed)?)\b/i;

/**
 * Scraps, as a transcriber writes background speech or a line it could not follow ("No. Thank you. But school. But
 * school. Yeah. Okay."): most of its sentences are a word or two.
 */
export function looksGarbled(words: string): boolean {
  const sentences = words.split(/[.?!]+/).map((one) => one.trim()).filter(Boolean);
  const scraps = sentences.filter((one) => one.split(/\s+/).length <= 2).length;
  return sentences.length >= 4 && scraps / sentences.length >= 0.6;
}

/** What the gate knows of a turn. */
export interface ReactGateInput {
  /** The caller's words so far. */
  words: string;
  /** The clerk's next action as the turn began (`state.nextAction`). */
  action: string | undefined;
  /** The question their words answer, when it is not the plan's own (`Turn.plainAsk`). */
  asking?: string | undefined;
  /** The first guess at the turn (`firstGuess`), or its verdict. */
  verdict: Verdict;
  /** Digits of a callback number that is not whole yet (`CascadeCall.phonePart`), or a number put to them to check. */
  numberOpen: boolean;
  /** A name or an odd answer has been put to them to check (`CascadeCall.nameCheckPending`, `heardCheck`). */
  checking: boolean;
  /** Turns since a reaction was last said on this call; undefined when none has been. */
  turnsSinceLast?: number | undefined;
}

/** Whether a turn is worth asking the reply model for a reaction, and why not when it is not. */
export function worthReaction(input: ReactGateInput): { ask: boolean; why: string } {
  const words = input.words.trim();
  const action = input.action ?? '';
  const no = (why: string) => ({ ask: false, why });
  if (!words || isNoise(words)) return no('no words');
  // What the clerk answers by its own rules: a yes, a no, "Mm-hm.", "What?".
  if (yesOrNo(words) || isBackchannel(words) || asksToHearAgain(words)) return no('a yes, a no or an acknowledgement');
  // The read-back and its answer, the closing, the safety question, a detail being checked: the clerk's words alone.
  if (CONFIRMING.has(action) || action === 'HANDLE_SAFETY' || action === 'CLARIFY_FIELD') return no(`the plan is ${action}`);
  // A callback number: read, said back and checked by the clerk.
  if (phoneAsked(action) || phoneAsked(input.asking) || input.numberOpen || (digitCount(words) >= 4 && !addressDigits(words))) return no('a phone number turn');
  if (input.checking) return no('a detail is being checked');
  // Danger: the number to ring comes first, in fixed words.
  if (wordHazard(words) || notSafe(words)) return no('danger in the line');
  // A question, a complaint or small talk is answered by the reply model already (`decideOnKind`).
  if (wantsAnswer(input.verdict)) return no('the reply model answers it');
  if (input.verdict.kind === 'greeting' || input.verdict.kind === 'line_check' || input.verdict.kind === 'no_words') return no(`a ${input.verdict.kind}`);
  // They have lost the thread, or talk of what was said: the record answers.
  // ("I can't catch a break" is of their day, not of what was caught of the call.)
  const ofTheCall = words.replace(/\bcatch a break\b/gi, '');
  if (TALKS_OF_THE_TALK.test(ofTheCall) || OF_THE_CALL.test(ofTheCall)) return no('about the call itself');
  if (plainAnswer(input.asking ?? action, words)) return no('a plain answer');
  if (looksGarbled(words)) return no('scraps of a line');
  const matters = MATTERS.test(words);
  const long = words.split(/\s+/).length >= REACT_LONG_WORDS;
  if (!matters && !long) return no('short, with nothing to react to');
  // Long, and no feeling in it: an address or a vehicle in many words, or speech that is not about the job at all.
  if (!matters && DETAIL_ASK.test(input.asking ?? action)) return no('a plain detail, at length');
  if (!matters && !TOPIC.test(words)) return no('nothing about the job in it');
  // Heard on every turn it is a script: after one, the next turn gets one only for something that matters.
  if (input.turnsSinceLast !== undefined && input.turnsSinceLast <= 1 && !matters) return no('one was said on the turn before');
  return { ask: true, why: matters ? 'feeling or circumstance' : 'a long line' };
}

/** Whether the settled words are the early ones with at most `most` words more on the end. */
export function onlyAddsTo(early: string, settled: string, most: number = REACT_KEEP_EXTRA_WORDS): boolean {
  const before = sameWords(early).split(/\s+/).filter(Boolean);
  const after = sameWords(settled).split(/\s+/).filter(Boolean);
  const more = after.length - before.length;
  return before.length > 0 && more > 0 && more <= most && before.every((word, i) => after[i] === word);
}

/** What the reaction's note is made of. */
export interface ReactionNoteInput {
  /** The caller's words the reaction is to. */
  words: string;
  /** How the receptionist's last reactions opened, newest last (`openingOf`). */
  lastOpenings: readonly string[];
  /** The call's one apology has been said (`CascadeCall.saidSorry`). */
  saidSorry: boolean;
  /**
   * The clerk's next line, shown as what the caller hears next. Off unless a test shows it helps: the answer note
   * found that shown the line, the model wrote it too (`answerNote`).
   */
  next?: string | null;
}

/**
 * The note for a reaction: the per-turn part of the request. The instructions before it (`cascadeReplyPrompt`) stay
 * the same on every turn of a call, so a provider's prompt cache keeps them.
 */
export function reactionNote(input: ReactionNoteInput): string {
  const lines = [
    `THE CALLER JUST SAID: "${input.words.trim()}"`,
    '',
    'They are telling you something, not asking. Someone else asks the next question right after you, so all you do here is show them they were heard.',
    `${REACTION_MARK}: one short spoken clause or sentence, three to nine words, to the one thing in what they said that matters most to them (who is with them, where they are stuck, the cold or the dark, being late, how often it has happened, how they sound). Say it in your own words, not theirs.`,
    '- Never a question. Never advice, and never an instruction.',
    '- Never a promise, a price, a time, or what the company or the team will do.',
    '- Never their details said back (no address, road, place, vehicle, name or number), and never a list.',
    '- Never open with "Okay" or "Got it", and never tell them their own situation ("You\'re stuck on the highway").',
    '- Only what they said: never add a fact they did not give (the weather, the heat or the cold, the time of day, what is around them).',
    '- Nothing about the company, where it works, the phone line, or yourself.',
    '- Never "I understand", "I hear you", "I\'m sorry to hear that", "I can imagine", "no worries", "don\'t worry".',
    input.saidSorry ? '- No apology: they have had one on this call.' : '- Sorry at most once, and only if it is the natural thing to say.',
  ];
  if (input.lastOpenings.length > 0) lines.push(`- Do not open the way your last ones did: ${input.lastOpenings.map((one) => `"${one}"`).join(', ')}.`);
  if (input.next) lines.push(`The next thing the caller will hear, from someone else, is: "${input.next}". Do not say it, or anything like it.`);
  lines.push('If the line is a plain answer with nothing in it to react to (a name, an address, a vehicle, a yes or a no), or makes no sense for a call about a vehicle, write the single word: none');
  return lines.join('\n');
}

/** How a reaction opened: its first two words, for the note and for `checkReaction`. */
export function openingOf(sentence: string): string {
  return sentence
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .join(' ')
    .replace(/[.,!?;:]+$/, '');
}

const NONE = /^["'\s]*none["'\s.!]*$/i;
/** An acknowledgement and nothing more: the recorded one is quicker, and the same words. */
const BARE_ACK = /^(?:okay|ok|got it|alright|all right|right|sure|mm-hm|uh-huh|i see|noted|understood|thanks|thank you)[.!]*$/i;
/** Phrases of a call centre, and the ones the note forbids. */
const STIFF =
  /\b(?:I understand|I hear you|sorry to hear|I can (?:only )?imagine|no worries|don'?t worry|I apologi[sz]e|apologies|rest assured|happy to (?:help|assist)|assist|at this time|inconvenience|unfortunately|for your patience|I can help you with that)\b/i;
/** Advice or an instruction: what to do is the clerk's to say, in its own words (the safety line above all). */
const ADVICE =
  /\b(?:you should|you(?:'ll| will)? (?:need|want|have) to|you(?:'d| had) better|make sure|be sure to|try (?:to|and)|stay (?:in|put|there|where|safe|calm|warm|inside|back)|keep (?:your|the|an eye|calm|warm|safe|back)|hang (?:tight|in there|on)|sit tight|hold on|turn on|put (?:on|your)|get (?:out|away|off|clear|somewhere)|call 9-?1-?1|911|pull over|stand (?:back|clear)|lock (?:the|your))\b/i;
/** When help comes, or how fast: never the model's to say. */
const TIME = /\b(?:\d+\s*(?:minutes?|mins?|hours?)|minutes?|shortly|right away|straight away|soon|asap|in no time|any (?:minute|moment)|on (?:the|our|its|their) way|quick(?:ly)?|fast|hurry)\b/i;
/** What the company or the team will do: a promise. */
const WILL_DO =
  /\b(?:we(?:'ll| will| can|'re going to|'ve got)|the team(?:'ll| will| can)|someone(?:'ll| will)|I(?:'ll| will) (?:get|send|have|make)|(?:get|have) (?:you|it|this|that|everything) (?:sorted|handled|taken care of|moving|going|home|fixed|back on)|taken care of|sorted out|handled|in good hands|help is|you(?:'re| are) not alone)\b/i;
/** "Got it, you're on the highway.": an acknowledgement, then their line again. */
const ACK_THEN = /^(?:okay|ok|got it|alright|all right|right|i see|noted|understood|good to know)\s*,/i;
/** "You're stuck on the highway right now.": their own situation, told to them. */
const TELLS_THEM = /^(?:so,?\s+)?you(?:'re| are|'ve| have| need| mean| said| want)\b/i;
/** Of itself, or of the phone line: neither is a reaction to the caller. */
const OF_ITSELF = /\bI(?:'ll|'m|'ve|'d)?\b/;
const OF_THE_LINE = /\b(?:connection|signal|reception|the line|cutting (?:in|out)|breaking up)\b/i;
/** The weather and the hour: said only when the caller said them ("stuck in a hot car", of a caller who named no heat). */
const CIRCUMSTANCES: readonly RegExp[] = [
  /\b(?:hot|heat|warm|boiling|sunny)\b/i,
  /\b(?:cold|freezing|chilly|frozen|ice|icy)\b/i,
  /\b(?:rain(?:y|ing)?|pouring|storm|wet)\b/i,
  /\b(?:snow(?:y|ing)?)\b/i,
  /\b(?:dark|night|tonight|midnight|late)\b/i,
  /\b(?:morning)\b/i,
  /\b(?:afternoon|evening)\b/i,
  /\b(?:weekend)\b/i,
];
/** Words that begin a sentence or a clause with a capital and name nothing. */
const CAPITAL_WORDS = new Set(['I', 'Oh', 'Ha', 'Ugh', 'Wow', 'Ah', 'Aw', 'God', 'Lord', 'Yikes', 'Oof', 'Sorry', 'Poor']);

/** What a reaction is checked against, beside the checks every model sentence has. */
export interface ReactionCheckInput {
  /** The caller's words it is a reaction to. */
  words: string;
  /** How the last reactions opened (`openingOf`). */
  lastOpenings: readonly string[];
  /**
   * What must not be said back or named: the details saved on the call (their name, the place, the vehicle's make,
   * model and colour), and the business's own name and the places it serves.
   */
  details?: readonly string[];
}

export type ReactionCheck =
  /** Fit to be said. */
  | { type: 'say'; sentence: string }
  /** Nothing to react to, by the model's own word, or an acknowledgement and no more: the recorded one plays. */
  | { type: 'none' }
  /** Not said, and why: the recorded acknowledgement plays. */
  | { type: 'refused'; why: string };

/**
 * A reaction as the model wrote it (its first sentence), checked for what a reaction alone must keep to: no question,
 * no advice, no time or promise, not the caller's own words, not long, not opened as the last one was. The checks
 * every model sentence passes (a price, a promise of help, their details said back) are the gateway's, after this.
 */
export function checkReaction(written: string, input: ReactionCheckInput): ReactionCheck {
  // The apostrophe a model writes ("we’ll") is the one the checks are written with: a promise got past them for it.
  const sentence = written.trim().replace(/[’‘]/g, "'").replace(/^["'“]+|["'”]+$/g, '').trim();
  if (!sentence || NONE.test(sentence)) return { type: 'none' };
  if (BARE_ACK.test(sentence)) return { type: 'none' };
  const no = (why: string): ReactionCheck => ({ type: 'refused', why });
  if (sentence.includes('?')) return no('a question');
  const count = sentence.split(/\s+/).length;
  if (count > REACT_MOST_WORDS) return no(`${count} words`);
  const stiff = STIFF.exec(sentence);
  if (stiff) return no(`"${stiff[0]}"`);
  if (ADVICE.test(sentence)) return no('advice or an instruction');
  if (TIME.test(sentence)) return no('a time');
  if (WILL_DO.test(sentence)) return no('what the company will do');
  if (/\d/.test(sentence)) return no('a number said back');
  if (saysTheirWords(sentence, input.words)) return no("the caller's own words");
  if (ACK_THEN.test(sentence)) return no('an acknowledgement, then their line again');
  if (TELLS_THEM.test(sentence)) return no('their own situation told to them');
  if (OF_ITSELF.test(sentence)) return no('about itself');
  if (OF_THE_LINE.test(sentence)) return no('a remark on the phone line');
  const named = nameIn(sentence, input.words, input.details ?? []);
  if (named) return no(`a detail said back ("${named}")`);
  // "late" is the hour only beside the dark: "running late" names no weather and no time of day.
  // ("What a night." is a way of speaking, not a report of the hour.)
  const stated = sentence.replace(/\bwhat an? (?:night|morning|evening|afternoon|weekend)\b/gi, '');
  const added = CIRCUMSTANCES.map((kind) => (kind.test(input.words) ? null : kind.exec(stated)?.[0])).find((word) => word && word.toLowerCase() !== 'late');
  if (added) return no(`a fact they did not say ("${added}")`);
  const opening = openingOf(sentence).toLowerCase();
  if (input.lastOpenings.some((one) => one.toLowerCase() === opening)) return no(`opens with "${openingOf(sentence)}" again`);
  return { type: 'say', sentence: /[.!]$/.test(sentence) ? sentence : `${sentence.replace(/[,;:]+$/, '')}.` };
}

/**
 * A name, a place or a make in the reaction: a word with a capital that does not begin it (no reaction needs one), its
 * first word when the caller's line or the call's details have it as a name, or a saved detail whole ("silver").
 */
function nameIn(sentence: string, callerWords: string, details: readonly string[]): string | null {
  const tokens = sentence.split(/\s+/).map((one) => one.replace(/^[^A-Za-z]+|[^A-Za-z']+$/g, '').replace(/'s$/, ''));
  const names = new Set<string>();
  const capitals = (text: string, from: number) =>
    text.split(/[.?!]+/).forEach((part) => part.trim().split(/\s+/).slice(from).forEach((word) => {
      const bare = word.replace(/^[^A-Za-z]+|[^A-Za-z']+$/g, '').replace(/'s$/, '');
      if (/^[A-Z][a-z]{2,}/.test(bare) && !CAPITAL_WORDS.has(bare)) names.add(bare.toLowerCase());
    }));
  // In the caller's line, a capital inside a sentence is a name; in a saved detail, every capital is.
  capitals(callerWords, 1);
  for (const detail of details) capitals(detail, 0);
  for (const [i, token] of tokens.entries()) {
    if (!token || CAPITAL_WORDS.has(token)) continue;
    if (i > 0 && /^[A-Z][a-z]+/.test(token)) return token;
    // Their name or the business's, opening the reaction (a capital there proves nothing by itself).
    if (i === 0 && names.has(token.toLowerCase())) return token;
  }
  const said = ` ${sameWords(sentence)} `;
  for (const detail of details) {
    const whole = sameWords(detail);
    if (whole.length >= 3 && said.includes(` ${whole} `)) return detail;
  }
  return null;
}

/** Four words running that the caller has just said: their line said back, not a reaction to it. */
function saysTheirWords(sentence: string, callerWords: string): boolean {
  const said = sameWords(sentence).split(/\s+/).filter(Boolean);
  const theirs = ` ${sameWords(callerWords)} `;
  for (let i = 0; i + 4 <= said.length; i += 1) {
    if (theirs.includes(` ${said.slice(i, i + 4).join(' ')} `)) return true;
  }
  return false;
}

/* ------------------------------------------------- fixed lines, worded -- */

/**
 * The fixed lines that answer a caller's feeling, worded by the reply model from the conversation when the setting is
 * on, with the fixed line as the fallback: the apology or "You're right." to a complaint about the questions or the
 * pace (`own complaint`), and the greeting said back. Everything else stays word for word: the greeting, the
 * read-back, a number read back, the safety and emergency wording, the goodbyes, "Still there?", and every question
 * of the clerk's.
 */
export type WordedLine = 'complaint' | 'greeting back';

/** A sentence written in place of a fixed line, checked for what such a line must keep to; null when it is to be said. */
export function wordedFault(written: string, kind: WordedLine): string | null {
  const sentence = written.trim();
  if (!sentence || NONE.test(sentence)) return 'nothing written';
  if (sentence.includes('?')) return 'a question';
  const count = sentence.split(/\s+/).length;
  if (count > REACT_MOST_WORDS) return `${count} words`;
  const stiff = STIFF.exec(sentence);
  if (stiff) return `"${stiff[0]}"`;
  if (ADVICE.test(sentence)) return 'advice or an instruction';
  if (TIME.test(sentence) || WILL_DO.test(sentence)) return 'a time or a promise';
  // A greeting said back is a greeting: a few words, and nothing about the job.
  if (kind === 'greeting back' && count > 6) return `${count} words for a greeting`;
  return null;
}
