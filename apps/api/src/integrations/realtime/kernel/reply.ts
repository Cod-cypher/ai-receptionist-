/**
 * The reply of a live call: one machine of the call kernel. When a reply is
 * asked of the model, which of the replies it starts is the one the caller is
 * waiting for, and what covers their wait until they hear it. Pure:
 * `step(state, event)` gives the next state and what the shell must do about
 * it. No sockets, no clock, no awaits, no logging.
 *
 * The voice gateway (realtime-voice.gateway.ts) is its shell: it holds the
 * state and the timers, sends the events and carries out the effects, and
 * keeps what a reply says. The machine took the place of the gateway's own
 * reply code (as it stood at fe9deea) and does what that code did, the
 * oddities included: see KEPT AS THE GATEWAY HAD IT below. reply.test.ts
 * holds it to a copy of that code. When it took over, the journals of 1,000
 * fuzzed calls and of the 48 golden ones came out the same, byte for byte.
 *
 *
 * WHAT IT KEEPS
 *
 *  - Whether a reply is owed, and the stall clock: five seconds at a time,
 *    either counting a reply that has not started (`stallCounts`) or covering
 *    the caller's silence once one has started and said nothing.
 *  - The number of each request, the response under way, the replies dropped
 *    unheard, the replies that may answer the caller's latest turn, and the
 *    numbers below which a reply is dropped when it starts.
 *  - The first reply to a turn while it is held for the caller's words, and
 *    the reply to a sentence broken off while they are given a moment.
 *  - Whether tools are running or a save is pending, and whether a turn ended
 *    meanwhile; the reply that asked the next question before the save.
 *  - Failed replies and their retry, guardrail stops, the turn's filler.
 *  - The ending: begun, goodbye asked for, goodbye said.
 *
 * THE STATES (`replyPhase`), for one caller turn's reply:
 *
 *   quiet       nothing is owed and nothing is under way
 *   owed        owed and not asked for: the backend's state is being read,
 *               or the reply is held for the caller's words or for the rest
 *               of their sentence (`heldForWords`, `waitingForMore`)
 *   responding  a response is under way
 *   tools       its tools are running, or their results are being sent back
 *   ending      the call is ending: only a goodbye is wanted
 *   closed      the call is over
 *
 * with the stall clock beside them: stopped, counting (a reply was owed when
 * it was started and none has started since) or covering.
 *
 *
 * WHERE THE REPLY ENDS AND THE SHELL BEGINS
 *
 * The machine keeps every field of the reply and decides everything that
 * turns on those fields and on time. It reads no word the caller said, no
 * state of the backend's, no plan, no instructions and nothing the model
 * said: what a note or a request says is the shell's. Where the gateway's
 * methods looked at such things in the middle of a decision, the shell looks
 * first and sends the answer with the event, as a fact (`AskFacts`,
 * `replace`, `caller`, `changed`, ...). Every such fact is pure of the
 * reply's state, so it does not matter that it is read before the step and
 * not in the middle of it; the two that are not (`canDrop`, `playing`) are
 * read of the response the machine names (`currentResponse`) before anything
 * in the step can have changed them.
 *
 * A request is a typed kind here (`RequestKind`); the string that is sent to
 * the model and journalled is `REQUEST_REASON[kind]`, and `kindOfReason`
 * reads one back as a reply starts.
 *
 * Left with the gateway, because they are content or other concerns:
 * `activePlan`, `pinned`, `lastRequested`, `responseReasons`, `readBacks`,
 * `asks`, `savedAck`, `redirectedThisTurn`, `ackFollowedTurn`, `carried`,
 * `turnKey`, `liveText`, `awaitingGreeting`, `greetingResponseId`,
 * `pricingAllowed`, `timing` and the latency lists, `silences`, `failure`,
 * the no-input timer's handle, and the start and limit timers. The words of
 * the reply that spoke first (`spokenFirst.words`, `.said`) stay with it too:
 * the machine keeps the turn, the tag and the response.
 *
 *
 * THE SHELL COMES BACK, SIX TIMES
 *
 *  - `state.read { turn }` -> the backend's state, once read, comes back as
 *    `state.ready` with the same `turn`. Reads come back in the order asked.
 *  - `tools.run` -> when every tool has been run, `tools.done { ended }`; if
 *    running them threw, `tools.failed`.
 *  - `results.due { closing, spokeMeanwhile }` -> the shell works out what the
 *    results' note and reply say (it may play the save's ack and stop a stray
 *    question on the way, each of which is a step of its own), then sends
 *    `results.ready`. Always the last effect of its step.
 *  - `filler.play` -> if a recording was played, `filler.played`. Not when
 *    none was (the caller is talking, something is playing, the stream is
 *    shut, no clip of that kind).
 *  - `idle.due` -> `idle.check`, with what playback and the floor say now.
 *    Always the last effect of its step.
 *  - `ack.follow` -> `ask { kind: 'afterAck' }` if the reply was an ack and
 *    nothing else (followBareAck's checks are the shell's); else nothing.
 *
 * For this to hold the shell must store the new state before it carries out
 * any effect, carry the effects out in the order given, and start every
 * step, a nested one included, from the stored state.
 *
 * The gateway changed its fields as it went, and what it called on the way
 * read them half changed. A step's effects all see the state the step left.
 * Each effect that leads anywhere was looked at for that:
 *
 *  - `playback.done`, `playback.drop`: the playback machine settles lines and
 *    the transcript writes them. Neither reads the reply. (The gateway's
 *    responseDone went on changing fields after `response.done` was sent to
 *    playback; nothing that step leads to looks at them.)
 *  - `filler.play` from the stall clock: the gateway played with the clock's
 *    handle already forgotten, so the played clip did not start the clock
 *    again; here the clock is armed in the state before the clip plays.
 *    `filler.played { kind: 'stall' }` therefore leaves the clock alone.
 *  - `request`, `results.submit`: the model answers in a later step. The
 *    gateway set `spokenFirst` and `judgedYesSeq` after sending the request;
 *    a model that began its reply from inside `requestResponse` would have
 *    found them unset there and set here. OpenAI's does not, nor does the
 *    simulator's: of 9,676 replies begun on 1,000 fuzzed calls, none began
 *    inside a request, and the gateway's tests' model never answers one.
 *  - `hangup`, `fail`: a socket that reports its close from inside `close()`
 *    comes back as `teardown`; both are the last thing their step does that
 *    matters.
 *
 * Within one step the gateway did three kinds of thing, and each kind keeps
 * its order here: what is said to the model, to playback or to Twilio (and
 * the filler bank's `next`), in the order of the effects; what is queued for
 * the backend (trail, state reads, provider errors), likewise; and timers,
 * likewise. Between the kinds the order is not always the gateway's (a
 * state note was added before the stall clock was armed; here the clock's
 * effect comes before the `request` that carries the note). Nothing can tell:
 * a timer armed is seen only when it fires, and queued work runs after the
 * step. The journals named above are the proof of it: they record what is
 * said, what is queued and what fires, each in its order.
 *
 *
 * HOW THE GATEWAY USES IT (realtime-voice.gateway.ts)
 *
 * The call's session holds one `ReplyState`, beside the other machines'
 * states, made as the stream connects with the call's settings. `toReply`
 * sends an event and `afterReply` carries out each effect, in the order
 * given. The gateway keeps the timers' handles, by name (`replyTimers`), and
 * of the reply nothing else but its content, each piece set just before the
 * event that may need it: `asking` (the turn's reply and the caller's words
 * the event is about), `held` and `broken` (the replies the machine holds
 * for words or for the rest of a sentence), `starting`, `redirecting`,
 * `rewording`, `acking`, `tripped`, `judging`, `done`, `spokeFirst`, and the
 * two closures over a tool run's results (`resultsDue`, `resultsSubmit`).
 * It still counts caller turns for itself (`callerTurn`), in step with the
 * machine, and keeps its own `closed`.
 *
 * Nothing of the reply runs on a frame of the caller's audio: the media
 * branch sends the floor its frame and reads no reply state. `idle.check` is
 * asked at every mark Twilio echoes; while anything is still playing the
 * machine would do nothing, so the gateway does not send it then.
 *
 * Two of the gateway's guards have no part in the machine, and cannot fail
 * once a call has started: a turn is not started for a call without its ids,
 * and tools are not run without an executor (the machine is told
 * `tools.failed` if there is none).
 *
 *
 * THE EVENTS, and where the gateway sends each from
 *
 *   caller.turn       callerTurn, once the turn is counted and its line
 *                     placed, just before the floor's `caller.turn`.
 *   turn.start        the floor's `turn.start` (`unheard` as given); the
 *                     overlap path (judgeOverlap, settleOverlap) with
 *                     `overlap`: whether there were words to quote.
 *   state.ready       the state read asked for by `state.read` came back.
 *                     Not sent once `isClosed` or `isEnding` (the machine
 *                     returns on both all the same). `ask`: the facts for
 *                     askForReply with `isOrdinary(...) ? turnWords : none`.
 *   words.in          wordsArrived and liveWordsHeard, when the turn held for
 *                     words (`heldForWords`) has them, or has none coming.
 *   words.known       wordsKnown, with its checks of content as facts.
 *   timer.fired       a timer armed for `timer.arm`. `wordsWait` and
 *                     `unfinished` come with the facts their reply needs.
 *   response.started  the model's onResponseStarted.
 *   response.done     the model's onResponseDone, after the greeting is put
 *                     to be recorded.
 *   tools.done, tools.failed, results.ready    see the round trips.
 *   filler.played     a recording went out: the stall clock's cover
 *                     (`stall`), the turn's filler (`turn`), the ack for a
 *                     silent save (`ack`), whoever asked for it.
 *   reply.reached     the playback machine's `timing.replyReached`, after the
 *                     floor's `wait.over`.
 *   reply.heard       afterPlayback, on `audio.send`, while `coversSilence`
 *                     and `mayAnswer` say so.
 *   overlap.turn      the floor's `overlap.due` with `waited` false, before
 *                     the overlap is looked at.
 *   overlap.none      noReplyNeeded.
 *   idle.check        checkIdle, wherever it was called from.
 *   ask               the greeting (handleStart) and `ack.follow`.
 *   goodbye           the tenant's time limit and the turn limit.
 *   silence           handleSilence, once the backend has counted it and the
 *                     shell's own checks have passed.
 *   guardrail.stopped checkGuardrails, once the reply is stopped.
 *   redirect          checkRequiredAction, once the question is stopped.
 *   judged            judged, with what the backend and the plan say.
 *   teardown          teardown, as the call is marked closed.
 *
 * THE EFFECTS, and what the shell does for each
 *
 *   timer.arm, timer.clear   `this.timer(session, name, ms, ...)` and its
 *                     clearing, by name. A clear for a timer that is not
 *                     running is nothing (after the call is over; see KEPT).
 *   quiet.clear       `clearNoInputTimer`.
 *   quiet.time        `armNoInputTimer`.
 *   request           the note or notes for this kind, the trail's
 *                     REPLY_REQUESTED, the turn's timing, `lastRequested`,
 *                     then `requestResponse` with `tag`, in that order.
 *   results.submit    `submitToolResults` with the request (`tag`) or none,
 *                     then the trail.
 *   model.cancel      `cancelResponse({ keepQueued: true })`.
 *   playback.drop     the playback machine's `response.dropped`.
 *   playback.done     the playback machine's `response.done`.
 *   reply.begun       the response is counted as a read-back or an ask.
 *   state.read        the backend's state, in the call's queue.
 *   words.hold        the shell keeps the turn's reply (its state and plan)
 *                     until `request` names the turn again.
 *   words.waited      `timing.wordsMs`.
 *   more.wait         the trail, and the words broken off are kept.
 *   no.reply          the log and the trail's OVERLAP_DECIDED.
 *   floor.wait.over   the floor's `wait.over`.
 *   idle.due, results.due, filler.play, ack.follow, tools.run   see above.
 *   overlap.check     `answerDeferred`.
 *   hangup            `hangUp`.
 *   stalled           the log. provider.error: `recordProviderError`, queued.
 *   fail              `fail(session, why)`.
 *   ending.begun      the ending note, pinned; the pinned state is let go.
 *   unsaved.check     `recordUnsavedFollowUp`.
 *   guardrail.record  the log and the trail's GUARDRAIL_TRIPPED, `attempt`.
 *   plan.adopt        `activePlan` becomes the judged plan.
 *
 *
 * KEPT AS THE GATEWAY HAD IT
 *
 * Each of these looks like a fault and is what the gateway does. Each has a
 * test that names it. The names in brackets are the gateway's methods.
 *
 *  - A reply held for the caller's words while they talk again has its stall
 *    clock stopped, but not `stallCounts`: their next turn then does not
 *    clear `unheardStalls`. (wordsWaitOver, callerTurn)
 *  - A reply held for words that finds tools running is left to the results,
 *    and stays owed with the stall clock counting: a reply nobody asked for
 *    is recorded as stalled five seconds on. (wordsWaitOver, askHeldReply)
 *  - Once a silence has been counted the ending is not looked at again: a
 *    silence check or a second goodbye is asked for on a call already
 *    ending. (handleSilence)
 *  - No turn ended over an unheard reply is 0, and so is the turn of a reply
 *    asked for before the caller has spoken: it is taken for one, and every
 *    reply asked for so far is superseded. (askForReply)
 *  - An overlap handed on with no words to quote is an ordinary turn: its
 *    reply is held for words and quotes the latest turn's. (startTurn)
 *  - A reply with no number (one the model began unasked) may answer the
 *    turn, and is never dropped as superseded. (onResponseStarted)
 *  - A reply dropped as it starts because the call is ending is counted as a
 *    read-back or an ask first. (onResponseStarted)
 *  - A save asked for on its own that fails leaves the turn that ended
 *    meanwhile waiting on its retry. (responseDone)
 *  - The reply that takes the place of a failed one (a save, a retry) is
 *    asked for with no idle check after it. (responseDone)
 *  - A filler or an ack played while the clock covers the caller's silence
 *    starts its five seconds again; one played for a stall does not.
 *    (playFiller, replyStalled)
 *  - Guardrail stops are counted over the call for the recovery (own words
 *    once, the fixed line after) and over the turn for giving up.
 *    (checkGuardrails)
 *  - The timers stopped when the call ends are not forgotten: a request made
 *    after it finds the turn's filler still set and arms it again, and
 *    clears a retry that is no longer running. (finish, numbered)
 *  - Tools that fail leave `turnDuringTools` as it was. (runTools)
 */

