/**
 * Deepgram streaming speech recognition.
 *
 * Talks to Deepgram's WebSocket API directly rather than through their SDK. The
 * protocol is a handful of JSON messages, and a raw socket keeps the audio path
 * — which is the latency-critical part of a call — free of an abstraction whose
 * buffering behaviour we would not control.
 *
 * Mu-law is passed straight through: Twilio delivers 8 kHz mu-law and Deepgram
 * accepts it, so there is no transcoding step in either direction.
 */

import { Logger } from '@nestjs/common';
import WebSocket from 'ws';

import type {
  SttHealth,
  SttMomentMeta,
  SttProvider,
  SttResultMeta,
  SttSession,
  SttSessionOptions,
  SttWord,
} from './stt-provider.interface';

export interface DeepgramOptions {
  apiKey: string;
  model?: string;
}

/**
 * How long Deepgram waits after speech stops before finalising an utterance.
 * Short enough that the caller is not left hanging, long enough that a pause
 * mid-sentence ("I'm at… Liberty Market") is not cut in two.
 */
const ENDPOINTING_MS = 400;
/**
 * Deepgram closes a stream that has sent it nothing for about ten seconds.
 * A call sends audio all the time, but a gap in it (a hold, a stalled
 * stream) would end the transcription for the rest of the call. A
 * keep-alive message this often holds the stream open through one.
 */
const KEEP_ALIVE_MS = 4_000;
/** Deepgram this close behind the audio sent is on time. */
const CAUGHT_UP_MS = 1_000;

interface DeepgramWord {
  word?: string;
  punctuated_word?: string;
  start?: number;
  end?: number;
  confidence?: number;
}

interface DeepgramTranscriptMessage {
  type?: string;
  is_final?: boolean;
  speech_final?: boolean;
  from_finalize?: boolean;
  /** Where the stretch of audio a result is about begins, and how long it is, in seconds of the audio sent. */
  start?: number;
  duration?: number;
  /** On `SpeechStarted`: where in the audio speech began, in seconds. */
  timestamp?: number;
  /** On `UtteranceEnd`: where the last word ended, in seconds. */
  last_word_end?: number;
  channel?: {
    alternatives?: Array<{ transcript?: string; confidence?: number; words?: DeepgramWord[] }>;
  };
}

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
/** Deepgram counts in seconds; everything else here counts in milliseconds. */
const ms = (seconds: number): number => Math.round(seconds * 1000);

/**
 * What Deepgram said of one result beside its text, as it said it: how sure
 * it is, which stretch of the audio the result is about, whether the text is
 * settled and whether it takes the caller to have finished, and the words
 * one by one. Each only where the message has it and it is of the kind
 * expected: a message of another shape gives what it has, never a throw.
 * Undefined when it has none of them.
 */
export function deepgramResultMeta(message: unknown): SttResultMeta | undefined {
  if (typeof message !== 'object' || message === null) return undefined;
  const result = message as DeepgramTranscriptMessage;
  const channel = typeof result.channel === 'object' && result.channel !== null ? result.channel : undefined;
  const first: unknown = Array.isArray(channel?.alternatives) ? channel.alternatives[0] : undefined;
  const alternative = typeof first === 'object' && first !== null ? (first as { confidence?: unknown; words?: unknown }) : undefined;
  const words = Array.isArray(alternative?.words)
    ? alternative.words.flatMap((given: unknown): SttWord[] => {
        if (typeof given !== 'object' || given === null) return [];
        const one = given as DeepgramWord;
        // The word as it stands in the text, where Deepgram gives that form; else as it gives it.
        const word = typeof one.punctuated_word === 'string' ? one.punctuated_word : typeof one.word === 'string' ? one.word : null;
        if (word === null) return [];
        return [
          {
            word,
            ...(isCount(one.start) ? { startMs: ms(one.start) } : {}),
            ...(isCount(one.end) ? { endMs: ms(one.end) } : {}),
            ...(isCount(one.confidence) ? { confidence: one.confidence } : {}),
          },
        ];
      })
    : [];
  const meta: SttResultMeta = {
    ...(isCount(alternative?.confidence) ? { confidence: alternative.confidence } : {}),
    ...(isCount(result.start) ? { startMs: ms(result.start) } : {}),
    ...(isCount(result.start) && isCount(result.duration) ? { endMs: ms(result.start + result.duration) } : {}),
    ...(typeof result.is_final === 'boolean' ? { isFinal: result.is_final } : {}),
    ...(typeof result.speech_final === 'boolean' ? { speechFinal: result.speech_final } : {}),
    ...(typeof result.from_finalize === 'boolean' ? { fromFinalize: result.from_finalize } : {}),
    ...(words.length > 0 ? { words } : {}),
  };
  return Object.keys(meta).length > 0 ? meta : undefined;
}

