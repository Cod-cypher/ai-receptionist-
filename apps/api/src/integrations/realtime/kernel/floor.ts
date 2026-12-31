/**
 * The floor of a live call: one machine of the call kernel. Who is speaking,
 * and what happens when the caller speaks over the receptionist. Pure:
 * `step(state, event)` gives the next state and what the shell must do about
 * it. No sockets, no clock, no awaits, no logging.
 *
 * What it keeps. OpenAI says when the caller starts and stops speaking. Each
 * frame of their audio, 50 a second, comes here as its loudness. From the two
 * the floor decides, when the caller makes a sound while the receptionist is
 * talking, which of three things it was:
 *
 *  - a short sound, talked straight through: nothing stops;
 *  - a word or two: playback is paused once the sound has gone on, and carries
 *    on from where the caller stopped hearing when they go quiet;
 *  - the caller taking the floor: the reply is given up.
 *
 * The watch over one such stretch of sound is a hold (`HoldState`): watching,
 * then paused, then resumed and watching again in case they were only drawing
 * breath. The floor also keeps how loudly this caller speaks (so a soft voice
 * still counts over a reply), when they last made a sound (so the wait for a
 * reply can be measured from it), and the turns they spoke over a reply that
 * carried on, until the caller has heard the rest of it.
 *
 * The voice gateway (realtime-voice.gateway.ts) is its shell: it holds the
 * state and the timers, sends the events and carries out the effects. The
 * machine took the place of the gateway's own barge-in code and does what
 * that code did, to the frame and the millisecond, the oddities included: see
 * KEPT AS THE GATEWAY HAD IT below.
 *
 *
 * WHERE THE FLOOR ENDS AND THE REPLY BEGINS
 *
 * The floor decides what the caller did: interrupted, was talked through, was
 * paused for, was talked over. It asks playback to pause, carry on or stop,
 * and records what it decided. Whether to reply to the caller, and with what,
 * is not the floor's.
 *
 * A turn spoken over a reply that carried on is not answered at once: the
 * caller has to hear the rest first, and their words have to be known. That
 * waiting is the floor's (`overlap.check`): it is a question of who is still
 * speaking and what has been heard, and it looks at no word the caller said.
 * When the wait is over the floor hands the turns on (`overlap.heard`), and
 * everything after that belongs to the reply, which is still the gateway's:
 * reading the words, asking the judge or the word lists whether they need a
 * reply (`overlapHeard`, `judgeOverlap`, `settleOverlap`), and asking for one
 * or not (`noReplyNeeded`, `startTurn`). An ordinary turn is handed on the
 * moment it ends (`turn.start`).
 *
 *
 * THE SHELL COMES BACK, FOUR TIMES
 *
 * The gateway's methods called one another and read the call's fields as
 * they went. A step cannot: its effects are carried out after it, and whatever
 * they lead to reads the state the step left. So wherever the gateway changed
 * a field after calling out, or needed an answer from another concern in the
 * middle of a method, the work is two steps, and the shell comes back:
 *
 *  - `playback.resume` → the playback machine's `resume.done { resumedMs }`
 *    comes back as the event `resume.done`. Only then is the resume recorded
 *    (HOLD_RESUMED carries how much audio was sent again) and the idle check
 *    asked for.
 *  - `playback.stop` → the `reply.settled` effects of that stop come back as
 *    the event `stop.done { stopped }`. Only then is the interruption recorded
 *    (AI_INTERRUPTED carries what the caller heard of the reply it cut).
 *  - `settle.due` → `{ type: 'settle' }`. When the end of the caller's speech
 *    or of their turn ended a hold by resuming, the gateway dropped the hold
 *    only after the resume and its idle check were done, and that idle check
 *    found the hold still there (it is why an overlap waiting behind it is
 *    not answered then). So the hold stays in the state until `settle`.
 *  - `overlap.due { waited }` → `{ type: 'overlap.check', waited, ... }` with
 *    what the floor needs to know of the rest of the call. Always the last
 *    effect of its step.
 *
 * For this to hold the shell must store the new state before it carries out
 * any effect, carry the effects out in the order given, and start every step,
 * a nested one included, from the stored state (the other machines ask the
 * same).
 *
 * A pause needs no second step, though the gateway paused in the middle of
 * its methods too. A player that reports marks from inside a `clear` (the
 * eval's and the simulator's do) can bring the idle check round while a
 * `playback.pause` is being carried out. In judgeHold the hold was marked
 * paused before playback was, so that check finds what the step left. At a
 * speech onset and at `reply.begins` the gateway made the hold after the
 * pause, and here it is in the state already. An onset pauses only while a
 * reply is being generated and nothing is playing, and a reply's first audio
 * comes while it is being generated: the idle check stops at the reply being
 * generated before it looks at the hold. The one way round that is audio
 * that comes under no response at all (the model does not send any), with
 * everything else heard out inside the clear: the idle check then stops at
 * the hold, where the gateway's found none yet and went on. It was looked for
 * with a probe on the gateway's tests, the recorded calls and a thousand
 * fuzzed ones, and did not happen once.
 *
 *
 * HOW THE GATEWAY USES IT (realtime-voice.gateway.ts)
 *
 * The call's session holds one `FloorState`, beside the playback and
 * transcript machines' states. `toFloor` sends an event and `afterFloor`
 * carries out each effect, in the order given (a frame goes through
 * `stepFloor`, with its event built whole). The gateway keeps the two timers'
 * handles, by name (`floorTimers`), and nothing else of the floor: every
 * field it used to hold for it is in the state (`callerSpeaking`,
 * `speechBeganAt`, `voice`, `ear`, `lastVoicedAt`, `lastSoundAt`,
 * `endpointMs`, `endpoints`, `hold`, `overlapPending`, `overlapUnheard`,
 * `deferredTurns`, `deferredTimer`, `pauses`). `unheardTurn` is not here:
 * it is the reply machine's (reply.ts).
 *
 * The events, and where each is sent from:
 *   frame              handleMessage, for each media frame, once it has been
 *                      measured, journalled and passed to the model and the
 *                      live transcriber. `playing` is the playback machine's
 *                      `isPlaying`, which is a count and not a walk.
 *   speech.started     the model's onSpeechStarted, with `isPlaying` and
 *                      whether a reply is being generated.
 *   speech.stopped     the model's onSpeechStopped, with its measure of the
 *                      speech.
 *   reply.begins       forwardAudio, before the audio goes to the playback
 *                      machine: when `isCallerTalking` and not `isHeld`, the
 *                      call is not closed, the response under way has not
 *                      been dropped, and the playback machine has no audio of
 *                      the message yet (`itemOf(...)?.bytesReceived`, read as
 *                      none for a message it does not know).
 *   reply.sent         afterPlayback, on `audio.send`, while
 *                      `spokeOverSilence` and for a message of the model's.
 *   caller.turn        callerTurn, last, stamped with the turn's end
 *                      (`turnEndedAt`), once the turn is counted and its line
 *                      has its place in the transcript.
 *   timer.fired        a timer armed for `timer.arm`, which the shell forgets
 *                      as it fires.
 *   resume.done        after `playback.resume`: what the playback machine's
 *                      `resume` answered (`resume.done { resumedMs }`).
 *   stop.done          after `playback.stop`: the `reply.settled` effects of
 *                      the stop, in order, each with whether its response read
 *                      the details back and the ask it was counted as.
 *   settle             on `settle.due`.
 *   overlap.check      answerDeferred: on `overlap.due`; from checkIdle, when
 *                      `overlapsWaiting`; and when the transcript machine
 *                      gives the words of a turn that `isOverlap` (read
 *                      before anything else is done about the words).
 *                      `wordsKnown` is the transcript's `transcribed` for
 *                      every one of `overlapKeys`.
 *   wait.over          afterPlayback, on a `timing.replyReached` that was
 *                      measured from the last sound; stillThinking;
 *                      nothingSaid. Not noReplyNeeded, which leaves it.
 *   teardown           finish, with the call's other timers let go.
 *
 * The effects, and what the gateway does for each:
 *   quiet.clear        `clearNoInputTimer`.
 *   timer.arm          `this.timer(session, name, ms, ...)`: the firing is
 *                      journalled under the name, as the gateway's own was.
 *   timer.clear        clears the timer of that name and forgets it.
 *   playback.pause     `pausePlayback`: the playback machine's `pause`, and
 *                      its `rewind` once Twilio is cleared, which is between
 *                      the gateway and that machine.
 *   playback.resume    the playback machine's `resume`, with the call's
 *                      `turnEndedAt` and `turnReplies`; then `resume.done`.
 *   playback.stop      `stopSpeaking(session, 'interrupted')`, which cancels a
 *                      reply under way and sends the playback machine its
 *                      `stop`; then `stop.done`.
 *   trail              `logEvent`, which stamps the caller turn. The log
 *                      lines that went with HOLD_RESUMED and TALKED_OVER are
 *                      written from the payload.
 *   operation          `applyIntakeOperation(businessId, callId, op)`, in the
 *                      call's queue.
 *   ask.unheard        `takeBack`. Whether it was taken back already is
 *                      takeBack's to know.
 *   idle.check         `checkIdle`.
 *   turn.measured      starts the turn's timing with the last sound, and has
 *                      the turn before recorded.
 *   settle.due         sends `settle`.
 *   overlap.due        answerDeferred. For a turn just ended (`waited` false)
 *                      the filler armed for the turn before is let go first.
 *   overlap.heard      `overlapHeard`: the words are read, and the judge or
 *                      the word lists say whether they need a reply.
 *   turn.start         `startTurn`. With `unheard`, the turn is first noted
 *                      as one that ended over a reply never heard
 *                      (`unheardTurn`).
 *
 * The gateway returned from callerTurn before the hold when the call was
 * closed or had no ids. The floor knows the first from `teardown`. The second
 * cannot happen: the model's callbacks exist only once the call has its ids.
 *
 * What the rest of the call reads, it reads through the selectors at the
 * foot of this file; each says which field of the gateway's it was. On the
 * path of a frame nothing is read but `isPlaying`.
 *
 * What the floor is told by the other concerns, all of it on its events:
 *   playback      `isPlaying`; `resume.done`; the `reply.settled` effects of a
 *                 stop; `timing.replyReached`.
 *   transcript    `transcribed(key)` for each overlap waiting; `caller.words`
 *                 as the moment to look again.
 *   reply         `responding` and `toolsRunning`; which stopped replies were
 *                 a read-back or a counted ask; that a turn gets no reply
 *                 (`wait.over`); the idle check as a moment to look again.
 *
 *
 * WHAT A FRAME COSTS
 *
 * A frame comes 50 times a second, and takes no walk over anything that
 * grows with the call: the noise floor is read from the last 50 quiet frames
 * and the caller's level from the last 250 they spoke alone, as the gateway's
 * gauges read them. The gauges' arithmetic is the same code as before
 * (speech-gauge.ts). What is new is that the state is not written into: each
 * frame makes its event, a copy of the top of the state, the step's result
 * and its list of effects, and one more copy for a hold while one is on. Four
 * or five small objects that do not outlive the frame.
 *
 *
 * KEPT AS THE GATEWAY HAD IT
 *
 * Each of these looks like a fault and is what the gateway did before the
 * machine took its place. They were kept so that it could, without changing a
 * recorded call, and each has a test that names it. The names in brackets
 * are the gateway's methods as they were.
 *
 *  - `overlapPending` is set by every resume and cleared only by the next
 *    caller turn. A caller who is paused for, judged brief, and then keeps
 *    talking until the reply is given up has interrupted; their turn is still
 *    handled as a brief overlap: it waits for its words and may be judged to
 *    need no reply. (endHold, callerTurn)
 *  - A hold begins whenever a reply is under way, and `nothingHeard` says only
 *    that nothing was playing at that moment. A caller who has heard half a
 *    reply and speaks in a gap between two chunks of it is held as if they
 *    had heard none. (interrupt)
 *  - Watching after a resume with nothing playing, the reply is never paused
 *    again. Once 650 ms have counted as voice the reply under way is given
 *    up, with `holdMs` counted from the first sound of the stretch; when
 *    nothing was left to stop, nothing is recorded of it. (judgeHold)
 *  - TALKED_OVER gives the voiced time of the last burst only: the count is
 *    started again at each resume and after each quiet stretch, while
 *    `spokenMs` is OpenAI's measure of the whole stretch. (speechStopped)
 *  - When the end of the caller's speech drops a resumed hold, nothing looks
 *    again at an overlap that was waiting behind it; and the idle check that
 *    found it waiting did not start timing the quiet. It waits for the next
 *    mark, turn or transcript. (speechStopped, checkIdle, answerDeferred)
 *  - An overlap whose 1.5 s wait for its words runs out while the reply is
 *    still playing is not answered then, and the wait is forgotten: the next
 *    look starts another 1.5 s. (answerDeferred)
 *  - `lastSoundAt` is spent when the reply goes out or the turn is found to
 *    be a noise or a sound of thinking, not when an overlap is found to need
 *    no reply. It then stays until the next turn is measured. (noReplyNeeded)
 *  - A message stopped before any of its audio came (its words ran ahead and
 *    broke a rule, or the caller took the floor) still begins a hold when its
 *    first audio arrives late over a caller who is talking: Twilio is cleared
 *    and the hold is judged, though none of that message will play. The shell
 *    passes over a message whose response was dropped, not one that was
 *    stopped. (forwardAudio)
 *
 * These that were kept at first have since been put right, in the gateway and
 * here in step:
 *
 *  - A reply the caller had heard none of could not be interrupted: it was
 *    held until they stopped, however long they talked, and then played. It
 *    was carried on when the longest pause ran out, even while they were still
 *    talking. Now it is held while they talk, and given up when they stop if
 *    BARGE_IN_VOICED_MS of it was voice, unless it is saving (real call
 *    40098d72).
 *  - A turn that ended a hold still judging had the audio held back sent as
 *    its own reply, 0 ms after it. The playback machine now takes only a reply
 *    begun since the turn ended for the one it waits for (`replies`).
 *  - A turn the caller finished over a reply they had heard nothing of, with
 *    nothing of it there to send when they stopped, was put aside as a brief
 *    overlap of it: no state read, no filler, no ack, until that reply and
 *    whatever followed it were over. It is handed on as an ordinary turn
 *    (`turn.start { unheard }`), unless audio of the reply went out before the
 *    turn ended (`reply.sent`). When the reply had audio to send as they
 *    stopped, it is sent and the turn is still an overlap of it: "Hello?" was
 *    the caller reacting to the silence, and hearing the reply answers it.
 *  - A reply whose first audio came while the caller was already talking was
 *    not held: no speech onset had found it playing or being generated. A
 *    hold is now made as it begins (`reply.begins`, `begunOver`), held back
 *    from that instant and judged by the gauge as a hold on a reply being
 *    heard: it plays when they go quiet and is given up when they go on.
 *    OpenAI's measure of their speech, which began before the reply, decides
 *    nothing for such a hold, and a reply over which they made no sound at
 *    all leaves their turn an ordinary one.
 */

