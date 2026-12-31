/**
 * The voice asked ahead (CASCADE_VOICE_AHEAD=on).
 *
 * A reply begun before the caller's words have settled (`EarlyReply`, `readAhead`) has its first sentence long before
 * that sentence may be said: it is still to be checked, and the turn may yet turn out to be another. The voice takes
 * the better part of a second to its first audio, so it is asked at once, as an utterance of its own in the call's
 * session, and what it makes is held back here. Nothing is played early. If the sentence is then approved, word for
 * word the same, on the turn it was written for, the audio held is that reply's audio, and what the voice is still
 * making of it follows as it comes; otherwise it is cancelled and thrown away.
 *
 * `VoiceAheadSession` stands in front of the call's voice session, so audio made ahead reaches the gateway by the
 * same callbacks as any other, under the reply's own id, and is played, marked, paused, stopped and written down as
 * any reply is. A reply never taken from audio made ahead goes through untouched.
 */

import { SentenceCutter } from './sentences';
import type { TextModelEvent } from './text-model';
import type { VoiceCallbacks, VoiceSession } from './voice';

/** A sentence the voice was asked for before the sentence was approved. */
export class PreparedVoice {
  readonly begunAt = Date.now();
  /** When its first audio came; null until then. */
  firstAudioAt: number | null = null;
  /** Taken as a reply's audio, or thrown away: never twice. */
  used = false;

  constructor(
    /** Its utterance in the session. */
    readonly id: string,
    /** The words as the voice was given them. */
    readonly text: string,
  ) {}
}

/** The first whole sentence of a reply as it is written: what `modelReply` would cut and check. Null when nothing came. */
export async function firstSentenceOf(source: AsyncIterable<TextModelEvent>): Promise<string | null> {
  const cutter = new SentenceCutter();
  for await (const event of source) {
    if (event.type !== 'text') continue;
    const [sentence] = cutter.push(event.text, false);
    if (sentence) return sentence;
  }
  return cutter.flush() || null;
}

interface Held {
  prepared: PreparedVoice;
  /** Audio made and not yet handed on. */
  audio: Buffer[];
  /** The voice has finished it. */
  done: boolean;
  failed: Error | null;
  /** The reply it has become the first words of; null while it is only held. */
  reply: string | null;
  /** What was held when it was taken is on its way to the gateway: audio that comes meanwhile goes behind it. */
  draining: boolean;
  /** More words spoken for the reply itself, after the ones made ahead: none, some, or all made. */
  own: 'none' | 'speaking' | 'done';
  /** Their audio, held until the words made ahead have all gone on. */
  ownAudio: Buffer[];
  /** No more text is coming for the reply. */
  ended: boolean;
}

/** The call's voice session, with a reply's first words taken from audio made ahead when there is some. */
export class VoiceAheadSession implements VoiceSession {
  private readonly inner: VoiceSession;
  /** By the utterance asked ahead. */
  private readonly held = new Map<string, Held>();
  /** By the reply it became. */
  private readonly replies = new Map<string, Held>();
  /** Utterances asked ahead and given up: what the session still says of them is nobody's. */
  private readonly gone = new Set<string>();
  private asked = 0;
  private closed = false;

  constructor(
    open: (callbacks: VoiceCallbacks) => VoiceSession,
    private readonly callbacks: VoiceCallbacks,
  ) {
    this.inner = open({ onAudio: (id, audio) => this.audio(id, audio), onDone: (id) => this.done(id), onError: (id, error) => this.error(id, error) });
  }

  get characters(): number {
    return this.inner.characters;
  }

  /** Asks the voice for `text` now, as an utterance of its own; its audio is held until it is taken or given up. */
  prepare(text: string): PreparedVoice {
    const prepared = new PreparedVoice(`ahead${(this.asked += 1)}`, text);
    this.held.set(prepared.id, { prepared, audio: [], done: false, failed: null, reply: null, draining: false, own: 'none', ownAudio: [], ended: false });
    this.inner.speak(prepared.id, text);
    this.inner.end(prepared.id);
    return prepared;
  }

  /** Not wanted after all: cancelled, and what was made of it dropped. */
  discard(prepared: PreparedVoice): void {
    const held = this.held.get(prepared.id);
    if (!held || held.reply !== null) return;
    this.forget(held);
  }

