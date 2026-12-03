/**
 * The playback ledger of a live call: one machine of the call kernel. Pure:
 * `step(state, event)` gives the next state and what the shell must do about
 * it. No sockets, no clock, no awaits, no logging, no buffers.
 *
 * What it keeps. Everything the receptionist says is an item: a message of
 * the model's, or a recording the gateway plays (the greeting, a filler, the
 * "Got it." ack). For each item the ledger knows how much audio has come from
 * the model, how much has been sent to Twilio, and how much the caller has
 * heard, which is what Twilio's `mark`s report. From those three numbers come
 * the answers the rest of the call needs: is anything still playing, what did
 * the caller hear of a reply that was cut off, where does a paused reply
 * carry on from, how much of its own reply should the model remember.
 *
 * Audio is a count of bytes here, never a buffer. The shell keeps the audio;
 * the machine says which bytes of which item to keep (`audio.keep`), to send
 * (`audio.send`), and when none of an item's audio will be asked for again
 * (`audio.forget`).
 *
 * The voice gateway (realtime-voice.gateway.ts) is its shell: it holds the
 * state and the audio, sends the events and carries out the effects. The
 * machine took the place of the gateway's own playback code and does what
 * that code did, frame for frame and mark for mark, the oddities included:
 * see KEPT AS THE GATEWAY HAD IT below.
 *
 *
 * WHAT LEAVES THE LEDGER, AND WHAT IS KEPT
 *
 * The gateway used to keep every item of the call in one map and walk all of
 * it to answer "is anything playing", on each of the caller's 50 frames a
 * second. Here that answer is a count kept as items change (`isPlaying`, no walk), and
 * `items` holds only what is still in play. An item leaves it once nothing can
 * change it any more:
 *
 *  - a recording, as soon as it has settled;
 *  - a message of the model's, once it has settled, has been stopped or heard
 *    to the end, and the response it was opened under is done.
 *  - An item opened under no response never leaves: nothing says when the
 *    model has finished with it. (It takes a model that speaks before its
 *    response is announced; the ledger then holds it for the call.)
 *
 * What is kept of an item that has left, and why:
 *
 *  - `past`, by response: its words, how it ended and its byte counts. The
 *    gateway asks about a response after it is done, with no moment at which
 *    it stops asking: the tools of a response run after it, and a reply that
 *    asked the next question first is read again when its save comes back
 *    (`saidBy`, `heardOf`, `wordsOf`, `playedInFull`). And every line the
 *    receptionist has said in the call is read to tell the caller's words
 *    from its own heard back (`spokenLines`). Nothing on the path of a frame,
 *    a mark or a chunk of audio reads `past`.
 *  - `gone`: the ids of the model's items that left stopped, so audio or
 *    words that still arrive for one are dropped, as they were while it was
 *    in the ledger.
 *  - `lastReply`: the last line that left unstopped, for `lastReplyText`.
 *  - A mark of an item that left played in full still asks for the idle
 *    check when it is echoed, as it always did; the marks of an item that
 *    left stopped are forgotten with it, since they were ignored anyway.
 *
 * Once the reply machine exists it can say when a response will not be asked
 * about again, and `past` can then be let go response by response.
 *
 * The one thing taken on trust: `response.done` is the last that is heard of
 * a response. After it the model sends no more audio or words for the items
 * opened under it (OpenAI's `response.done` is the last event of a response),
 * and the gateway does not drop it (it only drops the response under way). If
 * that were broken, audio for an item that left stopped is still dropped;
 * audio for one that left played in full would open a new item under the same
 * id and play, as the gateway would play it, but with a second transcript
 * line.
 *
 *
 * HOW THE GATEWAY USES IT (realtime-voice.gateway.ts)
 *
 * The call's session holds one `PlaybackState`. `toPlayback` sends an event
 * and `afterPlayback` carries out each effect, in the order given. The new
 * state is stored before any effect is carried out, and every step, a nested
 * one included, starts from the stored state (the transcript machine asks the
 * same). `words.check` and `idle.check` lead to further steps (a stop, a
 * filler); each is always the last effect of its step.
 *
 * What stays with the gateway: the audio itself, as a store by item id filled
 * and emptied by `audio.keep` and `audio.forget`; `staleResponses`, which
 * belongs to the replies (the ledger is told of each addition by
 * `response.dropped`); and the hold. Whether playback is held back for the
 * caller's speech (the floor machine's hold, paused and not yet resumed) is kept here
 * as `paused`, from the `pause`, `resume` and `stop` the ledger is sent.
 *
 * The events, and where each is sent from:
 *   audio.received     forwardAudio, with the chunk put aside for `audio.keep`.
 *                      `responseId` is the response under way, for an item
 *                      this opens; `open` is whether the line can carry audio;
 *                      `replies` is the call's `turnReplies`, as for `resume`.
 *   words.received     monitorSpeech.
 *   recording.played   playGreeting and playFiller, after their own guards and
 *                      the choice of the clip, which is the item's audio. The
 *                      ids are `greeting` and `filler-<n>`.
 *   mark.echoed        handleMark, when Twilio's message names a mark.
 *   response.done      responseDone.
 *   response.dropped   onResponseStarted, for a reply overtaken or one that
 *                      came once the call was ending (nothing has been opened
 *                      under it yet); dropUnheardReply, after `canDropUnheard`.
 *   pause, rewind      pausePlayback sends `pause`; `rewind` follows on
 *                      `rewind.due`. Two steps, because the gateway cleared
 *                      Twilio first and forgot the marks after: a player that
 *                      reports the dropped marks from inside the `clear` (the
 *                      eval's and the simulator's do; Twilio's come later)
 *                      has them counted as heard.
 *   resume             the floor's `playback.resume`, when what the caller said was brief.
 *   stop               stopSpeaking, after it has cancelled the response under
 *                      way. Its `reply.settled` effects, in order, are what
 *                      was stopped: the floor (`stop.done`) reads the first as the reply cut
 *                      off, and finds the read-back and the ask by `responseId`.
 *                      With `only` (a live check stopping one reply), what the
 *                      clear cut off of the other items follows it as
 *                      `audio.send` and `mark.send`, unless playback is paused.
 *   teardown           finish, before the transcript's own `teardown`.
 *
 * The effects, and what the gateway does for each:
 *   reply.expected        sends the transcript `reply.expected`, with the count
 *                         of caller turns unless `synthetic`.
 *   audio.keep            stores the chunk as bytes `from`..`to` of the item.
 *                         No `audio.keep`: the chunk is dropped (the item is
 *                         stopped, or its response was dropped).
 *   timing.firstAudio     the model's share of the wait, on the turn's timing.
 *   timing.replyReached   the wait is recorded and over: no filler now.
 *   audio.send            one media frame: bytes `from`..`to` of the item's
 *                         stored audio, journalled and sent without looking at
 *                         the socket.
 *   mark.send             the `mark` message with that name, likewise.
 *   audio.clear           `clearPlayback`, which looks at the socket itself.
 *   rewind.due            sends `rewind`, now.
 *   model.truncate        the conversation's `truncate`.
 *   audio.forget          lets the item's stored audio go.
 *   reply.settled         `settled`: sends the transcript `reply.settled`, with
 *                         whether the item is the greeting and what its reply
 *                         was asked for, worked out from `responseId`.
 *   words.check           `checkGuardrails`, then `checkRequiredAction`. Both
 *                         read what was heard after their stop, from
 *                         `itemOf(state, key)`.
 *   idle.check            `checkIdle`.
 *   resume.done           handed to the floor, for the log line and HOLD_RESUMED.
 *
 * What the rest of the call reads, it reads through the selectors at the
 * foot of this file. `isPlaying` is read on each of the caller's 50 frames a
 * second, and is a count, not a walk.
 *
 *
 * KEPT AS THE GATEWAY HAD IT
 *
 * Each of these looks like a fault and is what the gateway did before the
 * machine took its place. They were kept so that it could, without changing
 * a recorded call.
 *
 *  - A mark reported from inside the `audio.clear` of a pause counts as heard,
 *    though its audio was dropped: the marks are forgotten only once the
 *    clear is done (`rewind`). Twilio reports them later, and then they do
 *    not count; a player that answers at once has them counted.
 *  - A `stop` sends its `audio.clear` even when it stopped nothing.
 *  - Audio that arrives for a stopped item is still counted as received, so
 *    the share of it the caller heard, read later, is smaller than the share
 *    recorded when it settled.
 *  - An item of a dropped response that is opened after the drop is stopped
 *    but not settled until its response is done. If the call ends first, it
 *    never settles: `teardown` settles only what is neither.
 *  - `isPlaying` counts an item that has settled; pause, resume, stop and
 *    `unplayedMs` pass it over. Should audio arrive for an item after it
 *    settled played in full (only an item opened under no response can get
 *    any), it plays, cannot be stopped, and after a pause is counted as
 *    playing for the rest of the call.
 *  - `resume` sends without asking whether the line is open; `audio.received`
 *    asks.
 *  - `audio.received` sends the chunk that has just come and counts it as
 *    sent, even when earlier audio of the item was never sent (it came while
 *    the line was not open). The count no longer says which bytes went out,
 *    and a resume would start from the wrong place. A line does not reopen,
 *    so nothing is heard of it.
 *  - An item belongs to the response current when its first audio or words
 *    arrive, and to none when there is none; an item under no response is
 *    marked generated by any response that finishes.
 *  - A recording of no bytes is never settled before the call ends.
 *
 * Two that were kept at first have since been put right. A `stop` of one item
 * cleared everything Twilio held, stopped only that item and forgot no marks:
 * another item still in play (a filler ahead of the reply, the reply before)
 * was then counted as heard to the end though its audio had been thrown away.
 * Such a stop now forgets the marks, as a pause does, and sends again what
 * the caller had not heard of the other items (`carryOnTheRest`).
 *
 * And any audio of the model's sent while a caller turn was waiting for its
 * reply was taken for that reply: the tail of the reply before, still arriving
 * as the turn ended, ended the wait and was given its `wait`. The shell now
 * says which responses may be the reply (`replies`: those begun since the
 * turn ended and not asked for before it), and only audio of one of those
 * ends the wait (`transmit`).
 */

