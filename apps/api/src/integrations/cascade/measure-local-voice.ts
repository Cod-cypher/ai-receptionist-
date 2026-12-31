/**
 * Measures the local test voice (CASCADE_VOICE_PROVIDER=local) through the
 * provider the API uses, on this machine. No account and no charge.
 *
 * 1. The fixed lines the API records at its first start in a voice, made
 *    through the LineBank (kept nowhere: this is the time a first start takes).
 * 2. Twenty receptionist sentences one at a time on a session, as on a call:
 *    the time from the sentence to its first audio and to its end.
 *
 *   npx tsx src/integrations/cascade/measure-local-voice.ts [kokoro|piper] [--no-lines]
 *   LOCAL_VOICE_NAME, LOCAL_VOICE_DIR, LOCAL_VOICE_PORT, LOCAL_VOICE_THREADS as for the API.
 */

import { Logger } from '@nestjs/common';

import { FILLER_LINES } from '../realtime/filler-bank';
import { NOT_CAUGHT_LINE, SILENCE_CHECK_LINE } from '../realtime/spoken-lines';
import { CLERK_LINES } from './cascade-constants';
import { ACK_LINES, FIXED_LINES, HOLD_LINES } from './cascade-prompt';
import { GO_ON_LINE } from './fragments';
import { LineBank } from './line-bank';
import { DEFAULT_LOCAL_VOICE_DIR, DEFAULT_LOCAL_VOICE_PORT, LocalVoice, LocalVoiceHelper, defaultLocalVoice, type LocalVoiceEngine } from './local-voice';
import { VOICE_LINES } from './voice-lines';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function stats(values: number[]): { median: number; p90: number } {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)]!;
  return { median: Math.round(at(0.5)), p90: Math.round(at(0.9)) };
}

async function main(): Promise<void> {
  Logger.overrideLogger(['error']);
  const engine = (process.argv[2] === 'piper' || process.argv[2] === 'kokoro' ? process.argv[2] : process.env.LOCAL_VOICE_ENGINE || 'kokoro') as LocalVoiceEngine;
  const name = process.env.LOCAL_VOICE_NAME || defaultLocalVoice(engine);
  const port = Number(process.env.LOCAL_VOICE_PORT) || DEFAULT_LOCAL_VOICE_PORT;
  const threads = Number(process.env.LOCAL_VOICE_THREADS) || undefined;
  const helper = new LocalVoiceHelper({ engine, voice: name, dir: process.env.LOCAL_VOICE_DIR || DEFAULT_LOCAL_VOICE_DIR, port, ...(threads ? { threads } : {}) });
  const startedAt = performance.now();
  const ready = helper.start();
  const voice = new LocalVoice({ engine, voice: name, baseUrl: `http://127.0.0.1:${port}`, ready, stop: () => helper.stop() });
  try {
    await ready;
    console.log(`${voice.name}: the helper was ready after ${((performance.now() - startedAt) / 1000).toFixed(1)} s`);

    if (!process.argv.includes('--no-lines')) {
      const lines = [...new Set([...FIXED_LINES, SILENCE_CHECK_LINE, NOT_CAUGHT_LINE, GO_ON_LINE, ...ACK_LINES, ...HOLD_LINES, ...Object.values(FILLER_LINES).flat(), ...CLERK_LINES])];
      const bank = new LineBank(voice, null);
      const from = performance.now();
      await bank.make(lines);
      const made = lines.filter((line) => bank.has(line));
      const seconds = made.reduce((sum, line) => sum + bank.get(line)!.length / 8_000, 0);
      console.log(`fixed lines: ${made.length}/${lines.length} made in ${((performance.now() - from) / 1000).toFixed(1)} s (${seconds.toFixed(0)} s of audio, ${lines.reduce((sum, line) => sum + line.length, 0)} characters)`);
    }

    const first: number[] = [];
    const whole: number[] = [];
    let failures = 0;
    let sentAt = 0;
    let firstAt = 0;
    let resolveDone: (() => void) | null = null;
    const session = voice.open({
      onAudio: () => {
        if (!firstAt) firstAt = performance.now();
      },
      onDone: () => resolveDone?.(),
      onError: (_id, error) => {
        failures += 1;
        console.log(`  failed: ${error.message}`);
        resolveDone?.();
      },
    });
    for (const [i, line] of VOICE_LINES.entries()) {
      firstAt = 0;
      const done = new Promise<void>((resolve) => (resolveDone = resolve));
      sentAt = performance.now();
      session.speak(`m${i}`, line);
      session.end(`m${i}`);
      await done;
      if (firstAt) {
        first.push(firstAt - sentAt);
        whole.push(performance.now() - sentAt);
      }
      // A caller's turn between replies.
      await sleep(300);
    }
    session.close();
    const a = stats(first);
    const b = stats(whole);
    console.log(`${voice.name}: first audio median ${a.median} ms, p90 ${a.p90} ms; whole line median ${b.median} ms, p90 ${b.p90} ms; ${first.length}/${VOICE_LINES.length} spoken, ${failures} failed`);
  } finally {
    helper.stop();
  }
}

void main().then(
  () => process.exit(0),
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  },
);
