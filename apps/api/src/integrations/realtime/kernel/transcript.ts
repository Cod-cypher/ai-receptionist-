/**
 * The transcript of a live call, kept in speaking order: one machine of the
 * call kernel. Pure: `step(state, event)` gives the next state and what the
 * shell must do about it. No sockets, no clock, no awaits, no logging.
 *
 * The problem it settles. The receptionist's lines are known the moment they
 * finish playing. The caller's words are transcribed some hundreds of
 * milliseconds after their turn ends, sometimes seconds, sometimes never. The
 * backend must still get the lines in the order they were spoken. So every
 * line takes its place in a queue the moment it is spoken, and is written
 * only once it and every line before it has its text, or is known to have
 * none. A caller line that gets no words within TRANSCRIPT_WAIT_MS is given
 * up, so one lost transcription cannot hold up the rest of the call.
 *
 * It is not wired into the gateway yet. It does what the gateway's own
 * transcript code does today (`expectLine`, `resolveLine`, `callerTranscript`,
 * `settleItem`, `flushLines` in realtime-voice.gateway.ts), the oddities
 * included: see KEPT AS THE GATEWAY HAS IT below.
 *
 *
 * WRITING IS A STEP OF ITS OWN, AFTER A CALLER LINE
 *
 * When a caller line gets its words, the gateway first tells the rest of the
 * call (the reply held for those words goes, a reply planned without them is
 * replaced) and only then writes what is ready. Telling the rest of the call
 * can settle a receptionist line there and then: a reply dropped unheard, or
 * one stopped. That line must find the caller's line still at the head of the
 * queue, or it would be written ahead of it.
 *
 * So `caller.transcribed` and `timer.fired` mark the line ready and stop. When
 * there is something to write, their last effect is `flush.due`: the shell
 * carries out the effects before it, then sends `{ type: 'flush' }` in the
 * same instant. `reply.settled` and `teardown` have nothing to tell anyone in
 * between, and write in the same step.
 *
 * For this to hold the shell must store the new state before it carries out
 * any effect, and every step, a nested one included, must start from the
 * stored state.
 *
 *
 * WIRING NOTES: what replaces what in realtime-voice.gateway.ts
 *
 * Fields of RealtimeCallSession that move into TranscriptState: `lines`,
 * `callerText`, `replies`, `heardQuestions`, `patient`. `PendingLine` loses
 * its `timer`: a timer is an effect here, named `line:<key>`.
 *
 * callerTurn(itemId)
 *   Its `expectLine(session, 'customer', itemId)`, its `line.turn = ...` and
 *   its `session.patient = false` become one event, sent where the turn is
 *   counted: `{ type: 'caller.turn', key: itemId, turn: session.callerTurn }`
 *   (after the `+= 1`). Nothing between the old `expectLine` at the top of the
 *   method and the count reads the queue, so one event in that place does.
 *
 * item(itemId), where it makes a new item
 *   `{ type: 'reply.expected', key: itemId, callerTurn: session.callerTurn }`.
 *   The machine leaves the line without a turn while the count is 0, as
 *   `item()` does.
 *
 * playGreeting, playFiller
 *   `{ type: 'reply.expected', key: item.id }`, with no `callerTurn`: a
 *   greeting, a filler and a recorded ack reply to no turn, and are never
 *   judged as a reply.
 *
 * callerTranscript(itemId, text)
 *   `{ type: 'caller.transcribed', key: itemId, text, echo }`. `isEcho` stays
 *   with the gateway, since it reads the playback ledger and the greeting and
 *   its helper (`comparable`) is not exported. The shell asks it about the
 *   words that are kept, not the raw text:
 *   `echo = kept ? this.isEcho(session, kept) : false` with
 *   `kept = keptWords(text)`.
 *
 * the timer in expectLine (`this.timer(session, 'line', ...)`)
 *   `timer.arm` / `timer.clear` effects, and `{ type: 'timer.fired', name }`
 *   from the shell's timer when it goes off. The shell keeps the handles by
 *   name (`line:<key>`), one per caller line waited for. A timer that fired
 *   is never cleared, and the shell forgets it as it fires. A timer armed and
 *   cleared in the same breath (`callerTranscript` for a line not yet
 *   expected) is not asked for at all.
 *
 * settleItem(item)
 *   The first four lines stay with the playback ledger: the `item.settled`
 *   guard, the played-in-full check, setting `settled`, dropping the chunks.
 *   That guard is what makes this once per item. The rest is one event:
 *     { type: 'reply.settled', key: item.id, text: item.text,
 *       stopped: item.stopped, bytesPlayed, bytesReceived,
 *       heardMs: heardMs(item),
 *       audioMs: Math.round(item.bytesReceived / BYTES_PER_MS),
 *       synthetic: item.synthetic, saveAck: item.saveAck,
 *       greeting: <see below>, wait: item.wait,
 *       requestedFor: (item.responseId && session.responseReasons.get(item.responseId)) ?? null }
 *   `greeting` is left out unless `item.responseId === session.greetingResponseId`
 *   (and is not null); then it is 'as-stored' when
 *   `session.greeting && comparable(session.greeting).startsWith(comparable(item.text))`,
 *   and 'reworded' otherwise.
 *
 * resolveLine, flushLines
 *   Gone: they are the inside of `step`. The shell carries out the effects,
 *   in the order given:
 *     timer.arm / timer.clear  the shell's timers, by name.
 *     trail                    `this.logEvent(session, effect.event, effect.payload)`.
 *                              logEvent still stamps the current caller turn
 *                              on a payload that has none.
 *     caller.words             what resolveLine did for the rest of the call,
 *                              in this order:
 *                                if (session.wordsWait?.key === key) this.wordsWaitOver(...)
 *                                const deferred = session.deferredTurns.includes(key)
 *                                if (deferred) this.answerDeferred(...)
 *                                if (text && turn !== undefined && turn === session.callerTurn)
 *                                  this.wordsKnown(session, text, deferred)
 *     quiet.retime             `if (session.noInputTimer) this.armNoInputTimer(...)`.
 *     flush.due                send `{ type: 'flush' }` now.
 *     write.replyLine          `enqueue(appendAiTranscriptLine(businessId, callId, text))`.
 *     judge.reply              `this.judgeReply(session, said, turn)`, with the
 *                              catch flushLines puts on it today (logged).
 *     judge.callerLine         `this.judgeLine(session, this.wordsToJudge(session, key, text),
 *                              turn !== undefined ? { callerTurn: turn } : {})`,
 *                              with its catch (the call is abandoned).
 *                              `wordsToJudge` stays with the gateway: it reads
 *                              the live transcriber's words.
 *     write.callerLine         `enqueue(applyIntakeOperation(..., { kind: 'caller_speech', text },
 *                              { ...(turn !== undefined ? { callerTurn: turn } : {}), judge: false }))`,
 *                              and when it comes back:
 *                              `{ type: 'callerLine.saved', key, ended: result.ended }`.
 *     call.end                 the turn limit:
 *                              `if (!session.ending && !session.closed) { beginEnding; respond(TURN_LIMIT_GOODBYE...) }`.
 *                              Whether the call is already ending is the
 *                              call's to know, not the transcript's.
 *   flushLines skips a line while the call has no ids (`businessId`, `callId`).
 *   The shell does the same by not carrying out `write.*` and `judge.*`
 *   without them; `logEvent`, `judgeReply` and `judgeLine` check for
 *   themselves already. No line is expected before the ids are known, so the
 *   two come to the same thing.
 *
 * teardown
 *   The loop that marks what is still playing `hangup` and settles it stays
 *   (each a `reply.settled`). The loop over `session.lines` after it becomes
 *   `{ type: 'teardown' }`. No `caller.words` comes of it: the call is closed
 *   and nothing is left to act on them.
 *
 * Readers of the old fields use the selectors at the foot of this file:
 *   callerText.has(key)       → transcribed(state, key)
 *                               askForReply, holdForWords, askHeldReply,
 *                               takeLiveWords, answerDeferred
 *   callerText.get(key)       → callerWords(state, key)
 *                               wordsOf, answerDeferred
 *   patient                   → isPatient(state)
 *                               followBareAck, armNoInputTimer
 *   heardQuestions.get(turn)  → questionsHeardOn(state, turn)
 *                               takeBackUnputQuestion
 *   replies.get(turn)         → saidInReplyTo(state, turn)
 *                               read only by flushLines itself, today
 *   isAwaited, awaited        → no reader today: for the fuzzer's rules
 *                               ("nothing awaited after teardown").
 *
 * Borrowed, not copied: `transcriptLine` (and through it `heardPortion`) from
 * the gateway file, `inLatinScript` and `isAskingForTime` from caller-words,
 * `questionsIn` from response-check. Once the gateway calls this module, the
 * import of `transcriptLine` from the gateway makes a circle: move it, with
 * `heardPortion` and `STOP_MARK`, to the kernel when wiring.
 *
 *
 * KEPT AS THE GATEWAY HAS IT
 *
 * Each of these looks like a fault and is what the gateway does today. They
 * are kept so the machine can replace the gateway's code without changing a
 * recorded call, and each has a test that names it.
 *
 *  - A transcription that arrives after its line timed out and was written
 *    past: it joins the END of the queue as a new line, with no turn, and is
 *    written there, out of speaking order.
 *  - The same, while the timed-out line is still queued behind an earlier
 *    one: the words are ignored, with no record of it.
 *  - The same transcription twice: ignored while its line is still queued,
 *    written a second time once the line has been written.
 *  - A transcription that arrives before its turn is counted: the turn then
 *    reserves a second line for the same audio, which can only time out. It
 *    holds later lines for up to 8 s, records a `timeout`, and replaces the
 *    words in `callerText` with null.
 *  - A receptionist line has no time limit: one that never settles holds
 *    every later line until the call ends.
 *  - `inLatinScript` also tidies spacing and leading punctuation, so a line
 *    it only tidies ("Okay  then") is recorded as written in another script.
 */

