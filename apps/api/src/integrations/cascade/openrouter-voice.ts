/**
 * The cascade pipeline's voice through OpenRouter's speech endpoint
 * (CASCADE_VOICE_PROVIDER=openrouter): ElevenLabs' models, paid for with the
 * OpenRouter key, with no ElevenLabs account.
 *
 * The API, as read on 4 December 2026 from
 * https://openrouter.ai/docs/guides/overview/multimodal/tts and the catalogue
 * at GET https://openrouter.ai/api/v1/audio/speech/models:
 * - `POST https://openrouter.ai/api/v1/audio/speech`, OpenAI's speech API in
 *   shape: `{model, input, voice, response_format}`, the key as a bearer token.
 * - `response_format` is `mp3` or `pcm` for the ElevenLabs models; `pcm` is
 *   the default, and the lower-latency one.
 * - The answer is the raw audio, streamed (chunked), not JSON. The docs give
 *   no rate for `pcm`; the response says it (`Content-Type:
 *   audio/pcm;rate=24000;channels=1`, measured 4 December 2026, and its
 *   length matched the same sentence's MP3 to 1 %): 16-bit little-endian mono.
 * - The ElevenLabs models take the premade voices by name ("sarah", "eric"…).
 *
 * One request per sentence, as the gateway approves them: the first sentence
 * is not held for the next. Requests for later sentences start at once, so
 * their audio is ready when the one before ends; it is handed on strictly in
 * order. Cancelling an utterance aborts its requests and drops what waits.
 */

import { request as httpsRequest, Agent } from 'node:https';
import type { IncomingMessage } from 'node:http';

import { Logger } from '@nestjs/common';

import { Pcm24kToMulaw8k } from '../audio/g711';
import type { CascadeVoice, VoiceCallbacks, VoiceSession } from './voice';

export const DEFAULT_OPENROUTER_VOICE_MODEL = 'elevenlabs/eleven-flash-v2.5';
/** A steady, reassuring American voice; until the owner chooses (CASCADE_VOICE_ID). */
export const DEFAULT_OPENROUTER_VOICE = 'sarah';
const BASE_URL = 'https://openrouter.ai/api/v1';
/** The one PCM rate we convert from (`Pcm24kToMulaw8k`); OpenRouter's ElevenLabs PCM is at it. */
const PCM_RATE = 24_000;
/** While a call is open, the connection is touched this often so the next sentence finds it open. */
const KEEP_WARM_MS = 20_000;

/** A response as the session reads it: its status, content type and body as it streams. */
export interface SpeechResponse {
  status: number;
  contentType: string;
  body: AsyncIterable<Buffer>;
  /** OpenRouter's id for the request (`X-Generation-Id`): what it charged is looked up by it. */
  generationId?: string;
}

/** Sends one speech request: the default goes over HTTPS with a kept-alive connection; tests hand in a fake. */
export type SpeechPost = (body: Record<string, unknown>, signal: AbortSignal) => Promise<SpeechResponse>;

export interface OpenRouterVoiceOptions {
  apiKey: string;
  model?: string;
  voice?: string;
  baseUrl?: string;
  post?: SpeechPost;
  /** Touches the connection (a request that costs nothing); tests hand in a fake. */
  ping?: () => Promise<void>;
  /** Told of each response as it begins: for the measurement tool. */
  onResponse?: (text: string, response: SpeechResponse) => void;
}

/** One sentence of an utterance: its request, and its audio until its turn to play comes. */
interface Sentence {
  text: string;
  abort: AbortController;
  waiting: Buffer[];
  done: boolean;
}

interface Utterance {
  sentences: Sentence[];
  ended: boolean;
  gone: boolean;
}

export class OpenRouterVoice implements CascadeVoice {
  readonly name: string;
  private readonly model: string;
  private readonly voiceId: string;
  private readonly post: SpeechPost;
  private readonly ping: () => Promise<void>;
  private readonly logger = new Logger('OpenRouterVoice');

  constructor(options: OpenRouterVoiceOptions) {
    this.model = options.model || DEFAULT_OPENROUTER_VOICE_MODEL;
    this.voiceId = options.voice || DEFAULT_OPENROUTER_VOICE;
    this.name = `openrouter:${this.model}:${this.voiceId}`;
    const baseUrl = options.baseUrl ?? BASE_URL;
    const agent = new Agent({ keepAlive: true, maxSockets: 16 });
    const post = options.post ?? httpsPost(`${baseUrl}/audio/speech`, options.apiKey, agent);
    const told = options.onResponse;
    this.post = told
      ? async (body, signal) => {
          const response = await post(body, signal);
          told(String(body['input']), response);
          return response;
        }
      : post;
    this.ping = options.ping ?? httpsPing(`${baseUrl}/key`, options.apiKey, agent);
  }

  /** The request body for one sentence. */
  body(text: string): Record<string, unknown> {
    return { model: this.model, input: text, voice: this.voiceId, response_format: 'pcm' };
  }

  open(callbacks: VoiceCallbacks): VoiceSession {
    return new OpenRouterSession(this, callbacks, this.post, this.ping, this.logger);
  }

  async synthesize(text: string): Promise<Buffer> {
    const response = await this.post(this.body(text), new AbortController().signal);
    const converter = converterFor(response);
    const parts: Buffer[] = [];
    for await (const chunk of response.body) parts.push(converter.push(chunk));
    return Buffer.concat(parts);
  }
}

class OpenRouterSession implements VoiceSession {
  characters = 0;
  private readonly utterances = new Map<string, Utterance>();
  private closed = false;
  private readonly warmTimer: NodeJS.Timeout;