/** Twilio plays 20 ms of μ-law per frame: 8000 samples/s × 0.02 s = 160 bytes. */
export const FRAME_BYTES = 160;
/** μ-law at 8 kHz: 8 bytes per millisecond. */
export const BYTES_PER_MS = 8;
/** A playback mark at least this often (100 ms), so "heard" is known finely. */
export const MARK_EVERY_BYTES = 800;
/** The id, and the response id, of a greeting played from a recording: no model response made it. */
export const RECORDED_GREETING = 'greeting';
/** The response id of every filler and recorded ack; their own ids are `filler-1`, `filler-2`, ... */
export const FILLER_RESPONSE = 'filler';

/** A length of audio as time, to the nearest millisecond. */
export const bytesToMs = (bytes: number): number => Math.round(bytes / BYTES_PER_MS);

/** The words of a reply the caller heard, by the share of its audio that played. */
export function heardPortion(text: string, playedBytes: number, receivedBytes: number): string {
  if (receivedBytes <= 0 || playedBytes <= 0) return '';
  const words = text.trim().split(/\s+/).filter(Boolean);
  const count = Math.floor(words.length * Math.min(1, playedBytes / receivedBytes));
  return words.slice(0, count).join(' ');
}

/**
 * Why an item was stopped before it finished playing.
 * `stale`: part of a reply that was dropped unheard; the caller never hears it.
 * `hangup`: still playing when the call closed.
 */
export type StopReason = 'interrupted' | 'guardrail' | 'redirected' | 'stale' | 'hangup';

/** For the first reply to a caller turn: how long the caller waited for it. */
export interface Wait {
  afterTurnMs: number;
  /** From their last sound, with whatever was still playing ahead of the reply counted in. */
  afterLastSoundMs?: number;
}