import { CallEventType } from '@towai/shared';

import type { Topic } from '../../../conversation/next-action';
import { questionsIn } from '../../../conversation/response-check';
import { transcriptLine } from '../../telephony/twilio/realtime-voice.gateway';
import { inLatinScript, isAskingForTime } from '../caller-words';

/**
 * How long a caller line may wait for its transcription before it is given
 * up. The gateway has its own copy, not exported; that one goes when this
 * machine is wired in.
 */
export const TRANSCRIPT_WAIT_MS = 8_000;

const LINE_TIMER = 'line:';

/** The name of the timer that gives up on the caller line `key`. */
export const lineTimer = (key: string): string => `${LINE_TIMER}${key}`;

/** Why a receptionist line was stopped before it finished playing, as the playback ledger has it. */
export type StopReason = NonNullable<Parameters<typeof transcriptLine>[0]['stopped']>;

/** What a question the caller heard was about. `unplaced`: about nothing the word lists know. */
export type HeardTopic = Topic | 'unplaced';

/** Why a caller line has no words in the transcript. */
export type DropReason = 'script' | 'echo' | 'failed' | 'timeout' | 'teardown';

/** A transcript line held in speaking order until its text is known. */
export interface PendingLine {
  readonly speaker: 'customer' | 'ai';
  /** The audio item it is the line of. */
  readonly key: string;
  readonly text: string | null;
  /** For a receptionist line: the words the caller heard, which may be fewer than `text`. */
  readonly heard?: string;
  /** Its text is known, or known to be missing: it is written, or passed over, once it reaches the head. */
  readonly ready: boolean;
  /** For a caller line: the turn it was spoken on. For a receptionist line: the turn it replies to. */
  readonly turn?: number;
}