import { CallEventType } from '@towai/shared';

import { feedGauge, feedVoiceLevel, gaugeFloor, gaugeHavingHeard, newGauge, newVoiceLevel, type GaugeState, type VoiceLevelState } from '../../audio/speech-gauge';
import { bytesToMs, heardPortion } from './playback';

/**
 * Voiced caller audio, after speech onset, that makes an interruption real:
 * the reply is stopped, and what they said is answered. A sound shorter than
 * this ("mm-hm", "okay") is paused for and the reply carries on. (The gateway
 * hands this one and the next two on from here, where its own copies were.)
 *
 * It was 650, so that "Yes, yes" did not stop a reply. On a real call
 * (57e0a497) "Yeah, how's it going?" was 500 ms of voice: the reply paused,
 * took their breath for the end of a brief sound, played its last 1.3 s, and
 * only then was the caller answered. Someone who says half a second of words
 * over the receptionist has taken the floor.
 */
export const BARGE_IN_VOICED_MS = 450;
/**
 * The same, for what is decided when the caller STOPS: whether a reply they had heard none of is given up, and
 * whether OpenAI's measure of their speech (which counts the quiet around it) makes an interruption. Left at
 * the older figure: "Hello?" said into the silence before a reply is about half a second of voice, and the
 * reply it was waiting for must still be played.
 */
export const UNHEARD_GIVEN_UP_VOICED_MS = 650;
/**
 * Voiced caller audio, after speech onset, before playback is paused at all.
 * A person talks straight through a shorter sound: on a real call (5176f4be)
 * 200 ms of it put a 605 ms hole in the middle of the safety line. The pause
 * comes here, and not only at an interruption, because on a speakerphone the
 * receptionist's own voice can come back as caller speech: pausing stops the
 * echo, and the reply then carries on. Played through all the way to
 * BARGE_IN_VOICED_MS, the receptionist would cut itself off.
 */
export const PLAY_THROUGH_VOICED_MS = 300;
/**
 * Voiced sound on the line, with nothing of the receptionist's playing, that
 * is taken for the caller making sound NOW, whatever OpenAI has said so far.
 * OpenAI's word that they have begun to speak comes about 400 ms after they
 * began (measured on seven real calls); the audio is here at once. On a real
 * call (ada4611e) a reply was asked for 330 ms into the caller's next
 * sentence, and a recorded "Alright." was played 160 ms into another: both
 * times the line had been loud since they began, and nothing looked at it.
 * A click is two or three frames, and is not this.
 */
export const SOUNDING_VOICED_MS = 120;
/** Quiet this long ends one unbroken stretch of the caller's voice (`turnRunMs`): longer than the gaps inside a word, far shorter than the gap between two sounds. */
export const TURN_RUN_GAP_MS = 100;
/** Quiet after a shorter burst that lets the receptionist carry on. */
export const HOLD_RESUME_SILENCE_MS = 300;
/** Longest the receptionist stays paused while the caller's speech is being judged. */
export const HOLD_MAX_MS = 1_200;
/**
 * OpenAI's measure of caller speech, past which a reply that carried on is
 * recorded as having talked over them. It counts the padding before speech
 * and the silence after it, near 800 ms together: a "yes" measures about 1 s.
 */
export const TALKED_OVER_MS = 1_500;
/**
 * The longest a turn can take to be ended after the caller's last sound and
 * still be measured. Past this the last sound heard was not the end of this
 * turn's speech (a caller too quiet for the gauge), and the figure would be
 * wrong rather than large.
 */
export const ENDPOINT_MAX_MS = 10_000;
/** Once the caller has heard the rest, how long a brief overlap waits for its words before it is handed on anyway. */
export const OVERLAP_TRANSCRIPT_WAIT_MS = 1_500;

/** The timer that ends the judging of a hold. */
export const HOLD_TIMER = 'hold';
/** The timer that gives up waiting for the words of an overlap. */
export const DEFERRED_TIMER = 'deferred';
/** The timers this machine arms, each by the name its firing comes back under. */
export type FloorTimer = typeof HOLD_TIMER | typeof DEFERRED_TIMER;

/**
 * Caller speech began while the receptionist was talking. The reply plays on
 * through a short sound; once the sound has gone on, playback is paused until
 * it is judged.
 */