/** One thing the receptionist says: what was generated, sent to Twilio, and played. */
export interface PlaybackItem {
  readonly id: string;
  /** Its place among the items of the call, from 1, in the order they were opened. */
  readonly order: number;
  /** The response current when it was opened; `greeting` or `filler` for a recording; null when there was none. */
  readonly responseId: string | null;
  /** The model's words so far, or the recording's. */
  readonly text: string;
  readonly bytesReceived: number;
  /** Sent to Twilio. Wound back to `bytesPlayed` by a pause, since Twilio then discards the rest. */
  readonly bytesSent: number;
  /** Heard by the caller, by the marks Twilio has echoed. */
  readonly bytesPlayed: number;
  /** The response that produced it has finished generating. */
  readonly generated: boolean;
  readonly stopped: StopReason | null;
  /** Final: played in full, or stopped. Its `reply.settled` has been given. */
  readonly settled: boolean;
  /** Played by the gateway from a recording, not spoken by the model: nothing to truncate or check. */
  readonly synthetic: boolean;
  /** A recorded ack played for a save the model made in silence. */
  readonly saveAck?: boolean;
  /** A whole line said word for word from a recording, and what it was said for ('silence-check', 'not-caught'): no filler. */
  readonly line?: string;
  readonly wait?: Wait;
}

/** A mark sent to Twilio and not yet echoed: playback reaching it means `bytes` of the item were heard. */
export interface PlaybackMark {
  readonly name: string;
  readonly key: string;
  readonly bytes: number;
}

export interface PlaybackState {
  /** The items still in play, in the order they were opened. */
  readonly items: readonly PlaybackItem[];
  /** Marks sent and not yet echoed, in the order sent. */
  readonly marks: readonly PlaybackMark[];
  /** Marks are named `p1`, `p2`, ... through the call. */
  readonly markCounter: number;
  /** Fillers and recorded acks played so far. */
  readonly fillerCounter: number;
  /** Items opened so far. */
  readonly opened: number;
  /** Playback is held back for the caller's speech: audio that arrives is kept, and sent when the hold ends. */
  readonly paused: boolean;
  /**
   * A response whose audio is kept and not sent, because it may no longer be
   * the one to say: it was asked for before the caller's latest turn, and
   * that turn has not been answered yet. Released when the turn turns out to
   * need no reply (`response.released`), dropped when a reply to the turn
   * is asked for (`response.dropped`). Null for none.
   */
  readonly withheld: string | null;
  /** How many items hold audio the caller has not heard yet: sent and unplayed, or held back. */
  readonly unheard: number;
  /** Responses dropped unheard: whatever still arrives for them goes nowhere. */
  readonly stale: Readonly<Record<string, true>>;
  /** Items that have left the ledger, by response, in the order they left. */
  readonly past: Readonly<Record<string, readonly PlaybackItem[]>>;
  /** The model's items that left the ledger stopped. */
  readonly gone: Readonly<Record<string, true>>;
  /** The latest item that left the ledger unstopped and with words. */
  readonly lastReply: { readonly order: number; readonly text: string } | null;
}

/**
 * What can happen to playback. `at` is when, in milliseconds. `key` is an
 * item's id, as in the transcript machine.
 */
export type PlaybackEvent =
  /**
   * Audio of one of the model's messages has come: `bytes` more of it.
   * `responseId`: the response under way, for an item this opens. `open`: the
   * line can carry audio (the stream has started, its socket is open, the call
   * is not closed). `turnEndedAt`, `lastSoundAt`: when the caller turn still
   * waiting for its reply ended, and their last sound on it; null when no turn
   * is waiting, or no sound was measured. `replies`: the responses that may
   * be the reply to that turn, which are those begun since it ended and not
   * asked for before it. Audio of any other item ends no wait.
   */
  | {
      type: 'audio.received';
      at: number;
      key: string;
      responseId: string | null;
      bytes: number;
      open: boolean;
      turnEndedAt: number | null;
      lastSoundAt: number | null;
      replies: readonly string[];
    }
  /** The running transcript of one of the model's messages: everything it has said so far. */
  | { type: 'words.received'; at: number; key: string; responseId: string | null; text: string }
  /**
   * The gateway played a recording: the greeting, or a filler (`saveAck`: the
   * ack for a save made in silence). All of it goes to Twilio at once.
   */
  | { type: 'recording.played'; at: number; kind: 'greeting' | 'filler'; text: string; bytes: number; saveAck?: boolean; line?: string }
  /** Twilio's playback reached a mark, or discarded the audio before it. */
  | { type: 'mark.echoed'; at: number; name: string }
  /** A response has finished generating: no more audio or words will come for its items. */
  | { type: 'response.done'; at: number; responseId: string }
  /**
   * A response will not be heard: it was overtaken, or came once the call was
   * ending, or the caller had heard none of it when it was replaced. What it
   * has said so far is settled as never said; what still comes is dropped.
   */
  | { type: 'response.dropped'; at: number; responseId: string }
  /**
   * A response's audio is to be kept and not sent until it is known whether
   * it is still the one to say (`PlaybackState.withheld`). Asked before its
   * first audio is taken in.
   */
  | { type: 'response.withheld'; at: number; responseId: string }
  /**
   * The response whose audio was kept is the one to say after all: what has
   * come of it is sent now, and the rest as it comes. `turnEndedAt`,
   * `lastSoundAt`, `replies`: as for `audio.received`.
   */
  | { type: 'response.released'; at: number; responseId: string; turnEndedAt: number | null; lastSoundAt: number | null; replies: readonly string[] }
  /**
   * The caller is speaking over the receptionist: stop playback where they
   * have heard it to, and keep the rest. Twilio is told to drop what it holds
   * (`audio.clear`), and what that leaves unheard is settled by `rewind`.
   */
  | { type: 'pause'; at: number }
  /**
   * The `audio.clear` of a pause has been carried out, and any marks reported
   * from inside it have been counted: forget the marks still out, and count
   * what was sent and not heard as not sent.
   */
  | { type: 'rewind'; at: number }
  /** What the caller said was brief: carry on from where they stopped hearing. `turnEndedAt`, `lastSoundAt`, `replies` as for audio. */
  | { type: 'resume'; at: number; turnEndedAt: number | null; lastSoundAt: number | null; replies: readonly string[] }
  /**
   * Give up what has not been heard: all of it, or the one item `only`. With
   * `only`, the other items lose what Twilio held of them to the same clear,
   * and are sent it again from where the caller heard them to.
   */
  | { type: 'stop'; at: number; reason: StopReason; only?: string }
  /** The call is over: what is still playing was cut off by its end. */
  | { type: 'teardown'; at: number };

