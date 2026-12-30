/**
 * The per-turn note: what is saved, what the caller just said, and the one
 * thing to do next. Pinned before each reply, decided by the backend's
 * priority engine. The model phrases the required action; it does not choose
 * it.
 *
 * The model obeys the last thing it reads. On the 12 Oct call the note said
 * "YOU DID NOT ANSWER THIS" above some 250 words of rules ending in the
 * required action, and the model did the action: a complaint and then two
 * questions went unanswered, and the caller hung up. So the note is short
 * (about 90 words without the read-back and the DO NOT ASK line, up to 110
 * where it also names the question after this one), in this order: the
 * state, one line of context, the required action, and LAST the rule for
 * what the caller just said.
 */

import type { IntakeSnapshot } from '../../conversation/intake';
import type { NextActionPlan, Topic } from '../../conversation/next-action';
import { NEEDS_REPLY, asksToHearAgain, asksWhy, isFirstName, isServiceComplaint, saysAskedAlready, whyAbout, type CallerWordsKind } from './caller-words';
import { TOOL } from './realtime-tools';
import { renderReadBack, renderReadBackRest } from './spoken-lines';

export const TOPIC_LABEL: Record<Topic, string> = {
  job: 'what the help they need turns on',
  safety: 'safety',
  service: 'what help they need',
  location: 'the location',
  vehicle: 'the vehicle',
  condition: 'what is wrong with the vehicle',
  movable: 'whether it can move',
  name: 'their name',
  callback_number: 'the callback number',
  details: 'reading the details back',
  destination: 'where to take the vehicle',
};

/** What the caller said on this turn, and what kind of thing it is, when the transcript is known before the reply. */
export interface CallerJustSaid {
  text: string;
  kind: CallerWordsKind;
  /** What a second transcriber made of the same turn, when the two disagree (`readTurn`): then neither is quoted as fact. */
  other?: string;
  /** The words are a running text the live transcriber may still change (`TurnReading`). */
  interim?: true;
  /** Two settled transcripts of the turn differ in substance (`TurnReading`). */
  disputed?: true;
}

/** The caller's words as a note or a reply's instructions quote them: both readings, where there are two. */
function quoteOf(said: CallerJustSaid): string {
  return said.other ? `"${said.text}" (a second transcript has: "${said.other}")` : `"${said.text}"`;
}

/**
 * Two transcripts of the turn disagree (`readTurn`). The model heard the
 * caller itself, and on the call this is for (4dbce454) it had heard them
 * right: told "Artó?" was a question, it answered "I'm ready whenever you're
 * ready for the tow" and, with no tools for a question, saved nothing.
 */
const TRANSCRIPTS_DISAGREE = 'The two transcripts disagree, so trust neither: go by what you heard them say.';

export interface ActionNoteOptions {
  /**
   * The note is pinned when the caller's turn ends, before anything they just
   * said has been saved. The required action is therefore the one from before
   * their words; the model must save first and will then get a fresh note.
   */
  beforeSave?: boolean;
  /** What the model said in the response that called the tools, so it carries on rather than repeating it. */
  alreadySaid?: string;
  /**
   * The gateway played a recorded ack ("Got it.") for a save the model made
   * in silence, so the caller has just heard one. Told without its words:
   * quoted as ALREADY SAID, the model said it again ("Alright." then
   * "Alright. What's wrong with it?" on a live run, 18 Nov). It says what
   * it finds in quotes.
   */
  acked?: boolean;
  /** What the caller said while the receptionist was still speaking, and heard the rest of. */
  overlap?: string;
  /**
   * The same words as a second transcriber wrote them, when the two disagree.
   * On a real call (c2f3acef) the caller said "It's an SUV. I don't know the
   * make and model." over a question; the one transcript quoted here was "I
   * can actually bearded on the make and model.", and the SUV was not saved.
   */
  overlapOther?: string;
  /**
   * The caller's line, whose answer the backend has saved itself (a clear
   * yes the model had not acted on). Replaces the before-save rules: this
   * state does include what they just said.
   */
  answered?: string;
  /**
   * The caller's words on this turn, known before the reply. Replaces the
   * conditional before-save rules with one directive about these words.
   */
  callerJustSaid?: CallerJustSaid;
  /** The receptionist has said sorry on this call already. It is said once a call at most (`complaintRule`). */
  apologised?: boolean;
  /**
   * What a reply of the model's said that the caller never heard: it was
   * dropped before any of it played, and is out of the model's conversation.
   * On a real call (f2024525) the model took such a reply for said, and told
   * a caller who asked why they had not been answered "I did answer earlier."
   */
  unheard?: string;
}

/** The note's line after a recorded ack was played for a silent save. No ack is quoted: the model says what it finds in quotes. */
const ACK_HEARD = "The caller has just heard a short ack from you. Don't say another: start with what comes next.";

/**
 * The same rule as instructions for that one reply. In the note alone it was
 * not followed: on a live run (18 Nov) 3 save turns in 11 opened with a
 * second ack ("Got it." then "Okay. Where are you right now?"). Instructions
 * sent with a reply are the last thing the model reads before it speaks.
 * No example words here either, for the same reason as above.
 */
