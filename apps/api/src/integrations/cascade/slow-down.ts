/**
 * A caller who has lost the thread (real call ef773841, 17 December 2026): "What do you mean? Make and model of what?",
 * "What was the question you asked me before that?", "I didn't say that." Each was met with the next question on the
 * list, and the "No." a line began with was saved as an answer. Here such a line is recognised wherever it is in what
 * they said, answers nothing, and is met with ONE question in plain words: the one they lost. No pile of new ones.
 */

import type { IntakeSnapshot } from '../../conversation/intake';
import type { Topic } from '../../conversation/next-action';
import { classifyCallerWords } from '../realtime/caller-words';
import { spokenService } from '../realtime/spoken-lines';
import { article, savedNow, shortTrouble, spokenTrouble, type SaidBackKey } from './say-back';

/** `lost`: did not follow. `question`: what did you ask? `earlier`: and before that? `denied`: I never said that. */
export type Confusion = 'lost' | 'question' | 'earlier' | 'denied';

const EARLIER = /\b(?:question|thing|one|ask(?:ed|ing)?|say|said)\b.*\bbefore (?:that|this|it|the last)\b|\b(?:previous|earlier) question\b|\bquestion (?:\w+ ){0,2}before\b/i;
const BEFORE_THAT = /^(?:(?:no|nope|yeah|okay|and|the one)[\s,.]*)*before (?:that|this)(?: one)?$/i;
const QUESTION =
  /\bwhat(?:'s| was| is| were) (?:the|your) (?:last )?questions?\b|\bwhat (?:did|were|are) you (?:just |even )?ask(?:ing)?(?: me)?(?: for| about)?(?: (?:just )?now| again)?$|\bwhat did you (?:just )?say$|\b(?:repeat|say) (?:the|that|your) question\b/i;
const DENIED =
  /\bi (?:didn't|did not|never|haven't) (?:even )?(?:say|said|tell you|told you) (?:that|it|so|anything like that|any of that)\b|\bwho (?:who |the hell )*(?:said|told you)\b|\bthat's not what i said\b|\bwhen did i say\b/i;
const LOST =
  /\bi (?:i )?(?:didn't|did not|don't|do not|couldn't|can't) (?:really |quite )?(?:catch|get|understand|follow|hear)(?: (?:you|that|it|what you(?:'re| are)? \w+))?$|\bwhat (?:do|did) you (?:even )?mean\b|\bdon't know what you mean\b|\bwhat does that mean\b|\bwhat are you (?:talking|asking) (?:about|for)\b|\bmake (?:and|or) model (?:of|for) what\b|^(?:(?:um+|uh+|sorry|okay|so|and|wait|but) )*(?:(?:the )?\w+ )?(?:for|of|about) what$|\bwhat for$|\b(?:i'm|i am) (?:so |really )?(?:confused|lost)\b|\byou(?:'ve)? lost me\b|\b(?:that|this|it) (?:makes no|doesn't make(?: any)?) sense\b/i;

const parts = (words: string) =>
  words
    .replace(/[‘’]/g, "'")
    .split(/[.!?,;]+/)
    .map((one) => one.trim())
    .filter(Boolean);

/**
 * What the line says is lost, or null. Null too when the rest of it gives a detail ("What do you mean? It's a Honda
 * Civic."): that is read as any answer is. `lookingBack`: they were just told what was asked, so "Before that." asks on.
 */
export function confusion(words: string, lookingBack = false): Confusion | null {
  const all = parts(words);
  const kindOf = (one: string): Confusion | null =>
    EARLIER.test(one) || (lookingBack && BEFORE_THAT.test(one)) ? 'earlier' : QUESTION.test(one) ? 'question' : DENIED.test(one) ? 'denied' : LOST.test(one) ? 'lost' : null;
  const whole = words.replace(/[‘’]/g, "'").replace(/[.!?\s]+$/, '');
  const kinds = all.map(kindOf);
  if (lookingBack && BEFORE_THAT.test(whole)) kinds.push('earlier');
  const found = (['earlier', 'question', 'denied', 'lost'] as const).find((kind) => kinds.includes(kind));
  if (!found) return null;
  // The rest of the line, without its yes, no and "so okay": a detail in it is an answer.
  const rest = all.filter((one, i) => !kinds[i] && one.split(/\s+/).length >= 3 && !new RegExp(`${one.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\?`, 'i').test(words.replace(/[‘’]/g, "'")));
  return rest.some((one) => classifyCallerWords(`${one}.`) === 'detail') ? null : found;
}

/** A part of the line that gives a detail, beside a question about the call: "It's a Ford. No. What did you ask me?" */
export function detailBeside(words: string): boolean {
  const line = words.replace(/[‘’]/g, "'");
  return (line.match(/[^.!?]+[.!?]*/g) ?? []).some((one) => {
    const said = one.trim();
    if (said.includes('?') || said.split(/\s+/).length < 3 || /\byou(?:r|'re|'ve)?\b/i.test(said)) return false;
    return confusion(said) === null && classifyCallerWords(said) === 'detail';
  });
}

/** What a question heard was about: the year is asked apart from the vehicle. */
export type AskedAbout = Topic | 'year';

/**
 * Each question in its plainest words, and what it is about. `again`: other words, for a caller the first did not help;
 * without one it is left after the first. `alone`: where it is not led into by "I was asking ...". Every wording is told
 * apart by `questionsIn` as its topic's.
 */
export const SIMPLE: Partial<Record<AskedAbout, { about: string; ask: string; again?: string; alone?: string }>> = {
  service: { about: 'what help you need', ask: 'Do you need a tow, or something else?', again: 'Do you need a tow, or a jump start?' },
  location: { about: 'where the car is', ask: 'What street or city are you in?', again: 'What town are you near?' },
  vehicle: { about: 'what type of vehicle you have', ask: 'Is it a car, a truck, or an SUV?', again: 'What brand is it, like Honda or Ford?', alone: 'What are you driving, a car, a truck, or an SUV?' },
  year: { about: 'what year the car is', ask: 'What year is it, roughly?' },
  condition: { about: "what's wrong with the car", ask: "What's wrong with the car, in a few words?", again: 'What happened to the car?' },
  movable: { about: 'if the car can move', ask: 'Can the car still move?', again: 'Can you drive it?' },
  name: { about: 'your name', ask: "What's your first name?", again: 'What name should I put down?' },
  callback_number: { about: 'a number to call you back on', ask: 'Can we call you on this number?', again: 'Is this a good number for you?' },
};

/** What a question of ours meant, to a caller who asks what its words mean (real call 3008c30e: "What did you mean by model?"). */
export const MAKE_AND_MODEL_LINE = 'Make and model just means the brand and the name, like a Honda Civic.';
export function explains(about: AskedAbout, words: string): string | null {
  return about === 'vehicle' && /\b(?:make|model)\b/i.test(words) && /\b(?:mean|means|meant|what's|what is)\b/i.test(words.replace(/[‘’]/g, "'")) && !/\b(?:of|for) what\b/i.test(words) ? MAKE_AND_MODEL_LINE : null;
}

/** The question their own words name, when they name one: "What was your question about the make and model?". */
const NAMED: ReadonlyArray<[AskedAbout, RegExp]> = [
  ['year', /\b(?:what|the|which) year\b/i],
  ['vehicle', /\b(?:make (?:and|or) model|the model|the make|by (?:make|model)|say model|what (?:car|vehicle)|type of (?:car|vehicle))\b/i],
  ['name', /\bmy (?:first |last )?name\b/i],
  ['callback_number', /\b(?:my|phone|callback) number\b/i],
  ['location', /\b(?:my (?:location|address)|where i am|where i'm at)\b/i],
  ['movable', /\b(?:can|could|still) (?:it |the car )?move\b/i],
];
export function questionNamed(words: string): AskedAbout | null {
  const line = words.replace(/[‘’]/g, "'");
  const found = NAMED.filter(([, pattern]) => pattern.test(line)).map(([about]) => about);
  return found.length === 1 ? found[0]! : null;
}

/** Times a caller is told which question it was, before the call goes on without it. */
export const RECALL_TRIES = 4;

export const askingLine = (about: string): string => `I was asking ${about}.`;
/** To a caller who reminds us of a question of ours, and has it right. */
export const askedLine = (about: string): string => `Yes, I asked ${about}.`;
/** "What did you ask?" wants to be told; "You said make and model, didn't you?" wants to be agreed with. */
export const asksWhatWeAsked = (words: string): boolean => /\bwhat(?:'s| is| was| were| did| are)\b.{0,20}\b(?:questions?|ask\w*|say|saying)\b/i.test(words.replace(/[‘’]/g, "'"));
export const SLOW_DOWN_SORRY = 'Sorry, let me slow down.';
export const SLOW_DOWN_AGAIN = 'Okay, one thing at a time.';
export const LEAVE_IT_LINE = "That's okay, we can skip that one.";

/** Plain words for a question the caller has not heard yet; null once there are none: it is left to the towing team, never said over. */
export function plainWords(about: AskedAbout, heard: (line: string) => boolean): string | null {
  const simple = SIMPLE[about];
  return [simple?.ask, simple?.again, simple?.alone].find((line) => line && !heard(line)) ?? null;
}

/** Times one question is put in plain words to a caller who says they are lost. */
export const PLAIN_TRIES = 2;

export const KEY_OF_TOPIC: Partial<Record<Topic, SaidBackKey>> = {
  service: 'serviceType',
  location: 'location',
  vehicle: 'vehicle',
  condition: 'vehicleCondition',
  movable: 'vehicleMovable',
  name: 'customerName',
};
export const TOPIC_OF_KEY: Partial<Record<SaidBackKey, Topic>> = Object.fromEntries(Object.entries(KEY_OF_TOPIC).map(([topic, key]) => [key, topic as Topic]));

/** What the caller answered to a question, as it follows "and you said"; null when it is still open. */
export function answerTo(state: IntakeSnapshot, topic: AskedAbout): string | null {
  if (topic === 'year') return state.vehicleYear ? String(state.vehicleYear) : null;
  const key = KEY_OF_TOPIC[topic];
  const value = key ? savedNow(state)[key] : undefined;
  if (topic === 'callback_number') return state.phoneConfirmed ? 'yes' : null;
  if (!value) return null;
  if (key === 'vehicleMovable') return value === 'true' ? 'it can move' : "it can't move";
  if (key === 'serviceType') return spokenService(value);
  if (key === 'vehicle') return `${article(value)} ${value}`;
  if (key === 'vehicleCondition') return shortTrouble(value) ?? spokenTrouble(value);
  return value;
}

/** Which saved detail an "I didn't say that" is about: the one their words name, else the one just said back. */
export function deniedDetail(words: string, state: IntakeSnapshot, saidBack: readonly SaidBackKey[]): SaidBackKey | null {
  const now = savedNow(state);
  const named: Array<[SaidBackKey, RegExp]> = [
    ['vehicleMovable', /\b(?:move|moves|moving|drive|drives|roll|rolls)\b/i],
    ['customerName', /\bname\b/i],
    ['serviceType', /\b(?:tow|towing|jump|help)\b/i],
    ['location', /\b(?:location|address|street|city|where)\b/i],
    ['vehicle', /\b(?:make|model|vehicle|truck|suv|honda|toyota|ford)\b/i],
  ];
  const byWords = named.find(([key, pattern]) => now[key] !== undefined && pattern.test(words))?.[0];
  if (byWords) return byWords;
  const last = saidBack.filter((key) => now[key] !== undefined);
  return last.length === 1 ? last[0]! : null;
}
