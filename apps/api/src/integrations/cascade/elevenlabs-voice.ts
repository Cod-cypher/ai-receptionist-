/**
 * The cascade pipeline's voice on ElevenLabs' multi-context WebSocket.
 *
 * One socket per call carries every utterance as its own context, so the
 * socket is opened once as the call starts and no sentence waits for a
 * handshake, and an utterance the caller talks over is closed on its own
 * while the socket stays up for the next.
 *
 * The protocol, as read on 2026-12-03 from
 * https://elevenlabs.io/docs/api-reference/text-to-speech/v-1-text-to-speech-voice-id-multi-stream-input
 * and https://elevenlabs.io/docs/cookbooks/multi-context-web-socket:
 * - `wss://api.elevenlabs.io/v1/text-to-speech/{voice_id}/multi-stream-input`
 *   with `model_id`, `output_format` and `inactivity_timeout` (default 20 s,
 *   at most 180 s), the key in the `xi-api-key` header.
 * - `{text: " ", context_id, voice_settings}` creates a context;
 *   `{text, context_id, flush: true}` adds text and has it spoken now (text
 *   should end in a space); `{context_id, close_context: true}` closes one,
 *   and what it was asked to flush still comes; `{text: "", context_id}`
 *   resets the inactivity clock.
 * - The server sends `{audio: <base64>, contextId}` and, last for a context,
 *   `{isFinal: true, contextId}`. The cookbook spells that `is_final`, so both
 *   are read. At most five contexts are open on one socket at a time.
 */

import { Logger } from '@nestjs/common';
import WebSocket from 'ws';

import type { CascadeVoice, VoiceCallbacks, VoiceSession } from './voice';

/** The part of a `ws` socket the session uses, so tests can hand in a fake. */
export interface VoiceSocket {
  send(data: string): void;
  close(): void;
  on(event: 'open' | 'message' | 'error' | 'close', listener: (arg?: unknown) => void): unknown;
}

export interface ElevenLabsVoiceOptions {
  apiKey: string;
  voiceId: string;
  /** Flash is ElevenLabs' fastest model: on a call, time to first sound matters more than nuance. */
  model?: string;
  socketFactory?: (url: string, headers: Record<string, string>) => VoiceSocket;
  fetchImpl?: typeof fetch;
}

const DEFAULT_MODEL = 'eleven_flash_v2_5';
/** The longest ElevenLabs allows: a call has quiet stretches while the caller talks. */
const INACTIVITY_TIMEOUT_S = 180;
/** Well inside the inactivity timeout, so one late tick does not lose the socket. */
const KEEP_ALIVE_MS = 60_000;
/**
 * The context the keep-alive is sent on. The docs give no socket-wide
 * keep-alive, only one per context, so a context that never speaks is kept
 * open for it and the socket stays warm between utterances.
 */
const WARM_CONTEXT = 'keep-warm';
/**
 * After `end`, how long without audio or a final message before the utterance
 * is taken as done anyway: a final message that never comes must not leave
 * the pipeline waiting for the rest of the call.
 */
const END_GRACE_MS = 8_000;
/** A receptionist should sound steady, not theatrical: the same settings as the HTTP voice. */
const VOICE_SETTINGS = { stability: 0.5, similarity_boost: 0.75, style: 0, use_speaker_boost: true };

interface Utterance {
  ended: boolean;
  finished: boolean;
  grace: NodeJS.Timeout | null;
}

interface ServerMessage {
  audio?: unknown;
  isFinal?: unknown;
  is_final?: unknown;
  contextId?: unknown;
  error?: unknown;
  message?: unknown;
}

const toError = (error: unknown): Error => (error instanceof Error ? error : new Error(String(error)));

class ElevenLabsSession implements VoiceSession {
  private socket: VoiceSocket | null = null;
  private isOpen = false;
  /** Messages given while the socket was still opening, sent in order when it opens. */
  private queue: string[] = [];
  /** Every utterance of the call, finished ones too, so late audio for a cancelled one is known and dropped. */
  private readonly utterances = new Map<string, Utterance>();
  /** One reopen after the socket is lost; a socket that opens earns the next. */
  private mayReopen = true;
  private closed = false;
  private sent = 0;
  private readonly keepAlive: NodeJS.Timeout;

