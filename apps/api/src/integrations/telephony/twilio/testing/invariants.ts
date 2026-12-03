/**
 * The rules that must hold on every call, checked over a call's journal.
 *
 * A journal is everything the voice gateway received and everything it did,
 * in order (see `journal/call-journal.ts`). Each rule here reads one and
 * returns the places where it was broken. The fuzzer runs thousands of
 * simulated calls with every delay drawn at random and checks each against
 * these: a violation is a race between Twilio, the model, the timers and the
 * backend, found before a caller finds it.
 *
 * The rules are stated in the journal's own terms, by what reached the
 * caller, and not by the gateway's bookkeeping: they import nothing from the
 * gateway and read no clock. Where the journal does not record a fact a rule
 * would need, the rule checks what can be decided and its comment says what
 * is missing.
 *
 * Three things about a journal that the rules lean on:
 *
 *  - The gateway handles one input at a time, so the outputs that follow an
 *    input, up to the next input, are what it did about that input.
 *  - A call to a collaborator is written when it starts. The trail
 *    (`callSession.logCallEvent`) and the transcript are written through the
 *    call's operations queue, in the order they were decided, but possibly
 *    some time after: a trail entry says that something was decided by then,
 *    not the moment it was.
 *  - The journal stays live after the call is over, so what happens late (a
 *    timer that should have been cleared, a result that comes back) is in it.
 *
 * The figures below are the gateway's own (`realtime-voice.gateway.ts`),
 * copied so that checking a journal does not load the gateway.
 */

import type { JournalEntry } from '../../../realtime/journal/call-journal';

/** μ-law at 8 kHz: 8 bytes per millisecond. */
const BYTES_PER_MS = 8;

/**
 * The longest a caller is left in silence after their turn before it counts
 * as dead air: the gateway's REPLY_STALL_MS. A filler is due 1.1 s after a
 * turn (FILLER_AFTER_MS), or 1.2 s after the latest request for a reply
 * (FILLER_AFTER_REQUEST_MS), so with one request the first sound comes within
 * 2.3 s and with a second (the caller's words arriving late) within 3.5 s.
 * At 5 s the gateway itself calls the reply stalled and plays a filler
 * whatever else has happened: silence past that is past every timer it has.
 */
export const DEFAULT_DEAD_AIR_MS = 5_000;
/** The gateway's FILLER_AFTER_REQUEST_MS: what a reply asked for is given to start before a filler covers the wait. */
export const DEFAULT_FILLER_AFTER_REQUEST_MS = 1_200;
/** The gateway's GOODBYE_LIMIT_MS: the longest the line stays open once the call has begun ending. */
export const DEFAULT_GOODBYE_LIMIT_MS = 20_000;
/**
 * How long the line may stay open once the goodbye has played. The gateway
 * closes it in the same instant; this leaves room for a reply that was in
 * flight to finish.
 */
export const DEFAULT_HANG_UP_WITHIN_MS = 2_000;
/**
 * How much the caller may say under something that began while they were
 * speaking before it counts as talked over. The gateway plays through
 * PLAY_THROUGH_VOICED_MS (300 ms) of sound before it pauses; past 500 ms it
 * has not paused at all.
 */
export const DEFAULT_OVER_CALLER_MS = 500;
/** How much of a line recorded as heard in full may be unplayed by the journal's own arithmetic: a frame or two of rounding. */
const HEARD_SLACK_MS = 40;
/** A caller frame at least this loud is sound: the gateway's own floor for a voice (`VoiceLevel`'s least). */
export const DEFAULT_VOICED_RMS = 250;
/**
 * The longest an open line may go with nothing said, heard or asked for. The
 * gateway's longest wait is PATIENT_NO_INPUT_MS (25 s); a stalled reply ends
 * the call at 30 s. A few seconds over both.
 */
export const DEFAULT_SILENT_MS = 33_000;
/**
 * How long past the tenant's maximum length a call may still be up: the
 * goodbye is asked for at the limit, and the line is closed GOODBYE_LIMIT_MS
 * (20 s) after that at the latest. Five seconds over, for a backend that is
 * slow to end the call while other work is queued ahead of it.
 */
export const DEFAULT_PAST_THE_LIMIT_MS = 25_000;

/** How a stopped line is marked in the transcript. */
const STOP_MARKS = ['interrupted', 'stopped', 'call ended'];
/** The pinned note every ending puts in place of the last action note. */
const ENDING_NOTE_START = 'REQUIRED ACTION: CLOSE';

export interface Violation {
  /** The rule that was broken, by its name in `RULES`. */
  rule: string;
  /** The `seq` of the entry where it shows. */
  at: number;
  /** That entry's time. */
  t: number;
  message: string;
  /** The few entries that show it, in journal order. */
  entries: JournalEntry[];
}

export interface InvariantOptions {
  /** Check only these rules. */
  only?: readonly RuleName[];
  /** Check every rule but these. */
  skip?: readonly RuleName[];
  /** The longest silence after a caller turn (`dead-air`). */
  deadAirMs?: number;
  /** The least time between a request for a reply and a timed filler (`filler-ahead-of-reply`). */
  fillerAfterRequestMs?: number;
  /** The longest the line may stay open once ending has begun (`line-left-open`). */
  goodbyeLimitMs?: number;
  /** The longest the line may stay open once the goodbye has played (`line-left-open`). */
  hangUpWithinMs?: number;
  /** How much caller sound something that began over them may play through (`starts-over-caller`). */
  overCallerMs?: number;
  /** How loud a caller frame is to count as sound (`starts-over-caller`). */
  voicedRms?: number;
  /** The longest an open line may go with nothing happening on it (`left-in-silence`). */
  silentMs?: number;
  /** How long after the tenant's limit the line may still be open (`past-the-limit`). */
  pastTheLimitMs?: number;
  /**
   * The journal is whole: the call's operations queue has drained, so every
   * call has its result and every decision its trail entry. False for a
   * journal read while the call is still settling: what is still to come is
   * then not counted as missing.
   */
  complete?: boolean;
  /** Also report a receptionist line in the transcript that matches nothing the journal shows was said (`transcript-order`). */
  strictTranscript?: boolean;
}

export type Rule = (entries: readonly JournalEntry[], options?: InvariantOptions) => Violation[];

/* -------------------------------------------------------------------------- */
/*  Reading a journal                                                         */
/* -------------------------------------------------------------------------- */

type Fields = Record<string, unknown>;

const fields = (value: unknown): Fields => (value !== null && typeof value === 'object' ? (value as Fields) : {});
const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
const number = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);

const isIn = (entry: JournalEntry, source: string, name?: string) =>
  entry.dir === 'in' && entry.source === source && (name === undefined || entry.name === name);
const isOut = (entry: JournalEntry, target: string, name?: string) =>
  entry.dir === 'out' && entry.source === target && (name === undefined || entry.name === name);

/**
 * Where each caller turn begins, for the rules. OpenAI's `model onCallerTurn`
 * (its acknowledgement of the turn committed), except on a call whose turns
 * the gateway ends itself: there the turn begins at its own commit (`model
 * commit`), and the acknowledgement comes after (`ownCommitted` in the gateway).
 */
function turnStarts(entries: readonly JournalEntry[]): (entry: JournalEntry) => boolean {
  const own = entries.some((entry) => isOut(entry, 'model', 'commit'));
  return own ? (entry) => isOut(entry, 'model', 'commit') : (entry) => isIn(entry, 'model', 'onCallerTurn');
}

/** Replies that end the call are asked for with a reason ending in "goodbye". */
const isGoodbye = (reason: string | undefined) => Boolean(reason?.endsWith('goodbye'));

/** The request a `requestResponse` or `submitToolResults` output carries; null when it asks for no reply. */
function requestOf(entry: JournalEntry): { reason: string | undefined; tag: string | undefined } | null {
  if (!isOut(entry, 'model', 'requestResponse') && !isOut(entry, 'model', 'submitToolResults')) return null;
  const data = fields(entry.data);
  // Tool results returned with `null` ask for no reply: it has been asked for already.
  if (entry.name === 'submitToolResults' && data.request === null) return null;
  const request = fields(data.request);
  return { reason: text(request.reason) ?? (entry.name === 'submitToolResults' ? 'tool-results' : undefined), tag: text(request.tag) };
}

/** One thing the receptionist said: a message of the model's, or a recorded line played by the gateway. */
interface Item {
  id: string;
  /** `reply`: spoken by the model. `filler` and `greeting`: recordings the gateway plays. */
  kind: 'reply' | 'filler' | 'greeting';
  /** For a reply: the response under way when the item was first named, as the gateway attributes it. */
  responseId: string | null;
  /** The first entry that names it: its place in the order things were said. */
  named: JournalEntry;
  firstMedia: JournalEntry | null;
  /** The model was told how much of it was heard: it was stopped there. */
  truncated: JournalEntry | null;
  /** A reply's running text, as it grew. */
  texts: Array<{ seq: number; text: string }>;
  /** A recording's words and length, when the journal has what the bank returned. */
  clipText?: string;
  clipBytes?: number;
}

interface Response {
  id: string;
  started: JournalEntry;
  reason: string | undefined;
  tag: string | undefined;
  done: JournalEntry | null;
  status: string | undefined;
  /** The gateway dropped it as out of date (`cancelResponse { keepQueued: true }`). */
  dropped: JournalEntry | null;
}

interface TrailEvent {
  entry: JournalEntry;
  type: string;
  payload: Fields;
}