export interface TranscriptState {
  /** Lines spoken and not yet written, in speaking order. */
  readonly lines: readonly PendingLine[];
  /** What the caller said, by audio item, once the transcriber has answered: null when no words came of it. */
  readonly callerText: Readonly<Record<string, string | null>>;
  /** What the receptionist has said in reply to each caller turn, as the caller heard it. */
  readonly replies: Readonly<Record<number, string>>;
  /** What the questions the caller heard on each caller turn were about. */
  readonly heardQuestions: Readonly<Record<number, readonly HeardTopic[]>>;
  /** The caller's latest line asked for a moment; quiet is given longer before a check-in. */
  readonly patient: boolean;
}

/** A receptionist line is final: played in full, or stopped. What the playback ledger knows of it. */
export interface ReplySettled {
  type: 'reply.settled';
  at: number;
  /** The item's id. */
  key: string;
  /** Everything the model said in it, or the recording's words. */
  text: string;
  stopped: StopReason | null;
  /** Audio the caller has heard, and audio that came from the model: the share heard is worked out from the two. */
  bytesPlayed: number;
  bytesReceived: number;
  /** The same two as time, for the trail. The gateway's bytes-per-millisecond is not exported, so the shell does the sum. */
  heardMs: number;
  audioMs: number;
  /** Played by the gateway from a recording, not spoken by the model: a filler, an ack, a recorded greeting. */
  synthetic: boolean;
  /** A recorded ack played for a save the model made in silence. */
  saveAck?: boolean;
  /**
   * Set when this is the greeting. `as-stored`: the stored greeting, or the
   * start of it, which the voice webhook has already written. `reworded`: the
   * model put it in its own words, and it is written.
   */
  greeting?: 'as-stored' | 'reworded';
  /** Why the reply it belongs to was asked for, when that is known. */
  requestedFor: string | null;
  /** For the first reply to a caller turn: how long the caller waited for it. */
  wait?: { afterTurnMs: number; afterLastSoundMs?: number };
}

