/**
 * A paid experiment against OpenAI's realtime API, run by hand and only when
 * asked for: what the service does with the things predictive response
 * generation leans on (the plan's step 3). About 60 s of audio in and a
 * handful of one-sentence replies out, on the mini model: a few cents.
 *
 *   npx tsx src/integrations/realtime/realtime-predict-probe.ts <journal.jsonl> [turn a] [turn b]
 *
 * The caller audio is a recorded call's own (CALL_JOURNAL_AUDIO), two of its
 * turns. Nothing is written anywhere; it prints what it saw.
 *
 *   A  a reply outside the conversation, asked for BEFORE the turn is
 *      committed, from text of ours: does it work, do the session's
 *      instructions apply, how fast is it, what does it cost
 *   B  the same from audio of ours (`input_audio`)
 *   C  the same with a reference to an item of the conversation
 *   D  one outside the conversation while one inside it is being made
 *   E  cancelling one by its id: what comes back, what is billed
 *   F  the reply added afterwards as assistant text: is it taken as said
 *   G  a second utterance 300 / 500 / 700 / 1000 ms after the first: one
 *      item of the conversation, or two
 */

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { parse } from 'dotenv';
import WebSocket from 'ws';

import { parseJournal } from './journal/call-journal';
import { callerTurns, mulawOfWav, turnAudio } from './journal/caller-audio';
import { frameRms } from '../audio/speech-gauge';
import { audioFileOf } from './journal/file-sink';

const env = (() => {
  const file = [resolve(process.cwd(), '.env'), resolve(process.cwd(), '../../.env')].find((path) => existsSync(path));
  const fromFile = file ? parse(readFileSync(file)) : {};
  return (name: string) => process.env[name]?.trim() || fromFile[name]?.trim() || undefined;
})();

const [journalFile, turnA = '2', turnB = '9'] = process.argv.slice(2);
if (!journalFile) {
  console.error('Usage: npx tsx src/integrations/realtime/realtime-predict-probe.ts <journal.jsonl> [turn a] [turn b]');
  process.exit(1);
}
const key = env('OPENAI_API_KEY');
if (!key) {
  console.error('OPENAI_API_KEY is not set.');
  process.exit(1);
}
const model = env('AI_REALTIME_MODEL') ?? 'gpt-realtime-mini';
const silenceMs = Number(env('AI_REALTIME_SILENCE_MS') ?? 450);

const journal = parseJournal(readFileSync(journalFile, 'utf8'));
const mulaw = mulawOfWav(readFileSync(audioFileOf(journalFile)));
const turns = callerTurns(journal);
const pick = (n: string) => {
  const turn = turns.find((candidate) => candidate.turn === Number(n));
  if (!turn) throw new Error(`no turn ${n}`);
  // Cut to the speech itself: the quiet a turn's audio ends with would be added to every gap measured after it.
  const whole = turnAudio(mulaw, turn);
  let first = 0;
  let last = whole.length;
  const loud = (at: number) => frameRms(whole.subarray(at, at + 160)) >= 600;
  while (first + 160 < whole.length && !loud(first)) first += 160;
  while (last - 160 > first && !loud(last - 160)) last -= 160;
  return { audio: whole.subarray(Math.max(0, first - 160), last), said: turn.transcript ?? turn.live ?? '' };
};
const A = pick(turnA);
const B = pick(turnB);

const FRAME = 160;
const quiet = (ms: number) => Buffer.alloc(Math.round(ms / 20) * FRAME, 0xff);
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

interface Seen {
  t: number;
  type: string;
  event: Record<string, any>;
}