interface Reading {
  items: Map<string, Item>;
  responses: Map<string, Response>;
  /** The gateway's own decision trail, in the order it was written. */
  trail: TrailEvent[];
  /** Each mark sent, and the item whose audio it follows. */
  marks: Map<string, { entry: JournalEntry; item: string | null }>;
  /** Echoes that report audio played: of a mark sent since the last `clear`, the first time. By `seq`. */
  played: Set<number>;
  /** The call began ending: the pinned CLOSE note. */
  ending: JournalEntry | null;
  /** The call was torn down: Twilio's stop, the socket's close, or the model's session being closed. */
  teardown: JournalEntry | null;
}

const readings = new WeakMap<readonly JournalEntry[], { length: number; reading: Reading }>();

/** Everything the rules share, from one pass. Read again if the journal has grown since. */
function read(entries: readonly JournalEntry[]): Reading {
  const kept = readings.get(entries);
  if (kept && kept.length === entries.length) return kept.reading;

  const reading: Reading = { items: new Map(), responses: new Map(), trail: [], marks: new Map(), played: new Set(), ending: null, teardown: null };
  const { items, responses, marks } = reading;
  /** As the gateway keeps it: the latest response to start, until that one is done. */
  let current: string | null = null;
  let lastMediaItem: string | null = null;
  let lastClearSeq = -1;
  let fillerClip: { text?: string; bytes?: number } = {};
  let greetingClip: { text?: string; bytes?: number } = {};
  const echoed = new Set<string>();

  for (const entry of entries) {
    const data = fields(entry.data);
    if (isIn(entry, 'model')) {
      if (entry.name === 'onResponseStarted') {
        const id = text(data.responseId);
        if (!id) continue;
        if (!responses.has(id)) {
          responses.set(id, { id, started: entry, reason: text(data.reason), tag: text(data.tag), done: null, status: undefined, dropped: null });
        }
        current = id;
      } else if (entry.name === 'onResponseDone') {
        const summary = fields(data.response);
        const id = text(summary.id);
        const response = id ? responses.get(id) : undefined;
        if (response && !response.done) {
          response.done = entry;
          response.status = text(summary.status);
        }
        if (id && current === id) current = null;
      } else if (entry.name === 'onAudio' || entry.name === 'onSpokenText') {
        const id = text(data.itemId);
        if (!id) continue;
        let item = items.get(id);
        if (!item) {
          // A reply made ahead of time is played under a response of its own, which may start after its sound (said early).
          const ahead = /^prediction:.*:audio$/.test(id) ? id.slice(0, -':audio'.length) : null;
          item = { id, kind: 'reply', responseId: ahead ?? current, named: entry, firstMedia: null, truncated: null, texts: [] };
          items.set(id, item);
        }
        const said = text(data.text);
        if (entry.name === 'onSpokenText' && said !== undefined) item.texts.push({ seq: entry.seq, text: said });
      }
    } else if (isIn(entry, 'twilio')) {
      if (entry.name === 'mark') {
        const name = text(data.name);
        const sent = name ? marks.get(name) : undefined;
        if (name && sent && !echoed.has(name) && sent.entry.seq > lastClearSeq) reading.played.add(entry.seq);
        if (name) echoed.add(name);
      } else if (entry.name === 'stop' || entry.name === 'close') {
        reading.teardown ??= entry;
      }
    } else if (isIn(entry, 'result')) {
      const value = fields(data.value);
      const clip = { text: text(value.text), bytes: number(fields(value.audio).bytes) };
      if (entry.name === 'fillers.next') fillerClip = clip;
      else if (entry.name === 'greetings.get') greetingClip = clip;
    } else if (isOut(entry, 'twilio')) {
      if (entry.name === 'media') {
        const id = text(data.item);
        if (!id) continue;
        let item = items.get(id);
        if (!item) {
          // Not a message of the model's: a recording, played by the gateway.
          const kind = id === 'greeting' ? 'greeting' : /^filler-\d+$/.test(id) ? 'filler' : 'reply';
          const clip = kind === 'greeting' ? greetingClip : kind === 'filler' ? fillerClip : {};
          item = { id, kind, responseId: null, named: entry, firstMedia: null, truncated: null, texts: [], clipText: clip.text, clipBytes: clip.bytes };
          items.set(id, item);
        }
        item.firstMedia ??= entry;
        lastMediaItem = id;
      } else if (entry.name === 'mark') {
        const name = text(data.name);
        if (name && !marks.has(name)) marks.set(name, { entry, item: lastMediaItem });
      } else if (entry.name === 'clear') {
        lastClearSeq = entry.seq;
      }
    } else if (isOut(entry, 'model')) {
      if (entry.name === 'truncate') {
        const item = items.get(text(data.itemId) ?? '');
        if (item) item.truncated ??= entry;
      } else if (entry.name === 'cancelResponse' && data.keepQueued === true) {
        const response = current ? responses.get(current) : undefined;
        if (response) response.dropped ??= entry;
      } else if (entry.name === 'addNote' && data.pinned === true && text(data.text)?.startsWith(ENDING_NOTE_START)) {
        reading.ending ??= entry;
      } else if (entry.name === 'close') {
        reading.teardown ??= entry;
      }
    } else if (isOut(entry, 'call', 'callSession.logCallEvent')) {
      const args = fields(data.args);
      const type = text(args.type);
      if (!type) continue;
      const payload = fields(args.payload);
      reading.trail.push({ entry, type, payload });
      // The same ending, from the trail, for a journal whose note was not written.
      if (type === 'MODEL_NOTE' && payload.action === 'CLOSE') reading.ending ??= entry;
    }
  }

  readings.set(entries, { length: entries.length, reading });
  return reading;
}

function violation(rule: RuleName, at: JournalEntry, message: string, shown: Array<JournalEntry | null | undefined>): Violation {
  const entries = [...new Set(shown.filter((entry): entry is JournalEntry => Boolean(entry)))].sort((a, b) => a.seq - b.seq);
  return { rule, at: at.seq, t: at.t, message, entries };
}

/** The item a `twilio media` output carries audio for. */
const mediaItem = (reading: Reading, entry: JournalEntry): Item | undefined =>
  isOut(entry, 'twilio', 'media') ? reading.items.get(text(fields(entry.data).item) ?? '') : undefined;

const bytesOf = (entry: JournalEntry): number => number(fields(entry.data).bytes) ?? 0;

/** How an item reads in a message. */
const called = (item: Item): string => (item.kind === 'reply' ? `reply item ${item.id}` : item.kind === 'filler' ? `filler ${item.id}` : 'the recorded greeting');

/* -------------------------------------------------------------------------- */
/*  1. One voice at a time                                                    */
/* -------------------------------------------------------------------------- */

/**
 * The caller hears one thing at a time, each from its start to its end.
 *
 * Twilio plays what it is sent in the order it is sent, so two voices at once
 * shows as two items interleaved: part of one, then another, then more of the
 * first. And a filler ("Mm-hm.") is only for a quiet line: it never starts
 * while audio sent earlier is still to be played.
 *
 * In journal terms:
 *  (a) Between one `twilio clear` and the next, once audio of another item
 *      has been sent, no more is sent for the item before it. A reply paused
 *      and carried on after a `clear` is the same item continuing, in a new
 *      stretch, and is not a second voice.
 *  (b) When a filler's first frame is sent, the last mark sent for each item
 *      since the latest `clear` has been echoed: Twilio has played everything
 *      it holds. A reply that starts behind a filler is legal; that is the
 *      wait `filler-ahead-of-reply` looks at.
 */
export const oneVoiceAtATime: Rule = (entries) => {
  const reading = read(entries);
  const found: Violation[] = [];

  let current: Item | null = null;
  /** Items whose audio was followed by another item's, since the last `clear`, and the frame that ended each. */
  let finished = new Map<string, { last: JournalEntry; next: JournalEntry }>();
  let lastFrame: JournalEntry | null = null;
  /** The last mark sent for each item since the latest `clear`, until it is echoed. */
  let unplayed = new Map<string, { item: Item; mark: JournalEntry }>();
  const markNames = new Map<string, string>();
  const reported = new Set<string>();

  for (const entry of entries) {
    if (isOut(entry, 'twilio', 'clear')) {
      current = null;
      lastFrame = null;
      finished = new Map();
      unplayed = new Map();
      continue;
    }
    if (isIn(entry, 'twilio', 'mark')) {
      const name = text(fields(entry.data).name);
      const itemId = name ? markNames.get(name) : undefined;
      if (name && itemId && fields(unplayed.get(itemId)?.mark.data).name === name) unplayed.delete(itemId);
      continue;
    }
    if (isOut(entry, 'twilio', 'mark')) {
      const name = text(fields(entry.data).name);
      if (name && current) {
        markNames.set(name, current.id);
        unplayed.set(current.id, { item: current, mark: entry });
      }
      continue;
    }
    const item = mediaItem(reading, entry);
    if (!item) continue;

    if (item !== current) {
      const before = finished.get(item.id);
      if (before && !reported.has(`interleaved:${item.id}`)) {
        reported.add(`interleaved:${item.id}`);
        const between = mediaItem(reading, before.next);
        found.push(
          violation(
            'one-voice',
            entry,
            `two voices at once: more of ${called(item)} was sent after ${between ? called(between) : 'another item'} had begun behind it`,
            [before.last, before.next, entry],
          ),
        );
      }
      if (current && lastFrame && !finished.has(current.id)) finished.set(current.id, { last: lastFrame, next: entry });

      if (item.kind === 'filler' && item.firstMedia === entry) {
        const waiting = [...unplayed.values()].find((held) => held.item !== item);
        if (waiting) {
          found.push(
            violation('one-voice', entry, `${called(item)} began while ${called(waiting.item)} was still playing: its last mark had not been echoed`, [
              waiting.item.firstMedia,
              waiting.mark,
              entry,
            ]),
          );
        }
      }
      current = item;
    }
    lastFrame = entry;
  }
  return found;
};

