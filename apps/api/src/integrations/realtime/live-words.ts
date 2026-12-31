/**
 * The caller's words while they are still speaking.
 *
 * The realtime session transcribes a caller's turn only once the turn has
 * ended, and the text lands 400 to 560 ms after that. The first reply to a
 * turn waits for it (AI_REALTIME_WORDS_WAIT_MS), so every reply started
 * about half a second later than it had to. A streaming transcriber fed the
 * same audio has the words as they are said: when the turn ends they are
 * already here, and the reply is asked for at once.
 *
 * These words steer the reply (the note quotes them, and they decide whether
 * the line is a question, a detail or a sound of thinking). The call's
 * transcript and the judge read the realtime session's own transcription,
 * which arrives as before, unless AI_REALTIME_TRANSCRIPT=deepgram: then they
 * read these words too (`heardSince`).
 *
 * Never in the way of a call: if the transcriber cannot be reached or fails
 * mid-call, there are simply no live words, and the reply waits as before.
 */

import { Logger } from '@nestjs/common';

import { AssemblyAiSttProvider } from '../stt/assemblyai.provider';
import { DeepgramSttProvider } from '../stt/deepgram.provider';
import { TinyAsrSttProvider, type TinyAsrOptions } from '../stt/tinyasr.provider';
import type { SttHealth, SttOpened, SttProvider, SttResultMeta, SttSession, SttWord } from '../stt/stt-provider.interface';

/** The transcriber that listens beside the realtime session, when one is set up. */
export const REALTIME_LIVE_WORDS = Symbol('REALTIME_LIVE_WORDS');

export type LiveWordsSetting = 'off' | 'deepgram';

/** Audio kept while the transcriber's connection opens: the last 5 s, in 20 ms frames. Older frames are let go: what is sent is chosen at the opening. */
const EARLY_FRAMES = 250;
/** Caller audio is 8 kHz mu-law: 8 bytes a millisecond. */
const BYTES_PER_MS = 8;
/** New connections tried at once for a transcriber that stalls; after these, one every RETRY_LATER_MS. It is never given up for the call. */
const RECONNECTS_SOON = 2;
/** While a new connection has not caught up, another is tried this long after it: soon for the first two, then every 20 s. */
const RETRY_SOON_MS = 5_000;
const RETRY_LATER_MS = 20_000;
/** A result this close behind the audio sent is on time. */
const ON_TIME_MS = 1_000;
/** The stall rule (AI_REALTIME_ENDPOINT=own): the transcriber more than 3 s behind the audio sent, or more than 2 s of it queued in the socket. */
export const STALL_BEHIND_MS = 3_000;
export const STALL_BACKLOG_BYTES = 16_000;

/** Whether a text carries on from a running text before it: it begins with the same word. A transcriber revises the end of a stretch as it goes, and seldom its first word. */
function carriesOn(before: string, next: string): boolean {
  const first = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}' ]+/gu, ' ').trim().split(/\s+/)[0] ?? '';
  return first(before) !== '' && first(before) === first(next);
}

/** Whether `shorter` is the start of `longer`, case and punctuation aside: a running text of a stretch already settled. */
function sameStart(longer: string, shorter: string): boolean {
  const plain = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const whole = plain(longer);
  const start = plain(shorter);
  return start.length > 0 && (whole === start || whole.startsWith(`${start} `));
}

/** A result's words with a place each, in the call's audio; null when the transcriber gave none, or gave one without a place. */
function placeWords(words: readonly SttWord[] | undefined, origin: number): Placed['words'] {
  if (!words || words.length === 0) return null;
  const placed: NonNullable<Placed['words']> = [];
  for (const word of words) {
    if (typeof word.startMs !== 'number' || typeof word.endMs !== 'number') return null;
    placed.push({ word: word.word, startMs: origin + word.startMs, endMs: origin + word.endMs, ...(typeof word.confidence === 'number' ? { confidence: word.confidence } : {}) });
  }
  return placed;
}

/**
 * The transcriber AI_REALTIME_LIVE_WORDS names, or null for none. Deepgram
 * only: it sends the words of a sentence while the sentence is still being
 * said, which a transcriber that works turn by turn cannot.
 */
