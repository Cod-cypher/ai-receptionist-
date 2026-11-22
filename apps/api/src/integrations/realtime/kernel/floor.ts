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
 * It is not wired into the gateway yet. It does what the gateway's own code
 * does today, to the frame and the millisecond, the oddities included: see
 * KEPT AS THE GATEWAY HAS IT below.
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
 * waiting is the floor's (`answerDeferred` in the gateway, up to the line
 * where it takes the turns off its list): it is a question of who is still
 * speaking and what has been heard, and it looks at no word the caller said.
 * When the wait is over the floor hands the turns on (`overlap.heard`), and
 * everything after that belongs to the reply machine: reading the words,
 * asking the judge or the word lists whether they need a reply
 * (`judgeOverlap`, `settleOverlap`), and asking for one or not
 * (`noReplyNeeded`, `startTurn`). An ordinary turn is handed on the moment it
 * ends (`turn.start`).
 *
 *
 * THE SHELL COMES BACK, FOUR TIMES
 *
 * The gateway's methods call one another and read the call's fields as they
 * go. A step cannot: its effects are carried out after it, and whatever they
 * lead to reads the state the step left. So wherever the gateway changes a
 * field after calling out, or needs an answer from another concern in the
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
 *    or of their turn ends a hold by resuming, the gateway drops the hold only
 *    after the resume and its idle check are done, and that idle check finds
 *    the hold still there (it is why an overlap waiting behind it is not
 *    answered then). So the hold stays in the state until `settle`.
 *  - `overlap.due { waited }` → `{ type: 'overlap.check', waited, ... }` with
 *    what the floor needs to know of the rest of the call. Always the last
 *    effect of its step.
 *
 * For this to hold the shell must store the new state before it carries out
 * any effect, carry the effects out in the order given, and start every step,
 * a nested one included, from the stored state (the other machines ask the
 * same).
 *
 * A pause needs no second step, though the gateway pauses in the middle of
 * its methods too. A player that reports marks from inside a `clear` (the
 * eval's and the simulator's do) can bring the idle check round while a
 * `playback.pause` is being carried out. In judgeHold the hold is marked
 * paused before playback is, so that check finds what the step left. In
 * interrupt the hold is made after the pause; but a hold begins with a pause
 * only while a reply is being generated and nothing is playing, and the idle
 * check stops at the reply being generated before it looks at the hold.
 *
 *
 * WIRING NOTES: what replaces what in realtime-voice.gateway.ts
 *
 * The playback and transcript machines are in the gateway already, each with
 * a method that sends an event and stores the state (`toPlayback`,
 * `toTranscript`) and one that carries out an effect (`afterPlayback`,
 * `afterTranscript`). The floor goes in the same way. The methods named below
 * are the gateway's as they stand with those two wired in.
 *
 * Fields of RealtimeCallSession that move into FloorState: `callerSpeaking`,
 * `speechBeganAt`, `voice`, `ear`, `lastVoicedAt`, `lastSoundAt`,
 * `endpointMs`, `endpoints`, `hold`, `overlapPending`, `overlapUnheard`,
 * `deferredTurns`, `deferredTimer`, `pauses`. (`unheardTurn` stays with the
 * reply.) Of `Hold`, `gauge` is a `GaugeState` and `timer`
 * says only whether the timer is running: the shell keeps the handles, by
 * name (`hold`, `deferred`, the names the gateway's timers already have).
 *
 * handleMessage, the media branch
 *   The frame is measured, journalled and passed to the model and the live
 *   transcriber as now. Its last three lines become
 *   `{ type: 'frame', rms, ms: frame.length / BYTES_PER_MS, playing: isPlaying(session.playback) }`.
 *   Effects: those of judgeHold, below. None on most frames.
 *
 * onSpeechStarted, interrupt
 *   `{ type: 'speech.started', playing: isPlaying(session.playback), responding: session.responding }`.
 *   Effects, in the gateway's order:
 *     quiet.clear        `this.clearNoInputTimer(session)`.
 *     timer.clear        the shell's timers, by name.
 *     playback.pause     `this.pausePlayback(session)`: the playback machine's
 *                        `pause`, and its `rewind` once Twilio is cleared,
 *                        which is between the gateway and that machine.
 *     timer.arm          `this.timer(session, name, ms, ...)`, sending
 *                        `{ type: 'timer.fired', name }` when it goes off. The
 *                        shell forgets a timer as it fires.
 *
 * forwardAudio, beginsOverCaller
 *   Before the audio goes to the playback machine, when
 *   `isCallerSpeaking(floor)`, the call is not closed, the response under way
 *   has not been dropped, and the message has no audio yet and is not stopped
 *   (`itemOf(session.playback, itemId)`): `{ type: 'reply.begins' }`. Whether
 *   the caller is talking, and whether a hold is already judging them, is the
 *   floor's to say. Effects: `timer.clear`, `playback.pause`, `timer.arm`,
 *   as for a speech onset that finds a reply being generated.
 *
 * afterPlayback, on `audio.send`
 *   While `spokeOverSilence(floor)`, for a message of the model's
 *   (`itemOf(...)?.synthetic === false`): `{ type: 'reply.sent' }`. No
 *   effects.
 *
 * playFiller
 *   Its new guard, `this.callerTalking(session)`, is `isCallerTalking(floor)`.
 *
 * onSpeechStopped, speechStopped
 *   `{ type: 'speech.stopped', durationMs }`. Effects: those of endHold, then
 *   `settle.due` when it resumed; or `trail` TALKED_OVER. The log line that
 *   goes with TALKED_OVER can be written from its payload.
 *
 * judgeHold
 *   Gone: the inside of `frame`.
 *
 * holdExpired
 *   `{ type: 'timer.fired', name: 'hold' }`. Effects: those of endHold.
 *
 * endHold
 *   Gone: the inside of `step`, in two halves.
 *   An interruption gives `timer.clear`, then
 *     playback.stop      `this.stopSpeaking(session, 'interrupted')`, which
 *                        cancels a reply under way, sends the playback
 *                        machine its `stop` and returns that step's
 *                        `reply.settled` effects, in order. With everything
 *                        the stop asked for carried out, send
 *                        `{ type: 'stop.done', stopped }`, each of them as
 *                        `{ text, bytesPlayed, bytesReceived,
 *                           readBack: Boolean(responseId && session.readBacks.has(responseId)),
 *                           ask: responseId ? session.asks.get(responseId) : undefined }`
 *                        (`ask` left out when there is none).
 *   and `stop.done` gives
 *     trail              `this.logEvent(session, effect.event, effect.payload)`.
 *                        logEvent still stamps the caller turn.
 *     operation          `enqueue(applyIntakeOperation(businessId, callId, effect.op))`,
 *                        with no fourth argument, as now.
 *     ask.unheard        `this.takeBack(session, effect.action, effect.turn)`.
 *                        Whether it was taken back already is takeBack's to know.
 *   A resume gives `timer.clear`, then
 *     playback.resume    `this.toPlayback(session, { type: 'resume',
 *                           turnEndedAt: session.turnEndedAt, lastSoundAt: effect.lastSoundAt,
 *                           replies: session.turnReplies })`.
 *                        The last effect it returns is `resume.done { resumedMs }`:
 *                        send `{ type: 'resume.done', resumedMs }` back.
 *   and `resume.done` gives `trail` HOLD_RESUMED, then
 *     idle.check         `this.checkIdle(socket, session)`.
 *   The two log lines of a resume can be written from the HOLD_RESUMED payload
 *   (`pausedMs` and `resumedMs`, or `voicedMs` when it has `playedThrough`).
 *
 * pausePlayback
 *   Stays, as what the effect `playback.pause` calls.
 *
 * measureEndpoint
 *   Gone: the inside of `caller.turn`.
 *
 * callerTurn
 *   Everything down to `session.turnEndedAt = Date.now()` stays, with
 *   `speechBeganAt(floor)` read where `session.speechBeganAt` was (the floor
 *   forgets it in the step that follows, and nothing in between reads it).
 *   Then `{ type: 'caller.turn', key: itemId }`, in the place of
 *   measureEndpoint. Effects:
 *     turn.measured      `session.timing = { turn, endedAt, lastSoundAt: effect.lastSoundAt, replies: [], fillers: 0 }`
 *                        and the record of the turn before, as now. First, so
 *                        the timing has the last sound before a resume spends it.
 *     timer.clear, playback.resume, settle.due
 *                        a hold the turn found still judging: resumed, then
 *                        dropped. `settle.due`: send `{ type: 'settle' }`.
 *     overlap.due        the turn was spoken over a reply that carried on:
 *                        send `overlap.check` (answerDeferred, below). The
 *                        gateway also lets go of the filler armed for the
 *                        turn before, here.
 *     turn.start         an ordinary turn: `this.startTurn(session)`. With
 *                        `unheard`, `session.unheardTurn = session.callerTurn`
 *                        first: the turn ended over a reply never heard.
 *   The gateway returns before the hold when the call is closed or has no
 *   ids. The floor knows the first from `teardown`. The second cannot happen:
 *   the model's callbacks exist only once the call has its ids.
 *
 * answerDeferred(socket, session, waited)
 *   `{ type: 'overlap.check', waited, playing: isPlaying(session.playback),
 *      responding: session.responding, toolsRunning: session.toolsRunning,
 *      wordsKnown: overlapKeys(floor).every((key) => transcribed(session.transcript, key)) }`
 *   from each place that calls it: on `overlap.due`; from checkIdle; and on
 *   the transcript machine's `caller.words`, when `isOverlap(floor, key)` (read
 *   before anything else is done about the words, as the gateway reads it).
 *   The timer's own call is `{ type: 'timer.fired', name: 'deferred' }`, which
 *   answers `overlap.due { waited: true }`. Effects: `timer.arm`,
 *   `timer.clear`, and
 *     overlap.heard      the rest of answerDeferred, which is the reply's:
 *                          const said = effect.keys.map((key) => callerWords(transcript, key))
 *                            .filter((text): text is string => Boolean(text)).join(' ').trim();
 *                          if (effect.known && said && session.services.judge) this.judgeOverlap(...)
 *                          else this.settleOverlap(socket, session, said, effect.known);
 *
 * judgeOverlap, settleOverlap, noReplyNeeded
 *   Not here: the reply machine's. They read nothing of the floor.
 *
 * afterPlayback, on `timing.replyReached`; stillThinking; nothingSaid
 *   `{ type: 'wait.over' }` wherever `session.lastSoundAt = null` is: where
 *   the reply to the turn goes out, and in stillThinking and nothingSaid. Not
 *   in noReplyNeeded, which leaves it.
 *
 * finish (teardown)
 *   `{ type: 'teardown' }` where the hold and its timer were let go. Effects:
 *   `timer.clear` for whichever of the two timers is running.
 *
 * Readers of the old fields use the selectors at the foot of this file:
 *   session.callerSpeaking          → isCallerSpeaking(state)
 *                                     moreNeverCame, wordsWaitOver,
 *                                     liveWordsHeard, wordsKnown,
 *                                     ackSilentSave, followBareAck
 *   session.hold (set or not)       → isHolding(state)
 *                                     playFiller, moreNeverCame,
 *                                     wordsWaitOver, liveWordsHeard,
 *                                     wordsKnown, followBareAck, judged,
 *                                     handleSilence
 *   hold && !hold.resumed           → isHeld(state): checkIdle
 *   hold?.paused && !hold.resumed   → the playback machine's own `isPaused`
 *                                     (forwardAudio); `holdsPlayback(state)`
 *                                     says the same from here
 *   session.speechBeganAt           → speechBeganAt(state): callerTurn
 *   session.lastSoundAt             → lastSoundAt(state): forwardAudio, for
 *                                     the playback machine's `audio.received`
 *                                     (a `playback.resume` carries it itself)
 *   session.endpointMs              → endpointMs(state): askForReply
 *   session.endpoints, .pauses      → endpoints(state), pauses(state): finish
 *   deferredTurns.length > 0        → overlapsWaiting(state)
 *                                     ackSilentSave, followBareAck, checkIdle
 *   deferredTurns.includes(key)     → isOverlap(state, key)
 *                                     turnWords, resolveLine
 *   session.voice.minVoicedRms      → voiceBar(state): no reader outside the
 *                                     floor today
 *   this.callerTalking(session)     → isCallerTalking(state): playFiller
 *   session.overlapUnheard          → spokeOverSilence(state): afterPlayback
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
 * KEPT AS THE GATEWAY HAS IT
 *
 * Each of these looks like a fault and is what the gateway does today. They
 * are kept so the machine can replace the gateway's code without changing a
 * recorded call, and each has a test that names it.
 *
 *  - `overlapPending` is set by every resume and cleared only by the next
 *    caller turn. A caller who is paused for, judged brief, and then keeps
 *    talking until the reply is given up has interrupted; their turn is still
 *    handled as a brief overlap: it waits for its words and may be judged to
 *    need no reply. (endHold, callerTurn)
 *  - A hold begins whenever a reply is under way, and `nothingHeard` says only
 *    that nothing was playing at that moment. A caller who has heard half a
 *    reply and speaks in a gap between two chunks of it is held as if they
 *    had heard none: that reply cannot be interrupted. (interrupt)
 *  - A reply the caller had heard none of is carried on when the longest
 *    pause runs out, even while they are still talking, unless 650 ms of it
 *    counted as voice; then it is held until their turn ends. (holdExpired)
 *  - Watching after a resume with nothing playing, the reply is never paused
 *    again. Once 650 ms have counted as voice the reply under way is given
 *    up, with `holdMs` counted from the first sound of the stretch; when
 *    nothing was left to stop, nothing is recorded of it. And if the hold was
 *    for a reply they had heard none of, nothing happens at all from then on:
 *    the count is not started again either. (judgeHold)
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
 *
 * Three that were kept at first have since been put right, in the gateway and
 * here in step:
 *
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