export interface HoldState {
  /** When the sound began, or when playback was paused again after a resume. */
  readonly startedAt: number;
  /** The caller's audio since then; started afresh at a resume, and after each quiet stretch while watching. */
  readonly gauge: GaugeState;
  /** The `hold` timer is running. */
  readonly timer: boolean;
  /**
   * Playback was stopped for this speech: it went on past
   * PLAY_THROUGH_VOICED_MS, or the caller had heard nothing of the reply.
   * Until then the hold only watches, and the reply is sent as it arrives.
   */
  readonly paused: boolean;
  /** When playback was stopped, so the trail gives the length of the gap the caller heard and not of the whole watch. */
  readonly pausedAt: number | null;
  /** Judged brief and the reply carried on; the gauge now watches for the caller carrying on after all. */
  readonly resumed: boolean;
  /**
   * All that was playing when they began was a sound of listening (a filler,
   * the ack for a save): nothing said to them, so nothing their speech can
   * be an answer to or an interruption of. The hold still keeps a reply from
   * starting over them; the turn it ends on is an ordinary turn, not words
   * put aside until the caller has heard the rest.
   */
  readonly listeningOnly?: boolean;
  /**
   * The hold was begun on the gateway's own ear, with OpenAI not having said
   * the caller is speaking (`replyBegins`, when the line is loud): the reply
   * is kept from starting over the sound, but it is not given up for it. A
   * sound is the caller taking the floor only if a turn of theirs follows,
   * and only OpenAI makes turns. On a real call (c2f3acef) a second of sound
   * from the caller's side as the read-back began was taken for them taking
   * the floor; the read-back was given up, OpenAI had heard no speech, so no
   * turn followed and nothing asked for another reply: nine seconds of
   * nothing, until the caller said "Hello?". Until OpenAI says they are
   * speaking (`speechStarted`) the hold can only end by the reply being
   * said: when the line goes quiet, or when the hold has run its time.
   */
  readonly unconfirmed?: boolean;
  /**
   * The reply was said after such a hold, and this hold watches it: the
   * sound that began it is still not speech by OpenAI's account. Until it is
   * (a speech onset begins a hold of its own), the reply is not stopped for
   * that sound again: a line with a steady noise on it would otherwise have
   * every reply played a third of a second at a time.
   */
  readonly earOnly?: boolean;
  /**
   * Nothing was playing when they spoke: the reply was still being generated.
   * It is held while they talk. After a short sound it is played once they
   * stop: cancelling it would only lengthen the silence they are reacting to
   * ("Hello?"). If they plainly took the floor (BARGE_IN_VOICED_MS of voice)
   * it is given up when they stop, unless it is saving (`speechStopped`): it
   * was made for less than they have now said. On
   * a real call (40098d72) "I am in 70" was answered, the caller went on
   * "Second Street on Broadway Avenue" before any of the reply had played, and
   * the reply, kept, asked them for a cross street once they stopped; their
   * answer was replied to 6.4 s later.
   */
  readonly nothingHeard: boolean;
  /**
   * The hold was made as a reply's first audio came, with the caller already
   * talking (`reply.begins`). It is judged as a hold on a reply being
   * heard, by the gauge alone: OpenAI's measure of their speech began before
   * the reply did, and says nothing of how long they talked over it.
   */
  readonly begunOver: boolean;
  /**
   * Sound isolation (`FloorOptions.wordsToStop`), and absent without it.
   * `since`: when the sound this hold judges began, where that was before the
   * hold did; words said from then on are words of this sound.
   * `unworded`: the sound has gone on long enough to be an interruption, and
   * no words have been placed in it yet.
   * `carriedOn`: the hold ran its time with no words, and the reply was said
   * over the sound: it is not paused for that sound again until words come.
   */
  readonly since?: number;
  readonly unworded?: true;
  readonly carriedOn?: true;
  /** `extended`: its timer has been set again to wait for words, and is not set again. */
  readonly extended?: true;
  /** `turn`: the caller's turn ended while the hold waited for its words: the turn waits with it, to be handed on when it is decided. */
  readonly turn?: string;
}

/** What decided the end of a hold: the caller's voiced audio so far, the longest pause allowed, OpenAI's measure of the speech, or the turn ending first. */
export type DecidedVia = 'gauge' | 'timer' | 'speech_stopped' | 'turn_ended' | 'words';

/** How a hold was decided, for the trail. The keys are in the order they are recorded in. */
export interface Decided {
  readonly holdMs: number;
  readonly voicedMs: number;
  /** OpenAI's measure of the speech, when that is what decided. */
  readonly spokenMs?: number;
  readonly via: DecidedVia;
  /** How loud the caller came through, against what counted as their voice. */
  readonly loudestRms: number;
  readonly minVoicedRms: number;
  /** The hold was made as the reply began, with the caller already talking. */
  readonly begunOver?: true;
  /** And on the gateway's own ear alone: OpenAI never said they were speaking. The reply was said. */
  readonly unconfirmed?: true;
}

/** Playback has been asked to carry on or to stop, and has not answered yet: what is recorded once it has. */
export type Awaiting =
  | { readonly kind: 'resume'; readonly decided: Decided; readonly nothingHeard: boolean; readonly pausedMs: number | null }
  | { readonly kind: 'stop'; readonly decided: Decided };

export interface FloorState {
  /** OpenAI hears the caller speaking: from speech onset to the end of their speech. */
  readonly callerSpeaking: boolean;
  /** When the caller began the speech their next turn will hold; null once that turn has ended. */
  readonly speechBeganAt: number | null;
  /** Listens to the caller for the whole call, so the wait can be measured from their last sound. */
  readonly ear: GaugeState;
  /** How loudly this caller speaks, so a quiet voice still counts when they talk over a reply. */
  readonly voice: VoiceLevelState;
  /** When the caller last made a sound while OpenAI heard them speaking. */
  readonly lastVoicedAt: number | null;
  /**
   * Voiced sound heard in the burst under way, with nothing of the
   * receptionist's playing: back to zero once the line has been quiet for
   * HOLD_RESUME_SILENCE_MS, and while a reply plays (what comes back then
   * may be the reply itself). The gateway's own ear, ahead of OpenAI's word
   * (`isSounding`), and what a caller has already said when a reply made
   * for less than that comes in (`replyBegins`, `speechStarted`).
   */
  readonly burstMs: number;
  /**
   * Voiced sound in the burst under way while the receptionist IS playing:
   * the caller's, or the reply come back down the line. Nothing is decided on
   * it alone; it is what a hold is credited with once OpenAI says the caller
   * has begun to speak (`speechStarted`).
   */
  readonly overMs: number;
  /**
   * Voiced sound heard since the caller's last turn ended, while OpenAI heard
   * them speaking or nothing of the receptionist's was playing: how much
   * voice the turn that ends next will have held (`turn.measured`). A click
   * is a few tens of milliseconds; a word is some hundreds.
   */
  readonly turnVoicedMs: number;
  /**
   * The unbroken stretch of that voice under way (`TURN_RUN_GAP_MS`), and the
   * longest the turn has held. Two clicks a second apart are two short
   * stretches and no word, though together they measure as much as one: on a
   * real call (116f03e7) two of 80 ms each made a turn of 140 ms of voice,
   * and the transcriber wrote "I" for it.
   */
  readonly turnRunMs: number;
  readonly turnLongestMs: number;
  /** The last sound of the turn being answered, until its reply reaches Twilio. */
  readonly lastSoundAt: number | null;
  /** The caller's last sound to the end of their turn, for the turn being answered; null when it could not be measured. */
  readonly endpointMs: number | null;
  /** The same, for every turn it could be measured on. */
  readonly endpoints: readonly number[];
  readonly hold: HoldState | null;
  /** The last hold ended with the reply carrying on, paused for or played through: the caller turn that ends next was that brief overlap. */
  readonly overlapPending: boolean;
  /**
   * That hold was on a reply the caller had heard nothing of, and nothing of
   * it had come to send when it ended: so far they have spoken over silence.
   * Until audio of a reply goes out (`reply.sent`). A turn that ends first
   * was no overlap, and is handed on as an ordinary turn.
   */
  readonly overlapUnheard: boolean;
  /** Brief overlaps waiting for playback to end and their words to arrive, by the audio item of each turn, in the order spoken. */
  readonly deferredTurns: readonly string[];
  /** The `deferred` timer is running. */
  readonly deferredTimer: boolean;
  /** Times the receptionist stopped mid-reply for a brief sound and carried on. */
  readonly pauses: number;
  /** The call is over: no hold begins, and no overlap is handed on. */
  readonly closed: boolean;
  /** Between `playback.resume` or `playback.stop` and the answer to it. */
  readonly awaiting: Awaiting | null;
  /**
   * The hold has been resumed by the end of the caller's speech or of their
   * turn, and is dropped at `settle`. `turn`: the turn that ended it, still
   * to be handed on; null when it was the end of their speech.
   */
  readonly closing: { readonly turn: string | null } | null;
  /** The bar the shell last gave for this caller's sound (`frame.bar`); null where it gave none. */
  readonly bar: number | null;
  /** When the latest words the transcriber placed were said (`words`); null where none were sent. */
  readonly wordsAt: number | null;
}

/**
 * What the shell sets for the call (sound isolation, cascade/sound-isolation.ts).
 * With neither, every step is what it was before these existed.
 */
export interface FloorOptions {
  /**
   * A reply is given up for a sound only once words are placed in the sound.
   * Until then the sound can pause it, and the reply carries on when the sound
   * ends, or when the hold has run its time with the sound still going.
   */
  wordsToStop?: boolean;
  /** And is not paused for the sound before then. */
  wordsToPause?: boolean;
}

/** The backend's action for safety advice (`HANDLE_SAFETY` in next-action.ts). */
export const SAFETY_ACTION = 'HANDLE_SAFETY';
/**
 * How much of the end of safety advice a caller may miss and still have
 * heard it. The line ends "... call 911 right now": what is lost in the last
 * 300 ms is not the number. It allows for the marks of the last audio not
 * being back yet when a caller answers the moment the line ends.
 */
export const ADVICE_TAIL_MS = 300;

/** A reply that was stopped when the caller took the floor: what the playback ledger and the reply machine know of it. */
export interface StoppedReply {
  /** Everything the model said in it, or the recording's words. */
  text: string;
  /** Audio the caller has heard, and audio that came from the model: the share heard is worked out from the two. */
  bytesPlayed: number;
  bytesReceived: number;
  /** It read the details back. */
  readBack: boolean;
  /** The ask it was counted as, and the caller turn it was counted on. */
  ask?: { action: string; turn: number };
}

/**
 * What can happen on the floor. `at` is when, in milliseconds. What the
 * floor needs to know of the rest of the call comes with the event: the shell
 * fills it from the other machines' selectors.
 */