/** An item is final: played in full, or stopped. What the transcript and the trail record of it. */
export interface ReplySettledEffect {
  type: 'reply.settled';
  key: string;
  /** For the shell: which request it answered, and whether it is the greeting. */
  responseId: string | null;
  text: string;
  stopped: StopReason | null;
  bytesPlayed: number;
  bytesReceived: number;
  /** The same two as time. */
  heardMs: number;
  audioMs: number;
  synthetic: boolean;
  saveAck?: boolean;
  line?: string;
  wait?: Wait;
}

/** What the shell must do, in the order given. */
export type PlaybackEffect =
  /** A new item has begun: reserve its place in the transcript now. `synthetic`: a recording, in reply to no turn. */
  | { type: 'reply.expected'; key: string; synthetic: boolean }
  /** Keep the audio that has just come as bytes `from`..`to` of the item: it may be asked for, now or after a pause. */
  | { type: 'audio.keep'; key: string; from: number; to: number }
  /** The first audio of an item of this response has come from the model: the model's share of the wait ends here. */
  | { type: 'timing.firstAudio'; key: string; responseId: string; at: number }
  /** The reply the caller's turn was waiting for is going out: record the wait, and stop waiting (no filler now). */
  | { type: 'timing.replyReached'; key: string; at: number; afterTurnMs: number; afterLastSoundMs?: number }
  /** Send bytes `from`..`to` of the item's audio to Twilio as one media frame. */
  | { type: 'audio.send'; key: string; from: number; to: number }
  /** Send Twilio a mark with this name, here in the stream: `bytes` of the item will have been heard when it is echoed. */
  | { type: 'mark.send'; name: string; key: string; bytes: number }
  /** Have Twilio drop the audio it holds and has not played. Only when the line is open. */
  | { type: 'audio.clear' }
  /** The `audio.clear` before this has been carried out: send `{ type: 'rewind' }` now. Always the last effect of a `pause`. */
  | { type: 'rewind.due' }
  /** Tell the model how much of its message the caller heard. */
  | { type: 'model.truncate'; key: string; audioEndMs: number }
  /** None of the item's audio will be asked for again: let it go. */
  | { type: 'audio.forget'; key: string }
  | ReplySettledEffect
  /** The item's words so far were taken: check them against the guardrails and the required action. Last in its step. */
  | { type: 'words.check'; key: string; text: string }
  /** Playback has moved on: see whether the line has gone quiet. Last in its step. */
  | { type: 'idle.check' }
  /** A resume is done: how much audio it sent again or for the first time, for the trail. */
  | { type: 'resume.done'; resumedMs: number };

export interface PlaybackStep {
  state: PlaybackState;
  effects: PlaybackEffect[];
}

export function initialPlayback(): PlaybackState {
  return {
    items: [],
    marks: [],
    markCounter: 0,
    fillerCounter: 0,
    opened: 0,
    paused: false,
    withheld: null,
    unheard: 0,
    stale: {},
    past: {},
    gone: {},
    lastReply: null,
  };
}

export function step(state: PlaybackState, event: PlaybackEvent): PlaybackStep {
  const draft = begin(state);
  switch (event.type) {
    case 'audio.received':
      audioReceived(draft, event);
      break;
    case 'words.received':
      wordsReceived(draft, event.key, event.responseId, event.text);
      break;
    case 'recording.played':
      recordingPlayed(draft, event);
      break;
    case 'mark.echoed':
      markEchoed(draft, event.name);
      break;
    case 'response.done':
      responseDone(draft, event.responseId);
      break;
    case 'response.dropped':
      responseDropped(draft, event.responseId);
      break;
    case 'response.withheld':
      draft.withheld = event.responseId;
      break;
    case 'response.released':
      responseReleased(draft, event);
      break;
    case 'pause':
      pause(draft);
      break;
    case 'rewind':
      rewind(draft);
      break;
    case 'resume':
      resume(draft, event);
      break;
    case 'stop':
      stop(draft, event.reason, event.only, event.at);
      break;
    case 'teardown':
      teardown(draft);
      break;
  }
  retire(draft);
  return finish(draft);
}

/* -------------------------------------------------------------------------- */
/*  A step's working copy                                                     */
/* -------------------------------------------------------------------------- */

/** The caller turn a reply is awaited for, as the event gave it. */
interface AwaitedTurn {
  turnEndedAt: number;
  lastSoundAt: number | null;
  /** The responses that may be the reply to it. */
  replies: readonly string[];
}

/**
 * The state being built by one step. The state it started from is never
 * written to: the lists are copied the first time the step changes them, and
 * what it leaves alone is shared with the state it returns.
 */
interface Draft {
  readonly from: PlaybackState;
  items: PlaybackItem[] | null;
  marks: PlaybackMark[] | null;
  markCounter: number;
  fillerCounter: number;
  opened: number;
  paused: boolean;
  withheld: string | null;
  unheard: number;
  stale: PlaybackState['stale'];
  past: PlaybackState['past'];
  gone: PlaybackState['gone'];
  lastReply: PlaybackState['lastReply'];
  /** The turn waiting for its reply, until audio of the model's goes out in this step. */
  awaited: AwaitedTurn | null;
  effects: PlaybackEffect[];
}

function begin(state: PlaybackState): Draft {
  return {
    from: state,
    items: null,
    marks: null,
    markCounter: state.markCounter,
    fillerCounter: state.fillerCounter,
    opened: state.opened,
    paused: state.paused,
    withheld: state.withheld,
    unheard: state.unheard,
    stale: state.stale,
    past: state.past,
    gone: state.gone,
    lastReply: state.lastReply,
    awaited: null,
    effects: [],
  };
}

function finish(draft: Draft): PlaybackStep {
  const from = draft.from;
  const unchanged =
    draft.items === null &&
    draft.marks === null &&
    draft.markCounter === from.markCounter &&
    draft.fillerCounter === from.fillerCounter &&
    draft.opened === from.opened &&
    draft.paused === from.paused &&
    draft.withheld === from.withheld &&
    draft.unheard === from.unheard &&
    draft.stale === from.stale &&
    draft.past === from.past &&
    draft.gone === from.gone &&
    draft.lastReply === from.lastReply;
  if (unchanged) return { state: from, effects: draft.effects };
  return {
    state: {
      items: draft.items ?? from.items,
      marks: draft.marks ?? from.marks,
      markCounter: draft.markCounter,
      fillerCounter: draft.fillerCounter,
      opened: draft.opened,
      paused: draft.paused,
      withheld: draft.withheld,
      unheard: draft.unheard,
      stale: draft.stale,
      past: draft.past,
      gone: draft.gone,
      lastReply: draft.lastReply,
    },
    effects: draft.effects,
  };
}