/**
 * A reply asked of the model that has not started after this long has
 * stalled. On a real call OpenAI took 16 s to start one; the caller waited in
 * silence, was counted as silent themselves, twice, and the call was closed.
 * A stalled reply is covered by a filler line and is never counted as the
 * caller's silence. The same clock covers a reply that has started and says
 * nothing (a save the model is slow over, a reply that fails or is stopped):
 * it runs from the last thing the caller heard until they hear the reply.
 */
export const REPLY_STALL_MS = 5_000;
/** Stalls after which the gateway stops waiting for that reply and treats the line as idle again. */
export const REPLY_STALL_LIMIT = 6;
/** A reply OpenAI reports as failed is asked for again, this many times per caller turn. */
export const FAILED_REPLY_RETRIES = 2;
export const FAILED_REPLY_RETRY_MS = 1_500;
/** Replies stopped for breaking a rule on one caller turn, past which the model is given up on and the call ends as a failure. */
export const GUARDRAIL_STOPS_PER_TURN = 3;
/** Silence after the caller's turn before a filler line ("Mm-hm.") covers the wait for the reply. */
export const FILLER_AFTER_MS = 1_100;
/**
 * The least time a reply asked of the model is given to start before a
 * filler covers the wait. On a live run (8 calls, 18 Nov) a reply's first
 * audio came a median 657 ms after it was asked for (p90 1,105 ms), and it
 * was asked for about 430 ms after the turn ended: right at FILLER_AFTER_MS.
 * A filler played on 16 of 19 turns, each just ahead of the reply, which
 * then waited for the clip to finish: about 0.6 s added to the turns the
 * filler was meant to shorten.
 */
export const FILLER_AFTER_REQUEST_MS = 1_200;
/**
 * How soon the sound of listening ("Mm-hm.") is played on a turn whose reply
 * is held for the caller's words: this long after the hold begins.
 *
 * FILLER_AFTER_MS and FILLER_AFTER_REQUEST_MS keep a filler from landing
 * just ahead of a reply that was about to start anyway. A reply held for
 * its words is not about to start: it has not been asked for, and when it
 * is, its first sound is most of a second off. On a real call (18120637)
 * the gateway learned of a turn's end 1.2 s after the caller's last sound,
 * held the reply for the words on eight turns of thirteen, and the first
 * thing the caller heard on those turns came 1.9 to 2.9 s after they had
 * stopped. Played here, a sound of listening reaches them about 1.4 s after
 * they stop, and is over by the time the reply or its ack begins.
 *
 * Not at once: words that come within this of the hold send the reply
 * straight away, and the filler then waits its turn as before
 * (`numbered`). Only on a turn that held a voice (`voiced`): a click the
 * turn detector took for speech is not answered "Mm-hm.".
 */
/** How long a recorded acknowledgement covers the wait for the reply behind it, before a sound of listening is due. A reply starts well inside it. */
export const ACK_COVERS_MS = 2_500;
export const FILLER_WHEN_HELD_MS = 200;
/** While the caller talks over a reply held for their words, how often to look whether they have stopped. */
export const WORDS_WAIT_RECHECK_MS = 200;
/**
 * How much longer a reply held for the caller's words goes on waiting when
 * neither transcriber has answered for the turn at all: its transcript is
 * on its way, and has only not come yet.
 *
 * Asked for without them, the reply is made from the audio alone. That is
 * right for most turns and quick. But when the words then show a line that
 * needs another kind of reply (a question, small talk, "What?"), the reply
 * asked for is given up and asked for again, and OpenAI takes a long time to
 * start a reply behind one it has just cancelled. On a real call (18120637)
 * the first two turns went that way: the transcripts came 0.8 s and 1.3 s
 * after the turns, the replies had been asked for at 0.5 s, and the ones that
 * replaced them started 1.6 s and 2.0 s after the cancel. Waiting for the
 * words would have cost 0.3 s and 0.8 s.
 *
 * On seven earlier calls the transcript came within 0.7 s of the turn every
 * time; on that slow one, within 1.3 s. This covers the second figure. A
 * transcript that has still not come by then is not waited for: the reply
 * is asked for from the audio, as before.
 */
export const WORDS_LATE_MS = 800;
/**
 * How long a caller who broke off mid-sentence ("I am on the", "so what
 * happens if we try to") is given to go on before they are asked to. The turn
 * detector ends a turn on a pause; a pause in the middle of a sentence is
 * not the end of one, and a reply there talks over the rest of it.
 */
export const UNFINISHED_WAIT_MS = 1_200;
/** While the caller is talking again at the end of that wait, how often to look whether they have stopped. */
export const UNFINISHED_RECHECK_MS = 300;
/** Longest wait for the goodbye to be spoken and played once the call has ended. */
export const GOODBYE_LIMIT_MS = 20_000;

/** Every kind of request, and the reason it is sent and journalled under. */
export const REQUEST_REASON = {
  greeting: 'greeting',
  callerTurn: 'caller-turn',
  judgedYes: 'judged-yes',
  redirect: 'redirect',
  speakFirst: 'speak-first',
  saveAfter: 'save-after',
  callerWords: 'caller-words',
  afterAck: 'after-ack',
  toolResults: 'tool-results',
  readBack: 'read-back',
  retry: 'retry',
  silenceCheck: 'silence-check',
  notCaught: 'not-caught',
  selfTalkRecovery: 'self-talk-recovery',
  guardrailRecovery: 'guardrail-recovery',
  guardrailFallback: 'guardrail-fallback',
  toolResultsGoodbye: 'tool-results-goodbye',
  retryGoodbye: 'retry-goodbye',
  unconfirmedGoodbye: 'unconfirmed-goodbye',
  confirmedGoodbye: 'confirmed-goodbye',
  timeLimitGoodbye: 'time-limit-goodbye',
  turnLimitGoodbye: 'turn-limit-goodbye',
  silenceGoodbye: 'silence-goodbye',
  selfTalkRecoveryGoodbye: 'self-talk-recovery-goodbye',
  guardrailRecoveryGoodbye: 'guardrail-recovery-goodbye',
  guardrailFallbackGoodbye: 'guardrail-fallback-goodbye',
} as const;

export type RequestKind = keyof typeof REQUEST_REASON;

const KIND_OF_REASON = new Map<string, RequestKind>((Object.keys(REQUEST_REASON) as RequestKind[]).map((kind) => [REQUEST_REASON[kind], kind]));

/** The kind a reply was asked for as, from the reason the model gives back when it starts; null for a reply nobody numbered. */
export function kindOfReason(reason: string | undefined): RequestKind | null {
  return (reason !== undefined && KIND_OF_REASON.get(reason)) || null;
}

/** Replies that end the call are requested with a reason ending in "goodbye". */
export function isGoodbyeKind(kind: RequestKind | null): boolean {
  return kind !== null && REQUEST_REASON[kind].endsWith('goodbye');
}

/** The timers this machine arms, each by the name its firing is journalled under. */
export type ReplyTimer = 'stall' | 'retry' | 'filler' | 'wordsWait' | 'unfinished' | 'end';

/** Why a turn's reply is being asked for. */
export type TurnReason = 'callerTurn' | 'judgedYes' | 'redirect';