/**
 * What can happen to the transcript. `at` is when, in milliseconds; the
 * transcript keeps no times of its own, and carries it so that every
 * machine's events have the same shape.
 */
export type TranscriptEvent =
  /**
   * The caller's turn ended and its audio is in the conversation: their line
   * is spoken now, and its words are still to come. `turn` is the caller turn
   * it is, counted from 1.
   */
  | { type: 'caller.turn'; at: number; key: string; turn: number }
  /**
   * The transcriber has answered for a caller line: its words, or null when
   * it could not make any out. `echo`: the words kept (see `keptWords`) are
   * the receptionist's own, heard back through the caller's phone.
   */
  | { type: 'caller.transcribed'; at: number; key: string; text: string | null; echo: boolean }
  /**
   * The receptionist has begun a line. `callerTurn`: how many caller turns
   * there have been, for a reply of the model's; left out for a filler, an ack
   * or a recorded greeting, which reply to no turn.
   */
  | { type: 'reply.expected'; at: number; key: string; callerTurn?: number }
  | ReplySettled
  /** One of the timers this machine armed has gone off. */
  | { type: 'timer.fired'; at: number; name: string }
  /** The effects ahead of a `flush.due` have been carried out: write what is ready. */
  | { type: 'flush'; at: number }
  /** The backend has saved a caller line. `ended`: it ended the call on it, the call having run past its turn limit. */
  | { type: 'callerLine.saved'; at: number; key: string; ended: boolean }
  /** The call is over. What was still playing has been settled already; every line still waited for is given up. */
  | { type: 'teardown'; at: number };