import { feedGauge, feedVoiceLevel, gaugeFloor, newGauge, newVoiceLevel, type GaugeState, type VoiceLevelState } from '../../audio/speech-gauge';
import { bytesToMs, heardPortion } from './playback';

/**
 * Voiced caller audio, after speech onset, that makes an interruption real.
 * "Yes, yes" is about 600 ms; a caller taking the floor keeps going past it.
 * The gateway has its own copy of each of these; those go when this machine
 * is wired in.
 */
export const BARGE_IN_VOICED_MS = 650;
/** Voiced caller audio, after speech onset, before playback is paused at all: a person talks straight through a shorter sound. */
export const PLAY_THROUGH_VOICED_MS = 300;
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
 * turn's speech, and the figure would be wrong rather than large.
 */
export const ENDPOINT_MAX_MS = 10_000;
/** Once the caller has heard the rest, how long a brief overlap waits for its words before it is handed on anyway. */
export const OVERLAP_TRANSCRIPT_WAIT_MS = 1_500;

/** The timer that ends the judging of a hold. */
export const HOLD_TIMER = 'hold';
/** The timer that gives up waiting for the words of an overlap. */
export const DEFERRED_TIMER = 'deferred';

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
   * Nothing was playing when they spoke: the reply was still being generated.
   * Then there is nothing to interrupt. Cancelling it would only lengthen the
   * silence they are already reacting to ("Hello?"), so the reply is kept and
   * played once they stop, and their words answered after.
   */
  readonly nothingHeard: boolean;
  /**
   * The hold was made as a reply's first audio came, with the caller already
   * talking (`reply.begins`). It is judged as a hold on a reply being
   * heard, by the gauge alone: OpenAI's measure of their speech began before
   * the reply did, and says nothing of how long they talked over it.
   */
  readonly begunOver: boolean;
}