/* -------------------------------------------------------------------------- */
/*  2. No dead air                                                            */
/* -------------------------------------------------------------------------- */

/**
 * A caller who has finished speaking is not left listening to nothing.
 *
 * In journal terms: after `model onCallerTurn`, the line is silent for no
 * longer than the bound (`deadAirMs`) before one of these:
 *  - audio of a reply that had not begun before the turn is sent: the caller
 *    hears their answer. Not a reply the gateway went on to stop (`model
 *    truncate`: a guardrail, a redirect): the start of a sentence is not an
 *    answer, and the bound is counted again from the stop. And not a filler:
 *    "Mm-hm." covers a wait and does not end one, so the bound is counted
 *    again from each, which is the gateway's own promise (one every 5 s while
 *    a reply is owed). Taken for an answer, a filler followed by nothing
 *    passed: the third reply stopped for breaking a rule in a call is
 *    replaced by nothing at all, behind the filler that covered it;
 *  - the trail records that no reply is needed: OVERLAP_DECIDED with
 *    `decision: 'no reply'` (an acknowledgement, a sound of thinking, a noise);
 *  - the caller's next turn ends, which carries the wait from there;
 *  - the call begins ending, is hung up or is torn down.
 * A reply made ahead of time may have begun before the turn ended (said on
 * the gateway's own detector): it is the turn's answer from the moment the
 * gateway takes it as that (its `onResponseStarted`), if any of it was sent.
 * Audio of an item already under way (a reply talked through, or carried on
 * after a pause) and each mark echoed for it are not the answer to the turn,
 * but the line is not silent: the bound is counted again from each. It is not
 * counted while the model hears the caller speaking, and after OVERLAP_DECIDED
 * `decision: 'wait'` (a sentence broken off) it is counted from the end of
 * the moment the caller was given. A journal that stops before the bound has
 * passed decides nothing.
 *
 * A call with no filler lines has only the reply itself to break the silence,
 * and the rule holds it to the same bound.
 */
/**
 * The caller's speech beginning and ending, as the call heard it: OpenAI's
 * turn detector, or with AI_REALTIME_ENDPOINT=own the gateway's own
 * (`turns speechStarted` / `speechStopped`, kernel/own-turns.ts).
 */
const speechStarted = (entry: JournalEntry) => isIn(entry, 'model', 'onSpeechStarted') || isIn(entry, 'turns', 'speechStarted');
const speechStopped = (entry: JournalEntry) => isIn(entry, 'model', 'onSpeechStopped') || isIn(entry, 'turns', 'speechStopped');

export const noDeadAir: Rule = (entries, options = {}) => {
  const bound = options.deadAirMs ?? DEFAULT_DEAD_AIR_MS;
  const reading = read(entries);
  const found: Violation[] = [];
  const over = (entry: JournalEntry) =>
    (reading.ending !== null && entry.seq >= reading.ending.seq) || (reading.teardown !== null && entry.seq >= reading.teardown.seq);
  const trailAt = new Map(reading.trail.map((event) => [event.entry.seq, event]));
  const isTurn = turnStarts(entries);

  for (let i = 0; i < entries.length; i += 1) {
    const turn = entries[i]!;
    if (!isTurn(turn) || over(turn)) continue;
    let deadline = turn.t + bound;
    let since = turn;
    let speaking = false;

    for (let j = i + 1; j < entries.length; j += 1) {
      const entry = entries[j]!;
      if (!speaking && entry.t > deadline) {
        const itemId = text(fields(turn.data).itemId) ?? '?';
        found.push(
          violation('dead-air', entry, `dead air: nothing reached the caller for ${entry.t - since.t} ms after their turn ${itemId} (the bound is ${bound} ms)`, [
            turn,
            since,
            entry,
          ]),
        );
        break;
      }
      if (over(entry) || isOut(entry, 'twilio', 'close') || isTurn(entry)) break;

      if (isIn(entry, 'model', 'onResponseStarted')) {
        // A reply said early, taken now as this turn's reply: the caller has been hearing their answer.
        const id = text(fields(entry.data).responseId) ?? '';
        const early = id.startsWith('prediction:') ? reading.items.get(`${id}:audio`) : undefined;
        if (early?.firstMedia && early.firstMedia.seq < turn.seq && !early.truncated) break;
      } else if (speechStarted(entry)) speaking = true;
      else if (speechStopped(entry)) {
        speaking = false;
        deadline = entry.t + bound;
        since = entry;
      } else if (isOut(entry, 'twilio', 'media')) {
        const item = mediaItem(reading, entry);
        // A reply that began after the turn, and that the gateway did not go on to stop: the caller has their answer.
        if (item?.firstMedia && item.firstMedia.seq > turn.seq && item.kind === 'reply' && !item.truncated) break;
        // Anything else (a filler, more of a reply already under way) is sound on the line and no answer.
        deadline = entry.t + bound;
        since = entry;
      } else if (isOut(entry, 'model', 'truncate')) {
        // A reply to this turn was stopped: whatever the caller heard of it, the line is silent again from here.
        const item = reading.items.get(text(fields(entry.data).itemId) ?? '');
        if (item?.truncated === entry && item.firstMedia && item.firstMedia.seq > turn.seq) {
          deadline = entry.t + bound;
          since = entry;
        }
      } else if (reading.played.has(entry.seq)) {
        deadline = entry.t + bound;
        since = entry;
      } else {
        const event = trailAt.get(entry.seq);
        if (event?.type !== 'OVERLAP_DECIDED') continue;
        if (event.payload.decision === 'no reply') break;
        if (event.payload.decision === 'wait') {
          deadline = Math.max(deadline, entry.t + (number(event.payload.waitMs) ?? 0) + bound);
          since = entry;
        }
      }
    }
  }
  return found;
};

/* -------------------------------------------------------------------------- */
/*  3. Nothing after a stop                                                   */
/* -------------------------------------------------------------------------- */

/**
 * What the receptionist was stopped from saying stays unsaid, and after the
 * line is cleared the only old audio that comes back is a paused reply
 * carrying on, or the lines a stop of one reply cut off with it.
 *
 * In journal terms:
 *  (a) After `model truncate { itemId }` (the gateway stopping a reply: an
 *      interruption, a guardrail, a redirect), no `twilio media` is sent for
 *      that item.
 *  (b) After a `twilio clear`, audio of an item that had audio sent before
 *      the clear follows only where something decided it should: for each
 *      such clear the trail has a decision of its own, written after the
 *      clear. Either a HOLD_RESUMED (one that paused, not `playedThrough`):
 *      a resume. Or the record of one reply stopped by a live check
 *      (AI_RESPONSE with `stopped` "guardrail" or "redirected"): the clear
 *      that takes that reply out of Twilio takes out what Twilio held of
 *      every other line too, and the gateway sends those again from where
 *      the caller heard them to. Checked on a whole journal only, since the
 *      trail is written through the queue.
 *
 *      The second was not allowed at first, and the rule was wrong to hold
 *      the gateway to that: the gateway then sent nothing again, and counted
 *      what the clear had thrown away as heard (`heard-in-full` found the
 *      safety line cut at a third and recorded as said). The stopped reply
 *      itself is still held to (a), and an interruption, which stops
 *      everything, leaves no such record and lets nothing come back.
 *  (c) After the trail records a recorded line as stopped (AI_RESPONSE with
 *      `stopped`, for the nth filler or the greeting), no audio is sent for it.
 *
 * Not decidable from the journal as it is: which items a `clear` stopped,
 * when none of them was the model's. `truncate` names the model's items; for
 * a filler or the recorded greeting cut off by the caller there is only the
 * trail, which carries no item id and is written late, so (c) holds from the
 * trail entry on and not from the clear. A `clear` that named what it
 * stopped (`{ stopped: [itemId] }`, empty for a pause) would close that.
 */
/** Why a line is recorded as stopped when a live check stopped that one reply and nothing else (`stopSpeaking` with `only`). */
const STOPPED_ALONE = ['guardrail', 'redirected'];

export const nothingAfterAStop: Rule = (entries, options = {}) => {
  const reading = read(entries);
  const found: Violation[] = [];
  const reported = new Set<string>();

  // (c) The nth filler line in the trail is the nth filler played: each is settled before the next may start.
  const stoppedRecording = new Map<string, JournalEntry>();
  let fillers = 0;
  for (const event of reading.trail) {
    if (event.type !== 'AI_RESPONSE') continue;
    let id: string | null = null;
    if (event.payload.filler === true) id = `filler-${(fillers += 1)}`;
    else if (event.payload.greeting === true && reading.items.get('greeting')?.kind === 'greeting') id = 'greeting';
    if (id && event.payload.stopped && !stoppedRecording.has(id)) stoppedRecording.set(id, event.entry);
  }

  /** Items with audio sent before the latest clear. */
  let old = new Set<string>();
  const sent = new Set<string>();
  let clear: JournalEntry | null = null;
  /** Each clear that old audio followed, with the first frame of it. */
  const resumes: Array<{ clear: JournalEntry; media: JournalEntry; item: Item }> = [];

  for (const entry of entries) {
    if (isOut(entry, 'twilio', 'clear')) {
      clear = entry;
      old = new Set(sent);
      continue;
    }
    const item = mediaItem(reading, entry);
    if (!item) continue;
    sent.add(item.id);

    if (item.truncated && entry.seq > item.truncated.seq) {
      if (!reported.has(`truncated:${item.id}`)) {
        reported.add(`truncated:${item.id}`);
        found.push(violation('after-stop', entry, `audio of ${called(item)} was sent after it was stopped`, [item.truncated, entry]));
      }
      continue;
    }
    const stopped = stoppedRecording.get(item.id);
    if (stopped && entry.seq > stopped.seq && !reported.has(`recording:${item.id}`)) {
      reported.add(`recording:${item.id}`);
      found.push(violation('after-stop', entry, `audio of ${called(item)} was sent after the trail recorded it as stopped`, [stopped, entry]));
    }
    if (clear && old.has(item.id) && resumes.at(-1)?.clear !== clear) resumes.push({ clear, media: entry, item });
  }

  if (options.complete !== false) {
    const decisions = reading.trail
      .filter(
        (event) =>
          (event.type === 'HOLD_RESUMED' && event.payload.playedThrough !== true) ||
          (event.type === 'AI_RESPONSE' && STOPPED_ALONE.includes(text(event.payload.stopped) ?? '')),
      )
      .map((event) => event.entry);
    let next = 0;
    for (const resume of resumes) {
      while (next < decisions.length && decisions[next]!.seq < resume.clear.seq) next += 1;
      if (next < decisions.length) {
        next += 1;
        continue;
      }
      found.push(
        violation('after-stop', resume.media, `audio of ${called(resume.item)} came back after the line was cleared, and no decision to carry on is in the trail`, [
          resume.item.firstMedia,
          resume.clear,
          resume.media,
        ]),
      );
    }
  }
  return found;
};

