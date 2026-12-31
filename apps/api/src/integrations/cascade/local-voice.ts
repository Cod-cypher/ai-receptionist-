/**
 * The cascade pipeline's voice from a speech engine on this computer
 * (CASCADE_VOICE_PROVIDER=local): an open model, no account and no charge,
 * for testing. The paid voices (openrouter, elevenlabs) are untouched, and
 * going back to one is the one setting.
 *
 * The engine is not in this process. A small helper (scripts/local-voice/server.py)
 * runs it behind HTTP on 127.0.0.1, started with the API and stopped with it
 * (`LocalVoiceHelper`); this file only asks it for sentences. So the engine is
 * the helper's setting (LOCAL_VOICE_ENGINE): Kokoro (the default: the more
 * natural voice, for a machine with a graphics card or a strong processor) or
 * Piper (plainer, fast on a laptop processor), and nothing here knows which.
 *
 *   POST /speak {"text"} -> 16-bit little-endian mono PCM, streamed a sentence
 *   at a time, `Content-Type: audio/pcm;rate=<24000|22050>;channels=1`
 *   GET /health -> 200 once the model is loaded
 *
 * One sentence is asked for at a time, in the order spoken: the engine uses
 * every core while it works, so two at once would both start later. A slow
 * engine (Kokoro on a four-core laptop makes audio about as slowly as it is
 * spoken) therefore plays late but in order. A sentence that fails, or has
 * given no audio within `timeoutMs`, is an error for its utterance, and the
 * gateway's own handling of a failed voice applies. Cancelling stops the
 * audio at once; the helper finishes the sentence it is on (the engine cannot
 * be stopped mid-sentence) before it starts the next one asked for.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { request as httpRequest, Agent, type IncomingMessage } from 'node:http';
import { dirname, join, resolve } from 'node:path';

import { Logger } from '@nestjs/common';

import { Pcm22kToMulaw8k, Pcm24kToMulaw8k } from '../audio/g711';
import type { SpeechResponse } from './openrouter-voice';
import type { CascadeVoice, VoiceCallbacks, VoiceSession } from './voice';

export type LocalVoiceEngine = 'kokoro' | 'piper';

/** Kokoro's standard American English woman. */
export const DEFAULT_KOKORO_VOICE = 'af_heart';
/**
 * Piper's voice when none is named: an American English woman trained from scratch on the LJ Speech dataset, which is
 * public domain (its model card: https://huggingface.co/rhasspy/piper-voices/blob/main/en/en_US/ljspeech/medium/MODEL_CARD,
 * read 31 December 2026). Not every Piper voice is free to use: hfc_female is non-commercial, lessac is research-only.
 */
export const DEFAULT_PIPER_VOICE = 'en_US-ljspeech-medium';
export const DEFAULT_LOCAL_VOICE_PORT = 5055;
/** Where the helper's virtual environment (`venv`) and each engine's model files (`kokoro`, `piper`) are when LOCAL_VOICE_DIR is not set. Never in git. */
export const DEFAULT_LOCAL_VOICE_DIR = 'D:/ai-models';
/**
 * A sentence with no audio after this long has failed. Generous: Kokoro on a laptop processor takes 1.5 s for a short
 * sentence and 4 s for a long one, more while the helper finishes a sentence nobody is waiting for.
 */
export const DEFAULT_LOCAL_VOICE_TIMEOUT_MS = 15_000;
/** The helper loads its model and says a sentence before it answers: this long is allowed for it. */
const HELPER_START_MS = 120_000;

export function defaultLocalVoice(engine: LocalVoiceEngine): string {
  return engine === 'piper' ? DEFAULT_PIPER_VOICE : DEFAULT_KOKORO_VOICE;
}

/** Sends one sentence to the helper: the default goes over HTTP to 127.0.0.1; tests hand in a fake. */
export type LocalSpeechPost = (text: string, signal: AbortSignal) => Promise<SpeechResponse>;