  constructor(
    private readonly voice: OpenRouterVoice,
    private readonly callbacks: VoiceCallbacks,
    private readonly post: SpeechPost,
    private readonly ping: () => Promise<void>,
    private readonly logger: Logger,
  ) {
    // The TLS connection opened now, while the greeting plays, and kept open for the length of the call.
    this.warm();
    this.warmTimer = setInterval(() => this.warm(), KEEP_WARM_MS);
    this.warmTimer.unref?.();
  }

  speak(id: string, text: string): void {
    if (this.closed || !text.trim()) return;
    this.characters += text.length;
    let utterance = this.utterances.get(id);
    if (!utterance || utterance.gone) {
      utterance = { sentences: [], ended: false, gone: false };
      this.utterances.set(id, utterance);
    }
    const sentence: Sentence = { text, abort: new AbortController(), waiting: [], done: false };
    utterance.sentences.push(sentence);
    void this.fetch(id, utterance, sentence);
  }

  end(id: string): void {
    const utterance = this.utterances.get(id);
    if (!utterance || utterance.gone) return;
    utterance.ended = true;
    this.doneIfOver(id, utterance);
  }

  cancel(id: string): void {
    const utterance = this.utterances.get(id);
    if (!utterance || utterance.gone) return;
    this.drop(id, utterance);
    this.callbacks.onDone(id);
  }

  close(): void {
    this.closed = true;
    clearInterval(this.warmTimer);
    for (const [id, utterance] of this.utterances) this.drop(id, utterance);
  }

  private warm(): void {
    if (this.closed) return;
    this.ping().catch(() => undefined);
  }

  /** One sentence's request: its audio handed on at once if it is the one playing, else kept until it is. */
  private async fetch(id: string, utterance: Utterance, sentence: Sentence): Promise<void> {
    try {
      const response = await this.post(this.voice.body(sentence.text), sentence.abort.signal);
      if (utterance.gone) return;
      const converter = converterFor(response);
      for await (const chunk of response.body) {
        if (utterance.gone) return;
        const audio = converter.push(chunk);
        if (audio.length === 0) continue;
        if (utterance.sentences[0] === sentence) this.callbacks.onAudio(id, audio);
        else sentence.waiting.push(audio);
      }
      if (utterance.gone) return;
      sentence.done = true;
      this.advance(id, utterance);
    } catch (error) {
      if (utterance.gone || sentence.abort.signal.aborted) return;
      this.drop(id, utterance);
      this.callbacks.onError(id, error instanceof Error ? error : new Error(String(error)));
    }
  }

  /** The playing sentence is done: the next one's audio so far goes on, and so on while they are done. */
  private advance(id: string, utterance: Utterance): void {
    while (utterance.sentences[0]?.done) {
      utterance.sentences.shift();
      const next = utterance.sentences[0];
      if (!next) break;
      for (const audio of next.waiting.splice(0)) this.callbacks.onAudio(id, audio);
    }
    this.doneIfOver(id, utterance);
  }

  private doneIfOver(id: string, utterance: Utterance): void {
    if (!utterance.ended || utterance.sentences.length > 0 || utterance.gone) return;
    utterance.gone = true;
    this.utterances.delete(id);
    this.callbacks.onDone(id);
  }

  private drop(id: string, utterance: Utterance): void {
    utterance.gone = true;
    for (const sentence of utterance.sentences) sentence.abort.abort();
    utterance.sentences.length = 0;
    if (this.utterances.get(id) === utterance) this.utterances.delete(id);
    void this.logger;
  }
}

/** The converter for a response: 24 kHz 16-bit PCM to 8 kHz μ-law. Any other format or rate is refused, never guessed. */
function converterFor(response: SpeechResponse): Pcm24kToMulaw8k {
  if (response.status !== 200) throw new Error(`OpenRouter speech answered ${response.status}`);
  const type = response.contentType.toLowerCase();
  if (!type.startsWith('audio/pcm')) throw new Error(`OpenRouter speech sent ${response.contentType || 'no content type'}, not PCM`);
  const rate = /rate=(\d+)/.exec(type)?.[1];
  if (rate && Number(rate) !== PCM_RATE) throw new Error(`OpenRouter speech sent PCM at ${rate} Hz; only ${PCM_RATE} Hz is converted`);
  return new Pcm24kToMulaw8k();
}

/** The default request, exported for the measurement tool. */
export function httpsPost(url: string, apiKey: string, agent: Agent): SpeechPost {
  return (body, signal) =>
    new Promise<SpeechResponse>((resolve, reject) => {
      const payload = JSON.stringify(body);
      const req = httpsRequest(url, { method: 'POST', agent, signal, headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } }, (res: IncomingMessage) => {
        const status = res.statusCode ?? 0;
        const contentType = String(res.headers['content-type'] ?? '');
        if (status !== 200) {
          // The error body is JSON: read it for the message, never the key.
          const parts: Buffer[] = [];
          res.on('data', (chunk: Buffer) => parts.push(chunk));
          res.on('end', () => reject(new Error(`OpenRouter speech answered ${status}: ${Buffer.concat(parts).toString('utf8').slice(0, 300)}`)));
          res.on('error', reject);
          return;
        }
        const generationId = res.headers['x-generation-id'];
        resolve({ status, contentType, body: res, ...(typeof generationId === 'string' ? { generationId } : {}) });
      });
      req.on('error', reject);
      req.end(payload);
    });
}

function httpsPing(url: string, apiKey: string, agent: Agent): () => Promise<void> {
  return () =>
    new Promise<void>((resolve) => {
      const req = httpsRequest(url, { method: 'GET', agent, headers: { Authorization: `Bearer ${apiKey}` } }, (res) => {
        res.resume();
        res.on('end', () => resolve());
        res.on('error', () => resolve());
      });
      req.on('error', () => resolve());
      req.setTimeout(5_000, () => req.destroy());
      req.end();
    });
}