export function createLiveWordsProvider(env: {
  setting?: string;
  deepgramApiKey?: string;
  deepgramModel?: string;
  tinyasr?: Partial<TinyAsrOptions>;
  assemblyaiApiKey?: string;
  assemblyaiModel?: string;
}): SttProvider | null {
  // AssemblyAI: it sends a turn's words while the turn is being said, each text in place of the last.
  if (env.setting === 'assemblyai') {
    if (!env.assemblyaiApiKey) {
      new Logger('LiveWords').warn('CASCADE_STT_PROVIDER=assemblyai needs ASSEMBLYAI_API_KEY; replies will wait for the words as before.');
      return null;
    }
    return new AssemblyAiSttProvider({ apiKey: env.assemblyaiApiKey, ...(env.assemblyaiModel ? { model: env.assemblyaiModel } : {}) });
  }
  // TinyASR, on this machine: it too sends a sentence's words while it is being said (its partial events).
  if (env.setting === 'tinyasr') {
    const { binary, model, vad, threads } = env.tinyasr ?? {};
    if (!binary || !model || !vad) {
      new Logger('LiveWords').warn('CASCADE_STT_PROVIDER=tinyasr needs TINYASR_BINARY, TINYASR_MODEL and TINYASR_VAD; replies will wait for the words as before.');
      return null;
    }
    return new TinyAsrSttProvider({ binary, model, vad, ...(threads ? { threads } : {}) });
  }
  if (env.setting !== 'deepgram') return null;
  if (!env.deepgramApiKey) {
    new Logger('LiveWords').warn('AI_REALTIME_LIVE_WORDS=deepgram needs DEEPGRAM_API_KEY; replies will wait for the words as before.');
    return null;
  }
  return new DeepgramSttProvider({ apiKey: env.deepgramApiKey, model: env.deepgramModel });
}

interface Heard {
  text: string;
  at: number;
  /**
   * When the stretch these words are of was first heard of: its first
   * running text, or, with none before it, this. A settled text can arrive
   * long after its stretch was said; where the stretch began is what says
   * whose turn it is.
   */
  firstAt?: number;
  /** A settled text that no running text came before: nothing says when its stretch began. */
  bare?: true;
}

/** What the transcriber has for a turn, going by when its words arrived (`LiveWords.arrived`). */
export interface ArrivedWords {
  /** The words of the stretches first heard of since the turn's speech began, settled and running, in order. */
  text: string;
  /** None of them is a running text. */
  final: boolean;
  /**
   * A stretch first heard of BEFORE the turn's speech began has had words
   * arrive since: the end of the turn before, settled late, or one stretch
   * the turn detector cut in two. Its words cannot be put to either turn by
   * when they arrived, and none of them is in `text`.
   */
  uncertain: boolean;
}

/** How soon after a settled text the same text again, or a shorter running text of it, is the transcriber repeating itself. */
const REPEAT_WITHIN_MS = 1_500;

/**
 * One stretch the transcriber made out on its own, from its first running
 * text to its settled one: Deepgram's segment. Kept for `heardSince`.
 */
interface Segment {
  /** When its first words came. */
  firstAt: number;
  /** Its running texts, oldest first, with when each came. */
  updates: Heard[];
  /** Its settled text, once it has one. */
  settled: Heard | null;
}

/** Segments kept for `heardSince`: far more than one turn holds. */
const SEGMENTS_KEPT = 40;

/**
 * A result the transcriber placed in its audio: the stretch it is about, and
 * its words one by one where it gave them. Positions are in the CALL's
 * audio, in milliseconds from the first frame of the caller's audio the
 * gateway received (`toCall`): never in the transcriber's own count, which
 * starts where its own stream starts.
 */
interface Placed {
  text: string;
  startMs: number;
  endMs: number;
  words: Array<{ word: string; startMs: number; endMs: number; confidence?: number }> | null;
  confidence?: number;
  /** Settled: its text will not change. */
  final: boolean;
  /** When it arrived, by the gateway's clock: kept for the record, and decides nothing here. */
  at: number;
  /** The connection it came from (`reconnect` opens another). */
  generation?: number;
}

/** What the transcriber made of a stretch of the call's audio (`LiveWords.between`). */
export interface PlacedWords {
  /** The words whose place in the audio is inside the stretch asked for, in the order they were said. */
  text: string;
  /** Every one of them is settled. */
  final: boolean;
  /** The least sure the transcriber said it was of any result they are from, 0 to 1, when it said. */
  confidence?: number;
  /**
   * Some result overlaps the stretch and cannot be divided: it lies across
   * the stretch's edge and came with no place for each word. Its words are
   * left out, not guessed at.
   */
  uncertain: boolean;
}

/** How far a word may lie outside a stretch and still be taken as in it: the two services do not cut a sound at the same sample. */
const PLACE_SLACK_MS = 120;
/** How far apart two results may begin, or end, and still be of the same stretch of audio. */
const PLACE_SAME_MS = 50;
/** Results with a place kept: far more than one turn holds. */
const PLACED_KEPT = 80;

/** With no speech heard in the audio kept while a connection opened, this much of its end is sent (`backlogStart`). */
export const BACKLOG_TAIL_MS = 500;
/** With speech heard in it, it is sent from this long before the speech began. */
export const BACKLOG_LEAD_MS = 300;

/**
 * From where in the call's audio the frames kept while the live
 * transcriber's connection opened (`span`) are sent: from 300 ms before the
 * first speech Silero heard in them, or, with none, the last 0.5 s only.
 * `speechEnds`: where each of Silero's windows it heard speech in ends,
 * oldest first; `windowMs`, how long each window is. Never later than the
 * last 0.5 s, nor before the first frame kept.
 */