const itemsOf = (draft: Draft): readonly PlaybackItem[] => draft.items ?? draft.from.items;
const marksOf = (draft: Draft): readonly PlaybackMark[] => draft.marks ?? draft.from.marks;

/** Whether an item holds audio the caller has not heard yet: sent and unplayed, or held back. Stopped, it holds none. */
const hasUnheard = (item: PlaybackItem): boolean =>
  !item.stopped && (item.bytesPlayed < item.bytesSent || item.bytesSent < item.bytesReceived);

/** Puts an item in the ledger, in its own place if it is there already, and keeps the count behind `isPlaying` right. */
function put(draft: Draft, item: PlaybackItem): PlaybackItem {
  const items = (draft.items ??= [...draft.from.items]);
  const index = items.findIndex((other) => other.id === item.id);
  const before = items[index];
  if (before) items[index] = item;
  else items.push(item);
  draft.unheard += Number(hasUnheard(item)) - Number(before ? hasUnheard(before) : false);
  return item;
}

/* -------------------------------------------------------------------------- */
/*  Events                                                                    */
/* -------------------------------------------------------------------------- */

function audioReceived(draft: Draft, event: Extract<PlaybackEvent, { type: 'audio.received' }>): void {
  const found = modelItem(draft, event.key, event.responseId);
  if (!found || dropIfStale(draft, found)) return;
  // The first audio of a reply: the model's share of the wait.
  if (found.bytesReceived === 0 && found.responseId) {
    draft.effects.push({ type: 'timing.firstAudio', key: found.id, responseId: found.responseId, at: event.at });
  }
  const from = found.bytesReceived;
  const item = put(draft, { ...found, bytesReceived: from + event.bytes });
  // Audio still arriving for a stopped reply must not reach the caller.
  if (item.stopped) return;
  if (event.bytes > 0) draft.effects.push({ type: 'audio.keep', key: item.id, from, to: item.bytesReceived });
  if (!event.open) return;
  // Held back while playback is paused for the caller's speech; sent when the hold ends.
  if (draft.paused) return;
  // Kept until it is known whether this response is still the one to say.
  if (item.responseId !== null && item.responseId === draft.withheld) return;
  draft.awaited = awaitedTurn(event.turnEndedAt, event.lastSoundAt, event.replies);
  transmit(draft, item, from, item.bytesReceived, event.at);
}

function wordsReceived(draft: Draft, key: string, responseId: string | null, text: string): void {
  const item = modelItem(draft, key, responseId);
  if (!item || dropIfStale(draft, item)) return;
  if (item.stopped) return;
  put(draft, { ...item, text });
  draft.effects.push({ type: 'words.check', key, text });
}

function recordingPlayed(draft: Draft, event: Extract<PlaybackEvent, { type: 'recording.played' }>): void {
  const greeting = event.kind === 'greeting';
  const id = greeting ? RECORDED_GREETING : `filler-${++draft.fillerCounter}`;
  // A second greeting would take the first one's place, as a second `set` on the gateway's map does.
  const order = itemsOf(draft).find((other) => other.id === id)?.order ?? ++draft.opened;
  const item = put(draft, {
    id,
    order,
    responseId: greeting ? RECORDED_GREETING : FILLER_RESPONSE,
    text: event.text,
    bytesReceived: event.bytes,
    bytesSent: 0,
    bytesPlayed: 0,
    generated: true,
    stopped: null,
    settled: false,
    synthetic: true,
    ...(event.saveAck ? { saveAck: true } : {}),
    ...(event.line ? { line: event.line } : {}),
  });
  draft.effects.push({ type: 'reply.expected', key: id, synthetic: true });
  if (event.bytes > 0) draft.effects.push({ type: 'audio.keep', key: id, from: 0, to: event.bytes });
  // A recording is no reply: it ends no wait, and is sent whole, at once.
  transmit(draft, item, 0, event.bytes, event.at);
}

function markEchoed(draft: Draft, name: string): void {
  const index = marksOf(draft).findIndex((mark) => mark.name === name);
  const mark = marksOf(draft)[index];
  if (!mark) return;
  (draft.marks ??= [...draft.from.marks]).splice(index, 1);

  const item = itemsOf(draft).find((other) => other.id === mark.key);
  // Its item has left the ledger, played in full: nothing to count, and the line may have gone quiet.
  if (!item) {
    draft.effects.push({ type: 'idle.check' });
    return;
  }
  // Twilio also echoes marks for audio discarded by `clear`; those were not heard.
  if (item.stopped) return;
  settle(draft, put(draft, { ...item, bytesPlayed: Math.max(item.bytesPlayed, mark.bytes) }));
  draft.effects.push({ type: 'idle.check' });
}

function responseDone(draft: Draft, responseId: string): void {
  for (const item of [...itemsOf(draft)]) {
    if (item.responseId !== responseId && item.responseId !== null) continue;
    settle(draft, item.generated ? item : put(draft, { ...item, generated: true }));
  }
}

/** The response kept back is the one to say: what has come of it goes out, unless the caller is being listened to. */
function responseReleased(draft: Draft, event: Extract<PlaybackEvent, { type: 'response.released' }>): void {
  if (draft.withheld !== event.responseId) return;
  draft.withheld = null;
  // While playback is paused for the caller's speech, the end of that hold sends it.
  if (draft.paused) return;
  draft.awaited = awaitedTurn(event.turnEndedAt, event.lastSoundAt, event.replies);
  for (const item of [...itemsOf(draft)]) {
    if (item.responseId !== event.responseId || item.stopped || item.settled) continue;
    transmit(draft, item, item.bytesSent, item.bytesReceived, event.at);
  }
}

function responseDropped(draft: Draft, responseId: string): void {
  if (draft.withheld === responseId) draft.withheld = null;
  if (!Object.hasOwn(draft.stale, responseId)) draft.stale = { ...draft.stale, [responseId]: true };
  for (const item of [...itemsOf(draft)]) {
    if (item.responseId !== responseId) continue;
    settle(draft, item.stopped ? item : put(draft, { ...item, stopped: 'stale' }));
  }
}