/** A moment Deepgram gives in seconds of the audio sent, in milliseconds; undefined when it gave none. */
function momentMeta(seconds: unknown): SttMomentMeta | undefined {
  return isCount(seconds) ? { atMs: ms(seconds) } : undefined;
}

class DeepgramSession implements SttSession {
  private readonly logger = new Logger('Deepgram');
  /** Says when its socket opens (`onOpen`). */
  readonly reportsOpen = true;
  /** Audio that arrived before the socket finished opening. */
  private readonly pending: Buffer[] = [];
  /** Audio given while the socket was not open and the buffer for that was full, or after the socket had gone. */
  private droppedBytes = 0;
  private open = false;
  private closed = false;
  private keepAlive: NodeJS.Timeout | null = null;
  /** Audio handed to the socket, the queue sent at open included: Deepgram's count of what it was sent. */
  private sentBytes = 0;
  /** How far into that audio Deepgram has reported results, empty ones included, and how far behind it was when it did. */
  private heardMs: number | null = null;
  private behindMs: number | null = null;
  /** Deepgram has once reported within a second of the audio sent: it has worked through what was queued while the socket opened. */
  private caughtUp = false;

  constructor(
    private readonly socket: WebSocket,
    private readonly options: SttSessionOptions,
  ) {
    socket.on('open', () => {
      this.open = true;
      for (const chunk of this.pending) {
        socket.send(chunk);
        this.sentBytes += chunk.length;
      }
      this.pending.length = 0;
      this.keepAlive = setInterval(() => {
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'KeepAlive' }));
      }, KEEP_ALIVE_MS);
      this.keepAlive.unref?.();
      this.options.callbacks.onOpen?.({ openedAt: Date.now() });
    });

    socket.on('message', (raw) => this.handleMessage(raw));

    socket.on('error', (error) => {
      this.options.callbacks.onError(
        error instanceof Error ? error : new Error(String(error)),
      );
    });

    socket.on('close', () => {
      this.closed = true;
      this.stopKeepAlive();
      this.options.callbacks.onClose?.();
    });
  }

  private handleMessage(raw: WebSocket.RawData): void {
    let message: DeepgramTranscriptMessage;
    try {
      message = JSON.parse(raw.toString()) as DeepgramTranscriptMessage;
    } catch {
      return;
    }

    // Fires as soon as voice is detected, before any words exist. This is the
    // signal barge-in depends on.
    // What Deepgram says beside the text goes with each callback, for whoever
    // keeps a record of the call: where in the audio, how sure, how settled.
    // With nothing to pass, a callback is called as it always was. Working it
    // out must never cost the result itself.
    if (message.type === 'SpeechStarted') {
      const at = momentMeta(message.timestamp);
      if (at) this.options.callbacks.onSpeechStarted?.(at);
      else this.options.callbacks.onSpeechStarted?.();
      return;
    }

    if (message.type === 'UtteranceEnd') {
      const at = momentMeta(message.last_word_end);
      if (at) this.options.callbacks.onUtteranceEnd?.(at);
      else this.options.callbacks.onUtteranceEnd?.();
      return;
    }

    // How far Deepgram has got: every result says which stretch of the audio it is about, an empty one too.
    if (isCount(message.start) && isCount(message.duration)) {
      this.heardMs = ms(message.start + message.duration);
      this.behindMs = this.sentBytes / 8 - this.heardMs;
      if (this.behindMs <= CAUGHT_UP_MS) this.caughtUp = true;
    }

    const alternative = message.channel?.alternatives?.[0];
    const text = alternative?.transcript?.trim();
    if (!text) return;

    let meta: SttResultMeta | undefined;
    try {
      meta = deepgramResultMeta(message);
      if (meta && this.droppedBytes > 0) meta.droppedMs = this.droppedMs();
    } catch {
      meta = undefined;
    }

    // A segment that will not change, whether or not the caller has finished.
    if (message.is_final || message.speech_final) {
      if (meta) this.options.callbacks.onSettledSegment?.(text, meta);
      else this.options.callbacks.onSettledSegment?.(text);
    }

    // `speech_final` means Deepgram believes the caller has finished, which is
    // stronger than `is_final` (that only means this segment will not change).
    if (message.speech_final) {
      if (meta) this.options.callbacks.onFinalTranscript(text, alternative?.confidence, meta);
      else this.options.callbacks.onFinalTranscript(text, alternative?.confidence);
    } else if (!message.is_final) {
      if (meta) this.options.callbacks.onInterimTranscript?.(text, meta);
      else this.options.callbacks.onInterimTranscript?.(text);
    }
  }

  write(chunk: Buffer): void {
    if (this.closed) return;
    if (!this.open) {
      // Bounded: a socket that never opens must not grow this without limit.
      if (this.pending.length < 200) this.pending.push(chunk);
      else this.droppedBytes += chunk.length;
      return;
    }
    if (this.socket.readyState === WebSocket.OPEN) {
      this.socket.send(chunk);
      this.sentBytes += chunk.length;
    } else this.droppedBytes += chunk.length;
  }

  /** Audio given and never sent. Deepgram counts its positions from what it was sent: with any of it missing, they are short of the call's. */
  droppedMs(): number {
    // 8 kHz mu-law, the only audio this is opened for: 8 bytes a millisecond.
    return this.droppedBytes / 8;
  }

  /**
   * Deepgram's `Finalize` control message (developers.deepgram.com/docs/finalize,
   * read 2 December 2026): it processes the audio it holds and returns final
   * results at once, marked `from_finalize`, and the stream stays open. Not
   * guaranteed to answer when little audio is pending.
   */
  finalize(): void {
    if (this.socket.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify({ type: 'Finalize' }));
  }

  /**
   * How the connection is keeping up. What is queued while the socket opens
   * is not a backlog: it is sent the instant it opens. Nor is Deepgram behind
   * while it works through that queue, which on real calls took up to 15 s:
   * nothing is judged until it has once been on time (`ready`).
   */
  health(): SttHealth {
    return {
      backlogBytes: this.open ? this.socket.bufferedAmount : null,
      sentMs: this.sentBytes / 8,
      heardMs: this.heardMs,
      behindMs: this.behindMs,
      ready: this.open && this.pending.length === 0 && this.caughtUp,
    };
  }

  async finish(): Promise<void> {
    if (this.socket.readyState === WebSocket.OPEN) {
      // Asks Deepgram to flush rather than dropping a half-recognised utterance.
      this.socket.send(JSON.stringify({ type: 'CloseStream' }));
    }
  }

  private stopKeepAlive(): void {
    if (this.keepAlive) clearInterval(this.keepAlive);
    this.keepAlive = null;
  }

  close(): void {
    this.closed = true;
    this.stopKeepAlive();
    if (
      this.socket.readyState === WebSocket.OPEN ||
      this.socket.readyState === WebSocket.CONNECTING
    ) {
      this.socket.close();
    }
  }
}

export class DeepgramSttProvider implements SttProvider {
  readonly name = 'deepgram';

  constructor(private readonly options: DeepgramOptions) {}

  async open(sessionOptions: SttSessionOptions): Promise<SttSession> {
    const params = new URLSearchParams({
      model: this.options.model ?? 'nova-3',
      encoding: sessionOptions.encoding,
      sample_rate: String(sessionOptions.sampleRate),
      channels: '1',
      language: sessionOptions.language,
      // Punctuation and smart formatting make the transcript readable in the
      // dashboard and give the extraction model cleaner input.
      punctuate: 'true',
      smart_format: 'true',
      interim_results: 'true',
      vad_events: 'true',
      endpointing: String(ENDPOINTING_MS),
    });
    // Key terms, where the call has them (the cascade path): Nova-3 listens for each.
    if ((this.options.model ?? 'nova-3').startsWith('nova-3')) for (const term of sessionOptions.keyterms ?? []) params.append('keyterm', term);

    const socket = new WebSocket(
      `wss://api.deepgram.com/v1/listen?${params.toString()}`,
      { headers: { Authorization: `Token ${this.options.apiKey}` } },
    );

    return new DeepgramSession(socket, sessionOptions);
  }
}