export const NO_SECOND_ACK_INSTRUCTIONS =
  "The caller has just heard a short acknowledgement from you. Do not say another one. Begin this reply with the next thing itself, not with an acknowledgement word. If they asked something, answer that first.";

/**
 * Live facts only. Told to answer "How is the weather?" in one sentence, the
 * model said "The weather is clear right now." Told only not to make an
 * answer up, it met "how are you?" with "I'm here to help", and "what does a
 * car need to run?" with "I can't check that": the rule is for live facts, and
 * small talk is answered like a person (the small-talk directive says so).
 */
const NEVER_MAKE_UP = "Never make up a live fact like the weather; say you can't check it.";

/**
 * "What?": they did not catch it. On a real call (ca8243f5) "What?" was
 * answered as a question of its own, "It's about your car trouble, what
 * happened?", and was said again.
 */
const SAY_IT_AGAIN = "They didn't catch what you said. Say your question again in plain, short words, and nothing else: no apology, no answer to anything.";

/** Said mid-sentence, after an "If ...,": the fresh note that comes with the save's result says what to ask. */
const SAVE_FIRST = `save it with ${TOOL.UPDATE} first and say nothing until the result`;

/**
 * The quoted words are the transcriber's, not the caller's. On a real call
 * (5176f4be) it wrote "Kalimantan Malay is 73rd", the note quoted that, and
 * the model saved the text as the location and read it back. The model heard
 * the caller itself; the quote only tells it which line is meant.
 */
const ROUGH_TRANSCRIPT = "That's a rough transcript: save what you heard them say, in their words.";

/**
 * The first thing to ask, where the note also names the question after it
 * (`saveAndAsk`). "The next thing" would then read as either of the two.
 */
const ASK_REQUIRED = 'ask the REQUIRED ACTION question';

/**
 * Save the answer and ask the question after it in one reply
 * (`IntakeSnapshot.ifAnswered`). Told to save, say nothing and wait for a
 * second reply to ask with, the model kept callers waiting a median of two
 * seconds for every reply (real call 5176f4be). Always the note's last
 * sentence: the model does the last thing it reads, and says the quoted line
 * word for word. The save is named in it for the same reason: read last
 * without it, the line would be asked and nothing saved. It opens with "But"
 * where the sentence before it says to say nothing until the result, which
 * holds for every other detail. `alsoAsked` is for a line known to carry a
 * detail, which may ask something too.
 */
function saveAndAsk(next: NextQuestion, options: { but?: boolean; alsoAsked?: boolean } = {}): string {
  const say = options.alsoAsked ? 'say a short ack, answer anything it asked, and ask' : 'say a short ack and ask';
  return `${options.but ? 'But if' : 'If'} ${next.when}: save it with ${TOOL.UPDATE} and, in the same reply, ${say}: "${next.sample}"`;
}

/** The question to ask in the same reply as the save, and the answer it is for. */
interface NextQuestion {
  sample: string;
  /** What the caller's line must be for the question to follow it, after "if". */
  when: string;
}

/**
 * The follow-up of the vehicle question is worked out for an answer with a
 * make and model in it (`STAND_IN_ANSWER` in next-action.ts). A caller who
 * says only "a pickup" is asked for the make and model next, so for that
 * answer the question named here would be the wrong one: the note says which
 * answer it is for, and any other is saved first and waits for the result.
 */
function nextQuestion(state: IntakeSnapshot): NextQuestion | undefined {
  if (!state.ifAnswered) return undefined;
  return { sample: state.ifAnswered.sample, when: state.nextAction === 'ASK_VEHICLE' ? "it's a make and model" : 'it answers your question' };
}

/**
 * Something the caller said that the receptionist's reply did not answer.
 * On a real call the caller asked "why do you keep cutting me off?" twice and
 * was asked "what kind of help do you need?" both times. Only sent when the
 * reply is known to have missed it: sent on a guess, it made the model answer
 * a question it had already answered. Placed just before the last line, as
 * the 12 Oct call showed one placed above the required action is skipped.
 */
const CALLER_SAID: Record<NonNullable<IntakeSnapshot['callerSaid']>['kind'], (text: string) => string> = {
  complaint: (text) =>
    `YOU DID NOT ANSWER THIS. The caller complained: "${text}". Unless they've moved on, start by owning it in a few words, with no apology; don't explain.`,
  question: (text) =>
    `YOU DID NOT ANSWER THIS. The caller asked: "${text}". Unless they've moved on, start by answering it in one sentence. ${NEVER_MAKE_UP}`,
  line_check: (text) => `YOU DID NOT ANSWER THIS. The caller checked the line: "${text}". Start by saying you can hear them.`,
};

/**
 * What follows the answer to the caller, in the live rule's own words. Mostly
 * a question; "ask the next thing" is the wrong instruction, read last, when
 * the next thing is the read-back, the safety advice or the goodbye.
 */
