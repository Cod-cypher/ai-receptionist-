/**
 * The settings, waits, limits and fixed wordings of the cascade voice path
 * (`telephony/twilio/cascade-voice.gateway.ts`), moved from the gateway as they were.
 */

import type { IntakeSnapshot } from '../../conversation/intake';
import { ASK_PHRASINGS } from '../../conversation/next-action';
import { ETA_ANSWER, PRICE_ANSWER } from '../../conversation/ready-answers';
import {
  OPEN_DOOR_LINE,
  TAKE_YOUR_TIME_LINE,
  UNCONFIRMED_GOODBYE_LINE,
} from './cascade-prompt';
import { MISHEARD_LINES } from './hearing';
import type { Verdict } from './verdict';
import { wordHazard } from '../../conversation/risk';
import { PHONE_AGAIN_LINES } from './phone-words';
import { SERVICE_WHAT_LINES } from './service-words';
import { LEAVE_IT_LINE, MAKE_AND_MODEL_LINE, SIMPLE, askedLine, SLOW_DOWN_AGAIN, SLOW_DOWN_SORRY, askingLine, type AskedAbout } from './slow-down';
import { FILLER_LINES } from '../realtime/filler-bank';
import { READ_BACK_QUESTION, confirmedGoodbyeLine } from '../realtime/spoken-lines';
import { SPEECH_PROBABILITY } from '../realtime/turn-models';
import type { SoundIsolation } from './sound-isolation';

export interface CascadeSettings {
  /** How long a turn's reply waits for Deepgram's settled words after the turn ends. */
  wordsWaitMs: number;
  /** The caller's line is read while our detector is still deciding the turn has ended (`readAhead`). CASCADE_READ_AHEAD=off turns it off. */
  readAhead: boolean;
  /** The reply itself is begun in that same quiet, on the words so far (CASCADE_REPLY_AHEAD=on); kept at the turn's end if nothing changed. */
  replyAhead: boolean;
  /** An early reply's first sentence goes to the voice at once, and its audio is kept back until the sentence is approved (CASCADE_VOICE_AHEAD=on). */
  voiceAhead: boolean;
  /** A recorded "Mm-hm." in the pause of a caller whose answer is being waited out (CASCADE_LISTENING_SOUNDS=on). */
  listeningSounds: boolean;
  /** The same while Deepgram has stalled: it is being reconnected, and may yet answer. */
  stalledWordsWaitMs: number;
  /** How long a turn waits for the background read of the turn before it (brief: 1.5 s). */
  extractWaitMs: number;
  /** The most tokens a reply may run to. */
  maxReplyTokens: number;
  /**
   * Who leads the conversation (CASCADE_LEAD). clerk: the clerk's own lines, with a small model answering questions in
   * one sentence. model: one lead model writes the whole reply on every caller turn, and the clerk checks it.
   */
  lead: 'clerk' | 'model';
  /** The whole set of questions (`ConversationContext.allQuestions`): safety everywhere, the spare, the drop-off, the number read out. */
  allQuestions: boolean;
  /** The quiet since the caller's last speech that Smart Turn's "complete" waits for before the turn ends (CASCADE_TURN_HOLD_MS; 650 unless set, 0 for none). */
  turnHoldMs: number;
  /**
   * React first, then ask (CASCADE_REACT=on, `react.ts`): the reply model words a short reaction to what the caller said,
   * in the recorded acknowledgement's place, and the fixed lines that answer a feeling. Off: nothing is changed.
   */
  react: boolean;
  /**
   * A caller who chats or asks who they are talking to (CASCADE_SMALL_TALK=on, `small-talk.ts`): who it is, said by the
   * code; nothing off the subject passed to the team; and the clerk's question paced while they chat. Off: nothing is changed.
   */
  smallTalk: boolean;
  /**
   * The clerk's question while the caller chats (CASCADE_STAY_ON_QUESTION=on, `chatPace`): not on every reply, the same
   * question led back to, and given up after `stayNoJobAsks` hearings while no job is known (CASCADE_STAY_NO_JOB_ASKS) or
   * handed back to the usual rules after `stayJobHearings` once one is (CASCADE_STAY_JOB_HEARINGS). Off: the question
   * follows every reply, and one heard twice is set aside for the next, as before.
   */
  stayOnQuestion: boolean;
  stayNoJobAsks: number;
  stayJobHearings: number;
  /** How strongly sound that is not the caller is ignored (CASCADE_SOUND_ISOLATION: off, soft, medium, strong; sound-isolation.ts). */
  soundIsolation: SoundIsolation;
}