export function backlogStart(span: { fromMs: number; toMs: number }, speechEnds: readonly number[], windowMs: number): number {
  const tail = Math.max(span.fromMs, span.toMs - BACKLOG_TAIL_MS);
  const first = speechEnds.find((endMs) => endMs > span.fromMs && endMs - windowMs < span.toMs);
  if (first === undefined) return tail;
  return Math.max(span.fromMs, Math.min(tail, first - windowMs - BACKLOG_LEAD_MS));
}

export interface LiveWordsOptions {
  /** The call, for the log. */
  label: string;
  /** New words have come in: a reply held for the caller's words may be able to go. */
  onWords: () => void;
  /**
   * A connection opened in place of a stalled one is sent the caller's last moments again: its words for that audio
   * replace the old connection's, which keeps only what it heard before them. Without this both are kept, and a line
   * said as the connection stalled is read with its start twice (cascade fuzz seeds 534, 901, 997).
   */
  newConnectionWins?: boolean;
}

export class LiveWords {
  private readonly logger = new Logger('LiveWords');
  private session: SttSession | null = null;
  /** The caller's frames kept while the connection opens, with where each begins in the call's audio. */
  private early: Array<{ frame: Buffer; atMs?: number }> = [];
  /** Frames are handed to the transcriber as they come: its connection is open and what was kept for it has been sent. */
  private flowing = false;
  /** The connection's socket has opened (`SttSessionCallbacks.onOpen`), and from where the audio kept is to be sent. */
  private opened: SttOpened | null = null;
  private closed = false;
  private failed = false;
  /** Parts of what was said that will not change, oldest first. */
  private readonly settled: Heard[] = [];
  /** The part being said now, as far as it has been made out. */
  private interim: Heard | null = null;
  /** The transcriber reports each settled part itself; a whole utterance reported on top of them is not counted twice. */
  private inParts = false;
  /** Every segment, newest last, for `heardSince`: `clear` and `words` do not touch them. The last is still open until it settles. */
  private readonly segments: Segment[] = [];

  // Where in the call's audio the transcriber's results lie (`between`).
  /** Results that came with a place in the audio, oldest first; a running text is replaced by the next of its stretch. */
  private readonly placed: Placed[] = [];
  /** Where in the call's audio the transcriber's own count of audio begins; null until it has been sent a frame. */
  private origin: number | null = null;
  /** Audio handed to the transcriber so far, in milliseconds: its own position in its own stream. */
  private sentMs = 0;
  /**
   * A frame was not handed on (the connection took longer to open than the
   * audio kept for it), or a result was placed in audio the transcriber has
   * not been sent: its count and the call's no longer run together, and no
   * result is placed by it from then on.
   */
  private adrift = false;

  /** Which connection is the current one: callbacks of one given up for a new one are not listened to. */
  private generation = 0;
  /** Connections opened again after a stall (`reconnect`). */
  reconnects = 0;
  /**
   * The transcriber has stalled (`stalled()`): its words are not waited for
   * and not taken, as if it were not there, until a result comes on time
   * again from the connection opened in its place.
   */
  private stalledSince: number | null = null;
  /** The furthest into its own audio it has placed a result: how far it has got, in ITS count. */
  private heardMs = 0;

  constructor(
    private readonly provider: SttProvider,
    private readonly options: LiveWordsOptions,
  ) {
    this.connect();
  }

  private connect(): void {
    const generation = this.generation;
    const mine = () => generation === this.generation;
    this.provider
      .open({
        encoding: 'mulaw',
        sampleRate: 8000,
        language: 'en',
        callbacks: {
          onInterimTranscript: (text, meta) => {
            if (!mine()) return;
            // A running text of a stretch already settled: an event out of its order, which changes nothing.
            if (this.place(text, meta, false) === 'stale') return;
            const at = Date.now();
            // The same, for a transcriber that gives no positions: a running text that is the start of what was
            // settled a moment ago, with nothing said since, is that stretch again and not a new one.
            const last = this.lastSettled;
            if (!meta && this.interim === null && last && at - last.at < REPEAT_WITHIN_MS && sameStart(last.text, text)) return;
            const segment = meta ? this.openSegment(at) : this.stretchOf(text, at);
            this.interim = { text, at, firstAt: segment.firstAt };
            segment.updates.push(this.interim);
            this.options.onWords();
          },
          onSettledSegment: (text, meta) => {
            if (!mine()) return;
            this.inParts = true;
            // The same settled text for the same stretch of audio, a second time: it was said once.
            if (this.place(text, meta, true) === 'again') return;
            if (!meta && this.repeated(text)) return;
            this.settle(text, !meta);
          },
          onFinalTranscript: (text, _confidence, meta) => {
            if (!mine() || this.inParts) return;
            if (this.place(text, meta, true) === 'again') return;
            if (!meta && this.repeated(text)) return;
            this.settle(text, !meta);
          },
          onError: (error) => {
            if (mine()) this.fail(error.message);
          },
          onClose: () => {
            if (mine() && !this.closed) this.fail('the connection closed');
          },
          onOpen: (opened) => {
            if (!mine() || this.closed) return;
            this.opened = opened;
            if (this.session) this.flow(opened.keepFromMs);
          },
        },
      })
      .then((session) => {
        if (this.closed || !mine()) {
          session.close();
          return;
        }
        this.session = session;
        // A session that says when its socket opens is sent nothing until then (`onOpen`); another, everything kept, now.
        if (!session.reportsOpen) this.flow(undefined);
        else if (this.opened) this.flow(this.opened.keepFromMs);
      })
      .catch((error: unknown) => {
        if (mine()) this.fail(error instanceof Error ? error.message : String(error));
      });
  }