/** What decided the end of a hold: the caller's voiced audio so far, the longest pause allowed, OpenAI's measure of the speech, or the turn ending first. */
export type DecidedVia = 'gauge' | 'timer' | 'speech_stopped' | 'turn_ended';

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
}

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
   */
  | { type: 'frame'; at: number; rms: number; ms: number; playing: boolean }
  /** OpenAI hears the caller begin to speak. `playing` as for a frame; `responding`: a reply is being generated. */
  | { type: 'speech.started'; at: number; playing: boolean; responding: boolean }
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
  /** OpenAI hears the caller stop. `durationMs`: its measure of how long they spoke. */
  | { type: 'speech.stopped'; at: number; durationMs: number }
  /** The caller's turn ended and its audio is in the conversation. `key`: the turn's audio item. */
  | { type: 'caller.turn'; at: number; key: string }
  /** One of the timers this machine armed has gone off. */
  | { type: 'timer.fired'; at: number; name: string }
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
  | { type: 'timer.arm'; name: string; ms: number }
  /** Stop that timer: it must not fire. */
  | { type: 'timer.clear'; name: string }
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
  | { type: 'turn.measured'; lastSoundAt: number | null; endpointMs: number | null }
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
  };
}

export function step(state: FloorState, event: FloorEvent): FloorStep {
  // 50 times a second: it takes no working copy it does not need.
  if (event.type === 'frame') return frame(state, event);

  const draft: Draft = { ...state };
  const effects: FloorEffect[] = [];
  switch (event.type) {
    case 'speech.started':
      speechStarted(draft, effects, event);
      break;
    case 'speech.stopped':
      speechStopped(draft, effects, event.at, event.durationMs);
      break;
    case 'reply.begins':
      replyBegins(draft, effects, event.at);
      break;
    case 'reply.sent':
      draft.overlapUnheard = false;
      break;
    case 'caller.turn':
      callerTurn(draft, effects, event.at, event.key);
      break;
    case 'timer.fired':
      if (event.name === HOLD_TIMER) holdExpired(draft, effects, event.at);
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
function frame(state: FloorState, event: Extract<FloorEvent, { type: 'frame' }>): FloorStep {
  // Every frame shapes the line's noise floor; only sound while OpenAI hears
  // speech is taken for the caller's.
  const heard = feedGauge(state.ear, event.rms, event.ms, state.voice.minVoicedRms);
  const lastVoicedAt = heard.voiced && state.callerSpeaking ? event.at : state.lastVoicedAt;

  if (state.hold) {
    const draft: Draft = { ...state, ear: heard.gauge, lastVoicedAt };
    const effects: FloorEffect[] = [];
    judgeHold(draft, effects, state.hold, event);
    return { state: draft, effects };
  }
  // Their own voice, with none of the receptionist's in the line.
  const voice = state.callerSpeaking && !event.playing ? feedVoiceLevel(state.voice, event.rms) : state.voice;
  return { state: { ...state, ear: heard.gauge, lastVoicedAt, voice }, effects: [] };
}

/** Every frame of caller audio while a hold is on: is this more than a short sound, and is it an interruption yet? */
function judgeHold(draft: Draft, effects: FloorEffect[], before: HoldState, event: Extract<FloorEvent, { type: 'frame' }>): void {
  const gauge = feedGauge(before.gauge, event.rms, event.ms).gauge;
  const hold: HoldState = { ...before, gauge };
  draft.hold = hold;

  if (gauge.voicedMs >= BARGE_IN_VOICED_MS) {
    if (!hold.nothingHeard) endHold(draft, effects, event.at, 'interrupt', 'gauge');
  } else if (gauge.trailingSilenceMs >= HOLD_RESUME_SILENCE_MS) {
    if (!hold.resumed) endHold(draft, effects, event.at, 'resume', 'gauge');
    // Watching after a resume: a new burst starts from zero, so "Hello.
    // ... Hello." never adds up to an interruption.
    else if (gauge.voicedMs > 0) draft.hold = { ...hold, gauge: newGauge(gaugeFloor(gauge), gauge.minVoicedRms) };
  } else if (!hold.paused && !hold.resumed && gauge.voicedMs >= PLAY_THROUGH_VOICED_MS) {
    // More than a short sound: stop talking over it while it is judged.
    draft.hold = { ...hold, paused: true, pausedAt: event.at };
    effects.push({ type: 'playback.pause' });
  } else if (hold.resumed && gauge.voicedMs >= PLAY_THROUGH_VOICED_MS && event.playing) {
    // They carried on after all, and the reply is playing over them: it is
    // paused again and judged afresh. Left to reach an interruption in one
    // unbroken burst, a slow speaker's sentence never did: on a real call
    // (09ba2f2a) the reply talked over four of them, each two seconds long.
    if (hold.timer) effects.push({ type: 'timer.clear', name: HOLD_TIMER });
    draft.hold = { ...hold, resumed: false, paused: true, nothingHeard: false, startedAt: event.at, pausedAt: event.at, timer: true };
    effects.push({ type: 'timer.arm', name: HOLD_TIMER, ms: HOLD_MAX_MS });
    effects.push({ type: 'playback.pause' });
  }
}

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
function speechStarted(draft: Draft, effects: FloorEffect[], event: Extract<FloorEvent, { type: 'speech.started' }>): void {
  draft.callerSpeaking = true;
  if (draft.speechBeganAt === null) draft.speechBeganAt = event.at;

  effects.push({ type: 'quiet.clear' });
  const watching = draft.hold;
  if (draft.closed || (watching && !watching.resumed)) return;
  if (!event.playing && !event.responding) return;

  if (watching?.timer) effects.push({ type: 'timer.clear', name: HOLD_TIMER });
  const nothingHeard = !event.playing;
  // A reply the caller has heard none of has no sentence to cut a hole in,
  // and must not start on top of them: it is held back from the first sound.
  if (nothingHeard) effects.push({ type: 'playback.pause' });
  draft.hold = {
    startedAt: event.at,
    gauge: newGauge(undefined, draft.voice.minVoicedRms),
    timer: true,
    paused: nothingHeard,
    pausedAt: nothingHeard ? event.at : null,
    resumed: false,
    nothingHeard,
    begunOver: false,
  };
  effects.push({ type: 'timer.arm', name: HOLD_TIMER, ms: HOLD_MAX_MS });
}

/**
 * Whether the caller is talking now, as a hold means it: OpenAI hears speech,
 * and their last sound was less than HOLD_RESUME_SILENCE_MS ago. OpenAI's
 * word alone will not do: it goes on hearing speech through the turn
 * detector's silence, about half a second after they have finished.
 */
const talking = (state: Pick<FloorState, 'callerSpeaking' | 'ear'>): boolean => state.callerSpeaking && state.ear.trailingSilenceMs < HOLD_RESUME_SILENCE_MS;

/**
 * A reply's first audio has come while the caller is talking. They began
 * before it did, so no speech onset found it playing or being generated, and
 * no hold was made: it used to start on top of them and play to its end. It
 * is taken for a reply they started talking over at its first instant: held
 * back from that instant, and from there under the rules of any hold on a
 * reply being heard. The quiet they have already kept counts: if that was
 * their last word, the reply goes HOLD_RESUME_SILENCE_MS after it.
 */
function replyBegins(draft: Draft, effects: FloorEffect[], at: number): void {
  const watching = draft.hold;
  if (draft.closed || !talking(draft) || (watching && !watching.resumed)) return;

  if (watching?.timer) effects.push({ type: 'timer.clear', name: HOLD_TIMER });
  effects.push({ type: 'playback.pause' });
  const fresh = newGauge(undefined, draft.voice.minVoicedRms);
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
  };
  effects.push({ type: 'timer.arm', name: HOLD_TIMER, ms: HOLD_MAX_MS });
}

/** OpenAI's own verdict on how long the caller spoke, once their speech ends. */
function speechStopped(draft: Draft, effects: FloorEffect[], at: number, durationMs: number): void {
  draft.callerSpeaking = false;
  const hold = draft.hold;
  if (!hold) return;

  if (!hold.resumed) {
    const interrupt = durationMs >= BARGE_IN_VOICED_MS && !hold.nothingHeard && !hold.begunOver;
    endHold(draft, effects, at, interrupt ? 'interrupt' : 'resume', 'speech_stopped', durationMs);
    // Resumed: the hold is dropped once the resume and its idle check are done.
    if (!interrupt) {
      draft.closing = { turn: null };
      effects.push({ type: 'settle.due' });
    }
    return;
  }
  if (durationMs >= TALKED_OVER_MS && !hold.begunOver) {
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
function callerTurn(draft: Draft, effects: FloorEffect[], at: number, key: string): void {
  draft.speechBeganAt = null;

  // How long the turn took to be ended after the caller's last sound. The
  // reply's own latency is counted from the end of the turn, so without this
  // the turn detector's share of the caller's wait is in no figure at all.
  const last = draft.lastVoicedAt;
  draft.lastVoicedAt = null;
  const measured = last !== null && at - last <= ENDPOINT_MAX_MS;
  draft.lastSoundAt = measured ? last : null;
  draft.endpointMs = measured ? at - last : null;
  if (draft.endpointMs !== null) draft.endpoints = [...draft.endpoints, draft.endpointMs];
  effects.push({ type: 'turn.measured', lastSoundAt: draft.lastSoundAt, endpointMs: draft.endpointMs });
  if (draft.closed) return;

  // Speech that ended before the receptionist was cut off was brief.
  const hold = draft.hold;
  if (hold && !hold.resumed) {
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
function holdExpired(draft: Draft, effects: FloorEffect[], at: number): void {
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
  if (hold.gauge.voicedMs < BARGE_IN_VOICED_MS && !(stillTalking && !hold.nothingHeard)) endHold(draft, effects, at, 'resume', 'timer');
  else if (!hold.nothingHeard) endHold(draft, effects, at, 'interrupt', 'timer');
  // else: keep holding an unheard reply until the caller's turn ends.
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
  };

  if (outcome === 'interrupt') {
    draft.hold = null;
    draft.awaiting = { kind: 'stop', decided };
    effects.push({ type: 'playback.stop', reason: 'interrupted' });
    return;
  }

  draft.hold = { ...hold, timer: false, resumed: true, gauge: newGauge(gaugeFloor(hold.gauge), hold.gauge.minVoicedRms) };
  // A reply that began as they were finishing, and over which they made no
  // sound at all, was not spoken over: their turn is an ordinary one.
  if (!(hold.begunOver && hold.gauge.voicedMs === 0)) draft.overlapPending = true;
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
  if (asked?.ask && asked.text.includes('?') && !heardOf(asked).includes('?')) {
    effects.push({ type: 'ask.unheard', action: asked.ask.action, turn: asked.ask.turn });
  }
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
 * Was `session.hold && !session.hold.resumed`: checkIdle.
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
 * on too. Null when no hold is on. No reader in the gateway today, which has
 * the three as two flags: for the rules a simulated call is checked against.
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
