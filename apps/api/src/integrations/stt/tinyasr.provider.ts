/**
 * TinyASR streaming speech recognition, on this machine: no key, no network, no cost per minute.
 *
 * TinyASR (github.com/dkaraush/tinyasr, Apache 2.0) is a Rust library with a C API and no Node binding, so it runs in a
 * small helper process of its own (`tinyasr-stt`, built from tools/tinyasr-stt/tinyasr-stt.c): one per call, fed the
 * call's mu-law audio on its stdin and printing what it hears as JSON lines on its stdout. A helper that dies takes
 * one call's transcript with it and nothing else, and the audio path never blocks on the model.
 *
 * Measured on 40 real caller turns (31 December 2026, the hearing scoreboard's truth): it gets fewer of the important
 * words right than Deepgram Nova-3 (40 of 50 against 44 of 50 on the turns both heard). It is here for free local
 * testing and as a fallback; Deepgram stays the default (CASCADE_STT_PROVIDER).
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';

import { Logger } from '@nestjs/common';

import type { SttHealth, SttProvider, SttResultMeta, SttSession, SttSessionOptions, SttWord } from './stt-provider.interface';

export interface TinyAsrOptions {
  /** The helper program: tinyasr-stt.exe on Windows. */
  binary: string;
  /** The recognizer's model file, unpacked (.tzf, not .tzf.gz). */
  model: string;
  /** Silero VAD (silero_vad.onnx): the one the turn models already use will do. */
  vad: string;
  /** Threads the model may use; one keeps up with a call several times over. */
  threads?: number;
}

/** A word as TinyASR reports it: times in seconds from the start of its session. */
interface TinyWord {
  text: string;
  start: number;
  end: number;
}

type TinyEvent =
  | { type: 'commit'; words: TinyWord[] }
  | { type: 'replace'; words: TinyWord[] }
  | { type: 'partial'; open: TinyWord[]; tail: TinyWord[] }
  | { type: 'eou'; at: number; p: number };

type HelperLine =
  | { type: 'ready'; version: number }
  | { type: 'error'; message: string }
  | { type: 'events'; offset: number; finalize: boolean; events: TinyEvent[] };

/** The frames the helper reads: a type byte, the payload's length, the payload. */
function frame(type: 'A' | 'C' | 'F', payload: Buffer = Buffer.alloc(0)): Buffer {
  const head = Buffer.alloc(5);
  head.write(type, 0, 'latin1');
  head.writeUInt32LE(payload.length, 1);
  return Buffer.concat([head, payload]);
}

/** TinyASR marks a sentence it thinks goes on with "..." on its last word: not something the caller said. */
function textOf(words: readonly TinyWord[]): string {
  return words
    .map((word) => word.text)
    .join(' ')
    .replace(/\.\.\.$/, '')
    .trim();
}

function metaOf(words: readonly TinyWord[], offsetS: number, more: Partial<SttResultMeta>): SttResultMeta {
  const placed: SttWord[] = words.map((word) => ({ word: word.text.replace(/\.\.\.$/, ''), startMs: Math.round((offsetS + word.start) * 1000), endMs: Math.round((offsetS + word.end) * 1000) }));
  const first = placed[0];
  const last = placed[placed.length - 1];
  return { ...(first && last ? { startMs: first.startMs!, endMs: last.endMs! } : {}), words: placed, ...more };
}

class TinyAsrSession implements SttSession {
  readonly reportsOpen = true;
  private readonly logger = new Logger('TinyAsrSession');
  private readonly child: ChildProcessWithoutNullStreams;
  private ready = false;
  private closed = false;
  /** Audio given before the model had loaded: sent the moment it has. */
  private pending: Buffer[] = [];
  private sentBytes = 0;
  private droppedBytes = 0;
  private heardMs: number | null = null;
  /** Whether a running text is on show: the first one after a settled text is where speech began. */
  private speaking = false;