  /** The caller's turn has ended: the transcriber is asked to settle what it holds now (Deepgram's `Finalize`). */
  finalize(): void {
    if (!this.closed && !this.failed) this.session?.finalize?.();
  }

  /** For the journal, once a second: how the connection is keeping up (`SttHealth`), and whether it is taken to have stalled. */
  health(): SttHealth & { stalled: boolean; reconnects: number } {
    const told = this.session?.health?.();
    return { ...(told ?? { backlogBytes: null, sentMs: this.sentMs, heardMs: null, behindMs: null, ready: false }), stalled: this.stalledSince !== null, reconnects: this.reconnects };
  }

  /**
   * The stall rule: the connection is ready to be judged (open, its start-up
   * queue sent, and once on time since), and the transcriber reported itself
   * more than 3 s behind the audio sent, or more than 2 s of audio is
   * waiting in the socket.
   */
  get stallSeen(): boolean {
    const told = this.session?.health?.();
    if (!told?.ready || this.closed || this.failed) return false;
    return (told.behindMs ?? 0) > STALL_BEHIND_MS || (told.backlogBytes ?? 0) > STALL_BACKLOG_BYTES;
  }

  /** Taken to have stalled, and the connection opened in its place has not caught up: time for another. */
  get retryDue(): boolean {
    if (this.stalledSince === null || this.closed || this.failed) return false;
    return Date.now() - this.lastReconnectAt >= (this.reconnects < RECONNECTS_SOON ? RETRY_SOON_MS : RETRY_LATER_MS);
  }

  /** When a connection was last opened in place of one that stalled. */
  private lastReconnectAt = 0;

  /** How far into the call's audio the results that gave words reach: each is about a stretch, and may end in quiet. Null when none is placed. */
  wordsReach(): number | null {
    return this.positioned && this.placed.length > 0 ? Math.max(...this.placed.map((one) => one.endMs)) : null;
  }

  /** The last result placed in the call's audio: where its words lie. Null when none has a place. */
  latestPlaced(): { fromMs: number; toMs: number; text: string; final: boolean } | null {
    const last = this.placed.reduce<Placed | null>((latest, result) => (latest === null || result.at >= latest.at ? result : latest), null);
    if (!last || !this.positioned) return null;
    return last.words && last.words.length > 0
      ? { fromMs: last.words[0]!.startMs, toMs: last.words.at(-1)!.endMs, text: last.text, final: last.final }
      : { fromMs: last.startMs, toMs: last.endMs, text: last.text, final: last.final };
  }

  /**
   * The transcriber has stalled (AI_REALTIME_ENDPOINT=own: a second of the
   * caller's strong voice and no word). From now its words are not taken
   * for a turn, and replies wait for the session's own transcript, until a
   * result comes on time from a connection opened in its place.
   */
  stalled(): void {
    if (this.stalledSince === null) this.stalledSince = Date.now();
  }

  get isStalled(): boolean {
    return this.stalledSince !== null;
  }

  /**
   * Gives the stalled connection up and opens another, which is sent the
   * caller's last frames first (`recent`, with where each begins in the
   * call's audio): what they said as it stalled is heard again. Its count of
   * audio begins at the first of them. It is never given up for the call:
   * after the first two, the shell tries again every 20 s (`retryDue`).
   */
  reconnect(recent: ReadonlyArray<{ frame: Buffer; atMs: number }>): boolean {
    if (this.closed || this.failed) return false;
    this.reconnects += 1;
    this.lastReconnectAt = Date.now();
    this.generation += 1;
    this.session?.close();
    this.session = null;
    this.origin = null;
    this.sentMs = 0;
    this.heardMs = 0;
    this.adrift = false;
    this.flowing = false;
    this.opened = null;
    this.early = recent.map(({ frame, atMs }) => ({ frame, atMs }));
    this.connect();
    return true;
  }

  /** Its connection has failed or closed by itself, and it was not closed for the call. */
  get down(): boolean {
    return this.failed && !this.closed;
  }

  /**
   * A connection that failed or went down, opened again (`reconnect`), sent
   * `recent` first. Its words are taken again once they come on time. Only
   * the cascade path calls it: it has no other transcriber. The realtime
   * path has the session's own transcript, and never revives one.
   */
  revive(recent: ReadonlyArray<{ frame: Buffer; atMs: number }>): boolean {
    if (this.closed || !this.failed) return false;
    this.failed = false;
    this.stalled();
    return this.reconnect(recent);
  }

