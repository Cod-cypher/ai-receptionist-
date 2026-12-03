/**
 * The voice of the cascade pipeline: text in, 8 kHz μ-law out, streamed, so a
 * sentence starts playing before the next is written. One session per call,
 * opened as the call's stream starts and kept warm.
 */

/** The voice the cascade pipeline uses (`CascadeVoice`). */
export const CASCADE_VOICE = Symbol('CASCADE_VOICE');

export interface VoiceCallbacks {
  /** More audio of utterance `id`: raw 8 kHz μ-law, any length. */
  onAudio(id: string, audio: Buffer): void;
  /** Utterance `id` is done: no more audio will come for it (also after `cancel`). */
  onDone(id: string): void;
  /** Utterance `id` failed: no (more) audio will come for it. */
  onError(id: string, error: Error): void;
}

export interface VoiceSession {
  /**
   * Speaks `text` as utterance `id`. More text for the same `id` may follow,
   * sentence by sentence; `end` says no more is coming. Audio comes through
   * `onAudio` in order, the first as soon as the voice has it.
   */
  speak(id: string, text: string): void;
  /** No more text is coming for utterance `id`. */
  end(id: string): void;
  /** Utterance `id` is not wanted: its audio stops coming, and `onDone` follows. */
  cancel(id: string): void;
  /** Characters sent to the voice so far: what it costs. */
  readonly characters: number;
  close(): void;
}

export interface CascadeVoice {
  /** Which provider, model and voice, for the journal and the cache of fixed lines. */
  readonly name: string;
  /** A session for one call: its socket opened now, so the first sentence does not wait for it. */
  open(callbacks: VoiceCallbacks): VoiceSession;
  /** The whole of `text` as audio, at once: for the fixed lines made once and kept (`LineBank`). */
  synthesize(text: string): Promise<Buffer>;
}