/** A turn's reply on its way to being asked for: what the machine needs of it, and what the shell gave to know it by. */
export interface TurnRef {
  readonly reason: TurnReason;
  /** The caller turn it was begun on. */
  readonly turn: number;
  /** There are words said over the receptionist to quote. */
  readonly overlap: boolean;
  /** The caller's words, whose answer the backend has saved. */
  readonly answered?: string;
  /** The shell's own handle on what else goes with it (the overlap's words, the stopped question). */
  readonly ref?: number;
}

/** What the shell read of the caller's words and the backend's state for askForReply. */
export interface AskFacts {
  /** The words are a sound of thinking and nothing else, on a turn that is waited on: no reply. */
  readonly hesitation: boolean;
  /** The words broke off mid-sentence, on an ordinary turn, or are otherwise to be given a moment to go on. */
  readonly unfinished: boolean;
  /** How long that moment is. Unset: UNFINISHED_WAIT_MS. */
  readonly waitMs?: number;
  /** They answered a question whose follow-up is known, and it is asked before the save. */
  readonly speakFirst: boolean;
  /** `canDropUnheard` of the response under way (`currentResponse`); false when there is none. */
  readonly canDrop: boolean;
}

/** What does not change over a call. */
export interface ReplySettings {
  /** The call has filler lines (`session.fillers`). */
  readonly fillers: boolean;
  /** How long the first reply to a turn may wait for the caller's words; 0 asks at once. */
  readonly wordsWaitMs: number;
  /**
   * No words, no reply (AI_REALTIME_ENDPOINT=own): the first reply to a turn
   * is held for its words always, also with no filler to cover the wait and
   * with the wait set to 0, and a turn whose words never come is answered as
   * one with none (`wordless`). Not given: as before.
   */
  readonly wordsRequired?: boolean;
}

export interface ReplyState {
  readonly settings: ReplySettings;
  /** The call is over. */
  readonly closed: boolean;
  /** The backend has ended the call: only the goodbye is wanted. */
  readonly ending: boolean;
  /** The reply that ends the call has been asked for. */
  readonly goodbyeRequested: boolean;
  /** Replies the caller could hear, done since the call began ending. */
  readonly responsesSinceEnding: number;
  /** The `end` timer is running. */
  readonly end: boolean;
  /** Caller turns so far. */
  readonly callerTurn: number;
  /** When the caller's latest turn ended, until the reply to it reaches them or it is found to need none. */
  readonly turnEndedAt: number | null;
  /** The caller turn that ended over a reply they had heard nothing of, until a reply to it is asked for. 0 for none. */
  readonly unheardTurn: number;
  /** A reply has been asked of the model, or is about to be, and has not started. */
  readonly owed: boolean;
  /** The stall clock's handle is set. */
  readonly stall: boolean;
  /** The clock was started with a reply owed, and none has started since. */
  readonly stallCounts: boolean;
  readonly stalls: number;
  /** Times in a row the clock has run out without the caller hearing a reply. */
  readonly unheardStalls: number;
  /** The number of the latest request. */
  readonly requestSeq: number;
  /** Replies asked for with a lower number are dropped unheard when they start. */
  readonly supersededBelow: number;
  /** The number of a reply asked for because the backend took a yes itself, until it starts. */
  readonly judgedYesSeq: number | null;
  /**
   * A reply for a change of plan the judge brought about has been begun, and
   * the state it will be asked for under is still being read. A second
   * judgment that lands meanwhile begins no second one: the state is read
   * after both, and the one reply is asked for under the plan as it then is.
   * On a real call (ada4611e) two judgments landed 15 ms apart and the reply
   * was asked for twice.
   */
  readonly judgedStarting: boolean;
  /**
   * The caller turn whose state is being read for its reply, until it is
   * ready; null when none is. A change of plan judged meanwhile is in that
   * state already: the backend's work runs in order, and the reading was
   * asked for before the judgment came back, so it runs after it.
   */
  readonly turnReading: number | null;
  /** When a reply was last asked of the model; null before the first. A filler is not played hard on the heels of one. */
  readonly requestedAt: number | null;
  /** The number of the last reply asked for before the caller's latest turn ended. */
  readonly turnSeq: number;
  /** The replies that may answer the caller's latest turn, by response. */
  readonly turnReplies: readonly string[];
  readonly responding: boolean;
  /** The response under way. */
  readonly current: string | null;
  /** Replies dropped unheard. */
  readonly stale: readonly string[];
  /** Replies OpenAI reported as failed since the caller's last turn. */
  readonly failedThisTurn: number;
  /** The retry timer's handle is set: whether the failed reply was the greeting, and the caller turn it failed on. */
  readonly retry: { readonly greeting: boolean; readonly turn: number } | null;
  /** Replies stopped for breaking a rule, over the call and since the caller's last turn. */
  readonly guardrailTrips: number;
  readonly guardrailStopsThisTurn: number;
  /** When the armed filler is due; null when its handle is not set. */
  readonly filler: number | null;
  /** The first reply to the caller's latest turn, held for their words. `timer`: its timer is running. */
  readonly wordsWait: { readonly key: string; readonly turn: TurnRef; readonly since: number; readonly timer: boolean } | null;
  /** The reply to a sentence broken off, held while the caller is given a moment. */
  readonly unfinished: { readonly turn: TurnRef; readonly timer: boolean } | null;
  readonly toolsRunning: boolean;
  /** The save that follows a reply which spoke first has been asked for and its results are not back. */
  readonly savePending: boolean;
  /** A caller turn ended while tools ran; the results' reply covers it. */
  readonly turnDuringTools: boolean;
  /** The reply to the latest turn asked the next question before the save. */
  readonly spokenFirst: { readonly turn: number; readonly tag: string; readonly responseId: string | null } | null;
  /** The backend took a yes while a reply was under way: the caller's words, until the fresh plan is delivered. */
  readonly replan: string | null;
  /** Between `results.due` and `results.ready`: whether the call was ending as the tools finished. */
  readonly results: { readonly closing: boolean } | null;
}

/** What can happen to the reply. `at` is when, in milliseconds. */
export type ReplyEvent =
  /** The caller's turn ended and has been counted. */
  | { type: 'caller.turn'; at: number }
  /** A turn is to be answered. `unheard`: it ended over a reply the caller heard nothing of. `overlap`: there are words said over the receptionist to quote. */
  | { type: 'turn.start'; at: number; overlap: boolean; unheard?: boolean; ref?: number }
  /**
   * The backend's state for `turn` is back. `ended`: it ended the call
   * instead. `hasState`: there is a state to pin. `key`: the audio item of the
   * caller's latest turn. `wordsIn`: that turn is transcribed, by either
   * transcriber, or known to have no words. `fillersEmpty`: the filler bank
   * is there and holds no recording (`fillers.size === 0`), asked now: the
   * bank fills as the API starts.
   */
  | {
      type: 'state.ready';
      at: number;
      turn: TurnRef;
      ended: boolean;
      hasState: boolean;
      key: string | null;
      wordsIn: boolean;
      fillersEmpty: boolean;
      /** The turn held a voice, by the gateway's own ear: some hundreds of milliseconds of it, not a click. */
      voiced?: boolean;
      /**
       * The turn's words are in, and there are none: two transcribers heard it
       * and neither made out a word (as `noWords` of the wait for them, below).
       * `spoke` and `lineReady` as there.
       */
      noWords?: boolean;
      spoke?: boolean;
      lineReady?: boolean;
      ask: AskFacts;
    }
  /**
   * The words of the turn held for them are here, or will not come. `busy`:
   * the caller is speaking again or a hold is on. `noWords`: two transcribers
   * heard the turn and neither made out a word.
   */
  | { type: 'words.in'; at: number; busy: boolean; noWords: boolean; spoke?: boolean; lineReady?: boolean; ask: AskFacts }
  /**
   * The words of the caller's latest turn are transcribed. `deferred`: said
   * over the receptionist. `unfinished`: they break off mid-sentence.
   * `replace`: every check of content in wordsKnown says the reply should be
   * asked for again with them. `playing`: `isPlaying`.
   */
  | { type: 'words.known'; at: number; busy: boolean; deferred: boolean; unfinished: boolean; replace: boolean; canDrop: boolean; playing: boolean; ask: AskFacts }
  | { type: 'timer.fired'; at: number; name: 'stall' | 'retry' | 'filler' | 'end' }
  | { type: 'timer.fired'; at: number; name: 'wordsWait'; busy: boolean; noWords: boolean; spoke?: boolean; lineReady?: boolean; pending?: boolean; ask: AskFacts }
  | { type: 'timer.fired'; at: number; name: 'unfinished'; busy: boolean; ask: AskFacts }
  /** The model has begun a response. `tag`: the request's number, when it had one. */
  | { type: 'response.started'; at: number; responseId: string; tag?: string; kind: RequestKind | null }
  /**
   * A response is done. `toolCalls`: how many it made. `kind`: what it was
   * asked for as. `greeting`: it was the greeting, and there is one to say
   * again. `detail`: why it failed, when it did.
   */
  | {
      type: 'response.done';
      at: number;
      responseId: string;
      status: string;
      toolCalls: number;
      kind: RequestKind | null;
      greeting: boolean;
      detail: string;
      /**
       * Whether the turn's words, as they are when this response is done, hold
       * anything to save. False only for the reply that spoke first on a turn
       * with no words or nothing in them to save: then no save is asked for
       * after it. Left out, a save is asked for as before.
       */
      saves?: boolean;
    }
  /** Every tool of the response has been run. `ended`: one of them ended the call. */
  | { type: 'tools.done'; at: number; ended: boolean }
  /** Running the tools threw. */
  | { type: 'tools.failed'; at: number }
  /**
   * What goes back with the results is worked out. `caller`: the caller is
   * answering a question asked with the save. `readBack`: the reply is the
   * read-back. `note`: a state note goes with them.
   */
  | { type: 'results.ready'; at: number; caller: boolean; readBack: boolean; note: boolean }
  /** A recording has gone out. */
  | { type: 'filler.played'; at: number; kind: 'stall' | 'turn' | 'ack' }
  /** The reply the caller's turn was waiting for is going out. */
  | { type: 'reply.reached'; at: number }
  /** Audio of a response has gone out to the caller. */
  | { type: 'reply.heard'; at: number; responseId: string }
  /** The caller's turn was a brief overlap of a reply that carried on. */
  | { type: 'overlap.turn'; at: number }
  /** What was said over the receptionist needs no reply. */
  | { type: 'overlap.none'; at: number }
  /** Is the line idle? `playing`: `isPlaying`. `held`: the floor's `isHeld`. `overlaps`: `overlapsWaiting`. */
  | { type: 'idle.check'; at: number; playing: boolean; held: boolean; overlaps: boolean }
  /** The shell asks for a reply of its own. */
  | { type: 'ask'; at: number; kind: 'greeting' | 'afterAck' }
  /** The call has run to a limit: it ends, and the goodbye is asked for. */
  | { type: 'goodbye'; at: number; kind: 'timeLimitGoodbye' | 'turnLimitGoodbye' }
  /** A silence has been counted. `ended`: it was one too many. */
  | { type: 'silence'; at: number; ended: boolean }
  /** A reply was stopped for breaking a rule. `selfTalk`: the first rule it broke was talking to itself. */
  | { type: 'guardrail.stopped'; at: number; selfTalk: boolean }
  /** A question that had to wait was stopped. */
  | { type: 'redirect'; at: number; ref?: number }
  /**
   * The backend has folded a judgment of a caller line into the call.
   * `ended`: it completed the request on a yes. `changed`: the plan it gave
   * is another action than the one in force. `holding`: the floor's
   * `isHolding`. `asked`: the last reply ended with a question. `said`: the
   * caller's words.
   */
  | { type: 'judged'; at: number; ended: boolean; changed: boolean; holding: boolean; asked: boolean; said: string; canDrop: boolean }
  /** The call is over. */
  | { type: 'teardown'; at: number };