export const DEFAULT_CASCADE_SETTINGS: CascadeSettings = { allQuestions: true, wordsWaitMs: 1_200, stalledWordsWaitMs: 2_000, extractWaitMs: 1_500, maxReplyTokens: 160, lead: 'clerk', readAhead: true, replyAhead: false, voiceAhead: false, listeningSounds: false, turnHoldMs: 650, react: false, smallTalk: false, stayOnQuestion: false, stayNoJobAsks: 2, stayJobHearings: 3, soundIsolation: 'off' };

/** Model-led: the lead model checking the caller is safe, in its own words. */
/** The short safety question, for a caller stopped by a road. */
export const ROADSIDE_LINES: readonly string[] = [...(ASK_PHRASINGS['HANDLE_SAFETY:roadside'] ?? []), ...(ASK_PHRASINGS['HANDLE_SAFETY:waiting'] ?? [])];
/** After a read-back, when only a detail or two changed: those are said, and this is asked, never the whole list again. */
export const READ_BACK_CHANGE_QUESTION = 'Is everything else right?';
/** How long an acknowledgement waits for the line it goes with, from the words. Past it, a longer one that covers the wait. */
export const ACK_HOLD_MS = 700;
/** Plans whose reply closes or confirms: no "Mm-hm." before it (real call bcdd5768, before the goodbye). */
export const CONFIRMING = new Set(['CONFIRM_DETAILS', 'AWAIT_CONFIRMATION', 'CLOSE']);
export const capital = (line: string) => line.charAt(0).toUpperCase() + line.slice(1);
/** "No.", "My friend is bleeding." to the safety question: not "No, nobody's hurt." or "We're fine." */
export const notSafe = (words: string) =>
  /^(?:no|nope|not really)\W*$/i.test(words.trim()) ||
  /\b(?:not|isn'?t|aren'?t) (?:all )?(?:okay|ok|safe|fine|all right|alright)\b/i.test(words) ||
  ['a possible injury', 'fire or fuel risk'].includes(wordHazard(words) ?? '');