  constructor(
    private readonly connect: () => VoiceSocket,
    private readonly callbacks: VoiceCallbacks,
    private readonly logger: Logger,
  ) {
    this.openSocket();
    this.keepAlive = setInterval(() => {
      if (this.isOpen) this.send({ text: '', context_id: WARM_CONTEXT });
    }, KEEP_ALIVE_MS);
    this.keepAlive.unref?.();
  }

  get characters(): number {
    return this.sent;
  }

  speak(id: string, text: string): void {
    if (this.closed) return;
    let utterance = this.utterances.get(id);
    if (utterance && (utterance.finished || utterance.ended)) return;
    if (!utterance) {
      utterance = { ended: false, finished: false, grace: null };
      this.utterances.set(id, utterance);
      if (!this.socket) {
        if (!this.mayReopen || !this.openSocket()) {
          this.finish(id, utterance, new Error('The ElevenLabs voice socket was lost and could not be opened again.'));
          return;
        }
        this.mayReopen = false;
      }
      this.send({ text: ' ', context_id: id, voice_settings: VOICE_SETTINGS });
    }
    if (text.length === 0) return;
    this.sent += text.length;
    // Flushed at once: the pipeline hands over whole sentences, and the first should be heard without waiting for more.
    this.send({ text: text.endsWith(' ') ? text : `${text} `, context_id: id, flush: true });
  }

  end(id: string): void {
    const utterance = this.utterances.get(id);
    if (!utterance) {
      // Nothing was said: it is done as soon as it is ended.
      this.finish(id, { ended: true, finished: false, grace: null });
      return;
    }
    if (utterance.ended || utterance.finished) return;
    utterance.ended = true;
    this.send({ context_id: id, close_context: true });
    this.armGrace(id, utterance);
  }