export type FloorEvent =
  /**
   * One frame of the caller's audio: `rms` is its level, `ms` its length.
   * `playing`: there is audio the caller has not heard yet (the playback
   * machine's `isPlaying`).
   * `voice`: what a voice model (Silero) makes of the sound now, where there
   * is one. `false`: loud or not, it is not a voice, and it counts for
   * nothing toward pausing or stopping a reply: a door, a truck, a cough the
   * model does not take for speech never stops the receptionist. Absent (the
   * realtime path, or no model): the level alone decides, as before.
   * `bar`: how loud a sound must be to count as this caller's, where the
   * shell knows better than the fixed bar (sound isolation: a share of the
   * caller's own level). It only ever raises the bar.
   */
  | { type: 'frame'; at: number; rms: number; ms: number; playing: boolean; voice?: boolean; bar?: number }
  /**
   * The live transcriber has placed words of the caller's in their audio.
   * `spokenAt`: when the last of them was said. Sent only where a reply is
   * given up on words (`FloorOptions.wordsToStop`).
   */
  | { type: 'words'; at: number; spokenAt: number }
  /** OpenAI hears the caller begin to speak. `playing` as for a frame; `responding`: a reply is being generated. */
  | { type: 'speech.started'; at: number; playing: boolean; responding: boolean; listeningOnly?: boolean }
  /**
   * The first audio of one of the model's messages has come, and has not been
   * sent on yet: the shell sends this before it hands the audio to playback,
   * while OpenAI hears the caller speaking, for a message that is not stopped
   * or dropped. If the caller is talking and no hold is judging them, one is
   * made now, as if they had begun to talk over the reply at its first instant.
   */
  | { type: 'reply.begins'; at: number }
  /** Audio of one of the model's messages has gone out to the caller. The shell sends it while `spokeOverSilence` says so. */
  | { type: 'reply.sent'; at: number }
  /**
   * OpenAI hears the caller stop. `durationMs`: its measure of how long they
   * spoke. `saving`: the reply under way has begun a tool call, which would
   * be lost if the reply were given up.
   */
  | { type: 'speech.stopped'; at: number; durationMs: number; saving?: boolean; talkedOverMs?: number }
  /** The caller's turn ended and its audio is in the conversation. `key`: the turn's audio item. */
  | { type: 'caller.turn'; at: number; key: string }
  /**
   * One of the timers this machine armed has gone off. `gathering`: the turn
   * detector has a turn of the caller's open that has not ended yet (sound
   * isolation: its end is when the transcriber settles its words).
   */
  | { type: 'timer.fired'; at: number; name: string; gathering?: boolean }
  /** Playback has carried on, as `playback.resume` asked: how much audio it sent again or for the first time. */
  | { type: 'resume.done'; at: number; resumedMs: number }
  /** Playback has stopped, as `playback.stop` asked: what it stopped, in the order it was settled. */
  | { type: 'stop.done'; at: number; stopped: readonly StoppedReply[] }
  /** The effects ahead of a `settle.due` have been carried out: the hold is dropped now. */
  | { type: 'settle'; at: number }
  /**
   * A moment to see whether the overlaps waiting can be handed on. `waited`:
   * their words have been waited for long enough. `toolsRunning`: the tools
   * of a reply are being run. `wordsKnown`: the transcriber has answered for
   * every overlap waiting (`overlapKeys`), with words or without.
   */
  | { type: 'overlap.check'; at: number; waited: boolean; playing: boolean; responding: boolean; toolsRunning: boolean; wordsKnown: boolean }
  /** The wait on the caller's latest turn is over: its reply is going out, or it gets none (a noise, a sound of thinking). */
  | { type: 'wait.over'; at: number }
  /** The call is over. */
  | { type: 'teardown'; at: number };

/** What the shell must do, in the order given. */
export type FloorEffect =
  /** Start a timer that sends `timer.fired` with this name after `ms`. */
  | { type: 'timer.arm'; name: FloorTimer; ms: number }
  /** Stop that timer: it must not fire. */
  | { type: 'timer.clear'; name: FloorTimer }
  /** The caller is making a sound: the quiet on the line is no longer being timed. */
  | { type: 'quiet.clear' }
  /** For the playback machine, as its `pause`: stop where the caller has heard to, and keep the rest. */
  | { type: 'playback.pause' }
  /** For the playback machine, as its `resume`, with the shell's `turnEndedAt`. Then send `resume.done` with what it answers. */
  | { type: 'playback.resume'; lastSoundAt: number | null }
  /** For the playback machine, as its `stop`, after cancelling a reply under way. Then send `stop.done` with what it stopped. */
  | { type: 'playback.stop'; reason: 'interrupted' }
  /** Record an event on the call's trail. The shell stamps the caller turn on it. */
  | {
      type: 'trail';
      event: typeof CallEventType.TALKED_OVER | typeof CallEventType.AI_INTERRUPTED | typeof CallEventType.HOLD_RESUMED;
      payload: Record<string, unknown>;
    }
  /** Tell the backend the caller spoke over the read-back, and how much of it they heard. */
  | { type: 'operation'; op: { kind: 'read_back_cut'; heard: string } }
  /** A question was cut off before the caller heard it: the ask counted for it is taken back. */
  | { type: 'ask.unheard'; action: string; turn: number }
  /** The reply has carried on: see whether the line has gone quiet. */
  | { type: 'idle.check' }
  /** The turn's end has been measured against the caller's last sound. First in its step. */
  | { type: 'turn.measured'; lastSoundAt: number | null; endpointMs: number | null; voicedMs: number; longestMs: number }
  /**
   * An ordinary turn: the reply to it is the reply machine's to start.
   * `unheard`: it ended over a reply the caller had heard nothing of, with
   * nothing of it there to send. When this turn gets a reply of its own, that
   * one is given up for it.
   */
  | { type: 'turn.start'; key: string; unheard?: true }
  /** Everything before this has been carried out: send `{ type: 'settle' }` now. */
  | { type: 'settle.due' }
  /** Send `overlap.check` now, with this `waited`. Always the last effect of a step. */
  | { type: 'overlap.due'; waited: boolean }
  /**
   * The caller has heard the rest of what they spoke over. `keys`: the turns
   * they spoke, in order. `known`: the transcriber has answered for each.
   * Whether they need a reply is the reply machine's to decide.
   */
  | { type: 'overlap.heard'; keys: string[]; known: boolean };

export interface FloorStep {
  state: FloorState;
  effects: FloorEffect[];
}

export function initialFloor(): FloorState {
  return {
    callerSpeaking: false,
    speechBeganAt: null,
    ear: newGauge(),
    voice: newVoiceLevel(),
    lastVoicedAt: null,
    burstMs: 0,
    overMs: 0,
    turnVoicedMs: 0,
    turnRunMs: 0,
    turnLongestMs: 0,
    lastSoundAt: null,
    endpointMs: null,
    endpoints: [],
    hold: null,
    overlapPending: false,
    overlapUnheard: false,
    deferredTurns: [],
    deferredTimer: false,
    pauses: 0,
    closed: false,
    awaiting: null,
    closing: null,
    bar: null,
    wordsAt: null,
  };
}

export function step(state: FloorState, event: FloorEvent, options: FloorOptions = {}): FloorStep {
  // 50 times a second: it takes no working copy it does not need.
  if (event.type === 'frame') return frame(state, event, options);

  const draft: Draft = { ...state };
  const effects: FloorEffect[] = [];
  switch (event.type) {
    case 'speech.started':
      speechStarted(draft, effects, event, options);
      break;
    case 'speech.stopped':
      speechStopped(draft, effects, event.at, event.durationMs, event.saving ?? false, event.talkedOverMs ?? TALKED_OVER_MS, options);
      break;
    case 'reply.begins':
      replyBegins(draft, effects, event.at, options);
      break;
    case 'words':
      wordsPlaced(draft, effects, event, options);
      break;
    case 'reply.sent':
      draft.overlapUnheard = false;
      break;
    case 'caller.turn':
      callerTurn(draft, effects, event.at, event.key, options);
      break;
    case 'timer.fired':
      if (event.name === HOLD_TIMER) holdExpired(draft, effects, event.at, options, event.gathering ?? false);
      else if (event.name === DEFERRED_TIMER) deferredExpired(draft, effects);
      break;
    case 'resume.done':
      resumeDone(draft, effects, event.resumedMs);
      break;
    case 'stop.done':
      stopDone(draft, effects, event.stopped);
      break;
    case 'settle':
      settle(draft, effects);
      break;
    case 'overlap.check':
      overlapCheck(draft, effects, event);
      break;
    case 'wait.over':
      draft.lastSoundAt = null;
      break;
    case 'teardown':
      teardown(draft, effects);
      break;
  }
  return finish(state, draft, effects);
}

/* -------------------------------------------------------------------------- */
/*  A step's working copy                                                     */
/* -------------------------------------------------------------------------- */

/**
 * The state being built by one step: a copy of the top of the state it
 * started from. A field is changed by putting a new value in its place, never
 * by writing into the old one, which the state before still holds.
 */
type Draft = { -readonly [Field in keyof FloorState]: FloorState[Field] };

const FIELDS = Object.keys(initialFloor()) as Array<keyof FloorState>;

/** The state a step leaves: the one it was given, when nothing in it changed. */
function finish(from: FloorState, draft: Draft, effects: FloorEffect[]): FloorStep {
  for (const field of FIELDS) {
    if (draft[field] !== from[field]) return { state: draft, effects };
  }
  return { state: from, effects };
}

/* -------------------------------------------------------------------------- */
/*  The caller's audio, frame by frame                                        */
/* -------------------------------------------------------------------------- */

/**
 * One frame, 50 times a second. The ear hears every frame, so every frame
 * gives a new state; what is copied for it is the top of the state, the ear
 * (and its history of quiet frames, when the frame was a quiet one), the
 * caller's level when the frame is taken into it, and the hold and its gauge
 * when one is on. Everything else is the state's before.
 */