export const SAFETY_SAID = /\b911\b|\b(?:are|is) (?:you|everyone|everybody)(?: all)? (?:okay|ok|safe|all right|alright|hurt|injured)\b|\bsomewhere safe\b|\bsafe (?:place|spot|distance)\b|\b(?:out|clear) of (?:the way of )?traffic\b|\banyone(?:'s| is) (?:hurt|injured)\b/i;

/** No caller audio for this long, with nothing playing or on its way: "Still there?" (as on the realtime path). */
export const NO_INPUT_MS = 7_000;
/** The same after the caller asked for a moment. */
export const PATIENT_NO_INPUT_MS = 25_000;
/** A filler covers the wait for a reply this long after the turn ended. */
export const FILLER_AFTER_MS = 1_100;
/** A filler is played only after this much quiet from the caller. */
export const FILLER_QUIET_MS = 300;
/**
 * A question of the reply's waits this long past the moment it is ready for the read of the caller's details,
 * then is checked against the plan as it stands (brief A). Not when this answer may finish the details: then it
 * waits for the read, so the read-back is never overtaken by a question.
 */
export const QUESTION_WAIT_MS = 300;
/** A sentence of the reply that only acknowledges, said after a recorded acknowledgement: not said twice. */
export const ACK_ONLY = /^(?:got it|okay|ok|alright|all right|thanks|thank you|great|sure|perfect|understood)[.!,]*$/i;
/** Nothing heard of a reply this long after the turn ended: a stall line, and the reply is waited for again. */
export const REPLY_STALL_MS = 5_000;
/** Stall lines before the call is given up as a failure. */
export const REPLY_STALL_LIMIT = 3;
/** The goodbye is heard out, or the line is closed this long after it was begun. */
export const GOODBYE_LIMIT_MS = 20_000;
/** A stream that does not say which call it is closes after this long. */
export const STREAM_START_TIMEOUT_MS = 10_000;
/** What Twilio sends at once, at most. */
export const STREAM_MAX_PAYLOAD_BYTES = 64 * 1024;
/** Our detector ends turns: a sound over a reply that went on longer than this was talked over (as with AI_REALTIME_ENDPOINT=own). */
export const OWN_TALKED_OVER_MS = 700;
/** The caller's recent frames kept: for Silero, and for a new transcriber connection. */
export const FRAMES_KEPT = 500;
/** What a new transcriber connection is sent first, from the audio just before it. */
export const STALL_REPLAY_MS = 1_500;
/** The most audio a connection opened again is sent, back to where the stalled one got to; a little before that point. */
/** Whole read-backs a call may hear: the first, and one after each of two corrections. */
export const READ_BACK_LIMIT = 3;
/** Times a call is asked what to change in the read-back: a third no after two tries ends it as the limit above does. */
export const READ_BACK_NO_LIMIT = 2;
export const STALL_REPLAY_MAX_MS = 6_000;
export const STALL_REPLAY_MARGIN_MS = 300;
/** How often the transcriber's health is looked at, and journalled. */
export const STT_HEALTH_MS = 1_000;
/** The end-of-call pass is given this long; past it, the lead stands as saved turn by turn. */
export const END_OF_CALL_MS = 25_000;
/** Deepgram stalled this long and still not back: the call cannot hear, and ends with a callback. */
export const STALL_GIVE_UP_MS = 8_000;
/** A transcriber connection that went down is opened again at most this often. */
export const REVIVE_EVERY_MS = 3_000;
/** A turn with this much voice and no words was someone speaking, not a noise. */
export const UNHEARD_SPEECH_VOICED_MS = 500;
/**
 * A stop is provisional (Part 3, 9 December 2026): the sound that stopped a reply is confirmed as the caller taking
 * the floor only when words arrive for it, or its voice lasts this long. Chosen from the audio rehearsal of the seven
 * journalled cascade calls: every wordless sound that stopped a reply held Silero's voice for 416 to 1,152 ms (a
 * breath, a cough, a word from the room), and nothing with no words went longer but one 4.8 s stretch of speech the
 * transcriber lost. Under it, with no words, the cut reply is said again.
 */
export const CUT_CONFIRM_VOICED_MS = 1_500;
/** A reply stopped by a sound no turn came of: looked at this long after the stop, and said again if nobody spoke. */
export const CUT_CHECK_MS = 1_500;
export const CUT_CHECK_LIMIT = 4;
/** A half answer held for more that never came is answered this long after it was held. */
export const FRAGMENT_RESCUE_MS = 3_000;
/** A cut reply is said again only this soon after it was stopped. */
export const CUT_KEPT_MS = 10_000;
/** Sound isolation (soft and up): a reply stopped by a wordless sound is said again however long the sound went on, so it is kept, and looked at, for longer. */
export const CUT_KEPT_ISOLATED_MS = 20_000;
export const CUT_CHECK_ISOLATED_LIMIT = 12;
/**
 * Silero's score at and over which a frame is voice for the stop-talking decision (item 8b). The made noises of the
 * rehearsal (cough, door, road, wind, engine) never scored over 0.13; a passing truck reached 0.88, for under 200 ms;
 * every stretch of real speech sat at 0.97 to 1 throughout.
 */
export const VOICE_P = SPEECH_PROBABILITY;
/** Silero windows looked back over for that: the latest may be one window behind the frame. */
export const VOICE_LOOKBACK_MS = 130;
/** How long a turn whose first guess is unsure waits for the understanding's verdict, from when it was asked for (measured on 46 requests of the replays: median 0.83 s, nine in ten within 1.1 s). */
export const VERDICT_WAIT_MS = 1_300;
/** Deepgram this far past the turn's last speech, or past its end, has worked through all of it: it is not stalled. */
export const KEEPING_UP_MS = 700;
/** ...and its words are about the turn to its end, give or take this: not half of it, with the rest never sent (fuzz seed 587). */
export const WORDS_SHORT_MS = 500;
/** A filler waits this long again for a verdict that is not in. */
export const FILLER_RECHECK_MS = 300;
/** Sounds of thinking for a question. Not "Good question.": said to a complaint it was a taunt (real call 6ab9104e). */
export const QUESTION_FILLERS: readonly string[] = FILLER_LINES.question.filter((line) => line !== 'Good question.');
/** An acknowledgement that opens a line, alone in its sentence: dropped when a filler has just been heard. */
export const LEADING_ACK = /^(?:Got it|Okay|Alright|Thanks|Right|Mm-hm)[.,!]\s+(?=\S)/;
/** Speech windows of Silero's kept, for where to start a new transcriber connection. */
export const SPEECH_ENDS_KEPT_MS = 15_000;
/**
 * Deepgram has not yet worked through a turn's audio when its words are due: they are late, not missing, and are
 * waited for this much longer (the filler covers the wait). Real call df64611e: "I didn't catch that" was said twice in
 * its first 18 s.
 */
export const LATE_WORDS_MAX_MS = 2_500;
/** How often the wait for late words looks again at how far Deepgram has got (its empty results move it on, and wake nothing). */
export const LATE_WORDS_POLL_MS = 100;
/** How long the line is kept open after a goodbye the caller spoke over, for their last words to be read. */
export const LAST_WORDS_WAIT_MS = 4_000;
/**
 * How much longer a turn that answers a question people stop and think over (`THOUGHT_OVER`) waits, from the turn's
 * end, for the caller to go on, when the answer is not whole (audit, LONG RUN item 10; the old path's patience,
 * AI_REALTIME_PATIENCE_MS=600, real call 40098d72: "I am in 70", a pause, "Second Street on Broadway Avenue").
 */
export const PATIENCE_MS = 600;
/** The same wait, counted from their last sound: a turn that ended on a long quiet has had most of it already (real call ef773841: 1.5 s of quiet, then 0.65 s more). */
export const PATIENCE_FROM_SOUND_MS = 1_200;
/** From the end of a turn whose words end on a comma, how long the caller has to go on before it is answered as it is. */
export const COMMA_WAIT_MS = 2_000;
/** A sound shorter than this written as one or two words is a click, not a word (the old path's BLIP_VOICED_MS, real call 116f03e7). */
export const BLIP_VOICED_MS = 120;
/** A stretch of sound shorter than this, with no word in it, is not the caller going on (`blipEnded`). "No" takes longer to say. */
export const NOISE_BLIP_MS = 200;
/** Times a number that did not come through is asked for again in other words; then the plan's own question, whose asks are counted. */
export const PHONE_AGAIN_LIMIT = 2;
/** The goodbye that fits the record: "You're all set" only after the caller's yes to the read-back (real call 1cb61224). */
export const goodbyeLine = (state: IntakeSnapshot | undefined): string => (state?.unconfirmed ? UNCONFIRMED_GOODBYE_LINE : confirmedGoodbyeLine(state));
/** Times the number is asked for again at the read-back, before the team is left to confirm it. */
export const NUMBER_TRIES = 2;
/** Another detail named beside the number. */
export const OTHER_DETAIL = /\b(?:name|road|street|avenue|address|location|place|car|truck|van|suv|vehicle|model|tow|winch)\b/i;
/** "Still there?" said with no count from the intake (its save failed): after this many, the call is let go. */
export const SILENCE_CHECKS_WITHOUT_INTAKE = 2;
/** An apology, by its words: said at most once a call. */
/** A no with nothing else in it. */
export const BARE_NO = /^(?:(?:no|nope|nah|not?|sir|ma'am|i (?:didn'?t|did not)(?: say that)?|that'?s not (?:it|right)|it'?s not)\b[\s,.!]*)+$/i;
export const APOLOGY = /\b(?:sorry|apologi[sz]e|apologies|my bad)\b/i;
/** The question each detail is first asked with, for telling a whole answer to it (`thinkingItOver`; as the old path's). */
/**
 * Every line the clerk leads with that is always the same words (LONG RUN item 14): recorded once in the call's
 * voice and played from the bank. A wording with a name, a road or a vehicle in it ({road}, {vehicle}) is voiced live.
 */