  /**
   * Where in the call's audio the frames kept while the connection opens
   * lie, or null when none is kept (or none says where it lies). Read by the
   * gateway at the opening, to choose from where they are sent.
   */
  queuedSpan(): { fromMs: number; toMs: number } | null {
    const placed = this.early.filter((kept) => kept.atMs !== undefined);
    if (this.flowing || placed.length === 0) return null;
    const last = placed.at(-1)!;
    return { fromMs: placed[0]!.atMs!, toMs: last.atMs! + last.frame.length / BYTES_PER_MS };
  }

  /**
   * The connection is open: the frames kept for it are sent, those from
   * `keepFromMs` on (all of them when it is not given), and every frame from
   * here as it comes. Its count of audio begins at the first frame sent.
   * Sent all at once, a backlog of seconds put the transcriber that far
   * behind the call, and it was slow to catch up (2.4 to 3.3 s behind in the
   * first seconds of real calls).
   */
  private flow(keepFromMs: number | undefined): void {
    if (this.flowing || !this.session) return;
    const kept = keepFromMs === undefined ? this.early : this.early.filter((one) => one.atMs === undefined || one.atMs + one.frame.length / BYTES_PER_MS > keepFromMs);
    this.early = [];
    this.flowing = true;
    for (const { frame, atMs } of kept) this.send(frame, atMs);
  }

  /** One frame to the transcriber, counted: where it lies must follow on from the last, or the count is adrift. */
  private send(frame: Buffer, atMs: number | undefined): void {
    if (atMs === undefined) this.adrift = true;
    else if (this.origin === null) this.origin = atMs;
    else if (Math.abs(this.origin + this.sentMs - atMs) > 1) this.adrift = true;
    this.sentMs += frame.length / BYTES_PER_MS;
    this.session?.write(frame);
  }

  /** The latest settled text, and when it came: kept through `clear`, to know a repeat of it by. */
  private lastSettled: Heard | null = null;

  /**
   * A settled text the transcriber sends a second time, where it gives no
   * positions to know that by: the same words as the last settled text,
   * within a moment of it, with no running text in between. Said twice, a
   * line has a running text of its own before it settles again.
   */
  private repeated(text: string): boolean {
    const last = this.lastSettled;
    return last !== null && this.interim === null && last.text === text && Date.now() - last.at < REPEAT_WITHIN_MS;
  }

  /**
   * The stretch a running text is of, for a transcriber that gives no
   * positions: the one still open, when this text carries on from its last;
   * a new one when it does not. Two stretches can be open at once: the
   * settled text of the first can come after the first words of the second
   * (a simulated call: "My car won't start. I", then "need", then "need a
   * tow." settled, then "My car won't start. I" settled). Taken as one
   * stretch, the first turn's line was kept as "need a tow.".
   */
  private stretchOf(text: string, at: number): Segment {
    const last = this.segments.at(-1);
    if (!last || last.settled) return this.openSegment(at);
    const before = last.updates.at(-1)?.text;
    if (before === undefined || carriesOn(before, text)) return last;
    return this.newSegment(at);
  }

  /** The open stretch a settled text is of, newest first, by its running text; a stretch of its own when none is. */
  private stretchSettledBy(text: string, at: number): Segment {
    const open = this.segments.filter((segment) => !segment.settled).slice(-3).reverse();
    const of = open.find((segment) => {
      const before = segment.updates.at(-1)?.text;
      return before !== undefined && carriesOn(before, text);
    });
    if (of) return of;
    // None of the open ones says these words: with one stretch open and no other sign, it is that one, as before.
    if (open.length <= 1) return this.openSegment(at);
    return this.newSegment(at);
  }

  private newSegment(at: number): Segment {
    const segment: Segment = { firstAt: at, updates: [], settled: null };
    this.segments.push(segment);
    if (this.segments.length > SEGMENTS_KEPT) this.segments.shift();
    return segment;
  }

  /** `unplaced`: the transcriber gave no position with it, and the stretch it settles is found by its words. */
  private settle(text: string, unplaced = false): void {
    const at = Date.now();
    const segment = unplaced ? this.stretchSettledBy(text, at) : this.openSegment(at);
    const part: Heard = { text, at, firstAt: segment.firstAt, ...(segment.updates.length === 0 ? { bare: true as const } : {}) };
    this.settled.push(part);
    this.interim = null;
    segment.settled = part;
    this.lastSettled = part;
    this.options.onWords();
  }

  /** The segment being made out now: the last one, unless it has settled, when a new one begins. */
  private openSegment(at: number): Segment {
    const last = this.segments.at(-1);
    if (last && !last.settled) return last;
    const segment: Segment = { firstAt: at, updates: [], settled: null };
    this.segments.push(segment);
    if (this.segments.length > SEGMENTS_KEPT) this.segments.shift();
    return segment;
  }

  private fail(why: string): void {
    if (this.failed || this.closed) return;
    this.failed = true;
    this.early = [];
    this.logger.warn(`Call ${this.options.label}: the live transcriber is not available (${why}); replies wait for the caller's words as before.`);
  }