function nextThing(state: IntakeSnapshot): string {
  if (state.nextAction === 'CONFIRM_DETAILS') return 'read the details back';
  if (state.nextAction === 'AWAIT_CONFIRMATION' && state.readBack && state.readBackHeard !== undefined) return 'finish the read-back';
  if (state.nextAction === 'HANDLE_SAFETY') return 'give the safety advice';
  if (state.nextAction === 'CLOSE') return 'say goodbye';
  return 'ask the next thing';
}

/**
 * "Try to what?": the caller's own last words, so they can pick up
 * where they were cut off. The model says the samples it is given word for
 * word, and a fixed "try to what?" after "my car is at the" is nonsense.
 */
function finishQuestion(text: string): string {
  const words = text
    .split(/\s+/)
    .map((word) => word.replace(/[^\p{L}\p{N}'-]/gu, '').replace(/^[-']+|[-']+$/g, ''))
    .filter(Boolean);
  // A word or two is nothing to pick up from, and as often as not is all a transcriber caught of a whole
  // sentence: on real calls (116f03e7, 0cf1736c) a second and a half of speech came back as "I'm", and the
  // caller was asked "Sorry, I'm what?", "Sorry, the what?", "Sorry, the I what?". They are given the floor.
  if (words.length <= 2) return 'Go ahead.';
  const tail = words.slice(-2);
  const first = tail[0];
  if (first === undefined) return 'Go ahead.';
  // No "Sorry," in front: nothing has gone wrong, they stopped mid-sentence. The line opens with their own word.
  tail[0] = first.charAt(0).toUpperCase() + first.slice(1);
  return `${tail.join(' ')} what?`;
}

/**
 * "What did I just say?", "Why are you asking again?" (`saysAskedAlready`).
 * The backend has closed the question they mean, so the required action is
 * already the next thing missing: the reply says what is saved, in a
 * sentence, and goes on to that. On a real call (d16a64b4) each of those
 * lines got an explanation and then a question again.
 */
function saidAlreadyRule(then: string): string {
  return `They've answered that already, as far as they're concerned. Don't ask it again, don't explain and don't say sorry. Say in one short sentence what you have so far, from CALL STATE ("Okay, I've got ..."), then ${then}.`;
}

/**
 * A complaint. About this call ("you keep asking", "I just told you"): owned
 * in a few words, with no apology. On real calls every one was met with
 * "Sorry about that", the caller of d16a64b4 asked "why do you keep
 * apologizing?", and was told sorry for that too. About the service the
 * company gave (`isServiceComplaint`): sorry, once in the call
 * (`apologised`: it has been said already).
 */
function complaintRule(text: string, then: string, apologised: boolean): string {
  if (isServiceComplaint(text) && !apologised) {
    return `They're unhappy with the service they got. Say sorry once, in a few words, and that you'll pass it on to the team; then ${then}. Don't explain, and don't promise anything.`;
  }
  const noSorry = apologised ? "You've said sorry on this call already: don't say it again." : "Don't say sorry.";
  return `That's a complaint. Own it in a few words ("You're right.", "Fair enough.", "I hear you."), then ${then}. ${noSorry} Don't explain.`;
}

/**
 * The directive for the caller's quoted words: specific, one or two
 * sentences, the last thing the model reads. The kinds that may carry an
 * answer the word lists missed ("Bob." to "what's your name?", "Yeah." to
 * "is this the best number?") are saved first while the state predates them:
 * told only to ask the next thing, the model would ask the question just
 * answered, from a state without the answer. With `followUp`, the line to
 * ask once that question is answered, those kinds end with `saveAndAsk`.
 */
/**
 * Why each detail is asked for, in one line, by the action that asks for it.
 * Said first when the caller asks why (`asksWhy`): on a real call (f2024525
 * turn 11) "Why are you asking me so directly where I am?" was met with
 * "Understood. What's the make and model of the car?".
 */
export const REASON_FOR: Readonly<Record<string, string>> = {
  ASK_SERVICE_TYPE: 'so we send the right kind of help',
  ASK_LOCATION: 'so the driver can find you',
  ASK_LOCATION_DETAIL: 'so the driver can find you',
  ASK_VEHICLE: 'so the right truck is sent',
  ASK_VEHICLE_DETAIL: 'so the right truck is sent',
  ASK_VEHICLE_YEAR: 'so the right truck is sent',
  ASK_VEHICLE_CONDITION: 'so the driver brings the right equipment',
  ASK_VEHICLE_MOVABLE: 'so the driver brings the right equipment',
  ASK_CUSTOMER_NAME: 'so the team can call you back',
  ASK_CALLBACK_NUMBER: 'so the team can call you back',
  CONFIRM_CALLBACK_NUMBER: 'so the team can call you back',
};

/** The reason to give a caller who asks why: for what their words name, or else for the question on the table. */
export function reasonFor(text: string, action: string | undefined): string | undefined {
  return REASON_FOR[whyAbout(text) ?? ''] ?? (action ? REASON_FOR[action] : undefined);
}

function callerJustSaidRule(said: CallerJustSaid, then: string, beforeSave: boolean, followUp?: NextQuestion, apologised = false, action?: string): string {
  // Before anything else the line may be: asked again for something they have answered, they are told what is saved.
  if ((said.kind === 'question' || said.kind === 'complaint') && saysAskedAlready(said.text)) return saidAlreadyRule(then);
  // Asked why a detail is wanted: the reason, first.
  const reason = (said.kind === 'question' || said.kind === 'complaint') && asksWhy(said.text) ? reasonFor(said.text, action) : undefined;
  if (reason) return `They asked why you need it. Start with the reason, in your own words: it's ${reason}. Then ${then}. Don't apologise.`;
  // One of two readings that disagree is a question or a complaint: it is replied to, and what was heard may still be a detail.
  const disputed = said.other && (said.kind === 'question' || said.kind === 'complaint') ? ` ${TRANSCRIPTS_DISAGREE} If what you heard also gave a detail, ${SAVE_FIRST}.` : '';
  switch (said.kind) {
    case 'question':
      if (asksToHearAgain(said.text)) return SAY_IT_AGAIN;
      return `That's a question. Answer it in one sentence, then ${then}. ${NEVER_MAKE_UP}${disputed}`;
    case 'complaint':
      return `${complaintRule(said.text, then, apologised)}${disputed}`;
    case 'line_check':
      return `They're checking the line. Say you can hear them, then ${then}.`;
    case 'small_talk':
      return `That's small talk. Answer it like a person, in a few words, then ${then}. ${NEVER_MAKE_UP}`;
    case 'unfinished':
      // The 12 Oct call: "Okay, so what happens if we try to" was met with "Where is the vehicle right now?".
      return `They were cut off mid-sentence. Ask them to finish, like: "${finishQuestion(said.text)}" Say only that: the REQUIRED ACTION question waits for your next reply.`;
    case 'asking_for_time':
      return "They asked for a moment. Say that's fine and wait; ask nothing.";
    case 'detail':
      // A detail that is not the answer ("I'm on I-95" to "what are you
      // driving?") changes what is asked next, so it still waits for the result.
      if (beforeSave && followUp) {
        return `${ROUGH_TRANSCRIPT} Save it with ${TOOL.UPDATE} first and say nothing until the result. ${saveAndAsk(followUp, { but: true, alsoAsked: true })}`;
      }
      // After a save the words are usually in the state already; a caller
      // who spoke while the tools ran may have said something that is not.
      return beforeSave
        ? `${ROUGH_TRANSCRIPT} Save it with ${TOOL.UPDATE} first and say nothing until the result. If it also asked something, answer that after the save.`
        : `If any of it isn't in CALL STATE yet, save that with ${TOOL.UPDATE} first. If it also asked something, answer that in one sentence; then ${then}.`;
    case 'backchannel':
      if (beforeSave && followUp) return `If it's only an acknowledgement, ${ASK_REQUIRED}. ${saveAndAsk(followUp)}`;
      return beforeSave ? `If it answers your last question, ${SAVE_FIRST}. If it's only an acknowledgement, ${then}.` : `Just an acknowledgement: ${then}.`;
    case 'unknown':
      if (said.other && beforeSave) {
        const heard = `${TRANSCRIPTS_DISAGREE} If it answers your question or gives a detail, ${SAVE_FIRST}. If they asked or said something else, answer that in one sentence; then ${followUp ? ASK_REQUIRED : then}. If you couldn't make it out, don't apologise: ${followUp ? ASK_REQUIRED : then} in a few plain words.`;
        return followUp ? `${heard} ${saveAndAsk(followUp, { but: true })}` : heard;
      }
      if (beforeSave && followUp) {
        return `If it needs an answer, answer it in one sentence; then ${ASK_REQUIRED}. If it's a detail, ${SAVE_FIRST}. ${saveAndAsk(followUp, { but: true })}`;
      }
      return beforeSave
        ? `If it's a detail or answers your question, ${SAVE_FIRST}. If it needs an answer, answer it in one sentence; then ${then}.`
        : `If it needs an answer, answer it in one sentence; then ${then}.`;
  }
}

/**
 * What to do about the caller's words, as instructions for that one reply.
 *
 * The note says the same, and on a real call (07fd8ed3) it was not enough:
 * "How's your day going?" was asked four times, each time the note quoted it
 * and said to answer first, and three times the reply was the next intake
 * question. Instructions sent with a reply are the last thing the model reads
 * before it speaks, and the lines sent that way (greeting, read-back,
 * goodbye) are followed. Null when the words need no reply of their own, or
 * when what follows is a line said word for word (read-back, safety advice,
 * goodbye), which the note carries.
 */
export function replyInstructions(state: IntakeSnapshot, said: CallerJustSaid, apologised = false): string | null {
  if (!NEEDS_REPLY.includes(said.kind)) return null;
  const then = nextThing(state);
  if (then !== 'ask the next thing') return null;
  if (asksToHearAgain(said.text)) return [`The caller just said: ${quoteOf(said)}`, `${SAY_IT_AGAIN} The question: ${state.ask}`].join('\n');
  const lines = [`The caller just said: ${quoteOf(said)}`, callerJustSaidRule(said, then, false, undefined, apologised, state.nextAction)];
  if (said.kind !== 'unfinished') {
    lines.push(`The next thing: ${state.ask}`, 'Start your reply with your answer to what they said. Two short sentences at most.');
  }
  return lines.join('\n');
}

/**
 * Instructions for a reply that asks the next question before the caller's
 * answer is saved. A reply of the model either speaks or saves: saved first,
 * the caller waits through a silent reply for the words of the second. Here
 * the words come first, and the save is asked for straight after
 * (`saveAfterInstructions`). `sample` is the question the backend worked out
 * would follow this answer.
 */
export function speakFirstInstructions(said: string, sample: string, acked = false): string {
  return [
    `The caller just answered your question: "${said}" (a rough transcript).`,
    'Do not call a tool in this reply: their answer is saved straight after it.',
    // A recorded acknowledgement was played as their turn ended (`acked`): a second one is not said.
    acked
      ? `They have just heard a short acknowledgement from you. Do not say another: ask exactly: "${sample}"`
      : // The line to ask stays the last thing in quotes: the model says the last thing it reads.
        `${NO_ACK_WORD} Say their key word back in two or three words if it helps, then ask exactly: "${sample}"`,
    'Nothing else.',
  ].join('\n');
}

/** Instructions for the reply that saves, after the question has been asked. It must be a tool call and say nothing. */
export function saveAfterInstructions(said: string, recover = false): string {
  // They said they had answered already (`saysAskedAlready`): what they answered is in the conversation, and
  // only the model heard it. Whatever of it CALL STATE lacks is saved now.
  if (recover) {
    return [
      'The caller says they have already told you something you asked for again. Look back over what they have said on this call.',
      `Call ${TOOL.UPDATE} with every detail of the job they gave that CALL STATE does not have yet, in their words, and nothing else. If there is none, call it with nothing new. Say nothing. Mark nothing as confirmed.`,
    ].join('\n');
  }
  return [
    said
      ? `Now save what the caller said just before your last reply. "${said}" is a rough transcript: save what you heard them say, in their words.`
      : 'Now save what the caller said just before your last reply, as you heard it, in their words.',
    `Call ${TOOL.UPDATE} with every detail of the job in it and nothing else. If it held no detail, call it with nothing new. Say nothing. Mark nothing as confirmed.`,
  ].join('\n');
}

/**
 * The words a reply asks a caller to spell their name with, when what they
 * said did not come through as a name (`nameAnswer`). Nothing of it is said
 * back: on a real call (579edadd) the receptionist said "Travel, got it" and
 * "Okay, Tavern" to a caller called Trevor, and asking "what's your name?"
 * again only got the same sounds back.
 */
export const SPELL_YOUR_NAME = "I didn't quite catch that. Could you spell your name for me?";

/** Instructions for that reply: those words, and no tool. */
export function spellNameInstructions(said: string): string {
  return [
    `The caller just told you their name, and it didn't come through clearly: the transcript says "${said}".`,
    "Don't guess it, and don't say any of it back.",
    `Say exactly: "${SPELL_YOUR_NAME}" Nothing else.`,
  ].join('\n');
}

/**
 * `speakFirstInstructions` for an answer to the name question: the name is
 * one known to be a name, or spelled out (`nameAnswer`), and it is said back
 * by its first name: "Trevor Smith" and "Big Michael" are thanked as
 * "Trevor" and "Michael".
 */
export function nameSpeakFirstInstructions(name: string, sample: string): string {
  const words = name.split(/\s+/);
  const first = words.find(isFirstName) ?? words[0]!;
  return [
    `The caller just told you their name: ${name}.`,
    'Do not call a tool in this reply: their name is saved straight after it.',
    `Say "Thanks, ${first}." and then ask exactly: "${sample}"`,
    'Nothing else.',
  ].join('\n');
}

/** `saveAfterInstructions` for a name: the name itself, as the one field, so it is never kept as a note. */
export function saveNameInstructions(name: string): string {
  return [`Now save the caller's name: call ${TOOL.UPDATE} with customerName "${name}" and nothing else.`, 'Say nothing. Mark nothing as confirmed.'].join('\n');
}

/**
 * `speakFirstInstructions` for an answer to the name question that did not
 * come through as a name, where the caller is not asked to spell it
 * (AI_REALTIME_SPELL_NAME off): thanked for, with nothing of it said back.
 * On a real call (579edadd) "It's travel." was said back as "Travel, got it".
 */
export function heardNameSpeakFirstInstructions(said: string, sample: string): string {
  return [
    `The caller just told you their name: the transcript says "${said}", which may be wrong.`,
    "Do not call a tool in this reply: their name is saved straight after it. Don't say their name.",
    `Say "Thanks." and then ask exactly: "${sample}"`,
    'Nothing else.',
  ].join('\n');
}

/** The save after it: the name as the model heard it, as the name, never as a note. */
export function saveHeardNameInstructions(said: string): string {
  return [
    `Now save the caller's name as you heard it (the transcript says "${said}"): call ${TOOL.UPDATE} with customerName set to the name alone, and nothing else.`,
    'Never save it as a note. Say nothing. Mark nothing as confirmed.',
  ].join('\n');
}

/**
 * For a name spelled out on a turn that is not asking the next question
 * first: saved first, as the name, and nothing said until the result.
 */
export function spelledNameInstructions(name: string): string {
  return [`The caller just spelled their name: ${name}.`, `Save it with ${TOOL.UPDATE} as customerName "${name}" first, and say nothing until the result.`].join('\n');
}

/** A line this long that the word lists could not place is someone talking; shorter, it is more often an answer they missed ("Bob.", "A Corolla"). */
const REMARK_MIN_WORDS = 5;

/**
 * Instructions for the one reply to a line the word lists could not place
 * (`unknown`) and that is long enough to be someone talking. On a real call
 * (8b6ae0a9) "Okay, so you can only help me with my vehicle issues." was met
 * with "Where are you right now?", and "I want to talk about life" with a
 * note saved about it: the note said to answer if it needed an answer, and
 * the model went on with the form. Instructions sent with the reply are
 * followed where the note is not (`replyInstructions`). Tools stay allowed:
 * the line may hold a detail the lists missed. Null for any other line.
 */
export function remarkInstructions(state: IntakeSnapshot, said: CallerJustSaid): string | null {
  if (said.kind !== 'unknown') return null;
  if (nextThing(state) !== 'ask the next thing') return null;
  // Two readings of the line, of any length: what was said is what the model heard.
  if (said.other) {
    return [
      `Two rough transcripts of what the caller just said: "${said.text}" and "${said.other}". ${TRANSCRIPTS_DISAGREE}`,
      `If what you heard answers your question or gives a detail of the job, save it with ${TOOL.UPDATE} and say nothing until the result. Never save a remark about the caller or the call.`,
      "If they asked or said something else, reply to that in one short sentence. If you couldn't make it out, don't guess and don't apologise: just carry on.",
      `Then: ${state.ask}`,
    ].join('\n');
  }
  if (said.text.trim().split(/\s+/).length < REMARK_MIN_WORDS) return null;
  return [
    `The caller just said: "${said.text}"`,
    `If that gives a detail of the job, save it with ${TOOL.UPDATE} and say nothing until the result. Never save a remark about the caller or the call.`,
    "If it gives none, they're talking to you: reply to what they said, like a person would, in one short sentence. Don't brush it off, and don't tell them what you're there for.",
    `Then: ${state.ask}`,
    'If it gave no detail, start your reply with your answer to what they said. Two short sentences at most.',
  ].join('\n');
}

/**
 * The last line or two: what to do about what the caller just said.
 * `followUp` is the line to ask once the required question is answered, on
 * the first note of a turn only: the note after a save asks from a state
 * that has the answer in it.
 */
function liveRule(options: ActionNoteOptions, then: string, followUp?: NextQuestion, action?: string): string[] {
  if (options.answered) {
    return [`If they also gave another detail, save it with ${TOOL.UPDATE} first; otherwise ${then} now.`];
  }
  if (options.callerJustSaid) {
    // The transcript is known: one directive about these words, in place of
    // the conditional rules the model had to apply to audio it heard.
    return [
      `THE CALLER JUST SAID: ${quoteOf(options.callerJustSaid)}`,
      callerJustSaidRule(options.callerJustSaid, then, Boolean(options.beforeSave), followUp, Boolean(options.apologised), action),
    ];
  }
  if (options.beforeSave && followUp) {
    return [
      `This state does not include anything from what the caller just said. Not a detail? Answer it in one sentence FIRST, then ${ASK_REQUIRED}.`,
      // Saving stays the rule for every detail, in the words it has below.
      // Only the answer to the question asked is saved and followed up in
      // one reply; any other detail changes what comes next, and waits for
      // the result.
      `ANY detail (a yes or no counts): save it with ${TOOL.UPDATE} first and say nothing until the result.`,
      saveAndAsk(followUp, { but: true }),
    ];
  }
  if (options.beforeSave) {
    return [
      // Told only "do the required action", the model met "How are you
      // doing?" with "Could you tell me what kind of help you need?".
      `This state does not include anything from what the caller just said. Not a detail? Answer it in one sentence FIRST, then ${then}.`,
      // The save rule is last, because the last line wins. When the answer
      // rule was last, a live check met "I need a tow. My name is Mike and my
      // semi truck broke down on I-95." with "Sorry about that. Where are you
      // right now?" and saved nothing. A question is no longer left to this
      // line: once the caller's words are known the note is pinned again
      // quoting them. A yes or no is an answer: on a real call "Yes." was
      // heard three times, nothing was saved, and the question was asked again.
      `ANY detail (a yes or no counts): save it with ${TOOL.UPDATE} first and say nothing until the result.`,
    ];
  }
  // After a save the note before it, with the rule to answer the caller, is
  // gone. On a real call "So how's the weather over there?" was taken for a
  // detail, nothing new was saved, and the reply asked "Is it a tow, a flat
  // tire, or something else?" as if nothing had been said.
  return [`If what they just said needs a reply, answer it in one sentence FIRST, then ${then}.`];
}

/** A detail still needed, as the note lists it: "the location (asked once)". */
function neededLabel(need: { topic: Topic; asked: number }): string {
  const times = need.asked === 0 ? '' : need.asked === 1 ? ' (asked once)' : ` (asked ${need.asked} times)`;
  return `${TOPIC_LABEL[need.topic]}${times}`;
}

/**
 * The backend names one question; the model may take another. On real calls
 * every reply was held to the one pinned question, in the one pinned
 * wording, and a reply that asked for the next missing detail instead was
 * stopped half said. A person at a front desk asks what follows from what
 * they were just told.
 */
const OTHER_ORDER =
  'That is the usual next question. If another thing on the STILL NEEDED list follows better from what they just said, ask for that one instead, in your own short words. Never ask for something asked twice already, and never two things at once.';

/** Told to every reply that speaks first: the recorded acknowledgement is the only one. The scripted model reads this sentence too. */
export const NO_ACK_WORD = 'Do not open with an acknowledgement word ("Okay", "Got it", "Alright", "Sure").';

/**
 * Instructions for the one spoken reply to a caller's turn, when their words
 * may hold an answer and no line is known beforehand to follow it
 * (`speakFirstInstructions` is for when one is). The reply speaks and saves
 * nothing: the save is asked for straight after, in a reply of its own
 * (`saveAfterInstructions`). A model reply either speaks or saves; saved
 * first, the caller waited about three seconds for the words (real calls
 * 18120637, 57e0a497).
 *
 * `acked`: a recorded acknowledgement was played as their turn ended.
 */
export function speakThenSaveInstructions(state: IntakeSnapshot, said: CallerJustSaid | undefined, acked: boolean): string {
  const needed = state.needed ?? [];
  const first = needed[0] ? TOPIC_LABEL[needed[0].topic] : (state.topic ? TOPIC_LABEL[state.topic] : 'what you asked');
  const next = needed[1] ? TOPIC_LABEL[needed[1].topic] : null;
  // The acknowledgement is the gateway's to play, from a recording, as their turn ends or while the reply is
  // on its way. Said by the model as well, the caller heard two ("Okay." "Sure. Do you need a tow", d16a64b4).
  const open = acked ? `They have just heard a short acknowledgement from you: do not say another, start with the question itself. ${NO_ACK_WORD}` : `Start with their key word in two or three words if it helps ("A Civic."), or with the question itself. ${NO_ACK_WORD}`;
  return [
    said ? `The caller just said: ${quoteOf(said)} (a rough transcript: go by what you heard).` : 'The caller has just spoken. There is no transcript yet: go by what you heard.',
    'Do not call a tool in this reply: what they said is saved straight after it.',
    needed.length > 0 ? `Still needed, in order: ${needed.map(neededLabel).join('; ')}.` : '',
    next
      ? `If what they said gives ${first}: ${open} Then ask for ${next}, or for whichever other thing still needed follows best, in your own short words.`
      : `If what they said gives ${first}: say a short ack and nothing else; the next step follows by itself.`,
    `If it does not: answer anything they asked in one short sentence, then ask for it. ${state.ask}`,
    'One question at most. No apology. Nothing else.',
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * The saved values. The number they are calling from is not shown until it is
 * confirmed: shown, the model copied the caller ID into update_call_information
 * on a turn with no detail at all (the 12 Oct call, turn 1: "Can you help
 * me?", then "Nothing new was saved", a round trip and a filler). The
 * read-back carries the digits itself.
 */
function savedLines(state: IntakeSnapshot): string[] {
  const v = state.collected;
  // With its year once that is saved, so the model can see it is and does not send it again.
  const vehicle = [state.vehicleYear, v.vehicleMake, v.vehicleModel, v.vehicleType].filter(Boolean).join(' ');
  const saved = [
    v.serviceType && `Service: ${v.serviceType}`,
    v.location && `Location: ${v.location}${state.locationStatus === 'partial' ? ' (too vague)' : ''}`,
    vehicle && `Vehicle: ${vehicle}`,
    v.vehicleCondition && `Problem: ${v.vehicleCondition}`,
    typeof v.vehicleMovable === 'boolean' && `Can move: ${v.vehicleMovable ? 'yes' : 'no'}`,
    v.customerName && `Name: ${v.customerName}`,
    v.customerPhone &&
      `Callback number: ${state.phoneConfirmed ? `${v.customerPhone} (confirmed)` : "the number they're calling from (not confirmed yet)"}`,
    v.destination && `Destination: ${v.destination}`,
  ].filter((line): line is string => Boolean(line));
  return saved.length > 0 ? saved.map((s) => `- ${s}`) : ['- nothing saved yet'];
}

/**
 * The state note pinned before each reply. Built from the backend's snapshot,
 * so the model never has to work out priorities itself.
 */
export function buildActionNote(state: IntakeSnapshot, options: ActionNoteOptions = {}): string {
  const then = nextThing(state);
  const lines = ['CALL STATE', ...savedLines(state)];
  // Once. After that the model has said it; repeated, it is filler.
  if (state.acknowledgeUrgency) lines.push('The caller is in an urgent situation: acknowledge it briefly, once.');
  if (options.overlap) {
    // Heard, so never "I didn't catch that": on a real call "The sun rises."
    // was met with "Sorry, I didn't catch that". What to do about the words
    // themselves is the last line's job.
    // Two transcripts that disagree: neither is to be trusted over what the model heard, and a detail in either is one to save.
    const second = options.overlapOther
      ? ` (a second transcript has: "${options.overlapOther}"; the two disagree, so go by what you heard them say, and save any detail of the job that was in it)`
      : '';
    lines.push(
      `The caller said "${options.overlap}"${second} while you were still speaking, then heard you finish: you heard it, so never say you didn't catch it, and don't repeat what you said.`,
    );
  }
  if (options.alreadySaid) {
    // A question asked in the same breath as the save came before the
    // backend's next step: it is not to be asked again, nor followed by another.
    lines.push(
      /\?\s*$/.test(options.alreadySaid.trim())
        ? `You ALREADY SAID: "${options.alreadySaid}". That question came before the details were saved: don't ask it again or anything else until they answer.`
        : `You ALREADY SAID: "${options.alreadySaid}". Carry on; don't say it again in other words.`,
    );
  }
  if (options.acked) lines.push(ACK_HEARD);
  if (options.unheard) lines.push(unheardLine(options.unheard));
  if (options.answered) {
    lines.push(`The caller said "${options.answered}", and that answer to your question is saved: don't ask it again.`);
  }

  // Everything still to get, with how often each has been asked: the model may ask for any of them.
  const needed = then === 'ask the next thing' ? (state.needed ?? []) : [];
  if (needed.length > 0) lines.push(`STILL NEEDED, in order: ${needed.map(neededLabel).join('; ')}`);
  lines.push('', `REQUIRED ACTION: ${state.nextAction}`, state.ask);
  if (needed.length > 1) lines.push(OTHER_ORDER);
  if (state.readBack && state.readBackHeard !== undefined) {
    // The rest of a read-back the caller spoke over, word for word: handed
    // the whole list, the model starts again from the caller's name.
    lines.push(`To finish the read-back, say exactly: "${renderReadBackRest(state.readBack, state.readBackHeard)}"`);
  } else if (state.readBack) {
    // Word for word, as after a tool call. Given a list, the model phrased the
    // read-back itself on a real call and read the number as "+18174098408".
    lines.push(`To read the details back, say exactly: "${renderReadBack(state.readBack)}"`);
  }
  // Only what is settled: something still needed is never off limits, whichever comes first.
  const offLimits = state.doNotAsk.filter((topic) => !needed.some((need) => need.topic === topic));
  if (offLimits.length > 0) lines.push(`DO NOT ASK ABOUT: ${offLimits.map((t) => TOPIC_LABEL[t]).join(', ')}`);

  lines.push('');
  // An unanswered line from an earlier turn, unless it is the very line quoted last.
  const quoted = options.answered ? undefined : options.callerJustSaid?.text;
  if (state.callerSaid && state.callerSaid.text !== quoted) lines.push(CALLER_SAID[state.callerSaid.kind](state.callerSaid.text));
  // Named only where a question is what comes next, and only before the save.
  const followUp = options.beforeSave && then === 'ask the next thing' ? nextQuestion(state) : undefined;
  lines.push(...liveRule(options, then, followUp, state.nextAction));
  return lines.join('\n');
}

/** The note's line for a reply the caller never heard (`ActionNoteOptions.unheard`). */
export function unheardLine(said: string): string {
  return `The caller did NOT hear your last reply ("${said}"): it was stopped before any of it played. Never say you answered them or said it; if it answered something they asked, answer it now.`;
}

/** After a reply was stopped for asking about something that has to wait. */
export function redirectNote(asked: Topic, plan: NextActionPlan, heard = ''): string {
  // Told "the caller did not hear it" after they had heard most of it, the
  // model asked something new as if nothing had been said. A topic already
  // settled is not "to wait": the caller has answered it.
  const why = plan.settled.includes(asked)
    ? `${TOPIC_LABEL[asked]} is already settled, so do not ask about it again`
    : `${TOPIC_LABEL[asked]} has to wait`;
  const lines = [
    heard
      ? `The caller heard you begin "${heard}" before you were stopped: ${why}. Don't finish that question.`
      : `Your last question was stopped before the caller heard it: ${why}.`,
    `REQUIRED ACTION: ${plan.action}`,
    plan.ask,
  ];
  if (plan.action === 'CONFIRM_DETAILS' && plan.summary) lines.push(`To read the details back, say exactly: "${renderReadBack(plan.summary)}"`);
  return lines.join('\n');
}