export const CLERK_LINES: readonly string[] = [
  ...Object.values(ASK_PHRASINGS)
    .flat()
    .filter((line) => !line.includes('{')),
  ...SERVICE_WHAT_LINES,
  ...PHONE_AGAIN_LINES,
  ...Object.values(MISHEARD_LINES),
  ETA_ANSWER,
  PRICE_ANSWER,
  ...Object.values(SIMPLE).flatMap((one) => [one.ask, one.again, one.alone].filter((line): line is string => Boolean(line))),
  LEAVE_IT_LINE,
  SLOW_DOWN_SORRY,
  SLOW_DOWN_AGAIN,
  ...Object.values(SIMPLE).flatMap((one) => [askingLine(one.about), askedLine(one.about)]),
  MAKE_AND_MODEL_LINE,
  READ_BACK_QUESTION,
  TAKE_YOUR_TIME_LINE,
  OPEN_DOOR_LINE,
];
/**
 * The most a detail turn's question waits for the turn's details to be saved (item 12: the question is chosen after
 * them). The acknowledgement is heard meanwhile; past this, the question is chosen on what is saved by then.
 */
export const CLERK_READ_WAIT_MS = 2_500;
/** More, when the read is late: without it the clerk would plan from the rules alone. */
export const CLERK_READ_MORE_MS = 2_500;
/**
 * The most the model's one sentence may take after the turn's words are in, across a failure, a refusal and their
 * retries (fuzz seed 731: a failed request, then a slow one refused, then a slow retry left "My name is Jacob."
 * unanswered for 8.2 s). Past it the request is let go and the clerk's own line is said with "Okay." before it.
 */
export const MODEL_DEADLINE_MS = 3_000;
/** Kinds of caller line the reply model answers (item 13): everything else is the clerk's. */
/** The verdict's kind as the reply model's note names kinds of line. */
export function noteKind(verdict: Verdict): 'question' | 'complaint' | 'small_talk' | 'line_check' {
  if (verdict.kind === 'question' || verdict.kind === 'complaint' || verdict.kind === 'line_check') return verdict.kind;
  return 'small_talk';
}
export const ASK_OF_TOPIC: Partial<Record<AskedAbout, string>> = {
  year: 'ASK_VEHICLE_YEAR',
  service: 'ASK_SERVICE_TYPE',
  location: 'ASK_LOCATION',
  vehicle: 'ASK_VEHICLE',
  condition: 'ASK_VEHICLE_CONDITION',
  movable: 'ASK_VEHICLE_MOVABLE',
  name: 'ASK_CUSTOMER_NAME',
  callback_number: 'CONFIRM_CALLBACK_NUMBER',
};
/** Plans counted when put, not when heard, whose count is taken back when the caller talked over them. */
export const UNHEARD_TAKEN_BACK = new Set(['HANDLE_SAFETY', 'AWAIT_CONFIRMATION']);