/* -------------------------------------------------------------------------- */
/*  4. Only a goodbye after ending begins                                     */
/* -------------------------------------------------------------------------- */

/**
 * Once the call is ending, the caller hears the goodbye and nothing else new:
 * not a question that was on its way, not a filler.
 *
 * Ending begins at the pinned CLOSE note (`model addNote`, pinned, starting
 * "REQUIRED ACTION: CLOSE"). In journal terms, after it:
 *  (a) no audio is sent for a reply that started after it
 *      (`onResponseStarted`) unless its reason ends in "goodbye";
 *  (b) no filler begins.
 * A reply already under way when ending began may finish: the gateway lets
 * it, and the goodbye follows.
 *
 * From 5f0bdb0: on call 15781a3c the caller heard "Were those details
 * right?" just before the line closed.
 */
export const onlyAGoodbyeHeardAfterEnding: Rule = (entries) => {
  const reading = read(entries);
  const ending = reading.ending;
  if (!ending) return [];
  const found: Violation[] = [];
  const reported = new Set<string>();

  for (const entry of entries) {
    if (entry.seq <= ending.seq) continue;
    const item = mediaItem(reading, entry);
    if (!item || reported.has(item.id)) continue;
    if (item.kind === 'filler' && item.firstMedia === entry) {
      reported.add(item.id);
      found.push(violation('after-ending', entry, `${called(item)} began after the call had begun ending`, [ending, entry]));
      continue;
    }
    const response = item.responseId ? reading.responses.get(item.responseId) : undefined;
    if (response && response.started.seq > ending.seq && !isGoodbye(response.reason)) {
      reported.add(item.id);
      found.push(
        violation('after-ending', entry, `a reply that is not the goodbye (${response.reason ?? 'not requested'}) was heard after the call had begun ending`, [
          ending,
          response.started,
          entry,
        ]),
      );
    }
  }
  return found;
};

/**
 * Once the call is ending, the only reply asked of the model is the goodbye.
 *
 * In journal terms: after ending begins, every `model requestResponse`, and
 * every `model submitToolResults` whose `request` is not null, carries a
 * reason ending in "goodbye".
 *
 * A reply asked for here and not wanted is dropped when it starts, so the
 * caller does not hear it; but it is then still counted as owed, and the
 * line is held open after the goodbye. 5f0bdb0 fixed one way into that.
 */
export const onlyAGoodbyeAskedAfterEnding: Rule = (entries) => {
  const ending = read(entries).ending;
  if (!ending) return [];
  const found: Violation[] = [];
  for (const entry of entries) {
    if (entry.seq <= ending.seq) continue;
    const request = requestOf(entry);
    if (!request || isGoodbye(request.reason)) continue;
    found.push(violation('asked-after-ending', entry, `a reply that is not the goodbye (${request.reason ?? 'unspecified'}) was asked for after the call had begun ending`, [ending, entry]));
  }
  return found;
};

/**
 * The caller is told goodbye once.
 *
 * In journal terms: once a goodbye has been said (a response whose reason
 * ends in "goodbye" is done with status `completed`, audio of it was sent,
 * and none of its items was stopped), no audio is sent for a reply that
 * started after it. A goodbye that was stopped (a guardrail) or that failed
 * may be said again; one that was said may not.
 *
 * From 80af51c ("a yes to the read-back ends the call with one goodbye").
 */
export const oneGoodbye: Rule = (entries) => {
  const reading = read(entries);
  const found: Violation[] = [];
  const reported = new Set<string>();
  /** Goodbyes done and completed, in order. */
  const finished: Response[] = [];

  for (const entry of entries) {
    if (isIn(entry, 'model', 'onResponseDone')) {
      const response = reading.responses.get(text(fields(fields(entry.data).response).id) ?? '');
      if (response && response.done === entry && isGoodbye(response.reason) && response.status === 'completed' && !response.dropped) finished.push(response);
      continue;
    }
    const item = mediaItem(reading, entry);
    const response = item?.responseId ? reading.responses.get(item.responseId) : undefined;
    if (!item || !response || reported.has(response.id)) continue;
    const said = finished.find((goodbye) => {
      if (goodbye === response || response.started.seq < goodbye.started.seq) return false;
      const own = [...reading.items.values()].filter((candidate) => candidate.responseId === goodbye.id);
      const heard = own.some((candidate) => candidate.firstMedia !== null && candidate.firstMedia.seq < entry.seq);
      return heard && own.every((candidate) => !candidate.truncated || candidate.truncated.seq > entry.seq);
    });
    if (!said) continue;
    reported.add(response.id);
    found.push(
      violation('one-goodbye', entry, `a second reply (${response.reason ?? 'not requested'}) was heard after the goodbye (${said.reason ?? '?'}) had been said`, [
        said.started,
        said.done,
        response.started,
        entry,
      ]),
    );
  }
  return found;
};

/* -------------------------------------------------------------------------- */
/*  5. Transcript in speaking order                                           */
/* -------------------------------------------------------------------------- */

/**
 * The transcript the towing team reads has the lines in the order they were
 * spoken, whichever of them had its words ready first.
 *
 * In journal terms: the lines written to the backend, in the order of their
 * calls (`callSession.applyIntakeOperation` with `op.kind: 'caller_speech'`,
 * and `callSession.appendAiTranscriptLine`), have their places in speaking
 * order rising. A caller line's place is the `model onCallerTurn` its
 * `meta.callerTurn` counts to. A receptionist line's place is the first entry
 * that names its item: the first `model onAudio` or `onSpokenText` for a
 * reply, the first `twilio media` for a recording.
 *
 * The transcript call carries the words and not the item, so a receptionist
 * line is placed by its words: the earliest item not yet written whose final
 * text is the line (less its "[interrupted]", "[stopped]" or "[call ended]").
 * Two items with the same words are taken in order. A reply the gateway
 * dropped as out of date (`cancelResponse { keepQueued: true }`) is never
 * written, and is not a candidate. A line that matches nothing is left out,
 * or reported with `strictTranscript`. An `itemId` in the call's args would
 * make the placing exact.
 */