/** What the shell must do, in the order given. */
export type ReplyEffect =
  | { type: 'timer.arm'; name: ReplyTimer; ms: number }
  | { type: 'timer.clear'; name: ReplyTimer }
  /** The quiet on the line is not the caller's: it is no longer timed. */
  | { type: 'quiet.clear' }
  /** Nothing is on its way to the caller: the quiet is theirs, and is timed. */
  | { type: 'quiet.time' }
  /**
   * Ask the model for a reply, numbered `tag`. `turn`: the turn's reply it is
   * (its note and words are the shell's). `waitedMs`: how long it was held
   * for the caller's words. `superseded`: what it replaces. `greeting`: the
   * greeting, asked for again as it was the first time. `ref`: as given with
   * `redirect`.
   */
  | {
      type: 'request';
      kind: RequestKind;
      tag: string;
      turn?: TurnRef;
      waitedMs?: number;
      superseded?: 'asked' | 'started' | 'empty';
      greeting?: true;
      ref?: number;
    }
  /** Send the tools' results back, with a request for the reply (`kind`, `tag`) or with none. */
  | { type: 'results.submit'; kind: RequestKind | null; tag: string | null }
  /** Cancel the response under way, keeping what is queued behind it. */
  | { type: 'model.cancel' }
  /** For the playback machine, as its `response.dropped`. */
  | { type: 'playback.drop'; responseId: string; why: 'superseded' | 'ending' | 'unheard' }
  /** For the playback machine, as its `response.done`. */
  | { type: 'playback.done'; responseId: string }
  /** A response has begun and was not superseded: it is counted as a read-back or an ask. */
  | { type: 'reply.begun'; responseId: string }
  /** Read the backend's state for this turn; then `state.ready` with the same `turn`. */
  | { type: 'state.read'; turn: TurnRef }
  /** The turn's reply is held for the caller's words. */
  | { type: 'words.hold'; turn: TurnRef }
  /** A reply was held this long for the caller's words: the turn's timing. */
  | { type: 'words.waited'; turn: number; waitedMs: number }
  /** The caller broke off mid-sentence and is given a moment. */
  | { type: 'more.wait'; turn: TurnRef }
  /** The turn gets no reply: a sound of thinking, or a noise. */
  | { type: 'no.reply'; why: 'thinking' | 'noise' | 'unintelligible' }
  /** For the floor, as its `wait.over`. */
  | { type: 'floor.wait.over' }
  /** Send `idle.check` now. Always the last effect of a step. */
  | { type: 'idle.due' }
  /** An overlap is waiting and the line is clear: `answerDeferred`. */
  | { type: 'overlap.check' }
  | { type: 'hangup' }
  /** Play a recording if nothing of playback's or the floor's is in the way: the stall line, or the one that fits the turn. Then `filler.played`. */
  | { type: 'filler.play'; stalled: boolean }
  /** The reply has not started `waitedMs` after it was asked for. */
  | { type: 'stalled'; waitedMs: number }
  | { type: 'provider.error'; stage: 'reply_stalled' | 'response_failed'; message: string }
  /** The model is lost: the call ends as a technical failure. */
  | { type: 'fail'; why: string }
  /** The call has begun ending: the closing note is pinned. */
  | { type: 'ending.begun' }
  /** Run the tools of this response. `after`: it is the save that follows a reply which spoke first, and that reply. */
  | { type: 'tools.run'; responseId: string; after: { responseId: string | null } | null }
  /** Work out what goes back with the results; then `results.ready`. Always the last effect of a step. */
  | { type: 'results.due'; closing: boolean; spokeMeanwhile: boolean }
  /** A reply finished with no tool call: was the next question asked with nothing saved? */
  | { type: 'unsaved.check'; responseId: string }
  /** A reply finished with nothing else to follow it: if it was an ack and nothing else, `ask { kind: 'afterAck' }`. */
  | { type: 'ack.follow'; responseId: string }
  /** A reply was stopped for breaking a rule, for the `attempt`th time on the call. */
  | { type: 'guardrail.record'; attempt: number }
  /** The plan the judgment gave is in force from now. */
  | { type: 'plan.adopt' };

export interface ReplyStep {
  state: ReplyState;
  effects: ReplyEffect[];
}

export function initialReply(settings: ReplySettings): ReplyState {
  return {
    settings,
    closed: false,
    ending: false,
    goodbyeRequested: false,
    responsesSinceEnding: 0,
    end: false,
    callerTurn: 0,
    turnEndedAt: null,
    unheardTurn: 0,
    owed: false,
    stall: false,
    stallCounts: false,
    stalls: 0,
    unheardStalls: 0,
    requestSeq: 0,
    supersededBelow: 0,
    judgedYesSeq: null,
    judgedStarting: false,
    turnReading: null,
    requestedAt: null,
    turnSeq: 0,
    turnReplies: [],
    responding: false,
    current: null,
    stale: [],
    failedThisTurn: 0,
    retry: null,
    guardrailTrips: 0,
    guardrailStopsThisTurn: 0,
    filler: null,
    wordsWait: null,
    unfinished: null,
    toolsRunning: false,
    savePending: false,
    turnDuringTools: false,
    spokenFirst: null,
    replan: null,
    results: null,
  };
}