function pause(draft: Draft): void {
  // The ledger is wound back in a step of its own, once the clear is done. A
  // mark reported from inside the clear (a player that answers at once, in
  // place of Twilio) is still counted as heard, as the gateway counted it:
  // it found the mark not yet forgotten.
  draft.effects.push({ type: 'audio.clear' }, { type: 'rewind.due' });
  draft.paused = true;
}

function rewind(draft: Draft): void {
  // Twilio echoes the marks of cleared audio; from here on they must not count as heard.
  if (marksOf(draft).length > 0) draft.marks = [];
  for (const item of [...itemsOf(draft)]) {
    if (item.stopped || item.settled || item.bytesSent === item.bytesPlayed) continue;
    put(draft, { ...item, bytesSent: item.bytesPlayed });
  }
}

function resume(draft: Draft, event: Extract<PlaybackEvent, { type: 'resume' }>): void {
  draft.awaited = awaitedTurn(event.turnEndedAt, event.lastSoundAt, event.replies);
  let bytes = 0;
  for (const item of [...itemsOf(draft)]) {
    if (item.stopped || item.settled) continue;
    // Kept back for another reason than the caller's speech: the end of a hold does not send it.
    if (item.responseId !== null && item.responseId === draft.withheld) continue;
    bytes += item.bytesReceived - item.bytesSent;
    transmit(draft, item, item.bytesSent, item.bytesReceived, event.at);
  }
  draft.paused = false;
  draft.effects.push({ type: 'resume.done', resumedMs: bytesToMs(bytes) });
}

function stop(draft: Draft, reason: StopReason, only: string | undefined, at: number): void {
  const stopped: PlaybackItem[] = [];
  for (const item of [...itemsOf(draft)]) {
    if (only !== undefined && item.id !== only) continue;
    if (item.stopped || item.settled) continue;
    stopped.push(put(draft, { ...item, stopped: reason }));
    // The model is told how much of its own message was heard. A recording is not in its memory.
    if (!item.synthetic) draft.effects.push({ type: 'model.truncate', key: item.id, audioEndMs: item.bytesPlayed / BYTES_PER_MS });
  }
  draft.effects.push({ type: 'audio.clear' });
  for (const item of stopped) settle(draft, item);
  // Everything was given up: nothing is left to hold back, and the hold is over.
  if (only === undefined) {
    draft.paused = false;
    return;
  }
  carryOnTheRest(draft, at);
}

/**
 * One item was stopped, and the `audio.clear` that takes it out of Twilio
 * takes out everything else Twilio held as well: the rest of a filler, of the
 * reply before. Those lines were not stopped. Their marks are forgotten, as a
 * pause forgets them, because Twilio echoes the marks of audio it discards;
 * each is wound back to what the caller has heard of it, and the rest of it is
 * sent again behind the clear, so the caller hears the line to its end.
 *
 * It used to do neither. The marks came back and were counted as audio
 * played: on a simulated call this cut the safety line ("...call 911 right
 * now") 1.7 s into its 5.4 s, and recorded it as said in full.
 *
 * The new state is stored before the clear is carried out, so a mark reported
 * from inside the clear is already forgotten and does not count. While
 * playback is held back for the caller's speech nothing is sent: the pause
 * has wound everything back already, and the end of the hold sends it.
 */
function carryOnTheRest(draft: Draft, at: number): void {
  if (marksOf(draft).length > 0) draft.marks = [];
  for (const item of [...itemsOf(draft)]) {
    if (item.stopped || item.settled || item.bytesSent === item.bytesPlayed) continue;
    const heardTo = put(draft, { ...item, bytesSent: item.bytesPlayed });
    if (!draft.paused) transmit(draft, heardTo, heardTo.bytesSent, heardTo.bytesReceived, at);
  }
}

function teardown(draft: Draft): void {
  for (const item of [...itemsOf(draft)]) {
    if (item.settled || item.stopped) continue;
    settle(draft, put(draft, { ...item, stopped: 'hangup' }));
  }
  draft.paused = false;
  draft.withheld = null;
}

/* -------------------------------------------------------------------------- */
/*  The ledger                                                                */
/* -------------------------------------------------------------------------- */

/**
 * The model's item `key`, opened if this is the first that is known of it.
 * Null for one that left the ledger stopped: what still comes for it is dropped.
 */
function modelItem(draft: Draft, key: string, responseId: string | null): PlaybackItem | null {
  const known = itemsOf(draft).find((item) => item.id === key);
  if (known) return known;
  if (Object.hasOwn(draft.gone, key)) return null;
  const item = put(draft, {
    id: key,
    order: ++draft.opened,
    responseId,
    text: '',
    bytesReceived: 0,
    bytesSent: 0,
    bytesPlayed: 0,
    generated: false,
    stopped: null,
    settled: false,
    synthetic: false,
  });
  draft.effects.push({ type: 'reply.expected', key, synthetic: false });
  return item;
}

/** Part of a response that was dropped. It goes nowhere, and is not counted. */
function dropIfStale(draft: Draft, item: PlaybackItem): boolean {
  if (!item.responseId || !Object.hasOwn(draft.stale, item.responseId)) return false;
  if (!item.stopped) put(draft, { ...item, stopped: 'stale' });
  return true;
}

const awaitedTurn = (turnEndedAt: number | null, lastSoundAt: number | null, replies: readonly string[]): AwaitedTurn | null =>
  turnEndedAt === null ? null : { turnEndedAt, lastSoundAt, replies };

/**
 * Sends bytes `from`..`to` of an item's audio to Twilio: frames of 160 bytes,
 * a mark at least every 800 and one at the end. `bytesSent` grows by what was
 * sent, wherever in the item it came from.
 */
