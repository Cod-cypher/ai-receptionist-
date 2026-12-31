/**
 * The cascade pipeline's voice on AssemblyAI's text-to-speech
 * (CASCADE_VOICE_PROVIDER=assemblyai, with the same ASSEMBLYAI_API_KEY as the
 * transcriber). The other voices are untouched, and going back to one is the
 * one setting.
 *
 * The API, as read on 1 January 2027 from
 * https://www.assemblyai.com/docs/tts/api-reference/http-api/create-speech.md,
 * https://www.assemblyai.com/docs/tts/connect-parameters.md and
 * https://www.assemblyai.com/docs/tts/voices.md:
 * - `POST https://tts.us.assemblyai.com/v1/speech`, the key in the
 *   `Authorization` header, a JSON body of `text` (at most 5,000 characters),
 *   `voice_id` (aai-montgomery when unset), `model_id` (assemblyai-tts-1-1
 *   when unset), `language` (the English name, lowercase), `sample_rate` and
 *   `encoding`.
 * - `encoding: pcm_mulaw` with `sample_rate: 8000` is exactly what Twilio's
 *   media stream carries, so nothing is resampled here.
 * - The answer is the raw audio, streamed as it is made. 200 means audio
 *   follows; an error before the first audio is an HTTP error with a JSON body.
 *
 * Its WebSocket is not used: a free account may open five a minute, and the
 * HTTP route allows fifty requests, which a call's sentences fit well inside.
 *
 * Each sentence is its own request, sent as soon as it is given, so a second
 * sentence is being made while the first plays; their audio is handed on in
 * the order spoken. A sentence that fails, or has given no audio within
 * `timeoutMs`, is an error for its utterance, and the gateway's own handling
 * of a failed voice applies.
 */

import { Logger } from '@nestjs/common';

import type { CascadeVoice, VoiceCallbacks, VoiceSession } from './voice';

export const DEFAULT_ASSEMBLYAI_VOICE = 'aai-montgomery';
export const DEFAULT_ASSEMBLYAI_VOICE_MODEL = 'assemblyai-tts-1-1';
export const DEFAULT_ASSEMBLYAI_VOICE_URL = 'https://tts.us.assemblyai.com';
/** A sentence with no audio after this long has failed. */
export const DEFAULT_ASSEMBLYAI_VOICE_TIMEOUT_MS = 8_000;
/** The fixed lines are made many at once as the API starts: one refused for the rate is asked for again, this many times. */
const SYNTHESIZE_TRIES = 4;

export interface AssemblyAiVoiceOptions {
  apiKey: string;
  voice?: string;
  model?: string;
  baseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  /** The wait before a refused request is tried again; tests hand in one that does not wait. */
  sleep?: (ms: number) => Promise<void>;
}

/** One sentence of an utterance: its request, and its audio until its turn to play comes. */
interface Sentence {
  abort: AbortController;
  /** Audio that arrived before the sentences ahead of it were done. */
  held: Buffer[];
  done: boolean;
}

interface Utterance {
  sentences: Sentence[];
  ended: boolean;
  gone: boolean;
}

const toError = (error: unknown): Error => (error instanceof Error ? error : new Error(String(error)));

class AssemblyAiSession implements VoiceSession {
  characters = 0;
  private readonly utterances = new Map<string, Utterance>();
  private closed = false;

  constructor(
    private readonly voice: AssemblyAiVoice,
    private readonly callbacks: VoiceCallbacks,
  ) {}

  speak(id: string, text: string): void {
    if (this.closed || !text.trim()) return;
    let utterance = this.utterances.get(id);
    if (utterance?.ended) return;
    if (!utterance) {
      utterance = { sentences: [], ended: false, gone: false };
      this.utterances.set(id, utterance);
    }
    this.characters += text.length;
    const sentence: Sentence = { abort: new AbortController(), held: [], done: false };
    utterance.sentences.push(sentence);
    void this.say(id, utterance, sentence, text);
  }

  end(id: string): void {
    const utterance = this.utterances.get(id);
    if (!utterance) {
      // Nothing was said: it is done as soon as it is ended.
      if (!this.closed) this.callbacks.onDone(id);
      return;
    }
    utterance.ended = true;
    this.advance(id, utterance);
  }

  cancel(id: string): void {
    const utterance = this.utterances.get(id);
    if (!utterance) return;
    this.drop(id, utterance);
    if (!this.closed) this.callbacks.onDone(id);
  }

  close(): void {
    this.closed = true;
    for (const [id, utterance] of this.utterances) this.drop(id, utterance);
  }

  private async say(id: string, utterance: Utterance, sentence: Sentence, text: string): Promise<void> {
    let late = false;
    // No audio by the limit: the sentence has failed. Once audio is coming, the voice is working.
    let timer: NodeJS.Timeout | null = setTimeout(() => {
      late = true;
      sentence.abort.abort();
    }, this.voice.timeoutMs);
    const heard = (): void => {
      if (timer) clearTimeout(timer);
      timer = null;
    };
    try {
      const response = await this.voice.request(text, sentence.abort.signal);
      if (utterance.gone) return;
      for await (const chunk of response) {
        if (utterance.gone) return;
        if (chunk.length === 0) continue;
        heard();
        if (utterance.sentences[0] === sentence) this.callbacks.onAudio(id, chunk);
        else sentence.held.push(chunk);
      }
      if (utterance.gone) return;
      sentence.done = true;
      this.advance(id, utterance);
    } catch (error) {
      if (utterance.gone) return;
      this.drop(id, utterance);
      if (!this.closed) this.callbacks.onError(id, late ? new Error(`The AssemblyAI voice gave no audio in ${this.voice.timeoutMs} ms`) : toError(error));
    } finally {
      heard();
    }
  }