export const transcriptInSpeakingOrder: Rule = (entries, options = {}) => {
  const reading = read(entries);
  const found: Violation[] = [];

  const turns = entries.filter(turnStarts(entries));
  /** Where each caller item was first named, and what each was transcribed as. */
  const callerNamed = new Map<string, JournalEntry>();
  const transcripts: Array<{ itemId: string; text: string; used: boolean }> = [];
  for (const entry of entries) {
    if (!isIn(entry, 'model', 'onCallerTurn') && !isIn(entry, 'model', 'onCallerTranscript')) continue;
    const data = fields(entry.data);
    const itemId = text(data.itemId);
    if (!itemId) continue;
    if (!callerNamed.has(itemId)) callerNamed.set(itemId, entry);
    const said = text(data.text);
    if (entry.name === 'onCallerTranscript' && said) transcripts.push({ itemId, text: said.trim(), used: false });
  }

  // A reply the gateway dropped as out of date is no line at all: its words are never written. Left among
  // the candidates, a dropped "Alright." took the place of the recorded "Alright." played after it.
  // Nor is one given up once it had finished, with nothing of it sent: there is no response left to cancel, so
  // the journal shows it only as a reply settled `stale` that never reached Twilio (the gateway's `dropWithheld`).
  const settledStale = entries
    .filter((entry) => isOut(entry, 'call', 'callSession.logCallEvent'))
    .map((entry) => fields(fields(entry.data).args))
    .filter((args) => args.type === 'AI_RESPONSE' && fields(args.payload).stopped === 'stale')
    .map((args) => text(fields(args.payload).text)?.trim());
  const neverSent = (item: Item): boolean => {
    if (item.kind !== 'reply' || item.firstMedia) return false;
    const index = settledStale.indexOf(item.texts.at(-1)?.text.trim());
    if (index < 0) return false;
    settledStale.splice(index, 1);
    return true;
  };
  const spoken = [...reading.items.values()]
    .filter((item) => !(item.responseId && reading.responses.get(item.responseId)?.dropped))
    .sort((a, b) => a.named.seq - b.named.seq)
    .filter((item) => !neverSent(item));
  const written = new Set<string>();
  /** A reply's words when its line was settled: the last before it was stopped, the call was torn down, or the line was written. */
  const finalText = (item: Item, before: number): string | undefined => {
    if (item.kind !== 'reply') return item.clipText?.trim();
    const cut = Math.min(before, item.truncated?.seq ?? Infinity, reading.teardown?.seq ?? Infinity);
    return item.texts.filter((said) => said.seq < cut).at(-1)?.text.trim();
  };
  const isLineOf = (line: string, full: string | undefined) => Boolean(full) && (line === full || STOP_MARKS.some((mark) => line === `${full} [${mark}]`));

  let latest: { place: JournalEntry; line: JournalEntry } | null = null;
  for (const entry of entries) {
    let place: JournalEntry | undefined;
    let who = '';
    if (isOut(entry, 'call', 'callSession.applyIntakeOperation')) {
      const args = fields(fields(entry.data).args);
      const op = fields(args.op);
      if (op.kind !== 'caller_speech') continue;
      who = 'caller';
      const turn = number(fields(args.meta).callerTurn);
      if (turn !== undefined) {
        const ended = turns[turn - 1];
        const named = ended ? callerNamed.get(text(fields(ended.data).itemId) ?? '') : undefined;
        place = named ?? ended;
      } else {
        // Transcribed and written before its turn was counted: placed by its words.
        const line = text(op.text)?.trim();
        const match = transcripts.find((candidate) => !candidate.used && candidate.text === line);
        if (match) {
          match.used = true;
          place = callerNamed.get(match.itemId);
        }
      }
    } else if (isOut(entry, 'call', 'callSession.appendAiTranscriptLine')) {
      who = 'receptionist';
      const line = text(fields(fields(entry.data).args).text)?.trim();
      if (!line) continue;
      const item = spoken.find((candidate) => !written.has(candidate.id) && candidate.named.seq < entry.seq && isLineOf(line, finalText(candidate, entry.seq)));
      if (item) {
        written.add(item.id);
        place = item.named;
      } else if (options.strictTranscript) {
        found.push(violation('transcript-order', entry, `a receptionist line in the transcript matches nothing the journal shows was said: "${line}"`, [entry]));
      }
    } else continue;

    if (!place) continue;
    if (latest && place.seq < latest.place.seq) {
      found.push(
        violation('transcript-order', entry, `the transcript is out of speaking order: a ${who} line spoken earlier was written after one spoken later`, [
          place,
          latest.place,
          latest.line,
          entry,
        ]),
      );
      continue;
    }
    latest = { place, line: entry };
  }
  return found;
};

/* -------------------------------------------------------------------------- */
/*  6. A superseded reply is never heard                                      */
/* -------------------------------------------------------------------------- */

/**
 * A reply made for a state of the call that has since changed does not reach
 * the caller: they hear the reply that replaced it, not both and not the old
 * one.
 *
 * In journal terms:
 *  (a) `model cancelResponse { keepQueued: true }` is the gateway dropping
 *      the response under way (the latest `onResponseStarted` not yet done)
 *      as out of date. After it, no `twilio media` is sent for an item of
 *      that response. An item belongs to the response under way when it was
 *      first named, as the gateway has it.
 *  (b) A reply asked for with the caller's words (`requestResponse` with
 *      reason `caller-words`) replaces every reply asked for before it. A
 *      response that starts after that request with a lower number (`tag`)
 *      has no audio sent at all, whether or not the gateway dropped it. This
 *      is the half that catches the drop being missing.
 *
 * From 80af51c (a reply asked for under the old plan went ahead after the
 * backend took the caller's yes) and the caller-words path built on it.
 *
 * Not decidable from the journal as it is:
 *  - A reply overtaken because the backend took a yes (`judged-yes`): the
 *    number below which replies are dropped is raised with no entry of its
 *    own, and the request that follows does not always replace what is
 *    pending. A trail event when it is raised (the number, and why) is needed.
 *  - Audio of a dropped response that arrives once the next response has
 *    started is attributed to that next response, by the gateway and so
 *    here. `onAudio` and `onSpokenText` would need the `responseId`.
 */
export const supersededNeverHeard: Rule = (entries) => {
  const reading = read(entries);
  const found: Violation[] = [];
  const reported = new Set<string>();

  /** The caller-words requests so far, by number. */
  const replacing: Array<{ entry: JournalEntry; number: number }> = [];
  /** Responses that started behind a request that replaced theirs. */
  const overtaken = new Map<string, JournalEntry>();

  for (const entry of entries) {
    if (isOut(entry, 'model', 'requestResponse')) {
      const request = requestOf(entry);
      const tag = Number(request?.tag);
      if (request?.reason === 'caller-words' && Number.isFinite(tag)) replacing.push({ entry, number: tag });
      continue;
    }
    if (isIn(entry, 'model', 'onResponseStarted')) {
      const data = fields(entry.data);
      const id = text(data.responseId);
      const tag = text(data.tag) === undefined ? NaN : Number(data.tag);
      const by = replacing.find((request) => tag < request.number);
      if (id && by && reading.responses.get(id)?.started === entry) overtaken.set(id, by.entry);
      continue;
    }
    const item = mediaItem(reading, entry);
    const response = item?.responseId ? reading.responses.get(item.responseId) : undefined;
    if (!item || !response || reported.has(item.id)) continue;

    if (response.dropped && entry.seq > response.dropped.seq) {
      reported.add(item.id);
      found.push(
        violation('superseded-heard', entry, `audio of a reply the gateway had dropped as out of date (${response.reason ?? 'not requested'}) was sent to the caller`, [
          response.started,
          response.dropped,
          entry,
        ]),
      );
      continue;
    }
    const by = overtaken.get(response.id);
    if (by) {
      reported.add(item.id);
      found.push(
        violation(
          'superseded-heard',
          entry,
          `a reply (${response.reason ?? 'not requested'}, number ${response.tag ?? '?'}) was heard although one asked for with the caller's words had replaced it before it started`,
          [by, response.started, entry],
        ),
      );
    }
  }
  return found;
};

/* -------------------------------------------------------------------------- */
/*  7. Nothing after teardown                                                 */
/* -------------------------------------------------------------------------- */

/**
 * When the call is over, it is over: nothing of it runs on, and nothing more
 * is said into a line or a model session that has gone.
 *
 * Teardown is the first of `twilio stop` or `twilio close` coming in, or
 * `model close` going out. In journal terms, after it:
 *  - no `timer` input: every timer was cleared, and none was armed since;
 *  - no `twilio media`, `mark` or `clear` output;
 *  - no `model` output but the `close` itself.
 * What is still written to the backend is allowed: the transcript, the
 * trail and the record of how the call ended are finished after the line
 * has gone. So are inputs that were already on their way.
 */
export const nothingAfterTeardown: Rule = (entries) => {
  const teardown = read(entries).teardown;
  if (!teardown) return [];
  const found: Violation[] = [];
  const reported = new Set<string>();
  const once = (key: string, entry: JournalEntry, message: string) => {
    if (reported.has(key)) return;
    reported.add(key);
    found.push(violation('after-teardown', entry, message, [teardown, entry]));
  };

  for (const entry of entries) {
    if (entry.seq <= teardown.seq) continue;
    if (isIn(entry, 'timer')) once(`timer:${entry.name}`, entry, `the ${entry.name} timer fired after the call was torn down`);
    else if (isOut(entry, 'twilio') && entry.name !== 'close') once(`twilio:${entry.name}`, entry, `a ${entry.name} was sent to Twilio after the call was torn down`);
    else if (isOut(entry, 'model') && entry.name !== 'close') once(`model:${entry.name}`, entry, `${entry.name} was asked of the model after the call was torn down`);
  }
  return found;
};

/* -------------------------------------------------------------------------- */
/*  8. Every collaborator call gets a result                                  */
/* -------------------------------------------------------------------------- */

/**
 * Every question the gateway puts to the rest of the system is answered,
 * once: a call that never comes back holds up every backend write queued
 * behind it, and the call's record stops there.
 *
 * In journal terms: each `call` output has exactly one `result` input whose
 * `of` is its `seq`, after it, under the same name; and no `result` answers
 * anything else. A call still open at the end of the journal is reported
 * unless `complete` is false.
 */
export const everyCallAnswered: Rule = (entries, options = {}) => {
  const found: Violation[] = [];
  const calls = new Map<number, { entry: JournalEntry; results: number }>();

  for (const entry of entries) {
    if (entry.dir === 'out' && entry.source === 'call') {
      calls.set(entry.seq, { entry, results: 0 });
      continue;
    }
    if (!isIn(entry, 'result')) continue;
    const of = number(fields(entry.data).of);
    const call = of === undefined ? undefined : calls.get(of);
    if (!call) {
      found.push(violation('call-result', entry, `a result of ${entry.name} answers no call made before it (of: ${String(fields(entry.data).of)})`, [entry]));
    } else if (call.entry.name !== entry.name) {
      found.push(violation('call-result', entry, `a result named ${entry.name} answers a call to ${call.entry.name}`, [call.entry, entry]));
    } else {
      call.results += 1;
      if (call.results === 2) found.push(violation('call-result', entry, `${entry.name} was answered twice`, [call.entry, entry]));
    }
  }
  if (options.complete !== false) {
    for (const call of calls.values()) {
      if (call.results === 0) found.push(violation('call-result', call.entry, `${call.entry.name} was never answered`, [call.entry]));
    }
  }
  return found;
};

/* -------------------------------------------------------------------------- */
/*  9. Marks                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * What the gateway believes the caller has heard rests on Twilio's marks, so
 * the marks must be what was sent: a mark from nowhere, or one counted
 * twice, is audio "heard" that was not.
 *
 * In journal terms: every `twilio mark` input names a mark sent earlier
 * (`twilio mark` output), no name is echoed twice, and no name is sent
 * twice. A mark echoed after a `clear` for audio the clear discarded is
 * legal: Twilio does that. One never echoed is legal too.
 */