function frame(state: FloorState, event: Extract<FloorEvent, { type: 'frame' }>, options: FloorOptions): FloorStep {
  // Every frame shapes the line's noise floor; only sound while OpenAI hears
  // speech is taken for the caller's.
  // A sound a voice model says is no voice (road, wind, an engine) is not the caller, however loud: heard as the line's floor.
  const rms = event.voice === false ? Math.min(event.rms, gaugeFloor(state.ear)) : event.rms;
  const bar = event.bar ?? null;
  const heard = feedGauge(state.ear, rms, event.ms, Math.max(state.voice.minVoicedRms, bar ?? 0));
  const lastVoicedAt = heard.voiced && state.callerSpeaking ? event.at : state.lastVoicedAt;
  // The burst of sound under way: the caller's, while nothing of the receptionist's is in the line.
  const burstMs = event.playing ? 0 : heard.voiced ? state.burstMs + event.ms : heard.gauge.trailingSilenceMs >= HOLD_RESUME_SILENCE_MS ? 0 : state.burstMs;

  // Sound over a reply that a voice model says is no voice is not the caller's: it earns no credit toward a pause.
  const overVoiced = heard.voiced && event.voice !== false;
  const overMs = !event.playing ? 0 : overVoiced ? state.overMs + event.ms : heard.gauge.trailingSilenceMs >= HOLD_RESUME_SILENCE_MS ? 0 : state.overMs;

  const counted = heard.voiced && (state.callerSpeaking || !event.playing);
  const turnVoicedMs = counted ? state.turnVoicedMs + event.ms : state.turnVoicedMs;
  // One stretch of it goes on through the short gaps inside a word, and ends at a real one.
  const turnRunMs = counted ? state.turnRunMs + event.ms : heard.gauge.trailingSilenceMs >= TURN_RUN_GAP_MS ? 0 : state.turnRunMs;
  const turnLongestMs = Math.max(state.turnLongestMs, turnRunMs);

  if (state.hold) {
    const draft: Draft = { ...state, ear: heard.gauge, lastVoicedAt, burstMs, overMs, turnVoicedMs, turnRunMs, turnLongestMs, bar };
    const effects: FloorEffect[] = [];
    judgeHold(draft, effects, state.hold, event, options);
    return { state: draft, effects };
  }
  // Their own voice, with none of the receptionist's in the line.
  const voice = state.callerSpeaking && !event.playing ? feedVoiceLevel(state.voice, event.rms) : state.voice;
  return { state: { ...state, ear: heard.gauge, lastVoicedAt, burstMs, overMs, turnVoicedMs, turnRunMs, turnLongestMs, voice, bar }, effects: [] };
}

/** Every frame of caller audio while a hold is on: is this more than a short sound, and is it an interruption yet? */
function judgeHold(draft: Draft, effects: FloorEffect[], before: HoldState, event: Extract<FloorEvent, { type: 'frame' }>, options: FloorOptions): void {
  // A sound the voice model says is no voice is quiet, as far as stopping goes: it is heard as the line's floor.
  const gauge = feedGauge(before.gauge, event.voice === false ? Math.min(event.rms, gaugeFloor(before.gauge)) : event.rms, event.ms).gauge;
  // Sound isolation: the sound has no words yet, so it is not yet the caller taking the floor, however long it has gone on.
  const wordless = Boolean(options.wordsToStop) && !worded(draft, before);
  const enough = gauge.voicedMs >= (before.nothingHeard ? UNHEARD_GIVEN_UP_VOICED_MS : BARGE_IN_VOICED_MS);
  // A reply said after a hold on the line's own sound is not stopped, or given up, for that sound: only once OpenAI calls it speech.
  const earAlone = Boolean(before.earOnly) && !draft.callerSpeaking;
  // Long enough to be an interruption, and waiting only for its words: when they come, it is one (`wordsPlaced`).
  const hold: HoldState = wordless && enough && !before.unworded && !before.unconfirmed && !earAlone ? { ...before, gauge, unworded: true } : { ...before, gauge };
  draft.hold = hold;
  // Such a sound, gone quiet, is not taken for a brief one: its words may be on their way (they come a second or so
  // after the sound). The hold stays as it is until they come, or its timer says they have not.
  const awaitingWords = wordless && Boolean(hold.unworded) && !hold.resumed;

  // A reply they have heard none of keeps the older bar: there is nothing of it to talk over yet.
  if (enough && !hold.unconfirmed && !earAlone && !wordless) {
    // A reply they have heard none of is decided when they stop (speechStopped):
    // there is nothing of it to talk over, and a save under way has the time to finish.
    if (!hold.nothingHeard) endHold(draft, effects, event.at, 'interrupt', 'gauge');
  } else if (awaitingWords) {
    // Nothing is decided on the frames.
  } else if (gauge.trailingSilenceMs >= HOLD_RESUME_SILENCE_MS) {
    if (!hold.resumed) endHold(draft, effects, event.at, 'resume', 'gauge');
    // Watching after a resume: a new burst starts from zero, so "Hello.
    // ... Hello." never adds up to an interruption.
    else if (gauge.voicedMs > 0) draft.hold = { ...hold, gauge: newGauge(gaugeFloor(gauge), gauge.minVoicedRms) };
  } else if (!hold.paused && !hold.resumed && gauge.voicedMs >= PLAY_THROUGH_VOICED_MS && !(wordless && options.wordsToPause)) {
    // More than a short sound: stop talking over it while it is judged.
    draft.hold = { ...hold, paused: true, pausedAt: event.at };
    effects.push({ type: 'playback.pause' });
  } else if (hold.resumed && gauge.voicedMs >= PLAY_THROUGH_VOICED_MS && event.playing && !earAlone && !(wordless && (hold.carriedOn || options.wordsToPause))) {
    // They carried on after all, and the reply is playing over them: it is
    // paused again and judged afresh. Left to reach an interruption in one
    // unbroken burst, a slow speaker's sentence never did: on a real call
    // (09ba2f2a) the reply talked over four of them, each two seconds long.
    if (hold.timer) effects.push({ type: 'timer.clear', name: HOLD_TIMER });
    const { unworded: _unworded, carriedOn: _carriedOn, since: _since, extended: _extended, turn: _turn, ...again } = hold;
    draft.hold = { ...again, resumed: false, paused: true, nothingHeard: false, startedAt: event.at, pausedAt: event.at, timer: true, ...(options.wordsToStop ? { since: event.at - gauge.voicedMs } : {}) };
    effects.push({ type: 'timer.arm', name: HOLD_TIMER, ms: HOLD_MAX_MS });
    effects.push({ type: 'playback.pause' });
  }
}

/** Words said this long before the sound a hold judges are still taken for words of that sound: the transcriber's slack in placing them. */
export const WORDS_SLACK_MS = 300;

/** Whether the transcriber has placed words in the sound this hold judges. */
function worded(state: Pick<FloorState, 'wordsAt'>, hold: HoldState): boolean {
  return state.wordsAt !== null && state.wordsAt >= (hold.since ?? hold.startedAt) - WORDS_SLACK_MS;
}

/**
 * Words have come (sound isolation, `wordsToStop`). A sound that had already
 * gone on long enough to be an interruption, and was waiting only for these,
 * is one now: the reply is given up, whether it is paused, playing through
 * the sound, or was carried on when the sound outlasted the hold. Anything
 * shorter is judged on the frames that follow, with its words known.
 */
function wordsPlaced(draft: Draft, effects: FloorEffect[], event: Extract<FloorEvent, { type: 'words' }>, options: FloorOptions): void {
  if (draft.wordsAt === null || event.spokenAt > draft.wordsAt) draft.wordsAt = event.spokenAt;
  const hold = draft.hold;
  if (!options.wordsToStop || !hold || draft.closed || draft.closing || !worded(draft, hold)) return;
  // A hold on the line's own sound is decided by the turn detector's word, as ever.
  if (!hold.unworded || hold.unconfirmed || (hold.earOnly && !draft.callerSpeaking)) return;
  // A reply they have heard none of is decided when they stop, as ever: by then its words are known.
  if (hold.nothingHeard && draft.callerSpeaking && hold.turn === undefined) return;
  const turn = hold.turn;
  endHold(draft, effects, event.at, 'interrupt', 'words');
  // Their turn had ended and was waiting on this: it is handed on now, as the turn of a caller who interrupted.
  if (turn !== undefined) placeTurn(draft, effects, turn);
}

/** Sound isolation: how much longer than HOLD_MAX_MS a sound long enough to be an interruption is waited on for its words, before the reply is said over it. */
export const WORDLESS_EXTRA_MS = 1_300;
/** A sound that is over, with a turn of it still open, is looked at again this often, for this long from the hold's start at most. */
export const WORDLESS_LOOK_AGAIN_MS = 300;
export const WORDLESS_TURN_MAX_MS = 5_000;
/** And how long after the caller's turn has ended: the transcriber is asked to settle at a turn's end, and answers in about a third of a second. */
export const TURN_WORDS_WAIT_MS = 600;
/** And how long after the sound has stopped, where no timer is running. */
export const WORDS_AFTER_SOUND_MS = 1_500;

/* -------------------------------------------------------------------------- */
/*  Events                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * The caller started talking. A reply they are hearing plays on: the hold
 * only watches, and playback is paused once the sound has gone on past
 * PLAY_THROUGH_VOICED_MS (judgeHold). Stopped at every onset, a 200 ms sound
 * put a 605 ms hole in the safety line on a real call (5176f4be). The reply is
 * kept either way until it is clear whether they are taking the floor or just
 * acknowledging.
 */