async function main(): Promise<void> {
  const socket = new WebSocket(`wss://api.openai.com/v1/realtime?model=${encodeURIComponent(model)}`, { headers: { Authorization: `Bearer ${key}` } });
  const seen: Seen[] = [];
  const t0 = Date.now();
  const now = () => Date.now() - t0;
  const say = (line: string) => console.log(`${String(now()).padStart(6)} ms  ${line}`);
  /** What each response said, by its id. */
  const transcripts = new Map<string, string>();
  const firstAudio = new Map<string, number>();

  socket.on('message', (raw) => {
    const event = JSON.parse(raw.toString()) as Record<string, any>;
    const type = String(event.type);
    seen.push({ t: now(), type, event });
    if (type === 'response.output_audio.delta') {
      if (!firstAudio.has(event.response_id)) {
        firstAudio.set(event.response_id, now());
        say(`first audio of ${event.response_id}`);
      }
      return;
    }
    if (type === 'response.output_audio_transcript.delta' || type === 'response.output_text.delta' || type === 'conversation.item.input_audio_transcription.delta') return;
    if (type === 'response.output_audio_transcript.done') transcripts.set(event.response_id, String(event.transcript ?? ''));
    if (type === 'error') return say(`ERROR ${JSON.stringify(event.error)}`);
    if (type === 'response.created') return say(`response.created ${event.response.id} conversation=${JSON.stringify(event.response.conversation_id ?? null)} metadata=${JSON.stringify(event.response.metadata ?? null)}`);
    if (type === 'response.done') {
      const r = event.response;
      return say(`response.done ${r.id} status=${r.status} said=${JSON.stringify(transcripts.get(r.id) ?? '')} usage=${JSON.stringify(r.usage ?? null)}`);
    }
    if (type === 'input_audio_buffer.speech_started') return say(`speech_started item=${event.item_id} at ${event.audio_start_ms}`);
    if (type === 'input_audio_buffer.speech_stopped') return say(`speech_stopped item=${event.item_id} at ${event.audio_end_ms}`);
    if (type === 'input_audio_buffer.committed') return say(`committed item=${event.item_id} previous=${event.previous_item_id ?? null}`);
    if (type === 'conversation.item.input_audio_transcription.completed') return say(`transcript of ${event.item_id}: ${JSON.stringify(event.transcript)}`);
    if (type === 'conversation.item.added' || type === 'conversation.item.created') return say(`item added ${event.item?.id} role=${event.item?.role} type=${event.item?.type} previous=${event.previous_item_id ?? null}`);
    if (/^(session\.|response\.output_item|response\.content_part|conversation\.item\.done|rate_limits)/.test(type)) return;
    say(type);
  });

  await new Promise<void>((done, fail) => {
    socket.once('open', () => done());
    socket.once('error', fail);
  });
  const send = (event: Record<string, unknown>) => socket.send(JSON.stringify(event));
  send({
    type: 'session.update',
    session: {
      type: 'realtime',
      model,
      // A rule a reply can be seen to have followed: whether the session's instructions reach a reply made outside the conversation.
      instructions: 'You are the receptionist at a towing company. Reply in one short sentence. Always begin every reply with the word "Certainly".',
      output_modalities: ['audio'],
      audio: {
        input: {
          format: { type: 'audio/pcmu' },
          noise_reduction: { type: 'near_field' },
          transcription: { model: env('AI_REALTIME_TRANSCRIPTION_MODEL') ?? 'gpt-4o-transcribe', language: 'en' },
          turn_detection: { type: 'server_vad', threshold: 0.5, prefix_padding_ms: 300, silence_duration_ms: silenceMs, create_response: false, interrupt_response: false },
        },
        output: { format: { type: 'audio/pcmu' }, voice: env('AI_REALTIME_VOICE') ?? 'marin' },
      },
    },
  });
  await sleep(1_000);

  /** Sends audio as a phone does: a 20 ms frame every 20 ms. Resolves with when the last frame went. */
  let sentMs = 0;
  const stream = async (audio: Buffer): Promise<number> => {
    for (let at = 0; at < audio.length; at += FRAME) {
      send({ type: 'input_audio_buffer.append', audio: audio.subarray(at, at + FRAME).toString('base64') });
      sentMs += 20;
      await sleep(20);
    }
    return now();
  };
  const waitFor = async (type: string, since: number, ms = 8_000): Promise<Seen | null> => {
    const until = now() + ms;
    for (;;) {
      const found = seen.find((s) => s.t >= since && s.type === type);
      if (found) return found;
      if (now() > until) return null;
      await sleep(20);
    }
  };
  const oob = (name: string, input: unknown[], instructions?: string) =>
    send({ type: 'response.create', response: { conversation: 'none', metadata: { probe: name }, output_modalities: ['audio'], tool_choice: 'none', input, ...(instructions ? { instructions } : {}) } });
  const text = (words: string) => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text: words }] });

  say(`model ${model}, silence ${silenceMs} ms; utterance A ${JSON.stringify(A.said)} (${A.audio.length / 8} ms), B ${JSON.stringify(B.said)} (${B.audio.length / 8} ms)`);

  const onlyG = process.env.PROBE_ONLY === 'G';
  if (!onlyG) {
  // ---- A: outside the conversation, before the turn is committed, from our own text.
  console.log('\n== A: out-of-band from text, asked before the commit');
  await stream(quiet(400));
  let endedAt = await stream(A.audio);
  void endedAt;
  say(`last frame of A sent (audio position ${sentMs} ms)`);
  const askedA = now();
  oob('A', [text(`The caller just said: "${A.said}". Acknowledge it and ask what kind of vehicle it is.`)]);
  say('asked for A');
  void stream(quiet(3_000));
  const committedA = await waitFor('input_audio_buffer.committed', endedAt - 3_000);
  const doneA = await waitFor('response.done', askedA);
  const itemA = committedA?.event.item_id as string | undefined;
  say(`A: commit ${committedA ? committedA.t - endedAt : 'never'} ms after the last frame; reply done ${doneA ? doneA.t - askedA : 'never'} ms after asking`);
  await sleep(1_500);

  // ---- B: the same from our own audio.
  console.log('\n== B: out-of-band from input_audio');
  const askedB = now();
  oob('B', [{ type: 'message', role: 'user', content: [{ type: 'input_audio', audio: A.audio.toString('base64') }] }], 'Say back, in one sentence, where the caller said they are.');
  await waitFor('response.done', askedB);
  await sleep(500);

  // ---- C: with a reference to the committed item.
  console.log('\n== C: out-of-band with an item reference');
  const askedC = now();
  if (itemA) oob('C', [{ type: 'item_reference', id: itemA }], 'Say back, in one sentence, where the caller said they are.');
  await waitFor('response.done', askedC);
  await sleep(500);

  // ---- D: one outside while one inside is being made.
  console.log('\n== D: out-of-band while a response of the conversation is in progress');
  const askedD = now();
  send({ type: 'response.create', response: { metadata: { probe: 'D-inside' }, tool_choice: 'none', instructions: 'Ask the caller for a house number or a cross street.' } });
  oob('D-outside', [text('The caller said their name is Mike. Thank them by name.')]);
  await sleep(6_000);
  const doneD = seen.filter((s) => s.t >= askedD && s.type === 'response.done').length;
  say(`D: ${doneD} responses finished`);

  // ---- E: cancel by id.
  console.log('\n== E: cancelling an out-of-band response by its id');
  const askedE = now();
  oob('E', [text('Count aloud from one to thirty.')], 'Count aloud from one to thirty, slowly.');
  const createdE = await waitFor('response.created', askedE);
  const idE = createdE?.event.response.id as string | undefined;
  for (let i = 0; i < 200 && idE && !firstAudio.has(idE); i += 1) await sleep(20);
  await sleep(600);
  if (idE) {
    send({ type: 'response.cancel', response_id: idE });
    say(`cancel sent for ${idE}`);
  }
  await waitFor('response.done', askedE);
  await sleep(500);

  // ---- F: the reply added as assistant text, then the caller answers it.
  console.log('\n== F: an assistant text item, then the caller\'s next line, then an ordinary reply');
  send({ type: 'conversation.item.create', item: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Certainly, does it roll and steer, or is it stuck where it is?' }] } });
  await sleep(300);
  endedAt = await stream(B.audio);
  void stream(quiet(2_500));
  await waitFor('input_audio_buffer.committed', endedAt - 3_000);
  const askedF = now();
  send({ type: 'response.create', response: { metadata: { probe: 'F' }, tool_choice: 'none', instructions: 'Reply to what the caller just said, given what you last asked them.' } });
  await waitFor('response.done', askedF);
  await sleep(1_000);

  }
  // ---- G: a second utterance soon after the first.
  console.log('\n== G: B again this long after A: one item or two');
  for (const gap of [200, 300, 400, 500, 600, 700, 900]) {
    const from = now();
    await stream(quiet(600));
    await stream(A.audio);
    await stream(quiet(gap));
    await stream(B.audio);
    await stream(quiet(2_000));
    const items = seen.filter((s) => s.t >= from && s.type === 'input_audio_buffer.committed').length;
    say(`G gap ${gap} ms: ${items} item(s) committed`);
  }

  await sleep(1_500);
  socket.close();
  await sleep(300);
  const errors = seen.filter((s) => s.type === 'error');
  console.log(`\n${seen.length} events, ${errors.length} errors, ${Math.round(sentMs / 1000)} s of audio sent.`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