export interface LocalVoiceOptions {
  engine?: LocalVoiceEngine;
  voice?: string;
  /** The helper's address. Only this computer: anything else is refused. */
  baseUrl?: string;
  post?: LocalSpeechPost;
  /** Settles when the helper answers (or rejects when it could not be started): every request waits for it. */
  ready?: Promise<void>;
  timeoutMs?: number;
  /** Stops the helper, when this voice started it. */
  stop?: () => void;
}

/** The address must be this computer's own: the helper has no key, and a call's words go to it. */
export function localOnly(baseUrl: string): string {
  const host = new URL(baseUrl).hostname.replace(/^\[|\]$/g, '');
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') throw new Error(`The local voice only talks to this computer (127.0.0.1), not ${host}`);
  return baseUrl.replace(/\/+$/, '');
}

export class LocalVoice implements CascadeVoice {
  readonly name: string;
  readonly timeoutMs: number;
  private readonly post: LocalSpeechPost;
  private readonly ready: Promise<void>;
  private readonly stop: (() => void) | undefined;

  constructor(options: LocalVoiceOptions = {}) {
    const engine = options.engine ?? 'kokoro';
    // provider:model:voice, so the fixed lines made in this voice are kept in a directory of their own (`lineVoiceOf`).
    this.name = `local:${engine}:${options.voice || defaultLocalVoice(engine)}`;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_LOCAL_VOICE_TIMEOUT_MS;
    this.post = options.post ?? httpPost(`${localOnly(options.baseUrl ?? `http://127.0.0.1:${DEFAULT_LOCAL_VOICE_PORT}`)}/speak`);
    this.ready = options.ready ?? Promise.resolve();
    // A helper that never starts is each request's error, not an unhandled one here.
    this.ready.catch(() => undefined);
    this.stop = options.stop;
  }

  /** One sentence's response, once the helper is up. */
  async ask(text: string, signal: AbortSignal): Promise<SpeechResponse> {
    await this.ready;
    return this.post(text, signal);
  }

  open(callbacks: VoiceCallbacks): VoiceSession {
    return new LocalSession(this, callbacks);
  }

  async synthesize(text: string): Promise<Buffer> {
    const abort = new AbortController();
    const response = await this.ask(text, abort.signal);
    const converter = converterFor(response);
    const parts: Buffer[] = [];
    for await (const chunk of response.body) parts.push(converter.push(chunk));
    parts.push(converter.flush());
    return Buffer.concat(parts);
  }

  /** Nest calls this as the API closes. */
  onModuleDestroy(): void {
    this.stop?.();
  }
}

interface Sentence {
  id: string;
  utterance: Utterance;
  text: string;
}

interface Utterance {
  /** Sentences asked for and not yet finished. */
  left: number;
  ended: boolean;
  gone: boolean;
}

class LocalSession implements VoiceSession {
  characters = 0;
  private readonly utterances = new Map<string, Utterance>();
  private readonly queue: Sentence[] = [];
  /** The sentence being made, and how to stop waiting for it. */
  private current: { sentence: Sentence; abort: AbortController } | null = null;
  private closed = false;

  constructor(
    private readonly voice: LocalVoice,
    private readonly callbacks: VoiceCallbacks,
  ) {}

  speak(id: string, text: string): void {
    if (this.closed || !text.trim()) return;
    this.characters += text.length;
    let utterance = this.utterances.get(id);
    if (!utterance || utterance.gone) {
      utterance = { left: 0, ended: false, gone: false };
      this.utterances.set(id, utterance);
    }
    utterance.left += 1;
    this.queue.push({ id, utterance, text });
    void this.pump();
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
    for (const [id, utterance] of this.utterances) this.drop(id, utterance);
    this.queue.length = 0;
  }

  /** The sentences one after another, in the order asked for: the audio of each handed on as it comes. */
  private async pump(): Promise<void> {
    if (this.current) return;
    for (;;) {
      const sentence = this.queue.shift();
      if (!sentence) return;
      if (sentence.utterance.gone) continue;
      const abort = new AbortController();
      this.current = { sentence, abort };
      try {
        await this.say(sentence, abort);
      } finally {
        this.current = null;
      }
    }
  }