  /** When the transcriber last sent any words, running or settled; null before it has. */
  get updatedAt(): number | null {
    const last = this.segments.at(-1);
    if (!last) return null;
    return Math.max(last.settled?.at ?? 0, last.updates.at(-1)?.at ?? 0) || null;
  }

  /** The transcriber is connected and hearing the call: what it has not made out was probably not said. */
  get listening(): boolean {
    return this.session !== null && !this.failed && !this.closed && this.stalledSince === null;
  }

  /**
   * One frame of the caller's audio, as Twilio sent it. `atMs`: where it
   * begins in the call's audio, counted by the gateway from the first frame
   * it received. With it, the transcriber's own positions can be turned
   * into the call's (`between`); without it, nothing is placed.
   */
  write(frame: Buffer, atMs?: number): void {
    if (this.closed || this.failed) return;
    if (this.flowing) {
      this.send(frame, atMs);
      return;
    }
    // Kept until the connection opens; the oldest let go past the last 5 s, as the count begins at what is sent.
    this.early.push(atMs === undefined ? { frame } : { frame, atMs });
    if (this.early.length > EARLY_FRAMES) this.early.shift();
  }

  /** Whether the transcriber's results can be placed in the call's audio: it has been sent every frame since its first, and has placed something. */
  get positioned(): boolean {
    return !this.failed && !this.adrift && this.origin !== null && this.placed.length > 0;
  }

  /**
   * Keeps where a result lies in the call's audio, when the transcriber
   * said where. `stale`: a running text of a stretch that is already
   * settled. `again`: a settled text already kept for the same stretch.
   * Otherwise it is kept, or had no place to keep.
   */
  private place(text: string, meta: SttResultMeta | undefined, final: boolean): 'kept' | 'unplaced' | 'stale' | 'again' {
    const startMs = meta?.startMs;
    const endMs = meta?.endMs;
    // The provider did not send on everything it was given: its count is short of the call's by an amount nothing can place.
    if ((meta?.droppedMs ?? 0) > 0) this.adrift = true;
    if (this.origin === null || this.adrift || typeof startMs !== 'number' || typeof endMs !== 'number' || !(endMs >= startMs)) return 'unplaced';
    // Placed in audio it has not been sent: its count is not the one kept here.
    if (endMs > this.sentMs + PLACE_SLACK_MS) {
      this.adrift = true;
      return 'unplaced';
    }
    this.heardMs = Math.max(this.heardMs, endMs);
    // On time again, from a connection opened in place of one that stalled: its words are taken from here.
    if (this.stalledSince !== null && this.reconnects > 0 && this.sentMs - endMs <= ON_TIME_MS) this.stalledSince = null;
    const start = this.origin + startMs;
    const end = this.origin + endMs;
    // The same stretch, give or take what a count of frames is out by.
    const same = (other: Placed) => Math.abs(other.startMs - start) <= PLACE_SAME_MS && Math.abs(other.endMs - end) <= PLACE_SAME_MS;
    const covers = (other: Placed) => other.startMs <= start + PLACE_SAME_MS && other.endMs >= end - PLACE_SAME_MS;
    const overlaps = (other: Placed) => other.startMs < end - PLACE_SAME_MS && other.endMs > start + PLACE_SAME_MS;
    if (final && this.placed.some((other) => other.final && same(other) && other.text === text)) return 'again';
    if (!final && this.placed.some((other) => other.final && covers(other))) return 'stale';
    const words = placeWords(meta?.words, this.origin);
    // A running text is of everything since the last settled one: it gives
    // way to the next running text over any of its audio, and to the settled
    // text of it.
    // First, an older connection's words over this audio give way, keeping what they heard before it.
    if (this.options.newConnectionWins) this.giveWayTo(start, end, words);
    for (let i = this.placed.length - 1; i >= 0; i -= 1) if (!this.placed[i]!.final && overlaps(this.placed[i]!)) this.placed.splice(i, 1);
    this.placed.push({ text, startMs: start, endMs: end, words, ...(typeof meta?.confidence === 'number' ? { confidence: meta.confidence } : {}), final, at: Date.now(), generation: this.generation });
    if (this.placed.length > PLACED_KEPT) this.placed.shift();
    return 'kept';
  }

  /**
   * A result from this connection over audio an older connection had heard (`newConnectionWins`): the older one's
   * words from where this one's begin are dropped, and those before are kept. One with no place for each word is
   * dropped if it lies across this one.
   */
  private giveWayTo(start: number, end: number, words: Placed['words']): void {
    const from = words?.[0]?.startMs ?? start;
    for (let i = this.placed.length - 1; i >= 0; i -= 1) {
      const other = this.placed[i]!;
      if ((other.generation ?? 0) === this.generation || other.endMs <= from + PLACE_SAME_MS || other.startMs >= end) continue;
      const before = other.words?.filter((word) => (word.startMs + word.endMs) / 2 < from) ?? [];
      if (before.length === 0) {
        this.placed.splice(i, 1);
        continue;
      }
      this.placed[i] = { ...other, words: before, text: before.map((word) => word.word).join(' '), endMs: before.at(-1)!.endMs };
    }
  }

