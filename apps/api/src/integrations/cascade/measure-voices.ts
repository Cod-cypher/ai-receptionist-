/**
 * Measures the cascade voice through OpenRouter from this machine: for each
 * speech model, 20 receptionist sentences one at a time on a warm session
 * (as on a call), the time from the sentence to its first audio and to its
 * end, and what OpenRouter charged (looked up by each request's generation
 * id). Costs about 4 US cents per model at ElevenLabs Flash prices.
 *
 *   npx tsx src/integrations/cascade/measure-voices.ts elevenlabs/eleven-flash-v2.5 elevenlabs/eleven-flash-v2
 *   CASCADE_VOICE_ID=sarah (default)
 */

import '../../database/load-env';

import { Logger } from '@nestjs/common';

import { OpenRouterVoice, type SpeechResponse } from './openrouter-voice';

export const VOICE_LINES: readonly string[] = [
  'Got it. Where is the car right now?',
  'Thanks. What kind of car is it?',
  'Okay. Is it able to move at all, or does it need to be towed?',
  'And who am I speaking with?',
  'Is this the best number to reach you on?',
  "I don't have an arrival time from here, but the team will call you with one.",
  "You're right. What's the make and model?",
  'Sure, take your time.',
  'Yes, I can hear you. Where are you?',
  'Thanks, Michael. What year is the Corolla?',
  'A tow for the 2016 Honda Civic at 3114 Holloway Street. Did I get all that right?',
  'Okay. What should I change?',
  'Still there?',
  "Sorry, I didn't catch that. Could you say it again?",
  "So the team can find you. What's the nearest cross street?",
  "Got it. What's wrong with it?",
  'Are you somewhere safe, away from traffic?',
  "You're all set. The towing team will give you a call. Take care.",
  'Is it a tow you need, or something else?',
  'Okay. Someone from the towing team will call you back shortly. Goodbye.',
];

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function stats(values: number[]): { median: number; p90: number } {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)]!;
  return { median: Math.round(at(0.5)), p90: Math.round(at(0.9)) };
}

async function costOf(apiKey: string, ids: string[]): Promise<number | null> {
  let total = 0;
  for (const id of ids) {
    let cost: number | null = null;
    for (let attempt = 0; attempt < 6 && cost === null; attempt += 1) {
      const response = await fetch(`https://openrouter.ai/api/v1/generation?id=${encodeURIComponent(id)}`, { headers: { Authorization: `Bearer ${apiKey}` } });
      if (response.ok) {
        const body = (await response.json()) as { data?: { total_cost?: number } };
        if (typeof body.data?.total_cost === 'number') cost = body.data.total_cost;
      }
      if (cost === null) await sleep(1_500);
    }
    if (cost === null) return null;
    total += cost;
  }
  return total;
}

async function measure(model: string, apiKey: string): Promise<void> {
  const ids: string[] = [];
  const voice = new OpenRouterVoice({ apiKey, model, voice: process.env.CASCADE_VOICE_ID || undefined, onResponse: (_text, response: SpeechResponse) => response.generationId && ids.push(response.generationId) });
  const first: number[] = [];
  const whole: number[] = [];
  let characters = 0;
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
  // As on a call: the session opens with the stream, and the greeting plays from the recordings while it warms.
  await sleep(1_500);
  for (const [i, line] of VOICE_LINES.entries()) {
    firstAt = 0;
    characters += line.length;
    const done = new Promise<void>((resolve) => (resolveDone = resolve));
    sentAt = performance.now();
    session.speak(`m${i}`, line);
    session.end(`m${i}`);
    await done;
    if (firstAt) {
      first.push(firstAt - sentAt);
      whole.push(performance.now() - sentAt);
    }
    // A caller's turn between replies: the connection idles, as on a call.
    await sleep(1_000);
  }
  session.close();
  const cost = await costOf(apiKey, ids);
  const a = stats(first);
  const b = stats(whole);
  console.log(
    `${model} (${voice.name.split(':').at(-1)}): first audio median ${a.median} ms, p90 ${a.p90} ms; whole sentence median ${b.median} ms, p90 ${b.p90} ms; ` +
      `${first.length}/${VOICE_LINES.length} spoken, ${failures} failed; ${characters} characters, charged ${cost === null ? 'unknown' : `$${cost.toFixed(4)} ($${((cost / characters) * 1000).toFixed(4)} per 1,000 characters)`}`,
  );
}

async function main(): Promise<void> {
  Logger.overrideLogger(['error']);
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) throw new Error('OPENROUTER_API_KEY is not set');
  const models = process.argv.slice(2);
  for (const model of models.length > 0 ? models : ['elevenlabs/eleven-flash-v2.5']) await measure(model, apiKey);
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
