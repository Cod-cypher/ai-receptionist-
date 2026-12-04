/**
 * Measures Deepgram's streaming voice (Aura-2) from this machine, beside nothing else: the 20 receptionist lines of
 * `measure-voices.ts`, one at a time on one warm WebSocket (as a call would hold it), each sent as `Speak` then
 * `Flush`, timed to its first audio and to Deepgram's `Flushed`. Phone audio is asked for directly (8 kHz mu-law),
 * so nothing is converted. Measure only: the call's voice is not changed (LONG RUN item 20).
 *
 * Then one line in each of three Aura-2 voices, written beside the existing samples in .cache/voice-samples/
 * (aura-<voice>.wav), to hear it.
 *
 *   npx tsx src/integrations/cascade/measure-aura.ts [model, default aura-2-thalia-en]
 *
 * DEEPGRAM_API_KEY from .env. Aura-2 costs $0.030 per 1,000 characters: about 3 US cents a run.
 */

import '../../database/load-env';

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import WebSocket from 'ws';

import { mulawToWav } from '../audio/g711';
import { VOICE_LINES } from './voice-lines';

const SPEAK_URL = 'wss://api.deepgram.com/v1/speak';
const SAMPLE_LINE = "Thanks for calling Liberty Towing. I'm sorry you're stuck. Where is the car right now?";
const SAMPLE_VOICES = ['aura-2-thalia-en', 'aura-2-andromeda-en', 'aura-2-helena-en'] as const;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function stats(values: number[]): { median: number; p90: number } {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)]!;
  return { median: Math.round(at(0.5)), p90: Math.round(at(0.9)) };
}

/** One warm connection to Aura-2, saying one line at a time. */
class AuraSocket {
  private socket!: WebSocket;
  private onAudio: ((audio: Buffer) => void) | null = null;
  private onFlushed: (() => void) | null = null;

  constructor(
    private readonly key: string,
    private readonly model: string,
  ) {}

  async open(): Promise<void> {
    const url = `${SPEAK_URL}?model=${encodeURIComponent(this.model)}&encoding=mulaw&sample_rate=8000`;
    this.socket = new WebSocket(url, { headers: { Authorization: `Token ${this.key}` } });
    this.socket.on('message', (data, binary) => {
      if (binary) return this.onAudio?.(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer));
      const message = JSON.parse(String(data)) as { type?: string; description?: string };
      if (message.type === 'Flushed') this.onFlushed?.();
      else if (message.type === 'Error' || message.type === 'Warning') console.log(`  Deepgram ${message.type}: ${message.description ?? ''}`);
    });
    await new Promise<void>((resolve, reject) => {
      this.socket.once('open', () => resolve());
      this.socket.once('error', reject);
      this.socket.once('unexpected-response', (_request, response) => reject(new Error(`Deepgram refused the connection: ${response.statusCode}`)));
    });
  }

  /** Says a line: when its first audio came, when Deepgram said it was all sent, and the audio. */
  say(text: string): Promise<{ firstMs: number | null; wholeMs: number; audio: Buffer }> {
    const chunks: Buffer[] = [];
    const sentAt = performance.now();
    let firstAt: number | null = null;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`no Flushed for "${text}" in 10 s`)), 10_000);
      this.onAudio = (audio) => {
        firstAt ??= performance.now();
        chunks.push(audio);
      };
      this.onFlushed = () => {
        clearTimeout(timeout);
        resolve({ firstMs: firstAt === null ? null : firstAt - sentAt, wholeMs: performance.now() - sentAt, audio: Buffer.concat(chunks) });
      };
      this.socket.send(JSON.stringify({ type: 'Speak', text }));
      this.socket.send(JSON.stringify({ type: 'Flush' }));
    });
  }

  close(): void {
    try {
      this.socket.send(JSON.stringify({ type: 'Close' }));
    } catch {
      // Already closed.
    }
    this.socket.close();
  }
}

async function main(): Promise<void> {
  const key = process.env.DEEPGRAM_API_KEY;
  if (!key) throw new Error('DEEPGRAM_API_KEY is not set.');
  const model = process.argv[2] ?? SAMPLE_VOICES[0];

  const aura = new AuraSocket(key, model);
  await aura.open();
  // As on a call: the connection opens with the stream, and the greeting plays from the recordings meanwhile.
  await sleep(1_500);
  const first: number[] = [];
  const whole: number[] = [];
  let characters = 0;
  let failures = 0;
  for (const line of VOICE_LINES) {
    characters += line.length;
    try {
      const said = await aura.say(line);
      if (said.firstMs === null) failures += 1;
      else first.push(said.firstMs);
      whole.push(said.wholeMs);
    } catch (error) {
      failures += 1;
      console.log(`  failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    // A caller's turn between replies: the connection idles, as on a call.
    await sleep(1_000);
  }
  aura.close();
  const a = stats(first);
  const b = stats(whole);
  console.log(
    `${model}: first audio median ${a.median} ms, p90 ${a.p90} ms; whole sentence median ${b.median} ms, p90 ${b.p90} ms; ` +
      `${first.length}/${VOICE_LINES.length} spoken, ${failures} failed; ${characters} characters (about $${((characters / 1000) * 0.03).toFixed(4)})`,
  );

  const dir = join(process.cwd(), '.cache', 'voice-samples');
  mkdirSync(dir, { recursive: true });
  for (const voice of SAMPLE_VOICES) {
    const socket = new AuraSocket(key, voice);
    await socket.open();
    const said = await socket.say(SAMPLE_LINE);
    socket.close();
    const file = join(dir, `aura-${voice.replace(/^aura-2-|-en$/g, '')}.wav`);
    writeFileSync(file, mulawToWav(said.audio));
    console.log(`${voice}: ${(said.audio.length / 8000).toFixed(1)} s -> ${file}`);
  }
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