function speechStarted(draft: Draft, effects: FloorEffect[], event: Extract<FloorEvent, { type: 'speech.started' }>, options: FloorOptions): void {
  draft.callerSpeaking = true;
  if (draft.speechBeganAt === null) draft.speechBeganAt = event.at;

  effects.push({ type: 'quiet.clear' });
  // A hold begun on the gateway's own ear: OpenAI hears them too. From here it is judged like any other.
  if (draft.hold?.unconfirmed) {
    const { unconfirmed: _unconfirmed, ...confirmed } = draft.hold;
    draft.hold = confirmed;
  }
  const watching = draft.hold;
  if (draft.closed || (watching && !watching.resumed)) return;
  if (!event.playing && !event.responding) return;

  if (watching?.timer) effects.push({ type: 'timer.clear', name: HOLD_TIMER });
  const nothingHeard = !event.playing;
  // A reply the caller has heard none of has no sentence to cut a hole in,
  // and must not start on top of them: it is held back from the first sound.
  if (nothingHeard) effects.push({ type: 'playback.pause' });
  // OpenAI's word comes some 400 ms after they began, and what they said in
  // that time was said: counted from here only, a word of 640 ms over a reply
  // measured 280 (real call ada4611e), and the reply played through it. With
  // nothing playing, the line's own sound since they began (`burstMs`);
  // over a reply, only what a hold already watching has counted, since sound
  // over a reply with no hold on may be the reply come back.
  // With no hold watching, the sound heard over the reply in the burst that OpenAI has now called speech
  // (`overMs`), up to what it takes to pause: OpenAI's word comes some 400 ms after they began, and counted
  // from zero the reply played on for 300 ms more, 700 ms over the caller in all. With that credit the
  // reply is paused on their next sound, about 400 ms after they began.
  const already = nothingHeard ? draft.burstMs : watching ? Math.min(watching.gauge.voicedMs, HEARD_BEFORE_TOLD_MAX_MS) : Math.min(draft.overMs, PLAY_THROUGH_VOICED_MS);
  draft.hold = {
    startedAt: event.at,
    gauge: heardAlready(newGauge(undefined, barOf(draft)), already),
    timer: true,
    paused: nothingHeard,
    pausedAt: nothingHeard ? event.at : null,
    resumed: false,
    nothingHeard,
    begunOver: false,
    ...(event.listeningOnly ? { listeningOnly: true } : {}),
    ...(options.wordsToStop ? { since: event.at - already - SPEECH_TOLD_AFTER_MS } : {}),
  };
  effects.push({ type: 'timer.arm', name: HOLD_TIMER, ms: HOLD_MAX_MS });
}

/**
 * Whether the caller is talking now, as a hold means it: OpenAI hears speech,
 * and their last sound was less than HOLD_RESUME_SILENCE_MS ago. OpenAI's
 * word alone will not do: it goes on hearing speech through the turn
 * detector's silence, about half a second after they have finished.
 */
/** How loud a sound must be to count as this caller's: their own bar, or the shell's where that is higher (`frame.bar`). */
const barOf = (state: Pick<FloorState, 'voice' | 'bar'>): number => Math.max(state.voice.minVoicedRms, state.bar ?? 0);

/** The turn detector's word that the caller is speaking comes about this long after they began: their words may be placed that much before it. */
const SPEECH_TOLD_AFTER_MS = 200;

const talking = (state: Pick<FloorState, 'callerSpeaking' | 'ear'>): boolean => state.callerSpeaking && state.ear.trailingSilenceMs < HOLD_RESUME_SILENCE_MS;

/**
 * Whether the line has the caller's sound on it now, by the gateway's own
 * ear: a burst past SOUNDING_VOICED_MS, with nothing of the receptionist's
 * playing, whose last sound was less than HOLD_RESUME_SILENCE_MS ago.
 */
const sounding = (state: Pick<FloorState, 'burstMs' | 'ear'>): boolean => state.burstMs >= SOUNDING_VOICED_MS && state.ear.trailingSilenceMs < HOLD_RESUME_SILENCE_MS;

/** The most of what a watching hold has counted that is carried into the hold OpenAI's word begins: about how late that word is. */
const HEARD_BEFORE_TOLD_MAX_MS = 400;

/** A gauge that has already heard `voicedMs` of the caller's voice: what they said before the hold it is for began. */
const heardAlready = (gauge: GaugeState, voicedMs: number): GaugeState => gaugeHavingHeard(gauge, voicedMs);

/**
 * A reply's first audio has come while the caller is talking. They began
 * before it did, so no speech onset found it playing or being generated, and
 * no hold was made: it used to start on top of them and play to its end. On a
 * simulated call the caller said "Uh-huh." over a question and went on to
 * answer it; the reply to the "uh-huh" started 650 ms into their sentence and
 * asked, for five seconds, what they were telling it. It
 * is taken for a reply they started talking over at its first instant: held
 * back from that instant, and from there under the rules of any hold on a
 * reply being heard. The quiet they have already kept counts: if that was
 * their last word, the reply goes HOLD_RESUME_SILENCE_MS after it.
 *
 * So does what they have already said. On a real call (ada4611e) the caller
 * had been giving their address for two seconds when the reply to the turn
 * before reached the gateway. Their speech was counted from that moment
 * only: 500 ms, a "brief sound", and the reply began 270 ms after their
 * last word and ran for four seconds over the rest of the address. A caller
 * who has said BARGE_IN_VOICED_MS before a reply has made a sound has the
 * floor: the reply was made for less than they have now said, and is given
 * up at the next frame, as one they interrupted. Also when OpenAI has not
 * yet said they are speaking, and the line is loud (`sounding`).
 */
function replyBegins(draft: Draft, effects: FloorEffect[], at: number, options: FloorOptions): void {
  const watching = draft.hold;
  if (draft.closed) return;
  if (!(talking(draft) || sounding(draft))) {
    // Quiet at this instant, but OpenAI still has their speech as under way: they have paused in the middle of
    // something ("I'm at", half a second, "3114 Holloway Street."). The reply begins, since nobody is talking,
    // and is watched from its first instant: with nothing watching, it played to its end over the rest of what
    // they said (a simulated call, 1.4 s of it). If they go on, it is paused and judged like any reply spoken
    // over; if they do not, it was not spoken over at all.
    // (A hold that has resumed is watching already, and pauses for them if they go on: `judgeHold`.)
    if (draft.callerSpeaking && !watching) {
      draft.hold = {
        startedAt: at,
        gauge: newGauge(undefined, barOf(draft)),
        timer: true,
        paused: false,
        pausedAt: null,
        resumed: false,
        nothingHeard: false,
        begunOver: true,
      };
      effects.push({ type: 'timer.arm', name: HOLD_TIMER, ms: HOLD_MAX_MS });
    }
    return;
  }
  if (watching && !watching.resumed) {
    // A hold is judging them already, and so far only watches: whatever was playing plays on. A reply that
    // BEGINS now is another matter: it has not been heard, and must not start on top of them. Playback is
    // stopped for it here, and the hold goes on judging as it was.
    if (!watching.paused) {
      draft.hold = { ...watching, paused: true, pausedAt: at };
      effects.push({ type: 'playback.pause' });
    }
    return;
  }

  if (watching?.timer) effects.push({ type: 'timer.clear', name: HOLD_TIMER });
  effects.push({ type: 'playback.pause' });
  const fresh = heardAlready(newGauge(undefined, barOf(draft)), draft.burstMs);
  const quiet = draft.ear.trailingSilenceMs;
  draft.hold = {
    startedAt: at,
    gauge: quiet > 0 ? feedGauge(fresh, Math.min(gaugeFloor(draft.ear), fresh.minVoicedRms - 1), quiet).gauge : fresh,
    timer: true,
    paused: true,
    pausedAt: at,
    resumed: false,
    nothingHeard: false,
    begunOver: true,
    // The line is loud and OpenAI has not said they are speaking: held back, and not given up, until it does.
    ...(draft.callerSpeaking ? {} : { unconfirmed: true as const }),
    ...(options.wordsToStop ? { since: at - draft.burstMs - quiet } : {}),
  };
  effects.push({ type: 'timer.arm', name: HOLD_TIMER, ms: HOLD_MAX_MS });
}

/**
 * OpenAI's own verdict on how long the caller spoke, once their speech ends.
 * A reply they have heard none of is decided by their voiced time instead:
 * OpenAI's measure counts the padding before and after the speech, and a
 * "Hello?" into the silence measures about a second. Past BARGE_IN_VOICED_MS
 * they have taken the floor, and the reply, made for less than they have now
 * said, is given up (`nothingHeard`); unless it is saving, whose results'
 * reply answers them.
 */
function speechStopped(draft: Draft, effects: FloorEffect[], at: number, durationMs: number, saving: boolean, talkedOverMs: number, options: FloorOptions): void {
  draft.callerSpeaking = false;
  // The sound so far was the speech that has just ended: what counts as sound now is sound after it.
  draft.burstMs = 0;
  const hold = draft.hold;
  if (!hold) return;

  if (!hold.resumed) {
    const long = hold.nothingHeard ? hold.gauge.voicedMs >= UNHEARD_GIVEN_UP_VOICED_MS && !saving : durationMs >= UNHEARD_GIVEN_UP_VOICED_MS && !hold.begunOver;
    // Sound isolation: long enough to be the caller taking the floor, and no words placed in it yet. They come a second
    // or so after the sound: the hold waits for them (`wordsPlaced`), or for its timer to say there were none.
    if (options.wordsToStop && !worded(draft, hold) && (long || hold.unworded) && !hold.unconfirmed) {
      const waiting: HoldState = { ...hold, unworded: true, ...(hold.timer ? {} : { timer: true, extended: true as const }) };
      if (!hold.timer) effects.push({ type: 'timer.arm', name: HOLD_TIMER, ms: WORDS_AFTER_SOUND_MS });
      draft.hold = waiting;
      return;
    }
    const interrupt = long;
    endHold(draft, effects, at, interrupt ? 'interrupt' : 'resume', 'speech_stopped', durationMs);
    // Resumed: the hold is dropped once the resume and its idle check are done.
    if (!interrupt) {
      draft.closing = { turn: null };
      effects.push({ type: 'settle.due' });
    }
    return;
  }
  if (durationMs >= talkedOverMs && !hold.begunOver) {
    // The reply carried on, and OpenAI heard the caller speaking all along:
    // the receptionist talked over them. Recorded, so a call shows it.
    effects.push({
      type: 'trail',
      event: CallEventType.TALKED_OVER,
      payload: {
        spokenMs: durationMs,
        voicedMs: Math.round(hold.gauge.voicedMs),
        loudestRms: Math.round(hold.gauge.loudestRms),
        minVoicedRms: hold.gauge.minVoicedRms,
      },
    });
  }
  draft.hold = null;
}