  cancel(id: string): void {
    let utterance = this.utterances.get(id);
    if (utterance?.finished) return;
    if (utterance) this.send({ context_id: id, close_context: true });
    else this.utterances.set(id, (utterance = { ended: true, finished: false, grace: null }));
    this.finish(id, utterance);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.keepAlive);
    for (const utterance of this.utterances.values()) if (utterance.grace) clearTimeout(utterance.grace);
    const socket = this.socket;
    this.socket = null;
    this.isOpen = false;
    this.queue = [];
    try {
      socket?.close();
    } catch {
      // A socket that will not close cleanly is dropped all the same.
    }
  }

  /** Opens a socket and warms it; false when the socket could not even be made. */
  private openSocket(): boolean {
    let socket: VoiceSocket;
    try {
      socket = this.connect();
    } catch (error) {
      this.logger.warn(`The ElevenLabs voice socket could not be opened: ${toError(error).message}`);
      this.socket = null;
      return false;
    }
    this.socket = socket;
    this.isOpen = false;
    this.queue = [];
    this.send({ text: ' ', context_id: WARM_CONTEXT });
    // Each listener checks the socket is still the session's: events of one already given up are not this call's news.
    socket.on('open', () => {
      if (this.socket !== socket) return;
      this.isOpen = true;
      this.mayReopen = true;
      for (const data of this.queue) socket.send(data);
      this.queue = [];
    });
    socket.on('message', (raw) => {
      if (this.socket === socket) this.handleMessage(raw);
    });
    socket.on('error', (error) => {
      if (this.socket === socket) this.lost(socket, toError(error));
    });
    socket.on('close', () => {
      if (this.socket === socket) this.lost(socket, new Error('ElevenLabs closed the voice socket.'));
    });
    return true;
  }

  private handleMessage(raw: unknown): void {
    let message: ServerMessage;
    try {
      message = JSON.parse(String(raw)) as ServerMessage;
    } catch {
      return;
    }
    if (typeof message !== 'object' || message === null) return;
    const id = typeof message.contextId === 'string' ? message.contextId : null;
    if (message.error !== undefined && message.error !== null) {
      this.logger.warn(`ElevenLabs reported a problem${id ? ` with ${id}` : ''}: ${String(message.message ?? message.error)}`);
    }
    const utterance = id === null ? undefined : this.utterances.get(id);
    if (id === null || !utterance || utterance.finished) return;
    if (typeof message.audio === 'string' && message.audio.length > 0) {
      const audio = Buffer.from(message.audio, 'base64');
      if (audio.length > 0) this.callbacks.onAudio(id, audio);
      if (utterance.ended && !utterance.finished) this.armGrace(id, utterance);
    }
    // A final message before `end` can only be for a flush: more text may still come, so it is not the end.
    if ((message.isFinal === true || message.is_final === true) && utterance.ended) this.finish(id, utterance);
  }

  private send(message: object): void {
    const socket = this.socket;
    if (!socket) return;
    const data = JSON.stringify(message);
    if (!this.isOpen) {
      this.queue.push(data);
      return;
    }
    try {
      socket.send(data);
    } catch (error) {
      this.lost(socket, toError(error));
    }
  }

  /** The socket went without being asked to: every utterance still speaking on it has failed. */
  private lost(socket: VoiceSocket, error: Error): void {
    this.socket = null;
    this.isOpen = false;
    this.queue = [];
    this.logger.warn(`The ElevenLabs voice socket was lost: ${error.message}`);
    try {
      socket.close();
    } catch {
      // Already gone.
    }
    for (const [id, utterance] of this.utterances) if (!utterance.finished) this.finish(id, utterance, error);
  }

  private armGrace(id: string, utterance: Utterance): void {
    if (utterance.grace) clearTimeout(utterance.grace);
    utterance.grace = setTimeout(() => this.finish(id, utterance), END_GRACE_MS);
    utterance.grace.unref?.();
  }

  /** Done or failed, once per utterance, and never after `close`. */
  private finish(id: string, utterance: Utterance, error?: Error): void {
    if (utterance.finished) return;
    utterance.finished = true;
    if (utterance.grace) clearTimeout(utterance.grace);
    utterance.grace = null;
    if (this.closed) return;
    if (error) this.callbacks.onError(id, error);
    else this.callbacks.onDone(id);
  }
}

export class ElevenLabsVoice implements CascadeVoice {
  readonly name: string;
  private readonly model: string;
  private readonly logger = new Logger('ElevenLabsVoice');

  constructor(private readonly options: ElevenLabsVoiceOptions) {
    this.model = options.model ?? DEFAULT_MODEL;
    this.name = `elevenlabs:${this.model}:${options.voiceId}`;
  }

  open(callbacks: VoiceCallbacks): VoiceSession {
    const params = new URLSearchParams({
      model_id: this.model,
      // Exactly what Twilio's media stream carries: no resampling anywhere on the way to the caller.
      output_format: 'ulaw_8000',
      inactivity_timeout: String(INACTIVITY_TIMEOUT_S),
    });
    const url = `wss://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(this.options.voiceId)}/multi-stream-input?${params.toString()}`;
    const headers = { 'xi-api-key': this.options.apiKey };
    const factory =
      this.options.socketFactory ??
      ((address: string, given: Record<string, string>) => new WebSocket(address, { headers: given }) as unknown as VoiceSocket);
    return new ElevenLabsSession(() => factory(url, headers), callbacks, this.logger);
  }

  async synthesize(text: string): Promise<Buffer> {
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const url = `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(this.options.voiceId)}/stream?output_format=ulaw_8000`;
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'xi-api-key': this.options.apiKey, 'Content-Type': 'application/json', Accept: 'audio/basic' },
      body: JSON.stringify({ text, model_id: this.model, voice_settings: VOICE_SETTINGS }),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`ElevenLabs synthesis failed (${response.status}): ${detail.slice(0, 300)}`);
    }
    return Buffer.from(await response.arrayBuffer());
  }
}
