/**
 * Streaming speech recognition.
 *
 * Modelled as a long-lived session rather than a request/response call, because
 * the two signals that matter for a natural conversation only exist in a stream:
 * *when the caller started talking* (which is what triggers barge-in, and has to
 * arrive within a couple of hundred milliseconds) and *when they stopped*
 * (which is what ends the turn).
 */

/** One word of a result, as the provider reported it. */
export interface SttWord {
  word: string;
  /** Where the word lies in the audio the provider was sent, in milliseconds from the first byte it was sent. */
  startMs?: number;
  endMs?: number;
  /** How sure the provider is of this word, 0 to 1. */
  confidence?: number;
}

/**
 * What a provider said of one result beside its text, as it said it. For the
 * record: a listener may keep it, and nothing has to read it.
 *
 * The times count the audio this provider was sent, from the first byte it
 * was sent, on its own clock. Another service fed the same call (the
 * realtime session's turn detector) counts from what it was sent first, and
 * the two are not to be taken for one clock. Each field is there only when
 * the provider gave it.
 */
export interface SttResultMeta {
  /** How sure the provider is of the text, 0 to 1. */
  confidence?: number;
  /** Where the stretch of audio this result is about begins and ends. */
  startMs?: number;
  endMs?: number;
  /** The text of this stretch will not change. */
  isFinal?: boolean;
  /** The provider takes the caller to have finished speaking. */
  speechFinal?: boolean;
  /** The result was forced out by a request to finish, not by the caller pausing. */
  fromFinalize?: boolean;
  /**
   * Audio the provider was given and did not send on, in milliseconds (its
   * connection was not up, and it keeps only so much). Only when there was
   * some: its positions are then short of the feeder's count by an amount
   * nobody can place, and are not to be mapped to it.
   */
  droppedMs?: number;
  /** Its words one by one, where the provider gives them. */
  words?: SttWord[];
}

/** When a provider says speech began or ended, on its own clock (see `SttResultMeta`). */
export interface SttMomentMeta {
  /** For speech beginning: where in the audio it began. For an utterance ending: where its last word ended. */
  atMs?: number;
}

export interface SttSessionCallbacks {
  /**
   * The caller has begun speaking. Fires before any words are recognised.
   * This is the barge-in trigger: if the receptionist is talking, it must stop.
   */
  onSpeechStarted?: (meta?: SttMomentMeta) => void;
  /** A provisional transcript. Useful for interruption, not for extraction. */
  onInterimTranscript?: (text: string, meta?: SttResultMeta) => void;
  /**
   * A part of the utterance that will not change, reported while the
   * utterance may still be going on. From providers that settle a long
   * utterance in parts; a listener that wants every word as early as it is
   * known reads these instead of waiting for the final transcript.
   */
  onSettledSegment?: (text: string, meta?: SttResultMeta) => void;
  /** A settled transcript for one utterance. This drives a conversation turn. */
  onFinalTranscript: (text: string, confidence?: number, meta?: SttResultMeta) => void;
  /** The caller has stopped speaking long enough to treat the turn as over. */
  onUtteranceEnd?: (meta?: SttMomentMeta) => void;
  onError: (error: Error) => void;
  onClose?: () => void;
  /**
   * The connection is open and audio written from now on is sent straight
   * away: the moment its socket opened, not when `open` was asked. Called
   * once, by a provider whose sessions say so (`SttSession.reportsOpen`).
   */
  onOpen?: (opened: SttOpened) => void;
}

/** What is known of a connection's opening (`onOpen`). */
export interface SttOpened {
  /** When its socket opened (ms since the epoch): earlier than the callback for a connection opened ahead of its call. */
  openedAt: number;
  /**
   * From where in the call's audio the audio held while it opened is sent
   * (ms): set by whoever decides it on the way to `LiveWords`, the gateway on
   * a live call or the journal on a replay. Left out, all of it is sent.
   */
  keepFromMs?: number;
}

export interface SttSession {
  /** The session calls `onOpen` when its socket opens: audio is best held until then, and its start chosen (`LiveWords`). */
  readonly reportsOpen?: boolean;
  /** Feed raw audio. Encoding is fixed by the session's configuration. */
  write(chunk: Buffer): void;
  /** Signal end of input and let the provider flush any pending transcript. */
  finish(): Promise<void>;
  /**
   * The caller's turn has ended: settle what is pending now, without waiting
   * for the provider's own quiet, and keep listening. Optional: a provider
   * without it settles in its own time.
   */
  finalize?(): void;
  /** How the connection is keeping up (`SttHealth`). Optional: a provider without it is never judged stalled. */
  health?(): SttHealth;
  close(): void;
}

/**
 * How a provider's connection is keeping up with the audio sent to it. All
 * of it in the provider's own count of that audio, from its first byte.
 */
export interface SttHealth {
  /** Audio sent on the socket and not yet handed to the network, in bytes; null before the socket is open. */
  backlogBytes: number | null;
  /** Audio handed to the socket so far. */
  sentMs: number;
  /** How far into it the provider has reported results, empty ones included; null before any. */
  heardMs: number | null;
  /** The audio sent, less how far it had got, when it last reported: how far behind it was then. */
  behindMs: number | null;
  /** The socket is open, what was queued while it opened has been sent, and the provider has once been on time since: from here it can be judged. */
  ready: boolean;
}

export interface SttSessionOptions {
  /** Telephony audio is 8 kHz mu-law; nothing else is used here today. */
  encoding: 'mulaw';
  sampleRate: 8000;
  language: string;
  /**
   * Words the caller is likely to say — service areas, landmarks, vehicle
   * makes, towing terms. Providers that support biasing use it; others ignore it.
   */
  vocabularyHint?: string;
  /**
   * Words and phrases the transcriber is told to listen for (Deepgram Nova-3's `keyterm`): set on the cascade path
   * only (`cascadeKeyterms`). Providers without it ignore it.
   */
  keyterms?: readonly string[];
  callbacks: SttSessionCallbacks;
}

export interface SttProvider {
  readonly name: string;
  open(options: SttSessionOptions): Promise<SttSession>;
}

export const STT_PROVIDER = Symbol('STT_PROVIDER');