  /**
   * What the transcriber made of the call's audio from `fromMs` to `toMs`
   * (positions in the call's audio): the words that were said in that
   * stretch, wherever in time their results arrived. Null when its results
   * cannot be placed (`positioned`): the caller of this then goes by when
   * they arrived, as before there were positions.
   *
   * A turn is a stretch of audio. Words said after it are another turn's,
   * though they may be here already (the caller went on before the gateway
   * was told their turn had ended); words said in it are its own, though
   * they may come late. On a real call (ca8243f5) "Thank you for calling"
   * was quoted as what the caller said on a turn it was not said on: it had
   * arrived during that turn.
   */
  between(fromMs: number, toMs: number): PlacedWords | null {
    if (!this.positioned) return null;
    const from = fromMs - PLACE_SLACK_MS;
    const to = toMs + PLACE_SLACK_MS;
    const parts: Array<{ at: number; text: string }> = [];
    let final = true;
    let confidence: number | undefined;
    let uncertain = false;
    for (const result of [...this.placed].sort((a, b) => a.startMs - b.startMs)) {
      if (result.endMs <= fromMs || result.startMs >= toMs) continue;
      let text: string;
      if (result.words) {
        // Word by word: each word is where it was said. The stretch a result
        // is about takes in the quiet around its words, and so lies across
        // the edge of a turn far more often than its words do.
        const inside = result.words.filter((word) => (word.startMs + word.endMs) / 2 >= fromMs && (word.startMs + word.endMs) / 2 < toMs);
        text = inside.length === result.words.length ? result.text : inside.map((word) => word.word).join(' ');
      } else if (result.startMs >= from && result.endMs <= to) {
        text = result.text;
      } else {
        uncertain = true;
        continue;
      }
      if (!text) continue;
      parts.push({ at: result.startMs, text });
      if (!result.final) final = false;
      if (result.confidence !== undefined) confidence = Math.min(confidence ?? 1, result.confidence);
    }
    return { text: parts.map((part) => part.text).join(' ').replace(/\s+/g, ' ').trim(), final: final && parts.length > 0, ...(confidence !== undefined ? { confidence } : {}), uncertain };
  }

  /**
   * The settled words said in a stretch of the call's audio, each with how sure the transcriber was of it (0 to 1), where
   * it said: what a save from the stretch's words rests on (B5, `hearing.ts`). Empty when the words cannot be placed.
   */
  wordsWithConfidence(fromMs: number, toMs: number): Array<{ word: string; confidence?: number }> {
    if (!this.positioned) return [];
    const out: Array<{ word: string; confidence?: number }> = [];
    for (const result of [...this.placed].sort((a, b) => a.startMs - b.startMs)) {
      if (!result.final || !result.words || result.endMs <= fromMs || result.startMs >= toMs) continue;
      for (const word of result.words) {
        const middle = (word.startMs + word.endMs) / 2;
        if (middle >= fromMs && middle < toMs) out.push({ word: word.word, ...(word.confidence !== undefined ? { confidence: word.confidence } : {}) });
      }
    }
    return out;
  }

  /**
   * The words `between` gives for a stretch, one by one, each with its place in the call's audio: what is needed to tell
   * the receptionist's own words, come back up the line, from the caller's (`own-voice.ts`). Null when the words cannot
   * be placed, or any result in the stretch came with no place for each word.
   */
  placedWords(fromMs: number, toMs: number): Array<{ word: string; startMs: number; endMs: number }> | null {
    if (!this.positioned) return null;
    const out: Array<{ word: string; startMs: number; endMs: number }> = [];
    for (const result of [...this.placed].sort((a, b) => a.startMs - b.startMs)) {
      if (result.endMs <= fromMs || result.startMs >= toMs) continue;
      if (!result.words) return null;
      for (const word of result.words) {
        const middle = (word.startMs + word.endMs) / 2;
        if (middle >= fromMs && middle < toMs) out.push({ word: word.word, startMs: word.startMs, endMs: word.endMs });
      }
    }
    return out;
  }

  /**
   * Whether the transcriber has worked through the call's audio up to `callMs` (a position in the call's audio):
   * its own report of how far it has got, which every result moves on, an empty one too, has passed it. A turn it has
   * not caught up with may still have words on their way: late words are not missing words. Null when that cannot be
   * told: no report of its progress, or its count of audio not the call's.
   */
  caughtUpTo(callMs: number): boolean | null {
    if (this.failed || this.closed || this.adrift || this.origin === null) return null;
    const heard = this.session?.health?.()?.heardMs;
    if (typeof heard !== 'number') return null;
    return this.origin + heard >= callMs;
  }

  /**
   * How far into the call's audio this connection got (a position in the call's audio): the furthest of its own report
   * and its results. Null when its count is not the call's. Read before `reconnect`: a connection opened in place of
   * this one is sent the audio from here, so nothing said as it stalled is never heard (cascade fuzz seed 815).
   */
  heardThrough(): number | null {
    if (this.adrift || this.origin === null) return null;
    const told = this.session?.health?.()?.heardMs;
    return this.origin + Math.max(this.heardMs, typeof told === 'number' ? told : 0);
  }