  /**
   * Reply `id` begins with the words asked ahead: what is held goes on to the gateway as that reply's audio, then what
   * the voice makes of them from now, then whatever is spoken for the reply after. False when there is nothing to take
   * (it failed, or was given up): the reply is then spoken as any other.
   */
  speakPrepared(id: string, prepared: PreparedVoice): boolean {
    const held = this.held.get(prepared.id);
    if (this.closed || !held || held.reply !== null) return false;
    if (held.failed) {
      this.forget(held);
      return false;
    }
    held.reply = id;
    held.draining = true;
    this.replies.set(id, held);
    // Not inside the gateway's own call: it has yet to write down the words this is the audio of.
    queueMicrotask(() => {
      if (this.replies.get(id) !== held) return;
      for (const piece of held.audio.splice(0)) this.callbacks.onAudio(id, piece);
      held.draining = false;
      if (held.done) this.aheadOver(held);
    });
    return true;
  }

  speak(id: string, text: string): void {
    const held = this.replies.get(id);
    if (held) held.own = 'speaking';
    this.inner.speak(id, text);
  }

  end(id: string): void {
    const held = this.replies.get(id);
    if (!held) return this.inner.end(id);
    held.ended = true;
    if (held.own !== 'none') return this.inner.end(id);
    // All of it was made ahead: the session knows no utterance of this name, and says nothing of its end.
    queueMicrotask(() => this.settle(held));
  }

  cancel(id: string): void {
    const held = this.replies.get(id);
    if (!held) return this.inner.cancel(id);
    const own = held.own;
    this.forget(held);
    if (own !== 'none') return this.inner.cancel(id);
    queueMicrotask(() => {
      if (!this.closed) this.callbacks.onDone(id);
    });
  }

  close(): void {
    this.closed = true;
    this.held.clear();
    this.replies.clear();
    this.inner.close();
  }

  /** Dropped from here; the session is told if it is still making it. */
  private forget(held: Held): void {
    this.held.delete(held.prepared.id);
    if (held.reply !== null) this.replies.delete(held.reply);
    held.prepared.used = true;
    if (!held.done && !held.failed) {
      this.gone.add(held.prepared.id);
      this.inner.cancel(held.prepared.id);
    }
  }

  private audio(id: string, audio: Buffer): void {
    if (this.gone.has(id) || this.closed) return;
    const ahead = this.held.get(id);
    if (ahead) {
      ahead.prepared.firstAudioAt ??= Date.now();
      if (ahead.reply === null || ahead.draining) ahead.audio.push(audio);
      else this.callbacks.onAudio(ahead.reply, audio);
      return;
    }
    const reply = this.replies.get(id);
    // The reply's later words, made before its first have all gone on: behind them.
    if (reply && !(reply.done && !reply.draining)) reply.ownAudio.push(audio);
    else this.callbacks.onAudio(id, audio);
  }

  private done(id: string): void {
    if (this.gone.delete(id) || this.closed) return;
    const ahead = this.held.get(id);
    if (ahead) {
      ahead.done = true;
      if (ahead.reply !== null && !ahead.draining) this.aheadOver(ahead);
      return;
    }
    const reply = this.replies.get(id);
    if (!reply) return this.callbacks.onDone(id);
    reply.own = 'done';
    this.settle(reply);
  }

  private error(id: string, error: Error): void {
    if (this.gone.delete(id) || this.closed) return;
    const ahead = this.held.get(id);
    if (ahead) {
      ahead.failed = error;
      if (ahead.reply === null) return;
      // Taken already: the reply's voice has failed, as any reply's may.
      const reply = ahead.reply;
      this.forget(ahead);
      return this.callbacks.onError(reply, error);
    }
    const reply = this.replies.get(id);
    if (reply) this.forget(reply);
    this.callbacks.onError(id, error);
  }

  /** The words made ahead have all gone on: the reply's later words follow, and it may be over. */
  private aheadOver(held: Held): void {
    for (const piece of held.ownAudio.splice(0)) this.callbacks.onAudio(held.reply!, piece);
    this.settle(held);
  }

  /** The reply is done once the words made ahead have gone on and nothing more of it is being made. */
  private settle(held: Held): void {
    if (held.reply === null || this.replies.get(held.reply) !== held || !held.done || held.draining) return;
    if (!(held.own === 'done' || (held.own === 'none' && held.ended))) return;
    this.held.delete(held.prepared.id);
    this.replies.delete(held.reply);
    if (!this.closed) this.callbacks.onDone(held.reply);
  }
}