export const marksEchoedOnce: Rule = (entries) => {
  const found: Violation[] = [];
  const sent = new Map<string, JournalEntry>();
  const echoed = new Map<string, JournalEntry>();

  for (const entry of entries) {
    if (isOut(entry, 'twilio', 'mark')) {
      const name = text(fields(entry.data).name) ?? '';
      const before = sent.get(name);
      if (before) found.push(violation('marks', entry, `the mark ${name} was sent twice`, [before, entry]));
      else sent.set(name, entry);
    } else if (isIn(entry, 'twilio', 'mark')) {
      const name = text(fields(entry.data).name);
      if (!name || !sent.has(name)) {
        found.push(violation('marks', entry, `Twilio echoed a mark that was never sent (${name ?? 'no name'})`, [entry]));
        continue;
      }
      const before = echoed.get(name);
      if (before) found.push(violation('marks', entry, `Twilio echoed the mark ${name} twice`, [sent.get(name), before, entry]));
      else echoed.set(name, entry);
    }
  }
  return found;
};

/* -------------------------------------------------------------------------- */
/*  10. Nothing said twice                                                    */
/* -------------------------------------------------------------------------- */

/**
 * A reply that paused for the caller carries on where they stopped hearing
 * it. It does not start its sentence again, and it never says more than the
 * model produced. Callers hear the first as "it repeats itself".
 *
 * In journal terms, for each item at every `twilio media`: what Twilio's
 * marks had reported played of it by the latest `clear`, added to what has
 * been sent of it since, is no more than the item holds. A reply holds the
 * sum of its `model onAudio` bytes so far; a recording holds its clip
 * (`fillers.next` or `greetings.get` gave its length, or else what was sent
 * of it before the first `clear`). A mark stands at the point of its item
 * reached when it was sent; marks sent before a `clear` and echoed after it
 * report nothing played.
 *
 * From the hold itself (002ac8e and after): the pause exists so that a word
 * or two from the caller does not make the receptionist repeat itself.
 */
export const nothingSaidTwice: Rule = (entries) => {
  const reading = read(entries);
  const found: Violation[] = [];
  interface Ledger {
    holds: number;
    /** Reported played by the latest clear. */
    base: number;
    /** Reported played since: becomes the base at the next clear. */
    heard: number;
    sentSince: number;
    /** A recording whose length the journal does not give: it is what is sent before the first clear. */
    measuring: boolean;
    reported: boolean;
  }
  const ledgers = new Map<string, Ledger>();
  const ledger = (item: Item): Ledger => {
    let own = ledgers.get(item.id);
    if (!own) {
      const recording = item.kind !== 'reply';
      own = { holds: recording ? (item.clipBytes ?? 0) : 0, base: 0, heard: 0, sentSince: 0, measuring: recording && item.clipBytes === undefined, reported: false };
      ledgers.set(item.id, own);
    }
    return own;
  };
  /** Marks sent since the latest clear: the item and the point in it each stands at. */
  let live = new Map<string, { item: string; point: number }>();
  let lastItem: Item | null = null;

  for (const entry of entries) {
    if (isIn(entry, 'model', 'onAudio')) {
      const item = reading.items.get(text(fields(entry.data).itemId) ?? '');
      if (item?.kind === 'reply') ledger(item).holds += bytesOf(entry);
    } else if (isOut(entry, 'twilio', 'clear')) {
      for (const own of ledgers.values()) {
        own.base = own.heard;
        own.sentSince = 0;
        own.measuring = false;
      }
      live = new Map();
    } else if (isOut(entry, 'twilio', 'mark')) {
      const name = text(fields(entry.data).name);
      if (name && lastItem) {
        const own = ledger(lastItem);
        live.set(name, { item: lastItem.id, point: own.base + own.sentSince });
      }
    } else if (isIn(entry, 'twilio', 'mark')) {
      const name = text(fields(entry.data).name);
      const mark = name ? live.get(name) : undefined;
      const own = mark ? ledgers.get(mark.item) : undefined;
      if (name && mark && own) {
        own.heard = Math.max(own.heard, mark.point);
        live.delete(name);
      }
    } else {
      const item = mediaItem(reading, entry);
      if (!item) continue;
      lastItem = item;
      const own = ledger(item);
      own.sentSince += bytesOf(entry);
      if (own.measuring) own.holds += bytesOf(entry);
      if (own.base + own.sentSince > own.holds && !own.reported) {
        own.reported = true;
        const said = own.base > 0 ? `${Math.round(own.base / BYTES_PER_MS)} ms of it had been heard, and ` : '';
        found.push(
          violation(
            'said-twice',
            entry,
            `${called(item)} holds ${Math.round(own.holds / BYTES_PER_MS)} ms of audio; ${said}${Math.round(own.sentSince / BYTES_PER_MS)} ms has been sent since the line was last cleared: part of it is being said again, or was never produced`,
            [item.firstMedia, entry],
          ),
        );
      }
    }
  }
  return found;
};

/* -------------------------------------------------------------------------- */
/*  11. A filler is not played just ahead of the reply                        */
/* -------------------------------------------------------------------------- */

/**
 * A filler covers a wait; it must not make one. Played just as the reply is
 * about to start, the clip goes first and the reply waits behind it: about
 * 0.6 s added to the turn it was meant to shorten.
 *
 * In journal terms: a filler played by the `filler` timer (the input before
 * its first frame, leaving out the result of `fillers.next`, is `timer
 * filler`) comes at least `fillerAfterRequestMs` after every reply asked for
 * since the caller's turn ended (`requestResponse`, or `submitToolResults`
 * with a request) that is not yet done. A filler for a stalled reply (the
 * `stall` timer) and the recorded ack for a silent save are meant to come
 * when they do, and are left alone.
 *
 * From 17e6944: on a live run a filler played on 16 of 19 turns, each just
 * ahead of the reply.
 */
export const fillerNotAheadOfReply: Rule = (entries, options = {}) => {
  const least = options.fillerAfterRequestMs ?? DEFAULT_FILLER_AFTER_REQUEST_MS;
  const reading = read(entries);
  const found: Violation[] = [];
  /** Replies asked for and not done, by number; `responses` says which number each response answers. */
  let asked = new Map<string, JournalEntry>();
  const answering = new Map<string, string>();
  /** The latest input, leaving out the filler bank's answer: what the gateway is acting on. */
  let cause: JournalEntry | null = null;
  const isTurn = turnStarts(entries);

  for (const entry of entries) {
    // Our own commit begins the turn where the gateway ends turns itself.
    if (entry.dir === 'out' && isTurn(entry)) {
      asked = new Map();
      continue;
    }
    if (entry.dir === 'in') {
      if (!isIn(entry, 'result', 'fillers.next')) cause = entry;
      const data = fields(entry.data);
      if (isTurn(entry)) asked = new Map();
      else if (isIn(entry, 'model', 'onResponseStarted')) {
        const id = text(data.responseId);
        const tag = text(data.tag);
        if (id && tag) answering.set(id, tag);
      } else if (isIn(entry, 'model', 'onResponseDone')) {
        const tag = answering.get(text(fields(data.response).id) ?? '');
        if (tag) asked.delete(tag);
      }
      continue;
    }
    const request = requestOf(entry);
    if (request) {
      asked.set(request.tag ?? `untagged-${entry.seq}`, entry);
      continue;
    }
    // Stopping the reply under way also drops the one asked for behind it.
    if (isOut(entry, 'model', 'cancelResponse') && fields(entry.data).keepQueued !== true) {
      asked = new Map();
      continue;
    }
    const item = mediaItem(reading, entry);
    if (!item || item.kind !== 'filler' || item.firstMedia !== entry) continue;
    if (!cause || !isIn(cause, 'timer', 'filler')) continue;
    const recent = [...asked.values()].filter((request) => entry.t - request.t < least).at(-1);
    if (recent) {
      found.push(
        violation('filler-ahead-of-reply', entry, `${called(item)} was played ${entry.t - recent.t} ms after a reply was asked for: the reply now waits behind it (it is given ${least} ms to start)`, [
          recent,
          cause,
          entry,
        ]),
      );
    }
  }
  return found;
};

/* -------------------------------------------------------------------------- */
/*  12. The line closes after the goodbye                                     */
/* -------------------------------------------------------------------------- */

/**
 * After the goodbye the caller is let go: the line is not held open in
 * silence.
 *
 * In journal terms, once ending has begun:
 *  (a) the line is closed (`twilio close` going out, or teardown) within
 *      `goodbyeLimitMs` of it, whatever happens: the gateway's backstop;
 *  (b) once a goodbye has been heard in full (its response is done with
 *      status `completed`, audio of it was sent, the line was not cleared
 *      since, and the last mark sent for it has been echoed), the line is
 *      closed within `hangUpWithinMs`. Not when the model hears the caller
 *      speak after ending began: what a caller who talks over the goodbye is
 *      owed is not this rule's to say.
 * A journal that stops before a bound has passed decides nothing.
 *
 * From 5f0bdb0: a reply owed and never asked for held the line open after
 * the goodbye until the 20 s backstop.
 */