  private async say(sentence: Sentence, abort: AbortController): Promise<void> {
    const { id, utterance } = sentence;
    let late = false;
    // No audio by the limit: the sentence has failed. Once audio is coming, the engine is working, however slowly.
    let timer: NodeJS.Timeout | null = setTimeout(() => {
      late = true;
      abort.abort();
    }, this.voice.timeoutMs);
    const heard = (): void => {
      if (timer) clearTimeout(timer);
      timer = null;
    };
    try {
      const response = await this.voice.ask(sentence.text, abort.signal);
      if (utterance.gone) return;
      const converter = converterFor(response);
      for await (const chunk of response.body) {
        if (utterance.gone) return;
        const audio = converter.push(chunk);
        if (audio.length === 0) continue;
        heard();
        this.callbacks.onAudio(id, audio);
      }
      if (utterance.gone) return;
      const tail = converter.flush();
      if (tail.length > 0) this.callbacks.onAudio(id, tail);
      utterance.left -= 1;
      this.doneIfOver(id, utterance);
    } catch (error) {
      if (utterance.gone) return;
      this.drop(id, utterance);
      this.callbacks.onError(id, late ? new Error(`The local voice gave no audio in ${this.voice.timeoutMs} ms`) : error instanceof Error ? error : new Error(String(error)));
    } finally {
      heard();
    }
  }

  private doneIfOver(id: string, utterance: Utterance): void {
    if (!utterance.ended || utterance.left > 0 || utterance.gone) return;
    utterance.gone = true;
    this.utterances.delete(id);
    this.callbacks.onDone(id);
  }

  /** The utterance is over: nothing more of it is handed on, and the sentence being made for it is let go. */
  private drop(id: string, utterance: Utterance): void {
    utterance.gone = true;
    if (this.current?.sentence.utterance === utterance) this.current.abort.abort();
    if (this.utterances.get(id) === utterance) this.utterances.delete(id);
  }
}

interface Converter {
  push(chunk: Buffer): Buffer;
  flush(): Buffer;
}

/** The converter for a response: 16-bit PCM at 24 kHz (Kokoro) or 22.05 kHz (Piper) to 8 kHz μ-law. Anything else is refused, never guessed. */
function converterFor(response: SpeechResponse): Converter {
  if (response.status !== 200) throw new Error(`The local voice answered ${response.status}`);
  const type = response.contentType.toLowerCase();
  if (!type.startsWith('audio/pcm')) throw new Error(`The local voice sent ${response.contentType || 'no content type'}, not PCM`);
  const rate = Number(/rate=(\d+)/.exec(type)?.[1]);
  if (rate === 24_000) {
    const converter = new Pcm24kToMulaw8k();
    return { push: (chunk) => converter.push(chunk), flush: () => Buffer.alloc(0) };
  }
  if (rate === 22_050) return new Pcm22kToMulaw8k();
  throw new Error(`The local voice sent PCM at ${rate || 'no stated rate'}; only 24000 and 22050 Hz are converted`);
}

function httpPost(url: string): LocalSpeechPost {
  const agent = new Agent({ keepAlive: true, maxSockets: 4 });
  return (text, signal) =>
    new Promise<SpeechResponse>((resolvePost, reject) => {
      const payload = JSON.stringify({ text });
      const req = httpRequest(url, { method: 'POST', agent, signal, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } }, (res: IncomingMessage) => {
        const status = res.statusCode ?? 0;
        if (status !== 200) {
          res.resume();
          reject(new Error(`The local voice answered ${status}${res.statusMessage ? `: ${res.statusMessage}` : ''}`));
          return;
        }
        resolvePost({ status, contentType: String(res.headers['content-type'] ?? ''), body: res });
      });
      req.on('error', reject);
      req.end(payload);
    });
}

/* -------------------------------------------------------------------------- */
/*  The helper process                                                        */
/* -------------------------------------------------------------------------- */

