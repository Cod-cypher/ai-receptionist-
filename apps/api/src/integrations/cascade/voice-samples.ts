/**
 * One receptionist line in each of the voices named, as the caller would hear it (8 kHz mu-law, written as
 * WAV), to choose a voice by ear (brief L). Costs about $0.04 per 1,000 characters.
 *
 *   npx tsx src/integrations/cascade/voice-samples.ts sarah matilda river eric chris
 *
 * The files go to .cache/voice-samples/<voice>.wav (not committed).
 */

import '../../database/load-env';

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { mulawToWav } from '../audio/g711';
import { OpenRouterVoice } from './openrouter-voice';

const LINE = "Thanks for calling Liberty Towing. I'm sorry you're stuck. Where is the car right now?";

async function main(): Promise<void> {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) throw new Error('OPENROUTER_API_KEY is not set.');
  const voices = process.argv.slice(2);
  const dir = join(process.cwd(), '.cache', 'voice-samples');
  mkdirSync(dir, { recursive: true });
  for (const voice of voices) {
    const audio = await new OpenRouterVoice({ apiKey: key, voice }).synthesize(LINE);
    const file = join(dir, `${voice}.wav`);
    writeFileSync(file, mulawToWav(audio));
    console.log(`${voice}: ${(audio.length / 8000).toFixed(1)} s -> ${file}`);
  }
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