function transmit(draft: Draft, item: PlaybackItem, from: number, to: number, at: number): PlaybackItem {
  if (to <= from) return item;
  let current = item;
  const awaited = draft.awaited;
  // Only a reply begun since the turn ended is the one it waits for. Audio of
  // the reply before, still arriving as the turn ended, used to be taken for
  // it: on a simulated call the caller spoke over a question that played on,
  // the rest of that question ended their turn's wait and cancelled its
  // filler, and the real reply came after five seconds of silence, recorded
  // as having taken 10 ms.
  if (!item.synthetic && awaited && item.responseId !== null && awaited.replies.includes(item.responseId)) {
    const wait: Wait = { afterTurnMs: at - awaited.turnEndedAt };
    // Twilio plays in order: a filler still playing is heard out first.
    if (awaited.lastSoundAt !== null) wait.afterLastSoundMs = at - awaited.lastSoundAt + unplayedIn(itemsOf(draft));
    // One reply per turn: whatever else goes out in this step ends no wait.
    draft.awaited = null;
    current = put(draft, { ...current, wait });
    draft.effects.push({ type: 'timing.replyReached', key: item.id, at, ...wait });
  }

  const marks = (draft.marks ??= [...draft.from.marks]);
  let sent = current.bytesSent;
  let sinceMark = 0;
  const mark = () => {
    const name = `p${++draft.markCounter}`;
    marks.push({ name, key: item.id, bytes: sent });
    draft.effects.push({ type: 'mark.send', name, key: item.id, bytes: sent });
    sinceMark = 0;
  };
  for (let offset = from; offset < to; offset += FRAME_BYTES) {
    const end = Math.min(offset + FRAME_BYTES, to);
    draft.effects.push({ type: 'audio.send', key: item.id, from: offset, to: end });
    sent += end - offset;
    sinceMark += end - offset;
    if (sinceMark >= MARK_EVERY_BYTES) mark();
  }
  if (sinceMark > 0) mark();
  return put(draft, { ...current, bytesSent: sent });
}

/** An item is final once played in full, or once stopped. Once only. */
function settle(draft: Draft, item: PlaybackItem): PlaybackItem {
  if (item.settled) return item;
  const playedInFull = item.generated && item.bytesSent >= item.bytesReceived && item.bytesPlayed >= item.bytesSent;
  if (!item.stopped && !playedInFull) return item;
  const settled = put(draft, { ...item, settled: true });
  draft.effects.push({ type: 'audio.forget', key: item.id });
  draft.effects.push({
    type: 'reply.settled',
    key: settled.id,
    responseId: settled.responseId,
    text: settled.text,
    stopped: settled.stopped,
    bytesPlayed: settled.bytesPlayed,
    bytesReceived: settled.bytesReceived,
    heardMs: bytesToMs(settled.bytesPlayed),
    audioMs: bytesToMs(settled.bytesReceived),
    synthetic: settled.synthetic,
    ...(settled.saveAck ? { saveAck: true } : {}),
    ...(settled.line ? { line: settled.line } : {}),
    ...(settled.wait ? { wait: settled.wait } : {}),
  });
  return settled;
}

/**
 * Nothing can change this item any more: it has settled, its response is done
 * (a recording is done from the start), and it is stopped or heard to the end.
 */
const finished = (item: PlaybackItem): boolean =>
  item.settled && item.generated && (item.stopped !== null || (item.bytesPlayed >= item.bytesSent && item.bytesSent >= item.bytesReceived));

/**
 * Takes out of the ledger what nothing can change any more (see WHAT LEAVES
 * THE LEDGER at the top). Only after a step that changed the ledger: a step
 * that did not has made nothing ready to leave.
 */
function retire(draft: Draft): void {
  if (draft.items === null) return;
  // Opened under no response, an item is never known to be done with.
  const leaving = draft.items.filter((item) => item.responseId !== null && finished(item));
  if (leaving.length === 0) return;

  const left = new Set(leaving);
  const stoppedKeys = new Set(leaving.filter((item) => item.stopped).map((item) => item.id));
  draft.items = draft.items.filter((item) => !left.has(item));
  // Marks of an item that left stopped were being ignored already.
  if (stoppedKeys.size > 0 && marksOf(draft).some((mark) => stoppedKeys.has(mark.key))) {
    draft.marks = marksOf(draft).filter((mark) => !stoppedKeys.has(mark.key));
  }

  const past = { ...draft.past };
  for (const item of leaving) {
    const responseId = item.responseId!;
    past[responseId] = [...(Object.hasOwn(past, responseId) ? past[responseId]! : []), item];
    // A recording's id is never the model's: nothing can arrive for it.
    if (item.stopped && !item.synthetic) draft.gone = { ...draft.gone, [item.id]: true };
    if (!item.stopped && item.text.trim() && (draft.lastReply === null || item.order > draft.lastReply.order)) {
      draft.lastReply = { order: item.order, text: item.text };
    }
  }
  draft.past = past;
}

/** Audio sent to Twilio and not yet played, in milliseconds, by the marks echoed so far. */
function unplayedIn(items: readonly PlaybackItem[]): number {
  let bytes = 0;
  for (const item of items) {
    if (!item.stopped && !item.settled) bytes += Math.max(0, item.bytesSent - item.bytesPlayed);
  }
  return bytesToMs(bytes);
}

/* -------------------------------------------------------------------------- */
/*  What the rest of the call reads                                           */
/* -------------------------------------------------------------------------- */

/**
 * Whether there is audio the caller has not heard yet: sent and unplayed, or
 * held back. A count kept as items change; nothing is walked.
 * Read by the gateway's media frame handler (50 times a second), playFiller,
 * answerDeferred, interrupt, judgeHold, wordsKnown, checkIdle and
 * handleSilence.
 */
export function isPlaying(state: PlaybackState): boolean {
  return state.unheard > 0;
}

/**
 * Whether anything the caller has not heard yet is something said TO them:
 * a reply of the model's, the greeting, a whole line said from a recording.
 * Not a filler or the ack for a save: those are sounds of listening, with
 * nothing in them to interrupt or to miss. Read by the gateway when the
 * caller starts to speak: speech over a reply is weighed as an interruption
 * of it, and speech over an "Mm-hm." is simply the caller talking.
 */
export function isSayingSomething(state: PlaybackState): boolean {
  return state.unheard > 0 && state.items.some((item) => hasUnheard(item) && !(item.responseId === FILLER_RESPONSE && !item.line));
}

/**
 * Audio sent to Twilio and not yet played, by the marks echoed so far.
 * No reader in the gateway: the wait for a reply is worked out with it, inside `step`.
 */
export function unplayedMs(state: PlaybackState): number {
  return unplayedIn(state.items);
}