  /** Whether any of what `words(since)` gives is a running text, which the transcriber may still change. */
  hasInterim(since: number): boolean {
    return this.interim !== null && this.interim.at >= since;
  }

  /**
   * What has been made out of the caller's speech since `since` (a time in
   * ms), the part still being said included. Empty when nothing has, or
   * when the transcriber is not available.
   */
  words(since: number): string {
    if (this.failed) return '';
    // Anything older was said before this turn's speech began (a noise that
    // never became a turn): it belongs to no turn, and is let go.
    while (this.settled.length > 0 && this.settled[0]!.at < since) this.settled.shift();
    const parts = this.settled.map((part) => part.text);
    if (this.interim && this.interim.at >= since) parts.push(this.interim.text);
    return parts.join(' ').replace(/\s+/g, ' ').trim();
  }

  /**
   * The same as `words`, held to where each stretch BEGAN and not to when
   * its words arrived: for a transcriber that does not say where in the audio
   * its words lie, which is all there is to go by. A settled text that
   * arrives during a turn is that turn's only if its stretch was first heard
   * of since the turn's speech began. One first heard of before that is the
   * turn before's, settled late (on a simulated call "I'm at 3114 Holloway
   * Street." arrived during a truck going past, and was quoted as what the
   * caller had just said), or one stretch across two turns: either way its
   * words are not this turn's to quote, and the turn is marked uncertain so
   * that none of the live words are quoted for it.
   *
   * A settled text that no running text came before gives no sign of where
   * its stretch began. It is this turn's when nothing of the turn before is
   * still owed by the transcriber (it had that turn settled as it ended);
   * `owed`: it had not, and such a text may be that turn's, come late. Then
   * it too is put to no turn.
   */
  arrived(since: number, owed = false): ArrivedWords {
    if (this.failed) return { text: '', final: true, uncertain: false };
    while (this.settled.length > 0 && this.settled[0]!.at < since) this.settled.shift();
    const parts: string[] = [];
    let uncertain = false;
    for (const part of this.settled) {
      if ((part.firstAt ?? part.at) >= since && !(owed && part.bare)) parts.push(part.text);
      else uncertain = true;
    }
    const running = this.interim && this.interim.at >= since ? this.interim : null;
    if (running) {
      if ((running.firstAt ?? running.at) >= since) parts.push(running.text);
      else uncertain = true;
    }
    return { text: parts.join(' ').replace(/\s+/g, ' ').trim(), final: running === null, uncertain };
  }

  /**
   * What the transcriber made of the caller's speech since `since` (a time
   * in ms), each segment in its latest text, settled or not, whether or not
   * `words` has given it out and `clear` let it go. For the line the call
   * keeps of a turn (AI_REALTIME_TRANSCRIPT=deepgram), read when the
   * session's own transcript of the turn comes, by which time the
   * transcriber has usually caught up with the end of it.
   *
   * A segment begun before `since` is in it only if its words changed after
   * then: the turn detector cut it in two, and the caller went on with it.
   * On a real call (be577e89) "I am in the 91st" ended a turn and "Michael
   * Avenue" began the next; the transcriber made them one segment, which
   * grew to "I am I am in the 91st Michael Avenue." while the second turn was
   * said, and is that turn's line whole. A segment that only settled after
   * `since`, its words what they were, is the turn before's: on a simulated
   * call "It's a Honda" settled late, as the caller gave their name, and
   * taken for the name turn's line it lost the name.
   *
   * `until`: when the next turn's speech began, if it has. A segment begun
   * then is that turn's: a turn whose transcript comes late (a noise said
   * over a reply, transcribed after the answer that followed it) would
   * otherwise be given the answer's words, and the answer counted twice.
   */
  heardSince(since: number, until = Infinity): string {
    if (this.failed) return '';
    const parts: string[] = [];
    for (const segment of this.segments) {
      const text = segment.settled?.text ?? segment.updates.at(-1)?.text;
      if (!text || segment.firstAt >= until) continue;
      if (segment.firstAt >= since) {
        parts.push(text);
        continue;
      }
      const before = segment.updates.filter((update) => update.at < since).at(-1)?.text ?? '';
      if (segment.updates.some((update) => update.at >= since && update.text !== before)) parts.push(text);
    }
    return parts.join(' ').replace(/\s+/g, ' ').trim();
  }

  /** Whether everything `heardSince` gives for that span is settled: no stretch in it is still a running text. */
  settledSince(since: number, until = Infinity): boolean {
    if (this.failed) return false;
    return this.segments.filter((segment) => segment.firstAt >= since && segment.firstAt < until).every((segment) => segment.settled !== null);
  }

  /** The words so far have been used, or belong to no turn: the next turn starts from nothing. */
  clear(): void {
    this.settled.length = 0;
    this.interim = null;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.early = [];
    this.session?.close();
    this.session = null;
  }
}