export interface LocalVoiceHelperOptions {
  engine: LocalVoiceEngine;
  voice: string;
  /** Holds `venv` (the helper's Python environment) and a directory of model files for each engine (`kokoro`, `piper`). */
  dir: string;
  port: number;
  /** The Python that runs the helper, when not the one in `<dir>/venv`. */
  python?: string;
  /** Processor threads for the model (Kokoro); not set leaves it to the engine. */
  threads?: number;
  /** The helper script, when not found from the working directory. */
  script?: string;
}

/** `scripts/local-voice/server.py`, looked for from the working directory upwards (the API runs from the repository or from apps/api). */
export function findHelperScript(from = process.cwd()): string | null {
  let at = resolve(from);
  for (let up = 0; up < 5; up += 1) {
    const candidate = join(at, 'scripts', 'local-voice', 'server.py');
    if (existsSync(candidate)) return candidate;
    const parent = dirname(at);
    if (parent === at) break;
    at = parent;
  }
  return null;
}

/** The Python in the helper's own environment. */
export function helperPython(dir: string, platform = process.platform): string {
  return platform === 'win32' ? join(dir, 'venv', 'Scripts', 'python.exe') : join(dir, 'venv', 'bin', 'python');
}

/** The helper's command line: what it is told, and nothing of a call. */
export function helperArguments(script: string, options: LocalVoiceHelperOptions): string[] {
  return [script, '--engine', options.engine, '--voice', options.voice, '--models', join(options.dir, options.engine), '--port', String(options.port), ...(options.threads ? ['--threads', String(options.threads)] : [])];
}

/**
 * The helper, started and stopped with the API. Its standard input is a pipe
 * held open by this process: the helper leaves when it closes, so it is gone
 * with the API however the API ends, a crash included.
 */
export class LocalVoiceHelper {
  private child: ChildProcess | null = null;
  private readonly logger = new Logger('LocalVoiceHelper');

  constructor(private readonly options: LocalVoiceHelperOptions) {}

  /** Starts the helper. Settles when it answers; rejects when it cannot be started or leaves first. */
  start(): Promise<void> {
    const script = this.options.script ?? findHelperScript();
    if (!script) return Promise.reject(new Error('The local voice helper (scripts/local-voice/server.py) was not found'));
    const python = this.options.python || helperPython(this.options.dir);
    if (!existsSync(python)) return Promise.reject(new Error(`No Python for the local voice at ${python}: see scripts/local-voice/requirements.txt`));
    const startedAt = Date.now();
    const child = spawn(python, helperArguments(script, this.options), { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.child = child;
    const said = (data: Buffer): void => {
      for (const line of data.toString('utf8').split(/\r?\n/)) if (line.trim()) this.logger.log(line.trim());
    };
    child.stdout?.on('data', said);
    child.stderr?.on('data', said);
    process.once('exit', () => this.stop());
    return new Promise<void>((resolveStart, reject) => {
      let settled = false;
      const settle = (error?: Error): void => {
        if (settled) return;
        settled = true;
        clearInterval(poll);
        if (error) reject(error);
        else resolveStart();
      };
      child.once('error', (error) => settle(new Error(`The local voice helper could not be started: ${error.message}`)));
      child.once('exit', (code) => {
        this.child = null;
        settle(new Error(`The local voice helper left before it was ready (exit ${code ?? 'by signal'})`));
      });
      const poll = setInterval(() => {
        if (Date.now() - startedAt > HELPER_START_MS) {
          settle(new Error(`The local voice helper did not answer in ${HELPER_START_MS / 1000} s`));
          this.stop();
          return;
        }
        const req = httpRequest(`http://127.0.0.1:${this.options.port}/health`, { method: 'GET' }, (res) => {
          res.resume();
          if (res.statusCode === 200) {
            this.logger.log(`The local voice (${this.options.engine}, ${this.options.voice}) is ready after ${((Date.now() - startedAt) / 1000).toFixed(1)} s.`);
            settle();
          }
        });
        req.on('error', () => undefined);
        req.setTimeout(1_000, () => req.destroy());
        req.end();
      }, 500);
      poll.unref?.();
    });
  }

  stop(): void {
    const child = this.child;
    this.child = null;
    if (!child) return;
    child.stdin?.end();
    child.kill();
  }
}