/** Whether playback is held back for the caller's speech: the floor's hold, paused and not yet resumed. No reader in the gateway. */
export function isPaused(state: PlaybackState): boolean {
  return state.paused;
}

/**
 * The item `key` as the ledger has it, in play or left; undefined if there
 * was never one. The gateway's checkGuardrails and checkRequiredAction read
 * its byte counts after stopping it, and stopStrayQuestion looks at each
 * item again before it stops it.
 */
export function itemOf(state: PlaybackState, key: string): PlaybackItem | undefined {
  const inPlay = state.items.find((item) => item.id === key);
  if (inPlay) return inPlay;
  let found: PlaybackItem | undefined;
  for (const items of Object.values(state.past)) {
    for (const item of items) if (item.id === key && (!found || item.order > found.order)) found = item;
  }
  return found;
}

/**
 * The audio of an item the caller has heard, by the marks Twilio has echoed.
 * No reader in the gateway: it has the figure on each `reply.settled`.
 */
export function heardMs(state: PlaybackState, key: string): number {
  return bytesToMs(itemOf(state, key)?.bytesPlayed ?? 0);
}

/**
 * The most recent line the caller could hear in full: the last item, in the
 * order they were opened, that has words and was not stopped.
 * Read by the gateway's judgeOverlap, settleOverlap and judged.
 */
export function lastReplyText(state: PlaybackState): string {
  let last = state.lastReply;
  for (const item of state.items) {
    if (!item.stopped && item.text.trim() && (last === null || item.order > last.order)) last = item;
  }
  return last?.text ?? '';
}

/**
 * Every item opened under a response, left or in play, in the order they were
 * opened. Items leave one by one, as each is done with, which need not be the
 * order they were opened in.
 */
function itemsUnder(state: PlaybackState, responseId: string): PlaybackItem[] {
  const left = Object.hasOwn(state.past, responseId) ? state.past[responseId]! : [];
  return [...left, ...state.items.filter((item) => item.responseId === responseId)].sort((a, b) => a.order - b.order);
}

/**
 * Everything a reply said has been played to the caller, to the end.
 * Read by the gateway's runTools.
 */
export function playedInFull(state: PlaybackState, responseId: string): boolean {
  const items = itemsUnder(state, responseId).filter((item) => item.text.trim());
  return items.length > 0 && items.every((item) => item.settled && !item.stopped);
}

/**
 * What a reply said, leaving out anything of it that was stopped.
 * Read by the gateway's runTools (`spoken`), followBareAck and recordUnsavedFollowUp.
 */
export function saidBy(state: PlaybackState, responseId: string): string {
  return itemsUnder(state, responseId)
    .filter((item) => !item.stopped && item.text.trim())
    .map((item) => item.text.trim())
    .join(' ');
}

/**
 * What the caller heard of a reply: all of what was not stopped, and of what
 * was, the share that had played.
 * Read by the gateway's responseDone (`first.said`) and stopStrayQuestion (`heard`).
 */
export function heardOf(state: PlaybackState, responseId: string): string {
  return itemsUnder(state, responseId)
    .filter((item) => item.text.trim())
    .map((item) => (item.stopped ? heardPortion(item.text, item.bytesPlayed, item.bytesReceived) : item.text.trim()))
    .filter(Boolean)
    .join(' ');
}

/**
 * The model's own items of a reply, with how much of each the caller heard,
 * in ms. Read by the gateway when a reply dropped unheard is done, to take
 * out of the model's conversation what the caller never heard
 * (`forgetUnheard`). Recordings are not in the model's conversation, and are
 * left out.
 */
export function modelItemsOf(state: PlaybackState, responseId: string): Array<{ id: string; heardMs: number }> {
  return itemsUnder(state, responseId)
    .filter((item) => !item.synthetic && item.responseId === responseId)
    .map((item) => ({ id: item.id, heardMs: item.bytesPlayed / BYTES_PER_MS }));
}

/** Every word a reply produced, heard or not. Read by the gateway's stopStrayQuestion (`question`). */
export function wordsOf(state: PlaybackState, responseId: string): string {
  return itemsUnder(state, responseId)
    .filter((item) => item.text.trim())
    .map((item) => item.text.trim())
    .join(' ');
}

/**
 * The items of a reply that have words and can still be stopped, by id.
 * Read by the gateway's stopStrayQuestion, which stops each.
 */
export function stillSpeaking(state: PlaybackState, responseId: string): string[] {
  return state.items
    .filter((item) => item.responseId === responseId && item.text.trim() && !item.stopped && !item.settled)
    .map((item) => item.id);
}

/** The response whose audio is kept and not sent until it is known whether it is still the one to say; null for none. */
export function withheldResponse(state: PlaybackState): string | null {
  return state.withheld;
}

/** Whether any audio has come for a reply: the model spoke in it. Read by the gateway's toolCallStarted. */
export function hasAudio(state: PlaybackState, responseId: string): boolean {
  return itemsUnder(state, responseId).some((item) => item.bytesReceived > 0);
}

/**
 * Whether a reply under way can be dropped unheard: none of it has been sent
 * (a reply held back by a pause counts as unsent), and it has not been
 * stopped already. Read by the gateway's dropUnheardReply.
 */
export function canDropUnheard(state: PlaybackState, responseId: string): boolean {
  const items = itemsUnder(state, responseId);
  if (items.some((item) => item.bytesSent > 0)) return false;
  return !(items.length > 0 && items.every((item) => item.stopped));
}

/**
 * Whether a message of the model's is still being said: whether the caller
 * will hear its question is not known yet. Read by the gateway's takeBackUnputQuestion.
 */
export function replyBeingSaid(state: PlaybackState): boolean {
  return state.items.some((item) => !item.synthetic && !item.settled && !item.stopped);
}

/**
 * The words of every item of the call that has any, played or not, in no
 * order. Read by the gateway's isEcho.
 */
export function spokenLines(state: PlaybackState): string[] {
  const lines: string[] = [];
  for (const items of Object.values(state.past)) for (const item of items) if (item.text) lines.push(item.text);
  for (const item of state.items) if (item.text) lines.push(item.text);
  return lines;
}

/** Fillers and recorded acks played so far. Read by the gateway as the call ends. */
export function fillersPlayed(state: PlaybackState): number {
  return state.fillerCounter;
}
