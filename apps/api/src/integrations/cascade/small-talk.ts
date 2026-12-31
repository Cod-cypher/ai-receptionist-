/**
 * A caller who chats, asks who they are talking to, or asks something that has nothing to do with a tow. Two
 * settings, both off by default, and off changes nothing:
 *   CASCADE_SMALL_TALK=on        who it is, said by the code; nothing off the subject passed to the team.
 *   CASCADE_STAY_ON_QUESTION=on  the clerk's question paced while the caller chats (`chatPace`), with its two numbers
 *                                CASCADE_STAY_NO_JOB_ASKS and CASCADE_STAY_JOB_HEARINGS.
 *
 * Real call babb4c39 (31 December 2026), six turns of a caller who only chatted:
 *   "Who are you? What's your name?"            -> "…my name isn't available."
 *   "Which model are you, by the way?"          -> "I'm not a specific tow truck model…"
 *   "I just wanna chat for a bit. Is that fine?" -> "Yeah, that's fine…" and at once "And where are you?"
 *   "So who do you think killed Bill Clinton?"  -> "I'm not sure…, and the team can tell you."
 * and after each the clerk's question, a different one every second time (help, then where, then the vehicle): a
 * question heard twice is set aside for the next (`next-action.ts`), and a chat turn counted as a hearing.
 *
 * Here, as pure functions: who it is (said by the code, with the business's own name), what is not about the job at
 * all, and how the clerk's question is paced while the caller chats (`chatPace`). No socket, no timer, no clock.
 */

import { sameWords } from './cascade-helpers';

/* ------------------------------------------------------------ who it is -- */

/** What a caller asks about the receptionist itself. `name`: who it is. `what`: a person or a machine, or which model. */
export type AboutItself = 'name' | 'what';

const ASKS_NAME = /\b(?:who (?:are|r) you|who(?:'s| is) (?:this|that|speaking|talking)|who am i (?:talking|speaking) (?:to|with)|what(?:'s| is) your name|(?:do|did) you have a name|(?:tell me|give me|can i (?:get|have)) your name)\b/i;
const ASKS_WHAT =
  /\b(?:are you (?:an? )?(?:real |actual |live )?(?:person|human|robot|bot|machine|computer|ai|a\.i\.|recording|chat ?bot)|are you real|is (?:this|that|it) (?:an? )?(?:real |actual |live )?(?:person|human|robot|bot|machine|computer|ai|a\.i\.|recording)|am i (?:talking|speaking) (?:to|with) (?:an? )?(?:real |actual |live )?(?:person|human|robot|bot|machine|computer|ai|a\.i\.|recording)|(?:which|what) (?:ai |a\.i\. |language |kind of |type of )?(?:model|ai|a\.i\.|bot|robot|program|software|system) (?:are|r) you|what are you(?=\s*[?.!,]|\s*$| anyway| exactly| really)|are you chat ?gpt|are you (?:gpt|claude|gemini|siri|alexa))\b/i;

/** Whether the caller asks who or what the receptionist is, and which of the two; null when they ask neither. */
export function asksAboutItself(words: string): AboutItself | null {
  // "Which model are you?" is about the receptionist; "which model is it?" is about the vehicle.
  if (ASKS_WHAT.test(words)) return 'what';
  if (ASKS_NAME.test(words)) return 'name';
  return null;
}

/**
 * Who it is, in one sentence, with the business's own name (`PromptFacts.name`): never a name of its own, never the
 * model or who made it, and nothing of how it talks.
 */
export function itselfLine(asked: AboutItself, businessName: string): string {
  const name = businessName.trim();
  const of = /s$/i.test(name) ? `${name}'` : `${name}'s`;
  return asked === 'name' ? `I'm ${of} virtual receptionist.` : `I'm an AI receptionist for ${name}, I take the calls and pass the details on to the team.`;
}

/* ------------------------------------------------- not about the job ---- */

/**
 * Words of the job or the business: a vehicle, what is wrong, where, the price, the wait, the hours, payment, the
 * company and its people. A question with none of them is not one the towing team can answer.
 */