export const lineClosesAfterGoodbye: Rule = (entries, options = {}) => {
  const reading = read(entries);
  const ending = reading.ending;
  const last = entries.at(-1);
  if (!ending || !last) return [];
  const limit = options.goodbyeLimitMs ?? DEFAULT_GOODBYE_LIMIT_MS;
  const within = options.hangUpWithinMs ?? DEFAULT_HANG_UP_WITHIN_MS;
  const found: Violation[] = [];

  const closed = entries.find((entry) => entry.seq > ending.seq && (isOut(entry, 'twilio', 'close') || entry === reading.teardown)) ?? null;
  const closedAt = closed?.t ?? Infinity;

  if (closedAt > ending.t + limit && last.t > ending.t + limit) {
    const at = closed ?? entries.find((entry) => entry.t > ending.t + limit) ?? last;
    found.push(violation('line-left-open', at, `the line was still open ${limit} ms after the call began ending`, [ending, at]));
  }

  // The caller spoke after ending began, or was speaking when it did.
  let speaking = false;
  let spoke = false;
  for (const entry of entries) {
    if (speechStarted(entry)) {
      speaking = true;
      if (entry.seq > ending.seq) spoke = true;
    } else if (speechStopped(entry)) speaking = false;
    if (entry === ending && speaking) spoke = true;
  }
  if (spoke) return found;

  for (const response of reading.responses.values()) {
    if (!isGoodbye(response.reason) || response.started.seq < ending.seq || !response.done || response.status !== 'completed' || response.dropped) continue;
    const own = new Set([...reading.items.values()].filter((item) => item.responseId === response.id).map((item) => item.id));
    const media = entries.filter((entry) => isOut(entry, 'twilio', 'media') && own.has(text(fields(entry.data).item) ?? ''));
    const first = media[0];
    if (!first) continue;
    // Cleared while it played: stopped or paused, and not this rule's case.
    if (entries.some((entry) => entry.seq > first.seq && isOut(entry, 'twilio', 'clear'))) continue;
    const lastMark = [...reading.marks.values()].filter((mark) => mark.item !== null && own.has(mark.item)).at(-1);
    const name = lastMark ? text(fields(lastMark.entry.data).name) : undefined;
    const echo = name ? entries.find((entry) => entry.seq > lastMark!.entry.seq && isIn(entry, 'twilio', 'mark') && fields(entry.data).name === name) : undefined;
    if (!echo) continue;
    const heard = echo.seq > response.done.seq ? echo : response.done;
    if (closedAt > heard.t + within && last.t > heard.t + within) {
      const at = closed ?? entries.find((entry) => entry.t > heard.t + within) ?? last;
      found.push(
        violation('line-left-open', at, `the goodbye had played in full and the line was still open ${within} ms later`, [ending, response.started, response.done, echo, at]),
      );
    }
    break;
  }
  return found;
};

/* -------------------------------------------------------------------------- */
/*  13. Every caller line is accounted for                                    */
/* -------------------------------------------------------------------------- */

/**
 * Whatever the caller said on a turn is in the transcript, once, or the
 * trail says why it is not. A line that vanishes is a detail the towing team
 * never sees, and nobody can tell it was ever said.
 *
 * In journal terms, on a whole journal of a call that was torn down and whose
 * ending was recorded (`callSession.handleEvent` was called): for the nth
 * `model onCallerTurn` before teardown there is one `caller_speech` operation
 * with `meta.callerTurn: n`, or a TRANSCRIPT_DROPPED event for the caller
 * with `turn: n`; and never two operations for one turn. A journal in which
 * a caller line was written without its turn (transcribed before the turn
 * was counted) is left alone: its lines cannot be told apart by number.
 *
 * From 417aee2: callers had said things the transcript never had, with no
 * record of why.
 */
export const callerLinesAccountedFor: Rule = (entries, options = {}) => {
  const reading = read(entries);
  const teardown = reading.teardown;
  if (!teardown || options.complete === false) return [];
  if (!entries.some((entry) => isOut(entry, 'call', 'callSession.handleEvent'))) return [];
  const found: Violation[] = [];

  const lines = new Map<number, JournalEntry[]>();
  for (const entry of entries) {
    if (!isOut(entry, 'call', 'callSession.applyIntakeOperation')) continue;
    const args = fields(fields(entry.data).args);
    if (fields(args.op).kind !== 'caller_speech') continue;
    const turn = number(fields(args.meta).callerTurn);
    if (turn === undefined) return [];
    lines.set(turn, [...(lines.get(turn) ?? []), entry]);
  }
  const dropped = new Map<number, JournalEntry>();
  for (const event of reading.trail) {
    const turn = number(event.payload.turn);
    if (event.type === 'TRANSCRIPT_DROPPED' && event.payload.speaker === 'customer' && turn !== undefined) dropped.set(turn, event.entry);
  }

  let turn = 0;
  const isTurn = turnStarts(entries);
  for (const entry of entries) {
    if (!isTurn(entry)) continue;
    turn += 1;
    if (entry.seq > teardown.seq) break;
    const written = lines.get(turn) ?? [];
    if (written.length > 1) {
      found.push(violation('caller-line-lost', written[1]!, `the caller's line on turn ${turn} was written to the transcript twice`, [entry, ...written]));
    } else if (written.length === 0 && !dropped.has(turn)) {
      found.push(violation('caller-line-lost', entry, `the caller's line on turn ${turn} is not in the transcript, and the trail does not say why`, [entry]));
    }
  }
  return found;
};

/* -------------------------------------------------------------------------- */
/*  14. Nothing starts on top of the caller                                   */
/* -------------------------------------------------------------------------- */

/**
 * The receptionist does not start to speak while the caller is talking.
 *
 * A reply that is playing when the caller speaks up is the hold's business:
 * it plays through a short sound and is paused for a longer one. This rule is
 * for what begins after they have begun: a reply, or a filler, whose first
 * audio is sent while the caller is mid-sentence, and which then goes on
 * playing over them.
 *
 * In journal terms: an item's first `twilio media` is sent while the model
 * hears the caller speaking (after `onSpeechStarted`, before
 * `onSpeechStopped`), and after it the caller makes at least `overCallerMs`
 * of sound (caller frames, `twilio media` in, at `voicedRms` or louder)
 * before the line is cleared (`twilio clear`), the speech ends or the call is
 * torn down. A reply that starts on the caller's last word is not caught:
 * the model reports the end of speech some 500 ms after their last sound, and
 * only sound counts. Nor is one that starts and is paused at once.
 */
export const nothingStartsOverTheCaller: Rule = (entries, options = {}) => {
  const least = options.overCallerMs ?? DEFAULT_OVER_CALLER_MS;
  const voiced = options.voicedRms ?? DEFAULT_VOICED_RMS;
  const reading = read(entries);
  const found: Violation[] = [];
  let speaking: JournalEntry | null = null;
  /** Items that began while the caller was speaking and have not been cleared: the sound the caller has made over each since. */
  let begun: Array<{ item: Item; media: JournalEntry; started: JournalEntry; overMs: number; reported: boolean }> = [];

  for (const entry of entries) {
    if (reading.teardown && entry.seq >= reading.teardown.seq) break;
    if (speechStarted(entry)) speaking = entry;
    else if (speechStopped(entry)) {
      speaking = null;
      begun = [];
    } else if (isOut(entry, 'twilio', 'clear')) begun = [];
    else if (isIn(entry, 'twilio', 'media')) {
      const data = fields(entry.data);
      if ((number(data.rms) ?? 0) < voiced) continue;
      for (const over of begun) {
        over.overMs += (number(data.bytes) ?? 0) / BYTES_PER_MS;
        if (over.overMs < least || over.reported) continue;
        over.reported = true;
        found.push(
          violation('starts-over-caller', entry, `${called(over.item)} began while the caller was speaking, and played over ${Math.round(over.overMs)} ms of their speech without being paused`, [
            over.started,
            over.media,
            entry,
          ]),
        );
      }
    } else if (speaking) {
      const item = mediaItem(reading, entry);
      if (item && item.firstMedia === entry) begun.push({ item, media: entry, started: speaking, overMs: 0, reported: false });
    }
  }
  return found;
};

/* -------------------------------------------------------------------------- */
/*  15. Heard to the end means played to the end                              */
/* -------------------------------------------------------------------------- */

/**
 * What the trail records as heard in full was played in full. The record is
 * what a stopped question's ask is taken back on, what the model is told it
 * said, and what the eval scores: a line cut short and recorded as heard is
 * wrong in all three.
 *
 * Twilio plays what it is sent in order and at the speed of speech, and a
 * `clear` drops whatever it has not played yet. So the journal says how much
 * of each item was played without leaning on the marks, which are what the
 * gateway's own count rests on and what this rule checks it against: audio
 * sent at one moment starts when everything sent before it has played, lasts
 * its length, and is played only as far as the next `clear` lets it.
 *
 * In journal terms, on a whole journal: for each AI_RESPONSE in the trail
 * with no `stopped`, the audio of that item played by then, worked out so,
 * is all the item holds, to within `HEARD_SLACK_MS`. An item holds what the
 * model produced for it (`model onAudio`), or the length of its recording.
 * A reply carried on after a pause is sent some of its audio twice, which
 * only adds to what was played.
 *
 * The trail does not name the item a line belongs to. A filler is the nth
 * filler played; a reply is placed by its words, as in `transcript-order`,
 * among the items that had audio sent. An `itemId` in AI_RESPONSE would make
 * the placing exact.
 */