/** The caller's turn ended: the turn is measured, a hold still on is ended as brief, and the turn is handed on. */
function callerTurn(draft: Draft, effects: FloorEffect[], at: number, key: string, options: FloorOptions): void {
  draft.speechBeganAt = null;
  // The sound so far was this turn's. What counts as the caller making sound now is sound after it.
  draft.burstMs = 0;

  // How long the turn took to be ended after the caller's last sound. The
  // reply's own latency is counted from the end of the turn, so without this
  // the turn detector's share of the caller's wait is in no figure at all.
  const last = draft.lastVoicedAt;
  draft.lastVoicedAt = null;
  const measured = last !== null && at - last <= ENDPOINT_MAX_MS;
  draft.lastSoundAt = measured ? last : null;
  draft.endpointMs = measured ? at - last : null;
  if (draft.endpointMs !== null) draft.endpoints = [...draft.endpoints, draft.endpointMs];
  effects.push({ type: 'turn.measured', lastSoundAt: draft.lastSoundAt, endpointMs: draft.endpointMs, voicedMs: draft.turnVoicedMs, longestMs: draft.turnLongestMs });
  draft.turnVoicedMs = 0;
  draft.turnRunMs = 0;
  draft.turnLongestMs = 0;
  if (draft.closed) return;

  // Speech that ended before the receptionist was cut off was brief.
  const hold = draft.hold;
  // Sound isolation: the turn was long enough to be an interruption, and its words are not in yet. The transcriber
  // settles at a turn's end: the hold waits that long for them, with the turn, before it is taken for a brief sound.
  if (hold && !hold.resumed && options.wordsToStop && hold.unworded && !hold.unconfirmed && hold.turn === undefined && !worded(draft, hold)) {
    if (hold.timer) effects.push({ type: 'timer.clear', name: HOLD_TIMER });
    effects.push({ type: 'timer.arm', name: HOLD_TIMER, ms: TURN_WORDS_WAIT_MS });
    draft.hold = { ...hold, timer: true, extended: true, turn: key };
    return;
  }
  if (hold && !hold.resumed) {
    // A turn already waiting with the hold (two turns inside the wait for the first one's words): it is handed on first.
    if (hold.turn !== undefined) effects.push({ type: 'turn.start', key: hold.turn });
    endHold(draft, effects, at, 'resume', 'turn_ended');
    draft.closing = { turn: key };
    effects.push({ type: 'settle.due' });
    return;
  }
  draft.hold = null;
  placeTurn(draft, effects, key);
}

/** Hands a turn on: as a brief overlap, to wait until the caller has heard the rest, or as an ordinary turn. */
function placeTurn(draft: Draft, effects: FloorEffect[], key: string): void {
  if (draft.overlapPending) {
    draft.overlapPending = false;
    const unheard = draft.overlapUnheard;
    draft.overlapUnheard = false;
    if (!unheard) {
      draft.deferredTurns = [...draft.deferredTurns, key];
      effects.push({ type: 'overlap.due', waited: false });
      return;
    }
    // They spoke over nothing: none of the reply had reached them, and none
    // of it was there to send when they stopped. Put aside as an overlap,
    // the turn waited for that reply and whatever followed it to be over,
    // with no state read, no filler and no ack.
    effects.push({ type: 'turn.start', key, unheard: true });
    return;
  }
  effects.push({ type: 'turn.start', key });
}

/** The effects of a resume by the end of speech or of the turn have been carried out: the hold is dropped, and the turn handed on. */
function settle(draft: Draft, effects: FloorEffect[]): void {
  const closing = draft.closing;
  if (!closing) return;
  draft.closing = null;
  draft.hold = null;
  if (closing.turn !== null) placeTurn(draft, effects, closing.turn);
}

/** The caller is still talking after the longest pause allowed: decide now. */
function holdExpired(draft: Draft, effects: FloorEffect[], at: number, options: FloorOptions, gathering: boolean): void {
  const before = draft.hold;
  // Only a timer that is running goes off.
  if (!before || !before.timer) return;
  const hold: HoldState = { ...before, timer: false };
  draft.hold = hold;
  // Paused for them, and they are still making sound a second later, with
  // OpenAI still hearing speech: they have the floor, however much of that
  // second counted as voice. On a real call (8b6ae0a9) a caller's sentence
  // measured 540 ms voiced when the timer ran out; the reply carried on and
  // talked over the other three seconds of it.
  const stillTalking = hold.paused && draft.callerSpeaking && hold.gauge.trailingSilenceMs < HOLD_RESUME_SILENCE_MS;
  // OpenAI has had the whole of the hold to say they are speaking, and has not: whatever the sound is, it is no
  // turn of theirs. The reply is said, and watched from here like any other.
  if (hold.unconfirmed) endHold(draft, effects, at, 'resume', 'timer');
  else if (options.wordsToStop && !worded(draft, hold)) {
    // Sound isolation: no word has been placed in the sound.
    const soundGoing = draft.callerSpeaking && hold.gauge.trailingSilenceMs < HOLD_RESUME_SILENCE_MS;
    if (hold.turn !== undefined) {
      // Their turn ended, the transcriber settled, and no words came of it: a brief sound after all, as a turn that ends a hold is.
      const turn = hold.turn;
      endHold(draft, effects, at, 'resume', 'turn_ended');
      draft.closing = { turn };
      effects.push({ type: 'settle.due' });
    } else if (soundGoing && !hold.extended) {
      // Still going: the first word of a caller's speech comes a second or two after they begin, so it is given that long.
      draft.hold = { ...hold, timer: true, extended: true };
      effects.push({ type: 'timer.arm', name: HOLD_TIMER, ms: WORDLESS_EXTRA_MS });
    } else if (!soundGoing && hold.unworded && gathering && at - hold.startedAt < WORDLESS_TURN_MAX_MS) {
      // Over, long enough to have been the caller, and the turn detector is still making a turn of it: that turn's end is
      // when the transcriber settles its words (`callerTurn`). Looked at again shortly.
      draft.hold = { ...hold, timer: true };
      effects.push({ type: 'timer.arm', name: HOLD_TIMER, ms: WORDLESS_LOOK_AGAIN_MS });
    } else {
      // The transcriber has had the whole of the hold, and more, to place a word in the sound, and has not. Whatever it
      // is, it is not the caller speaking: the reply is said, over the sound if it is still going, and is not paused for
      // that sound again until words come (`carriedOn`).
      endHold(draft, effects, at, 'resume', 'timer');
      if (draft.hold && soundGoing) draft.hold = { ...draft.hold, carriedOn: true };
    }
  } else if (hold.gauge.voicedMs < (hold.nothingHeard ? UNHEARD_GIVEN_UP_VOICED_MS : BARGE_IN_VOICED_MS) && !stillTalking) endHold(draft, effects, at, 'resume', 'timer');
  else if (!hold.nothingHeard) endHold(draft, effects, at, 'interrupt', 'timer');
  // else: a reply they have heard none of is held while they talk, and
  // decided when they stop (speechStopped). Carried on here, it started on
  // top of them.
}

/** The words of an overlap have been waited for long enough: it is handed on without them, if nothing else is in the way. */
function deferredExpired(draft: Draft, effects: FloorEffect[]): void {
  if (!draft.deferredTimer) return;
  draft.deferredTimer = false;
  effects.push({ type: 'overlap.due', waited: true });
}

/**
 * Ends the judging of a hold. An interruption gives up everything not yet
 * heard; anything else carries on from where the caller stopped hearing, and
 * keeps watching in case they were only drawing breath before taking the
 * floor. A sound too short to pause for stopped nothing, so nothing is sent
 * again; it is still a turn of the caller's, and one that may need no reply.
 * What is recorded of either waits for playback's answer.
 */
function endHold(draft: Draft, effects: FloorEffect[], at: number, outcome: 'interrupt' | 'resume', via: DecidedVia, spokenMs?: number): void {
  const hold = draft.hold;
  if (!hold) return;
  if (hold.timer) effects.push({ type: 'timer.clear', name: HOLD_TIMER });
  const decided: Decided = {
    holdMs: at - hold.startedAt,
    voicedMs: Math.round(hold.gauge.voicedMs),
    ...(spokenMs !== undefined ? { spokenMs } : {}),
    via,
    loudestRms: Math.round(hold.gauge.loudestRms),
    minVoicedRms: hold.gauge.minVoicedRms,
    ...(hold.begunOver ? { begunOver: true as const } : {}),
    ...(hold.unconfirmed ? { unconfirmed: true as const } : {}),
  };

  if (outcome === 'interrupt') {
    draft.hold = null;
    draft.awaiting = { kind: 'stop', decided };
    effects.push({ type: 'playback.stop', reason: 'interrupted' });
    return;
  }

  const { unconfirmed, extended: _extended, turn: _turn, ...judged } = hold;
  draft.hold = { ...judged, timer: false, resumed: true, gauge: newGauge(gaugeFloor(hold.gauge), hold.gauge.minVoicedRms), ...(unconfirmed ? { earOnly: true } : {}) };
  // A reply that began as they were finishing, and over which they made no
  // sound at all, was not spoken over: their turn is an ordinary one.
  // Nor was a sound of listening spoken over: there was nothing in it to answer, and what they said is their turn.
  // Nor a sound OpenAI never took for speech: no turn of theirs comes of it, and their next is an ordinary one.
  if (!(hold.begunOver && hold.gauge.voicedMs === 0) && !hold.listeningOnly && !unconfirmed) draft.overlapPending = true;
  if (hold.paused && !hold.nothingHeard && !hold.begunOver) draft.pauses += 1;
  // `holdMs` runs from the onset of the sound; the gap the caller heard in
  // the reply began only when playback stopped.
  draft.awaiting = { kind: 'resume', decided, nothingHeard: hold.nothingHeard, pausedMs: hold.pausedAt === null ? null : at - hold.pausedAt };
  effects.push({ type: 'playback.resume', lastSoundAt: draft.lastSoundAt });
}