const OF_THE_JOB =
  /\b(?:tow(?:s|ed|ing)?|truck|car|van|suv|vehicle|pickup|motorcycle|bike|trailer|tire|tyre|wheel|flat|spare|battery|jump(?:start| start)?|engine|start(?:s|ing)?|key|keys|lock(?:ed|out)?|fuel|gas|petrol|diesel|winch|ditch|accident|crash|wreck|broke(?:n)? down|breakdown|stuck|stranded|road(?:side)?|highway|freeway|street|address|location|mile(?:s|age)?|far|distance|area|cover|serve|come out|pick(?:ed)? up|drop(?:ped)? off|garage|shop|mechanic|dealer|driver|dispatch|team|company|business|office|owner|manager|price|cost|charge|fee|rate|quote|estimate|pay(?:ment|ing)?|cash|card|credit|insurance|aaa|invoice|receipt|how (?:much|long|soon|far)|when (?:can|will|do)|eta|wait|open|close(?:d|s)?|hours|weekend|call (?:me )?back|callback|number|phone|email|help|service|appointment|book(?:ing)?|cancel)\b/i;

/** Whether the caller's line is about the job or the business at all. */
export function aboutTheJob(words: string): boolean {
  return OF_THE_JOB.test(words);
}

/** A model sentence that passes the caller's question to the team. */
const OFFERS_THE_TEAM = /\b(?:the|our) (?:team|office|staff|driver|dispatch(?:er)?|guys|crew)\b.*\b(?:can|will|could|would|should|'ll|is able to)\b|\b(?:ask|check with|pass (?:it|that) (?:on )?to) (?:the|our) (?:team|office|staff)\b/i;

/** Whether a sentence offers the team for the caller's question: right for a question about the job, never for another. */
export function offersTheTeam(sentence: string): boolean {
  return OFFERS_THE_TEAM.test(sentence.replace(/[’‘]/g, "'"));
}

/** A sentence about its own name being withheld, or about how it talks: never said (real call babb4c39). */
const OF_ITS_MANNER = /\bmy name\b|\bi(?:'m| am) (?:calm|brief|short|quick|polite|mysterious|just|only|here to|programmed|designed|trained|not able to (?:say|tell|share))\b|\bi (?:keep|try to keep|stay) (?:it|things|this|my)\b|\b(?:tow truck|truck|vehicle) model\b.*\bi\b|\bi(?:'m| am) not an? .*\bmodel\b/i;

/** Whether a sentence speaks of its own name or manner. */
export function ofItsManner(sentence: string): boolean {
  return OF_ITS_MANNER.test(sentence.replace(/[’‘]/g, "'"));
}

/** The lines the reply model is given with CASCADE_SMALL_TALK=on, after its own rules. */
export const SMALL_TALK_RULES = [
  '- "You" in a question means you, the receptionist, never a vehicle: "which model are you?" asks what you are.',
  "- Never explain how you talk, and never say what you can't share about yourself.",
  "- A question that has nothing to do with a vehicle or the company (the news, people, opinions): say lightly that you wouldn't know. Never offer the team for it.",
  '- When they only want to chat, be easy about it in a few words.',
] as const;

/** To a question that has nothing to do with the job, when the model's own sentence cannot be said. */
export const DEFLECT_LINE = "I wouldn't know about that!";

/* ------------------------------------------------------------- the pace -- */

/**
 * The numbers of the pace, in one place (the rules are a study's suggestion of 31 December 2026, not yet the owner's
 * choice, and are meant to be changed here).
 */
export const CHAT_PACE = {
  /** Of every this-many chat turns in a row, the first ends with the answer alone; the question follows the last. */
  everyNth: 2,
  /** Nothing about a job is known: the question is put this often to a caller who only chats, and then no more (CASCADE_STAY_NO_JOB_ASKS). */
  noJobHearings: 2,
  /** A job is known: the open question is put this often to a caller who chats, before the usual rules move on (CASCADE_STAY_JOB_HEARINGS). */
  jobHearings: 3,
} as const;

/** What the pace knows of a turn the reply model answered. */
export interface ChatPaceInput {
  /** The line was chat: answered by the model, nothing in it saved, and not about the job (`isChat`). */
  chat: boolean;
  /** Chat turns in a row before this one. */
  run: number;
  /** A detail of a job is saved (where, the vehicle, what is wrong). */
  jobKnown: boolean;
  /** Times the open question has been put again on chat turns since they last gave a detail (the first asking of it is not one). */
  hearings: number;
  /** The door has been left open in words once on this call (`DOOR_LINE`). */
  doorSaid: boolean;
  /** The two numbers, where the settings give others than `CHAT_PACE`'s. */
  noJobHearings?: number;
  jobHearings?: number;
}

export type ChatPace =
  /** As without the setting: the clerk's question follows, and is counted as the intake counts it. */
  | { type: 'question' }
  /** The answer alone: nothing is asked, and nothing is counted. */
  | { type: 'alone' }
  /** The same open question, led back to gently; heard, and not counted as a try at it. */
  | { type: 'bridge' }
  /** No more asking: the door is left open, once. */
  | { type: 'door' }
  /** A job is known and this is the question's last hearing: put plainly, counted, and set aside, so the next thing is asked after it. */
  | { type: 'next' };

/** How the clerk's question follows the model's sentence on this turn. */
export function chatPace(input: ChatPaceInput): ChatPace {
  if (!input.chat) return { type: 'question' };
  const most = input.jobKnown ? (input.jobHearings ?? CHAT_PACE.jobHearings) : (input.noJobHearings ?? CHAT_PACE.noJobHearings);
  // No job at all: they have not said they need help. Led back to a few times, then only answered.
  if (!input.jobKnown && input.hearings >= most) return input.doorSaid ? { type: 'alone' } : { type: 'door' };
  if ((input.run + 1) % CHAT_PACE.everyNth !== 0) return { type: 'alone' };
  // A job is known: its last hearing is a plain one, counted, and the next thing is asked after it, so none goes round for ever.
  if (input.jobKnown && input.hearings >= most - 1) return { type: 'next' };
  return { type: 'bridge' };
}

/** Whether a turn the model answered was chat: nothing saved from it, and nothing of the job in it. */
export function isChat(words: string, savedSomething: boolean): boolean {
  return !savedSomething && !aboutTheJob(words);
}

/** A few words that lead back to the question, a different few each time. */
const BRIDGES = ["Whenever you're ready,", 'No rush, but', "When you're ready,", 'Anyway,'] as const;

/** The clerk's question led back to: its first question only, after a few soft words. */
export function bridged(question: string, hearings: number): string {
  const first = (/^[^?]*\?/.exec(question.trim())?.[0] ?? question.trim()).replace(/^(?:and|so|okay|now|first),?\s+/i, '');
  // "I" and a name keep their capital; any other first word follows the bridge in lower case.
  const lowered = /^(?:I\b|I'|[A-Z][a-z]+ [A-Z])/.test(first) ? first : `${first.charAt(0).toLowerCase()}${first.slice(1)}`;
  return `${BRIDGES[hearings % BRIDGES.length]} ${lowered}`;
}

/** Wording that takes a vehicle or a fault for granted: "What's going on with the car?". */
const ASSUMES_A_JOB = /\b(?:the|your|that) (?:car|vehicle|truck|van|bike)\b|\bwrong with\b|\bgoing on with\b|\bhappened to\b/i;

/**
 * The wording the open question is led back to in: another of its whole wordings each time, and, while nothing about
 * a job is known, never one that takes a vehicle or a fault for granted (the caller has mentioned neither).
 */
export function leadBackWording(wordings: readonly string[], line: string, hearings: number, jobKnown: boolean): string {
  const whole = wordings.filter((one) => !one.includes('{') && (jobKnown || !ASSUMES_A_JOB.test(one)));
  if (whole.length > 0) return whole[hearings % whole.length]!;
  return line;
}

/** Said once, when the question is given up on a caller who has described no job. */
export const DOOR_LINE = 'Whenever you need a tow or a hand with a vehicle, I can take the details.';

/** Whether a sentence already says the door line, or near enough (the model's own "just say when you need a tow"). */
export function saysTheDoor(sentence: string): boolean {
  return sameWords(sentence).includes(sameWords(DOOR_LINE));
}