export const heardInFullWasPlayed: Rule = (entries, options = {}) => {
  if (options.complete === false) return [];
  const reading = read(entries);
  const found: Violation[] = [];

  /** What each item holds, and what of it has been played, in bytes. */
  const holds = new Map<string, number>();
  const played = new Map<string, number>();
  /** The `clear` that dropped audio of an item before it had played. */
  const cut = new Map<string, JournalEntry>();
  /** Audio sent since the latest `clear`, each piece with when Twilio plays it. */
  let queue: Array<{ item: string; start: number; end: number; bytes: number }> = [];
  let queueEnd = 0;
  /** Counts what the queue has played by `now`, and takes those pieces out of it; `dropRest` for a `clear`. */
  const settle = (now: number, dropRest: JournalEntry | null): void => {
    const left: typeof queue = [];
    for (const piece of queue) {
      const share = piece.end <= now ? 1 : piece.start >= now ? 0 : (now - piece.start) / (piece.end - piece.start);
      if (share >= 1 || dropRest) played.set(piece.item, (played.get(piece.item) ?? 0) + piece.bytes * share);
      else left.push(piece);
      if (share < 1 && dropRest) cut.set(piece.item, dropRest);
    }
    queue = dropRest ? [] : left;
    if (dropRest) queueEnd = now;
  };

  const lines = new Map(reading.trail.filter((event) => event.type === 'AI_RESPONSE').map((event) => [event.entry.seq, event]));
  const spoken = [...reading.items.values()].filter((item) => item.kind === 'reply').sort((a, b) => a.named.seq - b.named.seq);
  const placed = new Set<string>();
  let fillers = 0;
  const wordsOf = (item: Item, before: number): string | undefined => {
    const stop = Math.min(before, item.truncated?.seq ?? Infinity, reading.teardown?.seq ?? Infinity);
    return item.texts.filter((said) => said.seq < stop).at(-1)?.text.trim();
  };

  for (const entry of entries) {
    if (isIn(entry, 'model', 'onAudio')) {
      const item = reading.items.get(text(fields(entry.data).itemId) ?? '');
      if (item?.kind === 'reply') holds.set(item.id, (holds.get(item.id) ?? 0) + bytesOf(entry));
    } else if (isOut(entry, 'twilio', 'clear')) {
      settle(entry.t, entry);
    } else if (isOut(entry, 'twilio', 'media')) {
      const item = mediaItem(reading, entry);
      if (!item) continue;
      // A recording holds its clip; one whose length the journal does not give is not judged.
      if (item.kind !== 'reply' && item.clipBytes !== undefined) holds.set(item.id, item.clipBytes);
      const start = Math.max(queueEnd, entry.t);
      queueEnd = start + bytesOf(entry) / BYTES_PER_MS;
      queue.push({ item: item.id, start, end: queueEnd, bytes: bytesOf(entry) });
    } else {
      const line = lines.get(entry.seq);
      if (!line) continue;
      const whole = !line.payload.stopped;
      let item: Item | undefined;
      if (line.payload.filler === true) item = reading.items.get(`filler-${(fillers += 1)}`);
      else if (line.payload.greeting === true && reading.items.get('greeting')?.kind === 'greeting') item = reading.items.get('greeting');
      else {
        const said = text(line.payload.text);
        // A line heard in full had audio sent; one never played has its words and nothing else.
        item = spoken.find((candidate) => !placed.has(candidate.id) && candidate.named.seq < entry.seq && wordsOf(candidate, entry.seq) === said && (!whole || candidate.firstMedia !== null));
      }
      if (!item) continue;
      placed.add(item.id);
      const held = holds.get(item.id) ?? 0;
      if (!whole || held === 0) continue;
      settle(entry.t, null);
      const heard = played.get(item.id) ?? 0;
      if (heard >= held - HEARD_SLACK_MS * BYTES_PER_MS) continue;
      const dropped = cut.get(item.id);
      found.push(
        violation(
          'heard-in-full',
          entry,
          `${called(item)} is recorded as heard to the end, but ${Math.round(heard / BYTES_PER_MS)} ms of its ${Math.round(held / BYTES_PER_MS)} ms had played${dropped ? ' when the line was cleared' : ''}`,
          [item.firstMedia, dropped, entry],
        ),
      );
    }
  }
  return found;
};

/* -------------------------------------------------------------------------- */
/*  16. A quiet line is not left alone                                        */
/* -------------------------------------------------------------------------- */

/**
 * While the call is up, the gateway does not go quiet for good. With nothing
 * said and nothing asked for, the caller is checked on after 7 s (25 s when
 * they asked for a moment); with a reply owed, a filler covers the wait every
 * 5 s and the call is ended as a failure at 30 s. So something always
 * happens within half a minute, and a line where nothing does has been
 * forgotten: its silence timer was never armed again, or it is waiting for
 * something that will not come.
 *
 * In journal terms: before the line is closed (`twilio close` going out, or
 * teardown), no stretch longer than `silentMs` passes without one of: audio
 * sent to Twilio, a mark that reports audio played, the model hearing the
 * caller start or stop speaking, a caller turn, a reply asked for, started or
 * done. A journal that stops before the bound has passed decides nothing.
 */
export const quietLineNotLeftAlone: Rule = (entries, options = {}) => {
  const bound = options.silentMs ?? DEFAULT_SILENT_MS;
  const reading = read(entries);
  const found: Violation[] = [];
  let since: JournalEntry | null = null;
  let speaking = false;

  for (const entry of entries) {
    if ((reading.teardown && entry.seq >= reading.teardown.seq) || isOut(entry, 'twilio', 'close')) break;
    since ??= entry;
    if (!speaking && entry.t - since.t > bound) {
      found.push(violation('left-in-silence', entry, `nothing was said, heard or asked for on an open line for ${entry.t - since.t} ms (the bound is ${bound} ms)`, [since, entry]));
      break;
    }
    if (speechStarted(entry)) speaking = true;
    else if (speechStopped(entry)) speaking = false;
    const alive =
      isOut(entry, 'twilio', 'media') ||
      reading.played.has(entry.seq) ||
      requestOf(entry) !== null ||
      speechStarted(entry) ||
      speechStopped(entry) ||
      isOut(entry, 'model', 'commit') ||
      (isIn(entry, 'model') && ['onCallerTurn', 'onResponseStarted', 'onResponseDone', 'onAudio'].includes(entry.name));
    if (alive) since = entry;
  }
  return found;
};

/* -------------------------------------------------------------------------- */
/*  17. The tenant's limit is kept                                            */
/* -------------------------------------------------------------------------- */

/**
 * A call that reaches the tenant's maximum length ends there: the goodbye is
 * asked for, and the line is closed once it has played, or 20 s later at the
 * latest (GOODBYE_LIMIT_MS).
 *
 * In journal terms: once `timer limit` has fired, the line is closed (`twilio
 * close` going out, or teardown) within `pastTheLimitMs`. A journal that
 * stops before the bound has passed decides nothing. A call whose tenant sets
 * no limit has no such timer, and nothing to keep.
 */
export const limitIsKept: Rule = (entries, options = {}) => {
  const within = options.pastTheLimitMs ?? DEFAULT_PAST_THE_LIMIT_MS;
  const reading = read(entries);
  const fired = entries.find((entry) => isIn(entry, 'timer', 'limit'));
  const last = entries.at(-1);
  if (!fired || !last) return [];
  const closed = entries.find((entry) => entry.seq > fired.seq && (isOut(entry, 'twilio', 'close') || entry === reading.teardown)) ?? null;
  if ((closed?.t ?? Infinity) <= fired.t + within || last.t <= fired.t + within) return [];
  const at = entries.find((entry) => entry.t > fired.t + within) ?? last;
  return [violation('past-the-limit', at, `the call was still up ${within} ms after it reached the tenant's maximum length`, [fired, at])];
};

/* -------------------------------------------------------------------------- */
/*  All of them                                                               */
/* -------------------------------------------------------------------------- */

/** Every rule, by the name its violations carry. */
export const RULES = {
  'one-voice': oneVoiceAtATime,
  'dead-air': noDeadAir,
  'after-stop': nothingAfterAStop,
  'after-ending': onlyAGoodbyeHeardAfterEnding,
  'asked-after-ending': onlyAGoodbyeAskedAfterEnding,
  'one-goodbye': oneGoodbye,
  'transcript-order': transcriptInSpeakingOrder,
  'superseded-heard': supersededNeverHeard,
  'after-teardown': nothingAfterTeardown,
  'call-result': everyCallAnswered,
  marks: marksEchoedOnce,
  'said-twice': nothingSaidTwice,
  'filler-ahead-of-reply': fillerNotAheadOfReply,
  'line-left-open': lineClosesAfterGoodbye,
  'caller-line-lost': callerLinesAccountedFor,
  'starts-over-caller': nothingStartsOverTheCaller,
  'heard-in-full': heardInFullWasPlayed,
  'left-in-silence': quietLineNotLeftAlone,
  'past-the-limit': limitIsKept,
} as const satisfies Record<string, Rule>;

export type RuleName = keyof typeof RULES;

export const RULE_NAMES = Object.keys(RULES) as RuleName[];

/** Checks a journal against every rule, or those chosen, and returns what was broken, in journal order. */
export function checkInvariants(entries: readonly JournalEntry[], options: InvariantOptions = {}): Violation[] {
  const names = (options.only ?? RULE_NAMES).filter((name) => !options.skip?.includes(name));
  return names.flatMap((name) => RULES[name](entries, options)).sort((a, b) => a.at - b.at);
}

/** One entry as a line: its place, its time from `origin`, and what it holds. */
function describeEntry(entry: JournalEntry, origin: number): string {
  const data = JSON.stringify(entry.data) ?? '';
  const shown = data.length > 160 ? `${data.slice(0, 157)}...` : data;
  return `  #${entry.seq} +${entry.t - origin}ms ${entry.dir === 'in' ? '<-' : '->'} ${entry.source} ${entry.name} ${shown}`;
}

/** A violation for a person: the rule, what happened, and the entries that show it, timed from the first of them. */
export function describeViolation(broken: Violation): string {
  const origin = broken.entries[0]?.t ?? broken.t;
  return [`[${broken.rule}] at #${broken.at}: ${broken.message}`, ...broken.entries.map((entry) => describeEntry(entry, origin))].join('\n');
}