/** Playback has carried on: the resume is recorded, and the line may have gone quiet. */
function resumeDone(draft: Draft, effects: FloorEffect[], resumedMs: number): void {
  const awaiting = draft.awaiting;
  if (!awaiting || awaiting.kind !== 'resume') return;
  draft.awaiting = null;
  // Nothing to carry on with: what they spoke over has still not reached them.
  draft.overlapUnheard = awaiting.nothingHeard && resumedMs === 0;
  effects.push({
    type: 'trail',
    event: CallEventType.HOLD_RESUMED,
    payload: {
      ...awaiting.decided,
      resumedMs,
      nothingHeard: awaiting.nothingHeard,
      ...(awaiting.pausedMs !== null ? { pausedMs: awaiting.pausedMs } : { playedThrough: true }),
    },
  });
  effects.push({ type: 'idle.check' });
}

/** Playback has stopped: the interruption is recorded, with what the caller heard of the reply it cut. */
function stopDone(draft: Draft, effects: FloorEffect[], stopped: readonly StoppedReply[]): void {
  const awaiting = draft.awaiting;
  if (!awaiting || awaiting.kind !== 'stop') return;
  draft.awaiting = null;

  const heardOf = (reply: StoppedReply) => heardPortion(reply.text, reply.bytesPlayed, reply.bytesReceived);
  const cut = stopped[0];
  if (cut) {
    effects.push({
      type: 'trail',
      event: CallEventType.AI_INTERRUPTED,
      payload: { heardMs: bytesToMs(cut.bytesPlayed), text: cut.text, heard: heardOf(cut), ...awaiting.decided },
    });
  }
  // A read-back the caller spoke over has not been heard. The backend has it
  // finished once, after what they said is answered; without this it would
  // wait for a yes to details the caller never heard.
  const readBack = stopped.find((reply) => reply.readBack);
  if (readBack) effects.push({ type: 'operation', op: { kind: 'read_back_cut', heard: heardOf(readBack) } });
  // A question stopped before the caller heard it was not asked. On a real
  // call "Where is the vehicle right now?", cut with nothing heard, was one
  // of the three asks after which the location was given up.
  const asked = stopped.find((reply) => reply.ask !== undefined);
  if (!asked?.ask) return;
  // Safety advice is the sentence after its question ("If anyone's hurt, call
  // 911 right now."), so a question heard is not the advice heard: it was not
  // given unless they heard it to the end, bar a last moment of it. When in
  // doubt it is given again, on their next turn and in other words.
  const unheard =
    asked.ask.action === SAFETY_ACTION
      ? asked.bytesReceived === 0 || bytesToMs(asked.bytesReceived - asked.bytesPlayed) > ADVICE_TAIL_MS
      : asked.text.includes('?') && !heardOf(asked).includes('?');
  if (unheard) effects.push({ type: 'ask.unheard', action: asked.ask.action, turn: asked.ask.turn });
}

/**
 * Something brief was said while the receptionist was talking. It is handed
 * on once the caller has heard the rest and its words are known. Transcription
 * can lag by seconds, and the caller is waiting: after
 * OVERLAP_TRANSCRIPT_WAIT_MS it is handed on without them.
 */
function overlapCheck(draft: Draft, effects: FloorEffect[], event: Extract<FloorEvent, { type: 'overlap.check' }>): void {
  if (draft.deferredTurns.length === 0 || draft.closed) return;
  if (draft.hold || event.playing || event.responding || event.toolsRunning) return;
  if (!event.waited && !event.wordsKnown) {
    if (!draft.deferredTimer) {
      draft.deferredTimer = true;
      effects.push({ type: 'timer.arm', name: DEFERRED_TIMER, ms: OVERLAP_TRANSCRIPT_WAIT_MS });
    }
    return;
  }
  if (draft.deferredTimer) {
    draft.deferredTimer = false;
    effects.push({ type: 'timer.clear', name: DEFERRED_TIMER });
  }
  effects.push({ type: 'overlap.heard', keys: [...draft.deferredTurns], known: event.wordsKnown });
  draft.deferredTurns = [];
}

function teardown(draft: Draft, effects: FloorEffect[]): void {
  if (draft.closed) return;
  draft.closed = true;
  if (draft.deferredTimer) {
    draft.deferredTimer = false;
    effects.push({ type: 'timer.clear', name: DEFERRED_TIMER });
  }
  if (draft.hold?.timer) effects.push({ type: 'timer.clear', name: HOLD_TIMER });
  draft.hold = null;
}

/* -------------------------------------------------------------------------- */
/*  What the rest of the call reads                                           */
/* -------------------------------------------------------------------------- */

/**
 * Whether OpenAI hears the caller speaking: from speech onset to the end of
 * their speech.
 * Was `session.callerSpeaking`: moreNeverCame, wordsWaitOver, liveWordsHeard,
 * wordsKnown, ackSilentSave, followBareAck.
 */
export function isCallerSpeaking(state: FloorState): boolean {
  return state.callerSpeaking;
}

/**
 * Whether the caller is talking now, as a hold means it: OpenAI hears speech,
 * and their last sound was less than HOLD_RESUME_SILENCE_MS ago. No filler is
 * started while they are, and a reply that begins while they are is held
 * (`reply.begins`).
 * Was `callerTalking(session)`: playFiller, forwardAudio.
 */
export function isCallerTalking(state: FloorState): boolean {
  return talking(state);
}

/**
 * Whether the line has the caller's sound on it now, by the gateway's own
 * ear, whether or not OpenAI has said they are speaking: it says so about
 * 400 ms after they begin. No recorded line is started while it is so, no
 * reply held for a caller's words or for them to go on is asked for, and a
 * reply that begins then is held (`reply.begins`).
 */
export function isSounding(state: FloorState): boolean {
  return sounding(state);
}

/**
 * Whether the caller's last sound over the receptionist was over a reply that
 * has still not reached them: the shell then says when audio of a reply goes
 * out (`reply.sent`).
 * Was `session.overlapUnheard`: afterPlayback, on `audio.send`.
 */
export function spokeOverSilence(state: FloorState): boolean {
  return state.overlapUnheard;
}

/**
 * Whether a hold is on, in any phase: the caller made a sound over a reply,
 * and it is still being watched.
 * Was `session.hold`, read as set or not: playFiller, moreNeverCame,
 * wordsWaitOver, liveWordsHeard, wordsKnown, followBareAck, judged,
 * handleSilence.
 */
export function isHolding(state: FloorState): boolean {
  return state.hold !== null;
}

/**
 * Whether a hold is still being judged: the line is not idle, whatever is or
 * is not playing.
 * Was `session.hold && !session.hold.resumed`: checkIdle, forwardAudio.
 */
export function isHeld(state: FloorState): boolean {
  return state.hold !== null && !state.hold.resumed;
}

/**
 * Whether playback is stopped for the caller's speech: audio that arrives is
 * kept, not sent. The playback machine keeps this itself (`isPaused`) from
 * the `pause`, `resume` and `stop` it is sent; the two agree.
 * Was `session.hold?.paused && !session.hold.resumed`: forwardAudio.
 */
export function holdsPlayback(state: FloorState): boolean {
  return state.hold !== null && state.hold.paused && !state.hold.resumed;
}

/**
 * Where a hold stands. `watching`: the reply plays on through the sound.
 * `paused`: playback is stopped while the sound is judged. `resumed`: judged
 * brief, the reply carried on, and the caller is watched in case they carry
 * on too. Null when no hold is on. No reader in the gateway, which had the
 * three as two flags: for the rules a simulated call is checked against.
 */
export function holdPhase(state: FloorState): 'watching' | 'paused' | 'resumed' | null {
  const hold = state.hold;
  if (!hold) return null;
  if (hold.resumed) return 'resumed';
  return hold.paused ? 'paused' : 'watching';
}

/**
 * When the caller began the speech their next turn will hold; null when they
 * have not spoken since their last turn.
 * Was `session.speechBeganAt`: callerTurn, for where the live transcriber's
 * words begin.
 */
/**
 * When the caller last made a sound the gauge counted as voice, while they
 * were speaking; null once their turn has been handed on. Read by the
 * gateway's takeLiveWords, as the turn ends, to tell whether the live
 * transcriber has caught up with them.
 */
export function lastVoicedAt(state: FloorState): number | null {
  return state.lastVoicedAt;
}

export function speechBeganAt(state: FloorState): number | null {
  return state.speechBeganAt;
}

/**
 * The last sound of the turn being answered, until its reply reaches Twilio;
 * null when none was measured.
 * Was `session.lastSoundAt`: sendAudio, which is now the playback machine's
 * and is given it with `audio.received` and `resume`; callerTurn, for the
 * turn's timing.
 */
export function lastSoundAt(state: FloorState): number | null {
  return state.lastSoundAt;
}

/**
 * How long the caller's latest turn took to be ended after their last sound;
 * null when it could not be measured.
 * Was `session.endpointMs`: askForReply.
 */
export function endpointMs(state: FloorState): number | null {
  return state.endpointMs;
}

/** The same, for every turn of the call it could be measured on. Was `session.endpoints`: finish. */
export function endpoints(state: FloorState): readonly number[] {
  return state.endpoints;
}

/** Times the receptionist stopped mid-reply for a brief sound and carried on. Was `session.pauses`: finish. */
export function pauses(state: FloorState): number {
  return state.pauses;
}

/**
 * Whether something the caller said over the receptionist is still waiting
 * to be handed on.
 * Was `session.deferredTurns.length > 0`: ackSilentSave, followBareAck,
 * checkIdle.
 */
export function overlapsWaiting(state: FloorState): boolean {
  return state.deferredTurns.length > 0;
}

/**
 * Whether the turn `key` was said over the receptionist and is still waiting.
 * Was `session.deferredTurns.includes(key)`: turnWords, resolveLine.
 */
export function isOverlap(state: FloorState, key: string): boolean {
  return state.deferredTurns.includes(key);
}

/**
 * The turns said over the receptionist that are still waiting, in the order
 * spoken: the shell asks the transcript about each, for `overlap.check`.
 * Was `session.deferredTurns`: answerDeferred.
 */
export function overlapKeys(state: FloorState): readonly string[] {
  return state.deferredTurns;
}

/**
 * How loud a frame must be to count as this caller's voice.
 * Was `session.voice.minVoicedRms`: the media frame handler and interrupt,
 * both now inside `step`.
 */
export function voiceBar(state: FloorState): number {
  return state.voice.minVoicedRms;
}