  constructor(
    options: TinyAsrOptions,
    private readonly session: SttSessionOptions,
  ) {
    this.child = spawn(options.binary, [options.model, options.vad, session.language.slice(0, 2) || 'en', String(options.threads ?? 1)], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.child.on('error', (error) => this.fail(new Error(`TinyASR helper did not start (${options.binary}): ${error.message}`)));
    this.child.on('exit', (code) => {
      if (!this.closed && code !== 0) this.fail(new Error(`TinyASR helper exited with code ${code}`));
      this.closed = true;
      this.session.callbacks.onClose?.();
    });
    // A helper that has gone away must not take the server with it on the next write.
    this.child.stdin.on('error', () => undefined);
    this.child.stderr.on('data', (chunk: Buffer) => this.logger.warn(chunk.toString('utf8').trim()));
    createInterface({ input: this.child.stdout }).on('line', (line) => this.onLine(line));

    const terms = [session.vocabularyHint ?? '', ...(session.keyterms ?? [])].filter(Boolean).join(', ');
    if (terms) this.child.stdin.write(frame('C', Buffer.from(terms, 'utf8')));
  }

  private fail(error: Error): void {
    if (this.closed) return;
    this.session.callbacks.onError(error);
  }

  private onLine(line: string): void {
    let message: HelperLine;
    try {
      message = JSON.parse(line) as HelperLine;
    } catch {
      this.logger.warn(`Unreadable line from the TinyASR helper: ${line.slice(0, 120)}`);
      return;
    }
    if (message.type === 'ready') {
      this.ready = true;
      this.session.callbacks.onOpen?.({ openedAt: Date.now() });
      for (const chunk of this.pending.splice(0)) this.send(chunk);
      return;
    }
    if (message.type === 'error') return this.fail(new Error(`TinyASR: ${message.message}`));
    for (const event of message.events) this.onEvent(event, message.offset, message.finalize);
  }

  private onEvent(event: TinyEvent, offsetS: number, fromFinalize: boolean): void {
    const callbacks = this.session.callbacks;
    if (event.type === 'partial') {
      const words = [...event.open, ...event.tail];
      const text = textOf(words);
      if (!text) return;
      const meta = metaOf(words, offsetS, { isFinal: false });
      if (!this.speaking) {
        this.speaking = true;
        callbacks.onSpeechStarted?.(typeof meta.startMs === 'number' ? { atMs: meta.startMs } : undefined);
      }
      this.heard(meta);
      callbacks.onInterimTranscript?.(text, meta);
      return;
    }
    if (event.type === 'commit') {
      const text = textOf(event.words);
      if (!text) return;
      // TinyASR settles a sentence when it takes it to have ended: settled and final are one moment here.
      const meta = metaOf(event.words, offsetS, { isFinal: true, speechFinal: true, ...(fromFinalize ? { fromFinalize: true } : {}), ...(this.droppedBytes ? { droppedMs: this.droppedBytes / 8 } : {}) });
      this.speaking = false;
      this.heard(meta);
      callbacks.onSettledSegment?.(text, meta);
      callbacks.onFinalTranscript(text, undefined, meta);
      callbacks.onUtteranceEnd?.(typeof meta.endMs === 'number' ? { atMs: meta.endMs } : undefined);
    }
    // 'eou' (its own guess that the turn has ended) and 'replace' (paragraphs, not loaded) are not used: the gateway ends turns itself.
  }

  private heard(meta: SttResultMeta): void {
    if (typeof meta.endMs === 'number') this.heardMs = Math.max(this.heardMs ?? 0, meta.endMs);
  }

  private send(chunk: Buffer): void {
    if (this.closed || this.child.stdin.destroyed) {
      this.droppedBytes += chunk.length;
      return;
    }
    this.child.stdin.write(frame('A', chunk));
    this.sentBytes += chunk.length;
  }

  write(chunk: Buffer): void {
    if (this.closed) return;
    if (this.ready) return this.send(chunk);
    // Bounded, as Deepgram's is: a helper that never loads must not grow this without limit.
    if (this.pending.length < 500) this.pending.push(chunk);
    else this.droppedBytes += chunk.length;
  }

  finalize(): void {
    if (this.ready && !this.closed && !this.child.stdin.destroyed) this.child.stdin.write(frame('F'));
  }

  health(): SttHealth {
    const sentMs = this.sentBytes / 8;
    return {
      backlogBytes: this.ready ? this.child.stdin.writableLength : null,
      sentMs,
      heardMs: this.heardMs,
      // It reports only when there are words, so silence is not falling behind: the pipe's backlog is what shows a stall.
      behindMs: this.ready ? this.child.stdin.writableLength / 8 : null,
      ready: this.ready && this.pending.length === 0,
    };
  }

  /** Ends the input: the helper settles what is left, says so, and exits. */
  async finish(): Promise<void> {
    if (this.closed || this.child.stdin.destroyed) return;
    await new Promise<void>((resolve) => {
      this.child.once('exit', () => resolve());
      this.child.stdin.end();
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.child.kill();
  }
}

export class TinyAsrSttProvider implements SttProvider {
  readonly name = 'tinyasr';

  constructor(private readonly options: TinyAsrOptions) {}

  async open(sessionOptions: SttSessionOptions): Promise<SttSession> {
    return new TinyAsrSession(this.options, sessionOptions);
  }
}
