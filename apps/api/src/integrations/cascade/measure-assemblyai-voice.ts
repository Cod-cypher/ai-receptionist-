/**
 * Measures the AssemblyAI voice (CASCADE_VOICE_PROVIDER=assemblyai) through the
 * provider the call uses: time to the first audio and the length of what came.
 *
 *   npx tsx src/integrations/cascade/measure-assemblyai-voice.ts [voice] [out.wav]
 *
 * Needs ASSEMBLYAI_API_KEY in the environment or in the repository's .env. A few cents at most.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { mulawToWav } from './measure-assemblyai-wav';
import { AssemblyAiVoice } from './assemblyai-voice';

function key(): string {
  if (process.env.ASSEMBLYAI_API_KEY) return process.env.ASSEMBLYAI_API_KEY;
  for (const file of [resolve(process.cwd(), '.env'), resolve(process.cwd(), '../../.env'), process.env.ENV_FILE ?? '']) {
    if (!file || !existsSync(file)) continue;
    const line = readFileSync(file, 'utf8').split(/\r?\n/).find((entry) => entry.startsWith('ASSEMBLYAI_API_KEY='));
    const value = line?.slice('ASSEMBLYAI_API_KEY='.length).trim().replace(/^["']|["']$/g, '');
    if (value) return value;
  }
  throw new Error('ASSEMBLYAI_API_KEY is not set');
}

const SENTENCES = ['Thanks for calling. What can I help you with today?', 'Okay, a tow from the Walmart on Fifth Street.', 'The call-out is ninety-five dollars, and a truck is about thirty minutes away.'];

async function main(): Promise<void> {
  const voice = new AssemblyAiVoice({ apiKey: key(), voice: process.argv[2] || undefined });
  console.log(voice.name);
  const all: Buffer[] = [];
  for (const [index, text] of SENTENCES.entries()) {
    const started = Date.now();
    let first = 0;
    let bytes = 0;
    await new Promise<void>((done, fail) => {
      const session = voice.open({
        onAudio: (_id, audio) => {
          if (!first) first = Date.now() - started;
          bytes += audio.length;
          all.push(audio);
        },
        onDone: () => done(),
        onError: (_id, error) => fail(error),
      });
      session.speak(`u${index}`, text);
      session.end(`u${index}`);
    });
    console.log(`${String(first).padStart(5)} ms to first audio, ${(bytes / 8000).toFixed(2)} s of audio in ${Date.now() - started} ms: ${text}`);
  }
  if (process.argv[3]) {
    writeFileSync(process.argv[3], mulawToWav(Buffer.concat(all)));
    console.log(`Saved ${process.argv[3]}`);
  }
}

void main().catch((error: Error) => {
  console.error(error.message);
  process.exit(1);
});