/** What the shell must do, in the order given. */
export type TranscriptEffect =
  /** Start a timer that sends `timer.fired` with this name after `ms`. */
  | { type: 'timer.arm'; name: string; ms: number }
  /** Stop that timer: it must not fire. */
  | { type: 'timer.clear'; name: string }
  /** Record an event on the call's trail. A payload without a `turn` is stamped with the current one by the shell. */
  | {
      type: 'trail';
      event: typeof CallEventType.TRANSCRIPT_DROPPED | typeof CallEventType.AI_RESPONSE;
      payload: Record<string, unknown>;
    }
  /**
   * A caller line's words are known, or known to be missing (null). For the
   * rest of the call: a reply held for them goes, an overlap waiting on them
   * is settled, a reply planned without them may be replaced.
   */
  | { type: 'caller.words'; key: string; text: string | null; turn?: number }
  /** The caller asked for a moment: if the quiet is already being timed, it is timed again, with the longer wait. */
  | { type: 'quiet.retime' }
  /** Everything before this has been carried out: send `{ type: 'flush' }` now. Always the last effect of a step. */
  | { type: 'flush.due' }
  /** Write a caller line to the backend, with the turn it was spoken on when that is known. */
  | { type: 'write.callerLine'; key: string; text: string; turn?: number }
  /** Write a receptionist line to the backend. */
  | { type: 'write.replyLine'; key: string; text: string }
  /** Have the judge read a caller line, beside the call. */
  | { type: 'judge.callerLine'; key: string; text: string; turn?: number }
  /** Have the judge say whether everything said in reply to `turn` so far, as the caller heard it, answered them. */
  | { type: 'judge.reply'; said: string; turn: number }
  /** The backend ended the call on a caller line: close it with the turn-limit goodbye, unless it is ending already. */
  | { type: 'call.end'; reason: 'turn-limit' };

export interface TranscriptStep {
  state: TranscriptState;
  effects: TranscriptEffect[];
}

export function initialTranscript(): TranscriptState {
  return { lines: [], callerText: {}, replies: {}, heardQuestions: {}, patient: false };
}

export function step(state: TranscriptState, event: TranscriptEvent): TranscriptStep {
  switch (event.type) {
    case 'caller.turn':
      return callerTurn(state, event.key, event.turn);
    case 'caller.transcribed':
      return callerTranscribed(state, event.key, event.text, event.echo);
    case 'reply.expected':
      return replyExpected(state, event.key, event.callerTurn);
    case 'reply.settled':
      return replySettled(state, event);
    case 'timer.fired':
      return timerFired(state, event.name);
    case 'flush':
      return flush(state);
    case 'callerLine.saved':
      return { state, effects: event.ended ? [{ type: 'call.end', reason: 'turn-limit' }] : [] };
    case 'teardown':
      return teardown(state);
  }
}

/* -------------------------------------------------------------------------- */
/*  Events                                                                    */
/* -------------------------------------------------------------------------- */

function callerTurn(state: TranscriptState, key: string, turn: number): TranscriptStep {
  const expected = expectLine(state, 'customer', key);
  // A transcription that never arrives must not hold up every later line.
  const effects: TranscriptEffect[] = expected.added ? [{ type: 'timer.arm', name: lineTimer(key), ms: TRANSCRIPT_WAIT_MS }] : [];
  // The turn is set on the line as it stands, even one whose words are here already.
  const lines = withLine(expected.state.lines, key, (line) => ({ ...line, turn }));
  // A new turn: whatever they asked for a moment for, they have spoken again.
  return { state: { ...expected.state, lines, patient: false }, effects };
}

function callerTranscribed(state: TranscriptState, key: string, text: string | null, echo: boolean): TranscriptStep {
  const expected = expectLine(state, 'customer', key);
  // A line reserved just now has no timer to clear: the gateway arms one and
  // clears it in the same breath, which comes to nothing.
  const resolved = resolveLine(expected.state, key, text, { echo, announce: true, clearTimer: !expected.added });
  if (!resolved) return { state, effects: [] };
  return thenFlush(resolved);
}

function replyExpected(state: TranscriptState, key: string, callerTurn: number | undefined): TranscriptStep {
  const expected = expectLine(state, 'ai', key);
  // Said before the caller has spoken at all (the greeting): in reply to no turn.
  if (callerTurn === undefined || callerTurn <= 0) return { state: expected.state, effects: [] };
  const lines = withLine(expected.state.lines, key, (line) => ({ ...line, turn: callerTurn }));
  return { state: { ...expected.state, lines }, effects: [] };
}