  /** Finished sentences leave the front of the line; the one now first hands on what it held; with none left after `end`, the utterance is done. */
  private advance(id: string, utterance: Utterance): void {
    if (utterance.gone) return;
    while (utterance.sentences[0]?.done) {
      utterance.sentences.shift();
      const next = utterance.sentences[0];
      if (next) {
        for (const audio of next.held) this.callbacks.onAudio(id, audio);
        next.held = [];
      }
    }
    if (utterance.ended && utterance.sentences.length === 0) {
      utterance.gone = true;
      this.utterances.delete(id);
      this.callbacks.onDone(id);
    }
  }

  /** The utterance is over: nothing more of it is handed on, and its requests are let go. */
  private drop(id: string, utterance: Utterance): void {
    utterance.gone = true;
    for (const sentence of utterance.sentences) sentence.abort.abort();
    if (this.utterances.get(id) === utterance) this.utterances.delete(id);
  }
}

export class AssemblyAiVoice implements CascadeVoice {
  readonly name: string;
  readonly timeoutMs: number;
  private readonly voiceId: string;
  private readonly model: string;
  private readonly baseUrl: string;
  private readonly logger = new Logger('AssemblyAiVoice');

  constructor(private readonly options: AssemblyAiVoiceOptions) {
    this.voiceId = options.voice || DEFAULT_ASSEMBLYAI_VOICE;
    this.model = options.model || DEFAULT_ASSEMBLYAI_VOICE_MODEL;
    this.baseUrl = (options.baseUrl || DEFAULT_ASSEMBLYAI_VOICE_URL).replace(/\/+$/, '');
    this.timeoutMs = options.timeoutMs ?? DEFAULT_ASSEMBLYAI_VOICE_TIMEOUT_MS;
    // provider:model:voice, so the fixed lines made in this voice are kept in a directory of their own (`lineVoiceOf`).
    this.name = `assemblyai:${this.model}:${this.voiceId}`;
  }

  private post(text: string, signal?: AbortSignal): Promise<Response> {
    return (this.options.fetchImpl ?? fetch)(`${this.baseUrl}/v1/speech`, {
      method: 'POST',
      signal,
      headers: { Authorization: this.options.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, voice_id: this.voiceId, model_id: this.model, language: 'english', sample_rate: 8000, encoding: 'pcm_mulaw' }),
    });
  }

  private static async refusal(response: Response): Promise<Error> {
    const detail = await response.text().catch(() => '');
    return new Error(`AssemblyAI speech answered ${response.status}: ${detail.slice(0, 300)}`);
  }

  /** One sentence's audio as it streams: 8 kHz μ-law, as asked for. Any other format is refused, never guessed. */
  async request(text: string, signal: AbortSignal): Promise<AsyncIterable<Buffer>> {
    const response = await this.post(text, signal);
    if (response.status !== 200) throw await AssemblyAiVoice.refusal(response);
    const type = (response.headers.get('content-type') ?? '').toLowerCase();
    if (!type.startsWith('audio/pcmu') || !/rate=8000\b/.test(type)) {
      void response.body?.cancel().catch(() => undefined);
      throw new Error(`AssemblyAI speech sent ${type || 'no content type'}, not 8 kHz mu-law`);
    }
    const body = response.body;
    if (!body) throw new Error('AssemblyAI speech sent no audio');
    return (async function* () {
      const reader = body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return;
          if (value?.length) yield Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        }
      } finally {
        void reader.cancel().catch(() => undefined);
      }
    })();
  }

  open(callbacks: VoiceCallbacks): VoiceSession {
    // The connection is opened as the call starts, so the first sentence does not wait for the handshake. Nothing is made, nothing is charged.
    void (this.options.fetchImpl ?? fetch)(`${this.baseUrl}/`, { method: 'HEAD' })
      .then((response) => response.body?.cancel())
      .catch(() => undefined);
    return new AssemblyAiSession(this, callbacks);
  }

  async synthesize(text: string): Promise<Buffer> {
    const sleep = this.options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    for (let attempt = 1; ; attempt += 1) {
      const response = await this.post(text);
      if (response.status === 200) {
        const type = (response.headers.get('content-type') ?? '').toLowerCase();
        if (!type.startsWith('audio/pcmu') || !/rate=8000\b/.test(type)) throw new Error(`AssemblyAI speech sent ${type || 'no content type'}, not 8 kHz mu-law`);
        return Buffer.from(await response.arrayBuffer());
      }
      const error = await AssemblyAiVoice.refusal(response);
      // Too many at once (429) or no room just now (503): the line is asked for again a little later.
      if ((response.status !== 429 && response.status !== 503) || attempt >= SYNTHESIZE_TRIES) throw error;
      const after = Number(response.headers.get('retry-after'));
      const wait = Number.isFinite(after) && after > 0 ? Math.min(after, 60) * 1_000 : 2_000 * 2 ** (attempt - 1);
      this.logger.warn(`${error.message.slice(0, 80)}: asked again in ${wait} ms.`);
      await sleep(wait);
    }
  }
}