export function step(state: ReplyState, event: ReplyEvent): ReplyStep {
  const draft: Draft = { ...state };
  const effects: ReplyEffect[] = [];
  switch (event.type) {
    case 'caller.turn':
      callerTurn(draft, effects, event.at);
      break;
    case 'turn.start':
      if (event.unheard) draft.unheardTurn = draft.callerTurn;
      startTurn(draft, effects, event.at, { reason: 'callerTurn', overlap: event.overlap, ...(event.ref !== undefined ? { ref: event.ref } : {}) });
      break;
    case 'state.ready':
      stateReady(draft, effects, event);
      break;
    case 'words.in':
      wordsWaitOver(draft, effects, event.at, event);
      break;
    case 'words.known':
      wordsKnown(draft, effects, event);
      break;
    case 'timer.fired':
      timerFired(draft, effects, event);
      break;
    case 'response.started':
      responseStarted(draft, effects, event);
      break;
    case 'response.done':
      responseDone(draft, effects, event);
      break;
    case 'tools.done':
      toolsDone(draft, effects, event.ended);
      break;
    case 'tools.failed':
      draft.toolsRunning = false;
      draft.results = null;
      break;
    case 'results.ready':
      resultsReady(draft, effects, event);
      break;
    case 'filler.played':
      // Something has been said: a clock that is covering the caller's
      // silence counts it from here. One counting a reply that has not
      // started is left alone. The clip for a stall was played with the
      // clock's handle forgotten, and started nothing.
      if (event.kind !== 'stall' && draft.stall && !draft.stallCounts) armStall(draft, effects, draft.owed);
      // The ack covers the wait for a reply that comes as replies do. Not one that fails or stalls: the next
      // sound is then due ACK_COVERS_MS after it, where it used to be left to the stall clock, five seconds on.
      if (event.kind === 'ack') {
        if (draft.filler !== null || draft.owed) armFiller(draft, effects, event.at, ACK_COVERS_MS);
        else clearFiller(draft, effects);
      }
      break;
    case 'reply.reached':
      draft.turnEndedAt = null;
      clearFiller(draft, effects);
      break;
    case 'reply.heard':
      // The caller is hearing a reply they were waiting for. If another has
      // been asked for meanwhile and has not started, the clock is that
      // one's from here, and counts its stalls.
      if (draft.stall && !draft.stallCounts && draft.turnReplies.includes(event.responseId)) {
        draft.unheardStalls = 0;
        if (draft.owed) armStall(draft, effects, true);
        else stopStallClock(draft, effects);
      }
      break;
    case 'overlap.turn':
      // The filler armed for the turn before is not for this one.
      clearFiller(draft, effects);
      break;
    case 'overlap.none':
      draft.turnEndedAt = null;
      effects.push({ type: 'idle.due' });
      break;
    case 'idle.check':
      idleCheck(draft, effects, event);
      break;
    case 'ask':
      request(draft, effects, event.at, event.kind);
      break;
    case 'goodbye':
      if (draft.closed || draft.ending) break;
      beginEnding(draft, effects);
      request(draft, effects, event.at, event.kind);
      break;
    case 'silence':
      if (event.ended) {
        beginEnding(draft, effects);
        request(draft, effects, event.at, 'silenceGoodbye');
      } else {
        request(draft, effects, event.at, 'silenceCheck');
      }
      break;
    case 'guardrail.stopped':
      guardrailStopped(draft, effects, event.at, event.selfTalk);
      break;
    case 'redirect':
      redirect(draft, effects, event.at, event.ref);
      break;
    case 'judged':
      judged(draft, effects, event);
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

/** The state being built by one step: a field is changed by putting a new value in its place, never by writing into the old one. */
type Draft = { -readonly [Field in keyof ReplyState]: ReplyState[Field] };

const FIELDS = Object.keys(initialReply({ fillers: false, wordsWaitMs: 0 })) as Array<keyof ReplyState>;

/** The state a step leaves: the one it was given, when nothing in it changed. */
function finish(from: ReplyState, draft: Draft, effects: ReplyEffect[]): ReplyStep {
  for (const field of FIELDS) {
    if (draft[field] !== from[field]) return { state: draft, effects };
  }
  return { state: from, effects };
}

/* -------------------------------------------------------------------------- */
/*  A reply that is owed, and the stall clock                                 */
/* -------------------------------------------------------------------------- */

function owe(draft: Draft, effects: ReplyEffect[]): void {
  if (draft.closed) return;
  effects.push({ type: 'quiet.clear' });
  if (!draft.owed) {
    draft.owed = true;
    draft.stalls = 0;
  }
  // A clock already running is left to run: one that counts this reply's
  // stalls, or one that outlived the start of the reply before, which the
  // caller has been waiting in silence since.
  if (!draft.stall) armStall(draft, effects, true);
}

/** A reply has started, or none is wanted: it is no longer owed, and has not stalled. The clock runs on, to cover the caller's silence. */
function replyStarted(draft: Draft, effects: ReplyEffect[]): void {
  draft.owed = false;
  draft.stalls = 0;
  draft.stallCounts = false;
  clearRetry(draft, effects);
}

/** `counts`: a reply is owed now, so if it is still owed when the clock runs out it has stalled for the whole interval. */
function armStall(draft: Draft, effects: ReplyEffect[], counts: boolean): void {
  if (draft.stall) effects.push({ type: 'timer.clear', name: 'stall' });
  draft.stallCounts = counts;
  draft.stall = true;
  effects.push({ type: 'timer.arm', name: 'stall', ms: REPLY_STALL_MS });
}

/** Nothing is left for the clock to cover. */
function stopStallClock(draft: Draft, effects: ReplyEffect[]): void {
  draft.unheardStalls = 0;
  if (!draft.stall) return;
  draft.stall = false;
  effects.push({ type: 'timer.clear', name: 'stall' });
}

function clearRetry(draft: Draft, effects: ReplyEffect[]): void {
  if (!draft.retry) return;
  draft.retry = null;
  effects.push({ type: 'timer.clear', name: 'retry' });
}

function clearFiller(draft: Draft, effects: ReplyEffect[]): void {
  if (draft.filler === null) return;
  draft.filler = null;
  effects.push({ type: 'timer.clear', name: 'filler' });
}

function armFiller(draft: Draft, effects: ReplyEffect[], at: number, after: number): void {
  if (!draft.settings.fillers) return;
  if (draft.filler !== null) effects.push({ type: 'timer.clear', name: 'filler' });
  draft.filler = at + after;
  effects.push({ type: 'timer.arm', name: 'filler', ms: after });
}

/** The stall clock has run out. */
function replyStalled(draft: Draft, effects: ReplyEffect[], at: number): void {
  draft.stall = false;
  if (draft.closed) return;
  // The save asked for after a reply that spoke first has not begun: it is given up, as one that saved nothing is
  // (`responseDone`). Left waiting, every turn after it waited on it too, and none was answered (fuzz seed 680).
  if (draft.savePending && !draft.responding && !draft.toolsRunning) {
    draft.savePending = false;
    draft.spokenFirst = null;
    if (draft.turnDuringTools && !draft.ending) {
      draft.turnDuringTools = false;
      // The caller has waited the stall clock out: they hear the line that covers it as the turn's reply is asked for.
      effects.push({ type: 'filler.play', stalled: true });
      startTurn(draft, effects, at, { reason: 'callerTurn', overlap: false });
      return;
    }
  }
  if (!draft.stallCounts || !draft.owed) {
    // It came to nothing, with nothing asked for in its place: the quiet is
    // the caller's from here.
    if (!draft.owed && !draft.responding && !draft.toolsRunning) return;
    draft.unheardStalls += 1;
    if (draft.unheardStalls >= REPLY_STALL_LIMIT) {
      draft.owed = false;
      effects.push({ type: 'fail', why: `The caller has heard no reply for ${(draft.unheardStalls * REPLY_STALL_MS) / 1000}s, though one had started` });
      return;
    }
    effects.push({ type: 'filler.play', stalled: true });
    armStall(draft, effects, draft.owed);
    return;
  }
  draft.unheardStalls += 1;
  draft.stalls += 1;
  const waited = draft.stalls * REPLY_STALL_MS;
  effects.push({ type: 'stalled', waitedMs: waited });
  if (draft.stalls === 1) effects.push({ type: 'provider.error', stage: 'reply_stalled', message: `No reply had started ${waited}ms after it was requested` });
  if (draft.stalls >= REPLY_STALL_LIMIT || draft.unheardStalls >= REPLY_STALL_LIMIT) {
    draft.owed = false;
    effects.push({ type: 'fail', why: `No reply from the model ${waited / 1000}s after it was asked for` });
    return;
  }
  effects.push({ type: 'filler.play', stalled: true });
  armStall(draft, effects, true);
}

/* -------------------------------------------------------------------------- */
/*  Requests, and their numbers                                               */
/* -------------------------------------------------------------------------- */

/** Every request passes through here: it takes the next number, a goodbye is remembered as asked for, and a retry still waiting is not wanted. */
function numbered(draft: Draft, effects: ReplyEffect[], at: number, kind: RequestKind): string {
  if (isGoodbyeKind(kind)) draft.goodbyeRequested = true;
  clearRetry(draft, effects);
  draft.requestSeq += 1;
  draft.requestedAt = at;
  // The reply just asked for is given time to start before a filler covers the wait.
  if (draft.filler !== null && draft.filler - at < FILLER_AFTER_REQUEST_MS) armFiller(draft, effects, at, FILLER_AFTER_REQUEST_MS);
  return String(draft.requestSeq);
}

type RequestWith = Omit<Extract<ReplyEffect, { type: 'request' }>, 'type' | 'kind' | 'tag'>;

/** Asks the model for a reply. From now until it starts, the reply is owed. */
function request(draft: Draft, effects: ReplyEffect[], at: number, kind: RequestKind, extra: RequestWith = {}): void {
  owe(draft, effects);
  const tag = numbered(draft, effects, at, kind);
  effects.push({ type: 'request', kind, tag, ...extra });
}

function responseStarted(draft: Draft, effects: ReplyEffect[], event: Extract<ReplyEvent, { type: 'response.started' }>): void {
  const { responseId, tag, kind } = event;
  const seq = tag === undefined ? NaN : Number(tag);
  if (draft.spokenFirst && tag !== undefined && draft.spokenFirst.tag === tag) draft.spokenFirst = { ...draft.spokenFirst, responseId };
  if (seq === draft.judgedYesSeq) draft.judgedYesSeq = null;
  // It began after the caller's latest turn ended and was not asked for
  // before that: it may be the reply the turn is waiting for.
  if (!(seq <= draft.turnSeq)) draft.turnReplies = [...draft.turnReplies, responseId];
  draft.responding = true;
  draft.current = responseId;
  replyStarted(draft, effects);
  // The save that follows a question the caller has already heard says
  // nothing, and they are not waiting on it. Unless they have spoken again.
  if (kind === 'saveAfter' && !draft.turnDuringTools) stopStallClock(draft, effects);
  effects.push({ type: 'quiet.clear' });
  // Asked for under a plan that has since changed, and not heard.
  if (!draft.ending && seq < draft.supersededBelow) {
    draft.stale = [...draft.stale, responseId];
    effects.push({ type: 'playback.drop', responseId, why: 'superseded' }, { type: 'model.cancel' });
    owe(draft, effects);
    return;
  }
  effects.push({ type: 'reply.begun', responseId });
  // Asked for before the call began ending, answered only now.
  if (draft.ending && !isGoodbyeKind(kind)) {
    draft.stale = [...draft.stale, responseId];
    effects.push({ type: 'playback.drop', responseId, why: 'ending' }, { type: 'model.cancel' });
    // The goodbye behind it is still owed.
    owe(draft, effects);
  }
}

/** Drops the reply under way if the caller has heard none of it. True if one was dropped. */
function dropUnheard(draft: Draft, effects: ReplyEffect[], canDrop: boolean): boolean {
  const current = draft.current;
  if (!draft.responding || current === null || draft.stale.includes(current)) return false;
  if (!canDrop) return false;
  draft.stale = [...draft.stale, current];
  effects.push({ type: 'model.cancel' }, { type: 'playback.drop', responseId: current, why: 'unheard' });
  return true;
}

function responseDone(draft: Draft, effects: ReplyEffect[], event: Extract<ReplyEvent, { type: 'response.done' }>): void {
  const { responseId, status, toolCalls, kind, at } = event;
  const stale = draft.stale.includes(responseId);
  draft.responding = false;
  if (draft.current === responseId) draft.current = null;
  // Only a reply the caller could hear counts as the goodbye having been said.
  if (draft.ending && !stale && status !== 'failed') draft.responsesSinceEnding += 1;
  effects.push({ type: 'playback.done', responseId });

  if (stale) {
    effects.push({ type: 'idle.due' });
    return;
  }
  if (kind === 'saveAfter' && toolCalls === 0) {
    // The save asked for on its own did not come. Nothing waits on it any
    // more: a turn that ended meanwhile gets its reply the ordinary way.
    draft.savePending = false;
    draft.spokenFirst = null;
    if (status !== 'failed' && draft.turnDuringTools && !draft.ending) {
      draft.turnDuringTools = false;
      startTurn(draft, effects, at, { reason: 'callerTurn', overlap: false });
    }
  }
  if (status === 'failed') {
    if (draft.spokenFirst?.responseId === responseId) draft.spokenFirst = null;
    replyFailed(draft, effects, event);
    return;
  }
  // The reply that asked the next question first is done: the caller's
  // answer is saved now, in a reply of its own.
  const first = draft.spokenFirst;
  if (first && first.responseId === responseId) {
    // Nothing to save on the turn: no save is asked for, and the reply is done as any other is.
    if (draft.ending || first.turn !== draft.callerTurn || event.saves === false) {
      draft.spokenFirst = null;
    } else {
      draft.savePending = true;
      request(draft, effects, at, 'saveAfter');
      return;
    }
  }
  if (toolCalls === 0 && status === 'completed') effects.push({ type: 'unsaved.check', responseId });
  if (toolCalls > 0) {
    runTools(draft, effects, responseId, kind);
  } else if (draft.replan !== null && status === 'completed' && !draft.ending) {
    // The reply under way when the backend took the caller's yes has finished: the fresh plan now.
    const answered = draft.replan;
    draft.replan = null;
    startTurn(draft, effects, at, { reason: 'judgedYes', overlap: false, answered });
  } else if (status === 'completed') {
    effects.push({ type: 'ack.follow', responseId });
  }
  effects.push({ type: 'idle.due' });
}

/** OpenAI gave up on a reply. Ask again, a limited number of times per caller turn. */
function replyFailed(draft: Draft, effects: ReplyEffect[], event: Extract<ReplyEvent, { type: 'response.done' }>): void {
  draft.failedThisTurn += 1;
  effects.push({ type: 'provider.error', stage: 'response_failed', message: event.detail });
  if (draft.closed) return;
  if (draft.failedThisTurn > FAILED_REPLY_RETRIES) {
    effects.push({ type: 'fail', why: `OpenAI failed the reply ${draft.failedThisTurn} times (${event.detail})` });
    return;
  }
  owe(draft, effects);
  if (draft.retry) effects.push({ type: 'timer.clear', name: 'retry' });
  draft.retry = { greeting: event.greeting, turn: draft.callerTurn };
  effects.push({ type: 'timer.arm', name: 'retry', ms: FAILED_REPLY_RETRY_MS });
}

function retryDue(draft: Draft, effects: ReplyEffect[], at: number): void {
  const retry = draft.retry;
  if (!retry) return;
  draft.retry = null;
  if (draft.closed) return;
  // The greeting, asked for as it was the first time. Not once the caller has spoken.
  if (retry.greeting && !draft.ending && draft.callerTurn === retry.turn) {
    request(draft, effects, at, 'retry', { greeting: true });
    return;
  }
  // The plan changed while the failed reply was under way: ask under the fresh one.
  if (draft.replan !== null && !draft.ending) {
    const answered = draft.replan;
    draft.replan = null;
    startTurn(draft, effects, at, { reason: 'judgedYes', overlap: false, answered });
    return;
  }
  const kind: RequestKind = draft.ending ? 'retryGoodbye' : 'retry';
  const tag = numbered(draft, effects, at, kind);
  effects.push({ type: 'request', kind, tag });
}

/* -------------------------------------------------------------------------- */
/*  Turns                                                                     */
/* -------------------------------------------------------------------------- */

function callerTurn(draft: Draft, effects: ReplyEffect[], at: number): void {
  // They spoke again before the reply that asked the next question first was
  // done: that reply's save is not asked for on its own.
  if (draft.spokenFirst && !draft.savePending) draft.spokenFirst = null;
  draft.callerTurn += 1;
  draft.failedThisTurn = 0;
  draft.guardrailStopsThisTurn = 0;
  draft.turnEndedAt = at;
  // Whatever has begun, or was asked for, before now is no reply to this turn.
  draft.turnSeq = draft.requestSeq;
  draft.judgedStarting = false;
  if (draft.turnReplies.length > 0) draft.turnReplies = [];
  // The silence a clock left over from the reply before was covering is
  // over. A clock counting a reply that has still not started goes on.
  if (!draft.stallCounts) stopStallClock(draft, effects);
  if (!draft.closed) draft.unheardTurn = 0;
}

type Starting = Omit<TurnRef, 'turn'>;

/** The backend's state is read, and then the reply asked for. */
function startTurn(draft: Draft, effects: ReplyEffect[], at: number, starting: Starting): void {
  if (draft.closed) return;
  const { reason } = starting;
  // A reply still held for an earlier turn's words is answered by this one.
  dropWordsWait(draft, effects);

  // Tool results are about to go back with fresh state; that reply covers this turn.
  if (draft.toolsRunning || draft.savePending) {
    if (reason === 'callerTurn') {
      draft.turnDuringTools = true;
      // They wait on those results from here: the wait is covered.
      if (!draft.stall) armStall(draft, effects, false);
    }
    return;
  }
  if (reason === 'callerTurn') {
    // A fresh state for this turn covers any change of plan still to deliver.
    draft.replan = null;
    // The caller spoke again before hearing the reply to their yes: this turn's reply replaces it.
    if (draft.judgedYesSeq !== null) {
      draft.supersededBelow = Math.max(draft.supersededBelow, draft.judgedYesSeq + 1);
      draft.judgedYesSeq = null;
    }
  }
  // Once the call is ending, only the goodbye is wanted.
  if (draft.ending) return;

  // Owed from the moment the caller stops: the wait for the backend's state is the receptionist's silence too.
  owe(draft, effects);
  if (reason === 'callerTurn') {
    armFiller(draft, effects, at, FILLER_AFTER_MS);
    draft.turnReading = draft.callerTurn;
  }
  effects.push({ type: 'state.read', turn: { ...starting, turn: draft.callerTurn } });
}

function stateReady(draft: Draft, effects: ReplyEffect[], event: Extract<ReplyEvent, { type: 'state.ready' }>): void {
  // The state a judged change of plan was waiting for is here: a judgment from now on is a new change.
  if (event.turn.reason === 'judgedYes') draft.judgedStarting = false;
  if (event.turn.reason === 'callerTurn' && event.turn.turn === draft.turnReading) draft.turnReading = null;
  if (draft.closed || draft.ending) return;
  if (event.ended) {
    // The backend gave up waiting for a yes to the read-back.
    beginEnding(draft, effects);
    request(draft, effects, event.at, 'unconfirmedGoodbye');
    return;
  }
  if (ordinary(draft, event.turn) && holdForWords(draft, effects, event)) return;
  // Not held for its words because they are in already, and there are none: a noise, as when the wait for them
  // finds none (`wordsWaitOver`). On a real call (c2f3acef) OpenAI reported a turn and its transcript in one
  // batch, a second late; the word was dropped as written for a blip, the reply was asked for all the same, and
  // "Sorry about that, let's slow down. What kind of car is it" was said to a caller who had said nothing.
  if (ordinary(draft, event.turn) && event.wordsIn && event.noWords && !draft.toolsRunning && !draft.savePending && draft.replan === null) {
    wordless(draft, effects, event.at, Boolean(event.spoke), Boolean(event.lineReady));
    return;
  }
  askForReply(draft, effects, event.at, event.turn, event.ask, undefined, false);
}

/**
 * A turn with no words in it gets no reply of its own. `spoke`: it held a
 * good half second of voice, so it was no noise: someone said something that
 * nobody could write down, and they are asked to say it again. That line is
 * played from its recording by the gateway (`lineReady`); where there is
 * none, the model is asked to say exactly that. Asked for here, after the
 * turn has been settled as needing no reply of its own, so that every clock
 * is left as one request leaves it.
 */
function wordless(draft: Draft, effects: ReplyEffect[], at: number, spoke: boolean, lineReady: boolean): void {
  const endedAt = draft.turnEndedAt;
  noReply(draft, effects, spoke ? 'unintelligible' : 'noise');
  if (spoke && !lineReady && !draft.closed && !draft.ending) {
    request(draft, effects, at, 'notCaught');
    // The caller is waiting for that line as for any reply: a filler covers it if it is slow to come. Left to the
    // stall clock, started only now, a line queued behind a reply still being made reached them after more than
    // 5 s of silence (fuzzed calls with our own turn ends, seeds 170 and 472).
    if (endedAt !== null) {
      draft.turnEndedAt = endedAt;
      armFiller(draft, effects, at, FILLER_AFTER_REQUEST_MS);
    }
  }
}

/** The caller's own words on their latest turn are the ones to quote. */
function ordinary(state: Pick<ReplyState, 'callerTurn'>, turn: TurnRef): boolean {
  return turn.reason === 'callerTurn' && !turn.overlap && state.callerTurn === turn.turn;
}

/** Holds the first reply to an ordinary turn until the caller's words are transcribed. True if it is held. */
function holdForWords(draft: Draft, effects: ReplyEffect[], event: Extract<ReplyEvent, { type: 'state.ready' }>): boolean {
  const { wordsWaitMs, wordsRequired } = draft.settings;
  if ((wordsWaitMs <= 0 && !wordsRequired) || !event.hasState || event.key === null || draft.turnEndedAt === null) return false;
  // With no filler recorded there is nothing to cover the wait.
  if (event.fillersEmpty && !wordsRequired) return false;
  if (event.wordsIn) return false;
  // Tools started while the state was read: their results' reply follows at once.
  if (draft.toolsRunning) return false;
  // With words required, a wait already spent still holds the reply: the timer then looks at once (`pending`).
  const left = wordsRequired ? Math.max(1, wordsWaitMs - (event.at - draft.turnEndedAt)) : wordsWaitMs - (event.at - draft.turnEndedAt);
  if (left <= 0) return false;
  dropWordsWait(draft, effects);
  draft.wordsWait = { key: event.key, turn: event.turn, since: event.at, timer: true };
  effects.push({ type: 'words.hold', turn: event.turn }, { type: 'timer.arm', name: 'wordsWait', ms: left });
  // The reply is not on its way yet: the sound of listening is played now, not a second from now (`FILLER_WHEN_HELD_MS`).
  // Not when a reply is being made, or was asked for a moment ago (the one to the turn before, a retry): that one
  // may be about to start, and the sound would land just ahead of it.
  const replyNear = draft.responding || (draft.requestedAt !== null && event.at - draft.requestedAt < FILLER_AFTER_REQUEST_MS);
  if (event.voiced && !replyNear && draft.filler !== null && draft.filler - event.at > FILLER_WHEN_HELD_MS) armFiller(draft, effects, event.at, FILLER_WHEN_HELD_MS);
  return true;
}

/** Asks for a turn's reply, unless the caller's words say to wait. */
function askForReply(draft: Draft, effects: ReplyEffect[], at: number, turn: TurnRef, facts: AskFacts, waitedMs: number | undefined, givenTime: boolean): void {
  if (waitedMs !== undefined) effects.push({ type: 'words.waited', turn: turn.turn, waitedMs });
  // A sound of thinking and nothing else: they have not finished.
  if (facts.hesitation) {
    noReply(draft, effects, 'thinking');
    return;
  }
  // A sentence broken off: they are given a moment to finish it. Once.
  if (facts.unfinished && !givenTime) {
    waitForMore(draft, effects, turn, facts.waitMs ?? UNFINISHED_WAIT_MS);
    return;
  }
  // This turn ended over a reply the caller never heard, and is getting a
  // reply of its own: that one is given up. Still being generated, it is
  // dropped now; asked for and not started, when it starts.
  //
  // The same for any ordinary turn after the first: a reply asked for before
  // it ended answers less than the caller has now said. No hold marks such a
  // turn when they spoke again before that reply had begun: on a real call
  // (be577e89) they said "I'm in the ninety first", stopped for half a
  // second, and went on "Michael Avenue" while the reply to the first half was
  // still asked for and not started. Both replies played, one after the
  // other, and each asked for the make and model. The first turn is left out:
  // before it, only the greeting is asked for.
  const unheard = draft.unheardTurn === turn.turn;
  if (unheard) draft.unheardTurn = 0;
  if (unheard || (ordinary(draft, turn) && turn.turn > 1)) {
    if (draft.current !== null && !draft.turnReplies.includes(draft.current)) dropUnheard(draft, effects, facts.canDrop);
    draft.supersededBelow = Math.max(draft.supersededBelow, draft.turnSeq + 1);
  }
  const extra: RequestWith = { turn, ...(waitedMs !== undefined ? { waitedMs } : {}) };
  if (facts.speakFirst) {
    request(draft, effects, at, 'speakFirst', extra);
    draft.spokenFirst = { turn: turn.turn, tag: String(draft.requestSeq), responseId: null };
    return;
  }
  request(draft, effects, at, turn.reason, extra);
  if (turn.reason === 'judgedYes') draft.judgedYesSeq = draft.requestSeq;
}

/** The turn gets no reply: nothing is owed for it, and no filler covers a wait that is the caller's. */
function noReply(draft: Draft, effects: ReplyEffect[], why: 'thinking' | 'noise' | 'unintelligible'): void {
  effects.push({ type: 'no.reply', why });
  replyStarted(draft, effects);
  stopStallClock(draft, effects);
  clearFiller(draft, effects);
  draft.turnEndedAt = null;
  effects.push({ type: 'floor.wait.over' }, { type: 'idle.due' });
}

function waitForMore(draft: Draft, effects: ReplyEffect[], turn: TurnRef, ms: number): void {
  dropUnfinished(draft, effects);
  effects.push({ type: 'more.wait', turn });
  clearFiller(draft, effects);
  draft.unfinished = { turn, timer: true };
  effects.push({ type: 'timer.arm', name: 'unfinished', ms });
}

/** The moment given to finish the sentence has passed: unless they are talking again, they are asked to finish it. */
function moreNeverCame(draft: Draft, effects: ReplyEffect[], event: Extract<ReplyEvent, { type: 'timer.fired'; name: 'unfinished' }>): void {
  const line = draft.unfinished;
  if (!line || !line.timer) return;
  if (draft.closed || draft.ending) {
    draft.unfinished = null;
    return;
  }
  if (event.busy) {
    effects.push({ type: 'timer.arm', name: 'unfinished', ms: UNFINISHED_RECHECK_MS });
    return;
  }
  draft.unfinished = null;
  owe(draft, effects);
  askForReply(draft, effects, event.at, line.turn, event.ask, undefined, true);
}

function dropUnfinished(draft: Draft, effects: ReplyEffect[]): void {
  const line = draft.unfinished;
  if (!line) return;
  if (line.timer) effects.push({ type: 'timer.clear', name: 'unfinished' });
  draft.unfinished = null;
}

/** The held reply will not be asked for: something else answers the turn, or the call is ending. */
function dropWordsWait(draft: Draft, effects: ReplyEffect[]): void {
  dropUnfinished(draft, effects);
  const wait = draft.wordsWait;
  if (!wait) return;
  if (wait.timer) effects.push({ type: 'timer.clear', name: 'wordsWait' });
  draft.wordsWait = null;
}

/** The caller's words are known, or the wait for them is over: the held reply is asked for. Not while the caller is talking again. */
function wordsWaitOver(
  draft: Draft,
  effects: ReplyEffect[],
  at: number,
  facts: { busy: boolean; noWords: boolean; spoke?: boolean; lineReady?: boolean; pending?: boolean; ask: AskFacts },
): void {
  const wait = draft.wordsWait;
  if (!wait) return;
  if (wait.timer) effects.push({ type: 'timer.clear', name: 'wordsWait' });
  if (facts.busy) {
    // Quiet while they talk is not a stalled reply: its clock waits too.
    if (draft.stall) {
      draft.stall = false;
      effects.push({ type: 'timer.clear', name: 'stall' });
    }
    draft.wordsWait = { ...wait, timer: true };
    effects.push({ type: 'timer.arm', name: 'wordsWait', ms: WORDS_WAIT_RECHECK_MS });
    return;
  }
  // `pending`: the wait is up, and neither transcriber has answered for the turn yet. Its words are waited for a
  // little longer (`WORDS_LATE_MS`), once: when they come the reply goes at once (`words.in`), quoting them.
  const until = draft.settings.wordsWaitMs + WORDS_LATE_MS;
  if (facts.pending && !draft.closed && !draft.ending && at - wait.since < until) {
    draft.wordsWait = { ...wait, timer: true };
    effects.push({ type: 'timer.arm', name: 'wordsWait', ms: until - (at - wait.since) });
    return;
  }
  draft.wordsWait = null;
  // Owed until a reply starts, whichever path ends up asking for it.
  owe(draft, effects);

  if (draft.closed || draft.ending) return;
  // As for a turn that ends while tools run: the results' reply covers it.
  if (draft.toolsRunning || draft.savePending) {
    draft.turnDuringTools = true;
    return;
  }
  // The backend took a yes while an earlier reply was under way: the fresh
  // plan follows that reply or its retry. With neither left, it goes now.
  if (draft.replan !== null) {
    if (draft.responding || draft.retry) return;
    const answered = draft.replan;
    draft.replan = null;
    startTurn(draft, effects, at, { reason: 'judgedYes', overlap: false, answered });
    return;
  }
  if (facts.noWords) {
    wordless(draft, effects, at, Boolean(facts.spoke), Boolean(facts.lineReady));
    return;
  }
  askForReply(draft, effects, at, wait.turn, facts.ask, at - wait.since, false);
}

/** The caller's words came after the reply was asked for: it is asked for again with them, if the caller has heard none of it. */
function wordsKnown(draft: Draft, effects: ReplyEffect[], event: Extract<ReplyEvent, { type: 'words.known' }>): void {
  if (draft.closed || draft.ending) return;
  if (draft.toolsRunning) return;
  if (event.busy) return;
  if (event.deferred) return;
  const broken = draft.unfinished;
  if (broken) {
    // Held because the live transcriber's words broke off. If the session's
    // transcript breaks off too, the wait goes on.
    if (event.unfinished) return;
    dropUnfinished(draft, effects);
    owe(draft, effects);
    askForReply(draft, effects, event.at, broken.turn, event.ask, undefined, true);
    return;
  }
  if (draft.replan !== null) return;
  if (draft.turnEndedAt === null) return;
  if (!event.replace) return;

  // Under way and unheard: dropped now. Asked for and not started: dropped
  // when it starts, by its number. Finished without a word: nothing to drop.
  let superseded: 'asked' | 'started' | 'empty';
  if (dropUnheard(draft, effects, event.canDrop)) superseded = 'started';
  else if (draft.owed) superseded = 'asked';
  else if (!draft.responding && !event.playing) superseded = 'empty';
  else return;

  draft.supersededBelow = draft.requestSeq + 1;
  clearRetry(draft, effects);
  request(draft, effects, event.at, 'callerWords', { superseded });
}

/* -------------------------------------------------------------------------- */
/*  Tools                                                                     */
/* -------------------------------------------------------------------------- */

function runTools(draft: Draft, effects: ReplyEffect[], responseId: string, kind: RequestKind | null): void {
  draft.toolsRunning = true;
  // The save that follows a reply which asked the next question first: from
  // here the running tools are what a turn ending meanwhile waits on.
  const after = kind === 'saveAfter' ? draft.spokenFirst : null;
  if (after) {
    draft.spokenFirst = null;
    draft.savePending = false;
  }
  // A reply held for the caller's words is not asked for: the results' reply answers the turn.
  if (draft.wordsWait) {
    dropWordsWait(draft, effects);
    draft.turnDuringTools = true;
  }
  effects.push({ type: 'tools.run', responseId, after: after ? { responseId: after.responseId } : null });
}

function toolsDone(draft: Draft, effects: ReplyEffect[], ended: boolean): void {
  if (ended) beginEnding(draft, effects);
  // The call is ending: by one of these tools, or it began to while they ran or before.
  const closing = ended || draft.ending;
  const spokeMeanwhile = draft.turnDuringTools;
  draft.turnDuringTools = false;
  if (draft.closed) {
    draft.toolsRunning = false;
    return;
  }
  draft.results = { closing };
  effects.push({ type: 'results.due', closing, spokeMeanwhile });
}

function resultsReady(draft: Draft, effects: ReplyEffect[], event: Extract<ReplyEvent, { type: 'results.ready' }>): void {
  const results = draft.results;
  if (!results) return;
  draft.results = null;
  // The reply to results that came back once the call was ending is the
  // goodbye, unless it has been asked for already. A caller who is
  // answering a question asked with the save is asked nothing more.
  const kind: RequestKind | null = results.closing
    ? draft.goodbyeRequested
      ? null
      : 'toolResultsGoodbye'
    : event.caller
      ? null
      : event.readBack
        ? 'readBack'
        : 'toolResults';
  const tag = kind ? numbered(draft, effects, event.at, kind) : null;
  // The fresh state goes with these results: no change of plan is left to deliver.
  if (event.note) draft.replan = null;
  effects.push({ type: 'results.submit', kind, tag });
  if (kind) owe(draft, effects);
  draft.toolsRunning = false;
  // Nothing is said to these results: the line is looked at now. Words the caller said over the reply before
  // the save were put aside while it ran, and nothing else comes to answer them. With every turn saved after
  // it is spoken to, that is any caller who answers quickly: left, they waited for the stall clock, five seconds.
  if (!kind) effects.push({ type: 'idle.due' });
}

/* -------------------------------------------------------------------------- */
/*  Live checks, judgments, silence and the ending                            */
/* -------------------------------------------------------------------------- */

function guardrailStopped(draft: Draft, effects: ReplyEffect[], at: number, selfTalk: boolean): void {
  draft.guardrailTrips += 1;
  // A reply that spoke first and was stopped for breaking a rule is replaced by one that may save as well as
  // speak: the save is not also asked for on its own. Asked for beside the replacement, the two ran one after
  // the other and the caller waited through both (fuzz seeds 111, 154, 161).
  if (draft.spokenFirst && !draft.savePending) draft.spokenFirst = null;
  const attempt = draft.guardrailTrips;
  effects.push({ type: 'guardrail.record', attempt });
  // Past a few stops on one caller turn nothing more is asked of the model.
  draft.guardrailStopsThisTurn += 1;
  if (draft.guardrailStopsThisTurn > GUARDRAIL_STOPS_PER_TURN) {
    effects.push({ type: 'fail', why: `${draft.guardrailStopsThisTurn} replies on one caller turn were stopped for breaking a rule` });
    return;
  }
  // First time, the model recovers in its own words. After that, a fixed
  // line, every time. A goodbye that broke a rule is still the goodbye.
  const goodbye = draft.ending;
  if (selfTalk && attempt <= 2) request(draft, effects, at, goodbye ? 'selfTalkRecoveryGoodbye' : 'selfTalkRecovery');
  else if (attempt === 1) request(draft, effects, at, goodbye ? 'guardrailRecoveryGoodbye' : 'guardrailRecovery');
  else request(draft, effects, at, goodbye ? 'guardrailFallbackGoodbye' : 'guardrailFallback');
  if (!goodbye) coverReplacement(draft, effects, at);
}

function redirect(draft: Draft, effects: ReplyEffect[], at: number, ref: number | undefined): void {
  const given = ref !== undefined ? { ref } : {};
  // As when a reply is stopped for breaking a rule: the one asked for in its place may save, and no save is asked for beside it (fuzz seed 102).
  if (draft.spokenFirst && !draft.savePending) draft.spokenFirst = null;
  // The backend took the caller's answer itself while this reply was under
  // way: the fresh plan is issued first, then the redirect.
  if (draft.replan !== null) {
    const answered = draft.replan;
    draft.replan = null;
    startTurn(draft, effects, at, { reason: 'redirect', overlap: false, answered, ...given });
    return;
  }
  request(draft, effects, at, 'redirect', given);
  coverReplacement(draft, effects, at);
}

/**
 * A reply was stopped and another asked for in its place: the caller is
 * still waiting, and a filler covers the new one if it is slow to come, as
 * for any reply. Left to the stall clock, started only now, it reached them
 * just after 5 s of silence (fuzz seed 682, a slow model).
 */
function coverReplacement(draft: Draft, effects: ReplyEffect[], at: number): void {
  if (draft.closed || draft.filler !== null) return;
  // The stopped reply's audio went out, which ended the wait it was covering; the caller heard none of it, and is waiting again.
  draft.turnEndedAt ??= at;
  armFiller(draft, effects, at, FILLER_AFTER_REQUEST_MS);
}

function judged(draft: Draft, effects: ReplyEffect[], event: Extract<ReplyEvent, { type: 'judged' }>): void {
  if (draft.closed || draft.ending) return;
  if (event.ended) {
    // The caller said yes to the read-back and the backend completed the
    // request on it: the goodbye, once. A reply under way that the caller
    // has not heard is not needed now.
    beginEnding(draft, effects);
    dropUnheard(draft, effects, event.canDrop);
    if (!draft.goodbyeRequested) request(draft, effects, event.at, 'confirmedGoodbye');
    return;
  }
  if (!event.changed) return;
  // The tool results' reply carries the fresh state; a caller still talking will start a turn of their own.
  if (draft.toolsRunning || event.holding) return;
  // So does the reply to a turn of theirs whose state is being read now: that reading comes after this judgment,
  // and the reply made of it has the caller's latest words besides. On a real call (c2f3acef) "I don't know." and
  // then "It's an SUV." came a third of a second apart. The reply to the second, which quoted it, was asked for;
  // the judgment of the first came back twenty milliseconds on and a reply to the change of plan took its place,
  // with nothing of "It's an SUV." in it. The vehicle was never saved, and the team was sent to ask for it.
  if (draft.turnReading !== null) return;
  if (draft.responding) {
    // Under way: it runs on under the fresh plan's checks; the plan follows it.
    effects.push({ type: 'plan.adopt' });
    draft.replan = event.said;
    return;
  }
  // One is on its way already, its state not yet read: that reading comes after this judgment too.
  if (draft.judgedStarting) return;
  if (draft.owed) {
    // Asked for and not started: the caller has heard none of it.
    draft.supersededBelow = draft.requestSeq + 1;
  } else if (event.asked) {
    // The reply has been given, and asked something: the answer starts the next turn.
    return;
  }
  const before = effects.length;
  startTurn(draft, effects, event.at, { reason: 'judgedYes', overlap: false, answered: event.said });
  draft.judgedStarting = effects.slice(before).some((effect) => effect.type === 'state.read');
}

/** The backend has ended the call. Let the model say goodbye, then hang up. */
function beginEnding(draft: Draft, effects: ReplyEffect[]): void {
  if (draft.ending || draft.closed) return;
  draft.ending = true;
  draft.responsesSinceEnding = 0;
  effects.push({ type: 'ending.begun' });
  // Only the goodbye is wanted now.
  dropWordsWait(draft, effects);
  effects.push({ type: 'quiet.clear' });
  draft.end = true;
  effects.push({ type: 'timer.arm', name: 'end', ms: GOODBYE_LIMIT_MS });
}

/** Nothing is being said or prepared. Wait for the caller, or hang up. */
function idleCheck(draft: Draft, effects: ReplyEffect[], event: Extract<ReplyEvent, { type: 'idle.check' }>): void {
  if (draft.closed || draft.responding || draft.toolsRunning || event.playing) return;
  // The receptionist owes the caller a reply: the line is not idle, it is waiting on us.
  if (draft.owed) return;
  if (event.held) return;
  if (draft.ending) {
    if (draft.responsesSinceEnding > 0) effects.push({ type: 'hangup' });
    return;
  }
  if (event.overlaps) {
    effects.push({ type: 'overlap.check' });
    return;
  }
  // Nothing is on its way to the caller: the quiet is theirs now.
  stopStallClock(draft, effects);
  effects.push({ type: 'quiet.time' });
}

function timerFired(draft: Draft, effects: ReplyEffect[], event: Extract<ReplyEvent, { type: 'timer.fired' }>): void {
  switch (event.name) {
    case 'stall':
      // Only a timer that is running goes off.
      if (draft.stall) replyStalled(draft, effects, event.at);
      return;
    case 'retry':
      retryDue(draft, effects, event.at);
      return;
    case 'filler':
      if (draft.filler === null) return;
      draft.filler = null;
      // Not once the call is over or ending, and not when no turn is waiting.
      if (!draft.closed && !draft.ending && draft.turnEndedAt !== null) effects.push({ type: 'filler.play', stalled: false });
      return;
    case 'end':
      if (!draft.end) return;
      draft.end = false;
      effects.push({ type: 'hangup' });
      return;
    case 'wordsWait': {
      const wait = draft.wordsWait;
      if (!wait || !wait.timer) return;
      draft.wordsWait = { ...wait, timer: false };
      wordsWaitOver(draft, effects, event.at, event);
      return;
    }
    case 'unfinished':
      moreNeverCame(draft, effects, event);
      return;
  }
}

/** The call is over: its timers are stopped. Their handles are not forgotten (see KEPT), but for the two held replies. */
function teardown(draft: Draft, effects: ReplyEffect[]): void {
  if (draft.closed) return;
  draft.closed = true;
  if (draft.end) effects.push({ type: 'timer.clear', name: 'end' });
  if (draft.filler !== null) effects.push({ type: 'timer.clear', name: 'filler' });
  if (draft.stall) effects.push({ type: 'timer.clear', name: 'stall' });
  if (draft.retry) effects.push({ type: 'timer.clear', name: 'retry' });
  dropWordsWait(draft, effects);
}

/* -------------------------------------------------------------------------- */
/*  What the rest of the call reads                                           */
/* -------------------------------------------------------------------------- */

/**
 * Where the reply to the caller's latest turn stands. No reader in the
 * gateway, which had it as a dozen flags: for tests and for the rules a
 * simulated call is checked against.
 */
export function replyPhase(state: ReplyState): 'quiet' | 'owed' | 'responding' | 'tools' | 'ending' | 'closed' {
  if (state.closed) return 'closed';
  if (state.toolsRunning) return 'tools';
  if (state.responding) return 'responding';
  if (state.ending) return 'ending';
  return state.owed ? 'owed' : 'quiet';
}

/** Whether the call is over. Was `session.closed`, wherever the reply's code read it. */
export function isClosed(state: ReplyState): boolean {
  return state.closed;
}

/**
 * Whether the backend has ended the call.
 * Was `session.ending`: broke, the model's onClose, takeBackUnputQuestion,
 * toolCallStarted, playFiller, liveWordsHeard, followBareAck,
 * recordUnsavedFollowUp, checkRequiredAction, handleSilence, callTooLong,
 * judgeReply, judgeLine, finish.
 */
export function isEnding(state: ReplyState): boolean {
  return state.ending;
}

/** Whether the goodbye was said. Was `session.responsesSinceEnding > 0`: finish. */
export function goodbyeHeard(state: ReplyState): boolean {
  return state.responsesSinceEnding > 0;
}

/** Whether a reply is owed and has not started. Was `session.replyOwed`: handleSilence. */
export function isOwed(state: ReplyState): boolean {
  return state.owed;
}

/**
 * Whether a response is under way.
 * Was `session.responding`: the floor's `speech.started` and `overlap.check`,
 * stopSpeaking, handleSilence.
 */
export function isResponding(state: ReplyState): boolean {
  return state.responding;
}

/**
 * The response under way.
 * Was `session.currentResponseId`: forwardAudio, monitorSpeech, and
 * dropUnheardReply, whose `canDropUnheard` the shell now reads of it for the
 * `canDrop` of an event.
 */
export function currentResponse(state: ReplyState): string | null {
  return state.current;
}

/** Whether a response was dropped unheard. Was `session.staleResponses.has(id)`: forwardAudio, toolCallStarted. */
export function isStale(state: ReplyState, responseId: string): boolean {
  return state.stale.includes(responseId);
}

/** Whether the tools of a reply are being run. Was `session.toolsRunning`: the floor's `overlap.check`. */
export function areToolsRunning(state: ReplyState): boolean {
  return state.toolsRunning;
}

/** Caller turns so far. Was `session.callerTurn`, which the shell may go on counting for itself. */
export function callerTurns(state: ReplyState): number {
  return state.callerTurn;
}

/**
 * When the caller's latest turn ended, until its reply reaches them.
 * Was `session.turnEndedAt`: forwardAudio and the floor's resume (for the
 * playback machine), the floor's `turn.measured`, playFiller, ackSilentSave.
 */
export function turnEndedAt(state: ReplyState): number | null {
  return state.turnEndedAt;
}

/** The replies that may answer the caller's latest turn. Was `session.turnReplies`: forwardAudio, the floor's resume. */
/**
 * Whether a reply has been asked for since the caller's latest turn ended:
 * that turn is being answered, and a reply asked for before it is no longer
 * the one to say. Read by the gateway's withholdIfOutrun.
 */
export function askedSinceTurn(state: ReplyState): boolean {
  return state.requestSeq > state.turnSeq;
}

export function turnReplies(state: ReplyState): readonly string[] {
  return state.turnReplies;
}

/** Whether a response may answer the caller's latest turn. Was `mayAnswer`, once the shell has the item's response. */
export function mayAnswer(state: ReplyState, responseId: string | null | undefined): boolean {
  return responseId !== undefined && responseId !== null && state.turnReplies.includes(responseId);
}

/**
 * Whether the stall clock is covering the caller's silence: the shell then
 * says when audio of a reply goes out (`reply.heard`).
 * Was `session.stallTimer && !session.stallCounts`: afterPlayback, on `audio.send`.
 */
export function coversSilence(state: ReplyState): boolean {
  return state.stall && !state.stallCounts;
}

/** The turn whose first reply is held for the caller's words, and its audio item. Was `session.wordsWait`: wordsArrived, liveWordsHeard, followBareAck. */
export function heldForWords(state: ReplyState): { key: string; turn: TurnRef } | null {
  return state.wordsWait && { key: state.wordsWait.key, turn: state.wordsWait.turn };
}

/** The turn whose reply waits for the rest of a sentence. Was `session.unfinished`: callerTurn (for `carried`), wordsKnown. */
export function waitingForMore(state: ReplyState): TurnRef | null {
  return state.unfinished && state.unfinished.turn;
}

/** Whether a change of plan is still to deliver. Was `session.replanPending !== null`: followBareAck. */
export function isReplanning(state: ReplyState): boolean {
  return state.replan !== null;
}

/** Whether the caller's own words on their latest turn are the ones this turn's reply quotes: the shell reads it to choose the words for `state.ready`'s facts. */
export function isOrdinary(state: ReplyState, turn: TurnRef): boolean {
  return ordinary(state, turn);
}

/** Whether the goodbye has been asked for. Was `session.goodbyeRequested`: runTools, which now gets `closing` and leaves the choice to `results.ready`. */
export function isGoodbyeRequested(state: ReplyState): boolean {
  return state.goodbyeRequested;
}

/** The number of the latest request. Was `session.requestSeq`. */
export function requestSeq(state: ReplyState): number {
  return state.requestSeq;
}