function replySettled(state: TranscriptState, item: ReplySettled): TranscriptStep {
  const line = transcriptLine(item);
  const heard = line.heard;
  // The voice webhook already recorded the greeting it chose, so it is not
  // written again, even when the caller spoke over it. A greeting the model
  // reworded is still written.
  const text = item.greeting === 'as-stored' ? null : line.text;
  const isGreeting = item.greeting !== undefined;

  const effects: TranscriptEffect[] = [];
  let heardQuestions = state.heardQuestions;
  // Everything the receptionist said, played or not, and what asked for it.
  if (item.text.trim() || item.bytesReceived > 0) {
    const turn = state.lines.find((l) => l.key === item.key)?.turn;
    // What the caller heard asked on this turn: an ask they did not hear is taken back.
    if (!item.synthetic && turn !== undefined && heard) {
      const topics = questionsIn(heard).flatMap((question): HeardTopic[] => (question.topics.length > 0 ? question.topics : ['unplaced']));
      if (topics.length > 0) {
        heardQuestions = { ...heardQuestions, [turn]: [...new Set([...(heardQuestions[turn] ?? []), ...topics])] };
      }
    }
    effects.push({
      type: 'trail',
      event: CallEventType.AI_RESPONSE,
      payload: {
        text: item.text.trim(),
        stopped: item.stopped,
        ...(item.stopped ? { heard } : {}),
        heardMs: item.heardMs,
        audioMs: item.audioMs,
        inReplyTo: isGreeting ? 'greeting' : item.synthetic ? 'filler' : item.requestedFor,
        ...(item.synthetic && !isGreeting ? { filler: true } : {}),
        ...(item.saveAck ? { ack: true } : {}),
        ...(isGreeting ? { greeting: true } : {}),
        ...(item.wait ?? {}),
        ...(turn !== undefined ? { turn } : {}),
      },
    });
  }

  const asked = heardQuestions === state.heardQuestions ? state : { ...state, heardQuestions };
  const resolved = resolveLine(asked, item.key, text, { heard });
  // No line waits for it (settled before, or never expected): the record above is all there is.
  if (!resolved) return { state: asked, effects };
  // Nothing to tell anyone in between: what is ready is written in the same step.
  const flushed = flush(resolved.state);
  return { state: flushed.state, effects: [...effects, ...resolved.effects, ...flushed.effects] };
}

function timerFired(state: TranscriptState, name: string): TranscriptStep {
  if (!name.startsWith(LINE_TIMER)) return { state, effects: [] };
  const key = name.slice(LINE_TIMER.length);
  // Only a caller line has a timer. One that got its words as the timer went off is left alone.
  if (state.lines.find((line) => line.key === key)?.speaker !== 'customer') return { state, effects: [] };
  const resolved = resolveLine(state, key, null, { drop: 'timeout', announce: true });
  if (!resolved) return { state, effects: [] };
  return thenFlush(resolved);
}

function teardown(state: TranscriptState): TranscriptStep {
  let current = state;
  const effects: TranscriptEffect[] = [];
  // In speaking order, each given up and then written past, as the gateway
  // does: the trail then reads in the order the lines were spoken.
  for (const line of state.lines) {
    // The call is closed: nothing is left to act on a caller's words, so they are not announced.
    const resolved = resolveLine(current, line.key, line.text, { drop: 'teardown', clearTimer: true });
    if (!resolved) continue;
    const flushed = flush(resolved.state);
    effects.push(...resolved.effects, ...flushed.effects);
    current = flushed.state;
  }
  // Ready lines a `flush` was still owed for are not left behind.
  const rest = flush(current);
  return { state: rest.state, effects: [...effects, ...rest.effects] };
}

/* -------------------------------------------------------------------------- */
/*  The queue                                                                 */
/* -------------------------------------------------------------------------- */

/** Reserves a transcript position at the moment the line is spoken. Nothing changes if the queue holds the line already. */
function expectLine(state: TranscriptState, speaker: PendingLine['speaker'], key: string): { state: TranscriptState; added: boolean } {
  if (state.lines.some((line) => line.key === key)) return { state, added: false };
  return { state: { ...state, lines: [...state.lines, { speaker, key, text: null, ready: false }] }, added: true };
}

/** The queue with its line for `key` changed. */
function withLine(lines: readonly PendingLine[], key: string, change: (line: PendingLine) => PendingLine): readonly PendingLine[] {
  const index = lines.findIndex((line) => line.key === key);
  const line = lines[index];
  if (!line) return lines;
  return [...lines.slice(0, index), change(line), ...lines.slice(index + 1)];
}

interface Resolution {
  /** For a receptionist line: the words the caller heard. */
  heard?: string;
  /** Why a caller line has no text, when it is not that its transcription failed. */
  drop?: 'timeout' | 'teardown';
  /** The words kept are the receptionist's own, heard back. */
  echo?: boolean;
  /** Tell the rest of the call the caller's words are known. */
  announce?: boolean;
  /** The line's timer is running and must be stopped. Not when it is the timer that fired, or none was armed. */
  clearTimer?: boolean;
}

/**
 * Gives a line its text, or settles that it has none, and marks it ready.
 * Null when there is no such line waiting: it is ready already, or was never
 * expected. Nothing is written here.
 */
function resolveLine(state: TranscriptState, key: string, given: string | null, how: Resolution): TranscriptStep | null {
  const line = state.lines.find((l) => l.key === key);
  if (!line || line.ready) return null;

  const effects: TranscriptEffect[] = [];
  let text = given;
  let callerText = state.callerText;
  let patient = state.patient;

  if (line.speaker === 'customer') {
    if (how.clearTimer) effects.push({ type: 'timer.clear', name: lineTimer(key) });
    const turn = line.turn !== undefined ? { turn: line.turn } : {};
    // What the transcriber wrote in another script is not what was said:
    // quoted to the model, it was saved as a location on a real call.
    const latin = text ? inLatinScript(text) : text;
    const otherScript = Boolean(text) && latin !== text;
    if (text && otherScript) {
      effects.push(dropped({ reason: 'script', text, kept: latin ?? '', ...turn }));
      text = latin;
    }
    if (text && how.echo) {
      effects.push(dropped({ reason: 'echo', text, ...turn }));
      text = null;
    } else if (!text && !otherScript) {
      effects.push(dropped({ reason: how.drop ?? 'failed', ...turn }));
    }
    callerText = { ...callerText, [key]: text };
    if (how.announce) effects.push({ type: 'caller.words', key, text, ...turn });
    // Their words arrive after their turn, sometimes after the reply has
    // played and the quiet is already being timed: then it is timed again.
    if (text && isAskingForTime(text)) {
      patient = true;
      effects.push({ type: 'quiet.retime' });
    }
  }

  const lines = withLine(state.lines, key, (l) => ({ ...l, text, ...(how.heard !== undefined ? { heard: how.heard } : {}), ready: true }));
  return { state: { ...state, lines, callerText, patient }, effects };
}

/** A caller line that has no words in the transcript, for the trail. */
function dropped(payload: { reason: DropReason; text?: string; kept?: string; turn?: number }): TranscriptEffect {
  return { type: 'trail', event: CallEventType.TRANSCRIPT_DROPPED, payload: { speaker: 'customer', ...payload } };
}

/**
 * After a caller line is marked ready: asks to be sent `flush` once the
 * effects so far are carried out, if the head of the queue is ready. If it is
 * not, there is nothing to write however those effects turn out: any line
 * they settle writes what its own step makes ready.
 */
function thenFlush(resolved: TranscriptStep): TranscriptStep {
  if (!resolved.state.lines[0]?.ready) return resolved;
  return { state: resolved.state, effects: [...resolved.effects, { type: 'flush.due' }] };
}

/** Writes ready lines in speaking order: from the head of the queue, as far as the first line still waited for. */
function flush(state: TranscriptState): TranscriptStep {
  const effects: TranscriptEffect[] = [];
  let replies = state.replies;
  let written = 0;
  for (const line of state.lines) {
    if (!line.ready) break;
    written += 1;
    // No words came of it: it only had to stop holding the others up.
    if (!line.text) continue;
    const text = line.text;

    if (line.speaker === 'ai') {
      effects.push({ type: 'write.replyLine', key: line.key, text });
      // Judged by what the caller heard: a reply stopped before its answer did not answer them.
      const heard = line.heard ?? text;
      if (line.turn !== undefined && heard) {
        // Everything said in reply to that turn so far: a few words, a lookup, then the answer.
        const said = [replies[line.turn], heard].filter(Boolean).join(' ');
        replies = { ...replies, [line.turn]: said };
        effects.push({ type: 'judge.reply', said, turn: line.turn });
      }
    } else {
      // The line's own turn, so the backend knows whether it is the caller's latest word.
      const turn = line.turn !== undefined ? { turn: line.turn } : {};
      // Judged beside the call, and asked for first: the next reply must not
      // queue behind a judgment of the last line.
      effects.push({ type: 'judge.callerLine', key: line.key, text, ...turn });
      effects.push({ type: 'write.callerLine', key: line.key, text, ...turn });
    }
  }
  if (written === 0) return { state, effects };
  return { state: { ...state, lines: state.lines.slice(written), replies }, effects };
}

/* -------------------------------------------------------------------------- */
/*  What the rest of the call reads                                           */
/* -------------------------------------------------------------------------- */

/**
 * The words of a transcription that are kept: what is left once anything in
 * another script is taken out, or null when nothing is. The echo check is
 * made on these, not on what the transcriber wrote.
 */
export function keptWords(text: string | null): string | null {
  return text ? inLatinScript(text) : text;
}

/**
 * Whether the transcriber has answered for the caller line `key`, with words
 * or without. False while its words are still waited for.
 * Was `callerText.has(key)`: askForReply, holdForWords, askHeldReply,
 * takeLiveWords, answerDeferred.
 */
export function transcribed(state: TranscriptState, key: string): boolean {
  return Object.hasOwn(state.callerText, key);
}

/**
 * What the caller said on the line `key`: null when no words came of it,
 * undefined while they are still waited for.
 * Was `callerText.get(key)`: wordsOf, answerDeferred.
 */
export function callerWords(state: TranscriptState, key: string): string | null | undefined {
  return Object.hasOwn(state.callerText, key) ? state.callerText[key] : undefined;
}

/**
 * Whether the caller's latest line asked for a moment.
 * Was `session.patient`: followBareAck, armNoInputTimer.
 */
export function isPatient(state: TranscriptState): boolean {
  return state.patient;
}

/**
 * What the questions the caller heard on `turn` were about; undefined when
 * they heard none.
 * Was `heardQuestions.get(turn)`: takeBackUnputQuestion.
 */
export function questionsHeardOn(state: TranscriptState, turn: number): ReadonlySet<HeardTopic> | undefined {
  const topics = state.heardQuestions[turn];
  return topics ? new Set(topics) : undefined;
}

/**
 * Everything the receptionist has said in reply to `turn` so far, as the
 * caller heard it, of the lines already written.
 * Was `replies.get(turn)`: read only by flushLines itself.
 */
export function saidInReplyTo(state: TranscriptState, turn: number): string | undefined {
  return state.replies[turn];
}

/** Whether the line `key` has been spoken and its text is still waited for. No reader in the gateway today: for the rules a simulated call is checked against. */
export function isAwaited(state: TranscriptState, key: string): boolean {
  return state.lines.some((line) => line.key === key && !line.ready);
}

/** The lines whose text is still waited for, in speaking order. Empty after teardown. */
export function awaited(state: TranscriptState): string[] {
  return state.lines.filter((line) => !line.ready).map((line) => line.key);
}
