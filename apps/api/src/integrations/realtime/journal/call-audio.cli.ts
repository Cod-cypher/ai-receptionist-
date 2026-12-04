/**
 * Cuts the caller's audio of one call into its turns, and shows beside each
 * what the two transcribers wrote on the call.
 *
 *   npm run call:audio -- latest              the call journalled last
 *   npm run call:audio -- 4dbce454            a call by the start of its id
 *   npm run call:audio -- <path-to.jsonl>
 *
 * Everything is written to one folder beside the journal (`<journal>-turns`),
 * to be listened to and read. Free: nothing leaves this machine.
 *
 *   whole-call-caller.wav         the whole call, the caller's voice only
 *   whole-call-receptionist.wav   the whole call, the receptionist's voice only
 *   whole-call-both.wav           the whole call, both
 *   turn-03.wav                   each turn of the caller's on its own
 *
 * The three whole-call files are the same length and line up: a moment in
 * one is that moment in the others. The receptionist's voice is laid where
 * Twilio played it (receptionist-audio.ts); on the phone it was heard a
 * little later still, by the last leg from Twilio to the handset. It is
 * there for calls taken since it was kept; an older call has the caller's
 * file alone.
 *
 *   transcript.txt                who said what, in order
 *   decisions.txt                 the same with everything decided along the
 *                                 way: what the judge made of each line, what
 *                                 was saved and why, what the receptionist was
 *                                 told to do next, the note it was given, every
 *                                 reply asked for, and the timings
 *
 * The two text files are read from the database (as `call:trace` reads
 * them): it has to be running. The audio needs nothing but the journal.
 *
 *   --transcribe            also has both transcribers write each turn again,
 *                           and prints that beside what they wrote on the
 *                           call. Costs a fraction of a cent per call
 *                           (OPENAI_API_KEY, DEEPGRAM_API_KEY).
 *   --model <name>          the OpenAI model to try (default AI_REALTIME_TRANSCRIPTION_MODEL)
 *   --prompt "<words>"      a transcription prompt for the OpenAI model, to see what it changes
 *   --keyterm <term>        a key term for Deepgram, to see what it changes; may be given several times
 *   --turn <n>              only this turn; may be given several times
 *
 * A call on the cascade pipeline (VOICE_PIPELINE=cascade) is read the same
 * way: its turns are the gateway's own, shown with the words it used and
 * what Deepgram settled; --transcribe there asks Deepgram alone.
 *
 * The audio is there only for calls taken with CALL_JOURNAL_AUDIO=on. For a
 * call without it, the turns and what was written on the call are still listed.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

import { parse } from 'dotenv';

import { localTime, renderTimeline } from '../../../call-session/trace-format';
import { readTrace } from '../../../call-session/trace-read';
import { sameWords } from '../caller-words';
import { parseJournal } from './call-journal';
import { callerTurns, mulawOfWav, mulawToPcmWav, turnAudio, type CallerTurn } from './caller-audio';
import { audioFileOf, latestJournalFile, receptionistAudioFileOf } from './file-sink';
import { mixed, mulawToSamples, padded, receptionistSamples, receptionistTimeline, samplesToWav } from './receptionist-audio';

/** apps/api: where a relative CALL_JOURNAL_DIR is taken from. */
const API_ROOT = resolve(__dirname, '../../../..');

function fail(message: string): never {
  console.error(`\n✗ ${message}\n`);
  process.exit(1);
}

/** The settings this command reads: from the environment, or else from the repository's `.env`. Nothing else of the file is used. */
function settings(): Record<string, string | undefined> {
  const file = [resolve(process.cwd(), '.env'), resolve(API_ROOT, '../../.env')].find((path) => existsSync(path));
  const fromFile = file ? parse(readFileSync(file)) : {};
  const read = (name: string) => process.env[name]?.trim() || fromFile[name]?.trim() || undefined;
  return {
    dir: read('CALL_JOURNAL_DIR'),
    // The table owner sees every business; the app role alone sees none until told which.
    databaseUrl: read('DATABASE_MIGRATION_URL'),
    openaiKey: read('OPENAI_API_KEY'),
    deepgramKey: read('DEEPGRAM_API_KEY'),
    openaiModel: read('AI_REALTIME_TRANSCRIPTION_MODEL') ?? 'gpt-4o-transcribe',
    deepgramModel: read('DEEPGRAM_MODEL') ?? 'nova-3',
  };
}

const isFile = (path: string) => existsSync(path) && statSync(path).isFile();

/** The journal the argument names: `latest`, a path, or the start of a call id. */
function findJournal(arg: string, dir: string | null): string {
  if (arg === 'latest') {
    if (!dir) fail('CALL_JOURNAL_DIR is not set in .env, so there is no directory to take the latest journal from.');
    return latestJournalFile(dir) ?? fail(`No journal (.jsonl) in ${dir}.`);
  }
  const places = [process.cwd(), process.env.INIT_CWD, dir].filter((place): place is string => Boolean(place));
  const direct = places.map((place) => resolve(place, arg)).find(isFile);
  if (direct) return direct;
  if (dir && existsSync(dir)) {
    const named = readdirSync(dir).filter((name) => name.startsWith(arg) && name.endsWith('.jsonl')).sort();
    if (named.length > 0) return join(dir, named.at(-1)!);
  }
  return fail(`No journal for "${arg}"${dir ? ` in ${dir}` : ''}. Give "latest", the start of a call id, or the path of a .jsonl file.`);
}

/** Every value given for a flag that takes one: `--keyterm tow --keyterm "jump start"`. */
function values(args: readonly string[], flag: string): string[] {
  const found: string[] = [];
  for (let i = 0; i < args.length; i += 1) if (args[i] === flag && args[i + 1] !== undefined) found.push(args[i + 1]!);
  return found;
}

const clock = (ms: number) => `${String(Math.floor(ms / 60000)).padStart(2, '0')}:${(Math.floor(ms / 100) / 10 % 60).toFixed(1).padStart(4, '0')}`;
const quoted = (text: string | null) => (text ? `"${text}"` : '(nothing)');

/** One turn through OpenAI's transcription endpoint, as a 16-bit WAV. */
async function openaiWrites(wav: Buffer, key: string, model: string, prompt: string | undefined): Promise<string> {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(wav)], { type: 'audio/wav' }), 'turn.wav');
  form.append('model', model);
  form.append('language', 'en');
  if (prompt) form.append('prompt', prompt);
  const response = await fetch('https://api.openai.com/v1/audio/transcriptions', { method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: form });
  if (!response.ok) throw new Error(`OpenAI said ${response.status}: ${(await response.text()).slice(0, 200)}`);
  return String(((await response.json()) as { text?: unknown }).text ?? '').trim();
}

/** One turn through Deepgram, as the mu-law the call sent it live, with the same reading options. */
async function deepgramWrites(mulaw: Buffer, key: string, model: string, keyterms: readonly string[]): Promise<{ text: string; confidence: number | null }> {
  const params = new URLSearchParams({ model, encoding: 'mulaw', sample_rate: '8000', channels: '1', language: 'en', punctuate: 'true', smart_format: 'true' });
  for (const term of keyterms) params.append('keyterm', term);
  const response = await fetch(`https://api.deepgram.com/v1/listen?${params.toString()}`, {
    method: 'POST',
    headers: { Authorization: `Token ${key}`, 'Content-Type': 'audio/mulaw' },
    body: new Uint8Array(mulaw),
  });
  if (!response.ok) throw new Error(`Deepgram said ${response.status}: ${(await response.text()).slice(0, 200)}`);
  const best = ((await response.json()) as { results?: { channels?: Array<{ alternatives?: Array<{ transcript?: string; confidence?: number }> }> } }).results?.channels?.[0]?.alternatives?.[0];
  return { text: (best?.transcript ?? '').trim(), confidence: typeof best?.confidence === 'number' ? best.confidence : null };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const flagsWithValue = new Set(['--model', '--prompt', '--keyterm', '--turn']);
  const arg = args.find((a, i) => !a.startsWith('--') && !flagsWithValue.has(args[i - 1] ?? ''));
  if (!arg) {
    console.error('\nUsage: npm run call:audio -- <latest|call id|path-to-journal.jsonl> [--transcribe] [--model m] [--prompt "..."] [--keyterm t] [--turn n]\n');
    process.exit(1);
  }
  const set = settings();
  const dir = set.dir ? resolve(API_ROOT, set.dir) : null;
  const journalFile = findJournal(arg, dir);
  const journal = parseJournal(readFileSync(journalFile, 'utf8'));
  const only = new Set(values(args, '--turn').map(Number));
  const turns = callerTurns(journal).filter((turn) => only.size === 0 || only.has(turn.turn));
  const audioFile = audioFileOf(journalFile);
  const mulaw = isFile(audioFile) ? mulawOfWav(readFileSync(audioFile)) : null;
  const sentFile = receptionistAudioFileOf(journalFile);
  const sent = isFile(sentFile) ? mulawOfWav(readFileSync(sentFile)) : null;

  console.log(`\nCall ${journal.header.callId ?? '(unnamed)'}, ${localTime(journal.header.startedAt)}`);
  console.log(`  journal ${journalFile}`);
  if (mulaw) console.log(`  audio   ${audioFile} (${(mulaw.length / 8000).toFixed(1)} s of the caller's side)`);
  else console.log(`  audio   none kept for this call: ${basename(audioFile)} is not there. Calls taken with CALL_JOURNAL_AUDIO=on have it.`);
  // Where each frame sent to them was heard: worked out from the journal alone, with or without the sound.
  const timeline = receptionistTimeline(journal);
  const heardS = (timeline.stretches.reduce((sum, stretch) => sum + stretch.bytes, 0) / 8000).toFixed(1);
  if (sent) {
    console.log(`          ${sentFile} (${(sent.length / 8000).toFixed(1)} s sent to the caller, ${heardS} s of it played before anything cut it off)`);
    if (sent.length !== timeline.sentBytes) console.log(`          the journal counts ${(timeline.sentBytes / 8000).toFixed(1)} s sent, the file holds ${(sent.length / 8000).toFixed(1)} s: where they differ, the receptionist's voice may be out of place.`);
  } else if (mulaw) {
    console.log(`          the receptionist's voice was not kept on this call: only calls taken after it began to be kept have it (restart the API, CALL_JOURNAL_AUDIO=on).`);
  }
  if (turns.length === 0) fail('No caller turn in this journal.');

  const transcribe = args.includes('--transcribe');
  // A cascade call is written again by Deepgram alone: that pipeline calls nothing of OpenAI's.
  const cascade = journal.header.settings?.pipeline === 'cascade' || turns.some((turn) => turn.pipeline === 'cascade');
  if (transcribe && !mulaw) fail('--transcribe needs the audio, and none was kept for this call.');
  const prompt = values(args, '--prompt')[0];
  const keyterms = values(args, '--keyterm');
  const model = values(args, '--model')[0] ?? set.openaiModel!;
  if (transcribe && !set.openaiKey && !set.deepgramKey) fail('--transcribe needs OPENAI_API_KEY or DEEPGRAM_API_KEY in .env.');

  // One folder for the call: its audio whole and by turn, and what was said and decided on it.
  const turnsDir = join(dirname(journalFile), `${basename(journalFile, '.jsonl')}-turns`);
  mkdirSync(turnsDir, { recursive: true });
  const written: string[] = [];
  if ((mulaw || sent) && only.size === 0) {
    // The same length, all of them, so a moment in one is that moment in the others.
    const callers = mulaw ? mulawToSamples(mulaw) : new Int16Array(0);
    const receptionists = sent ? receptionistSamples(sent, timeline.stretches, callers.length) : null;
    const length = Math.max(callers.length, receptionists?.length ?? 0);
    const put = (name: string, what: string, samples: Int16Array) => {
      const file = join(turnsDir, name);
      writeFileSync(file, samplesToWav(padded(samples, length)));
      written.push(`${what.padEnd(19)}${file}`);
    };
    if (mulaw) put('whole-call-caller.wav', 'caller only', callers);
    if (receptionists) put('whole-call-receptionist.wav', 'receptionist only', receptionists);
    if (mulaw && receptionists) put('whole-call-both.wav', 'both', mixed(callers, receptionists));
    if (receptionists && timeline.echoes > 0) written.push(`${''.padEnd(19)}(the receptionist's voice is placed where Twilio played it: ${timeline.tripMs} ms after it was sent, by ${timeline.echoes} of Twilio's own reports)`);
  }

  const show = async (turn: CallerTurn) => {
    const lengthS = ((turn.endMs - turn.startMs) / 1000).toFixed(1);
    console.log(`\nTurn ${turn.turn}  at ${clock(turn.startMs)}, ${lengthS} s`);
    // What each provider said beside its words, on a journal that kept it. Each
    // counts the audio it was sent on a clock of its own: shown, never compared.
    const seconds = (at: { startMs?: number; endMs?: number } | undefined) =>
      at ? `${at.startMs !== undefined ? (at.startMs / 1000).toFixed(2) : '?'}-${at.endMs !== undefined ? (at.endMs / 1000).toFixed(2) : '?'} s of its own audio` : null;
    const openaiSaid = [seconds(turn.sessionAudio), turn.transcriptStatus && turn.transcriptStatus !== 'completed' ? turn.transcriptStatus : null].filter(Boolean).join(', ');
    const deepgramSaid = [turn.liveConfidence !== undefined ? `confidence ${turn.liveConfidence.toFixed(2)}` : null, seconds(turn.liveAudio)].filter(Boolean).join(', ');
    if (turn.pipeline === 'cascade') {
      // The cascade has one transcriber: what it settled on, and the words the gateway used (joined across turns).
      const joined = turn.joinedTo !== undefined ? `  [joined to turn ${turn.joinedTo}]` : '';
      console.log(`  on the call   used     ${quoted(turn.transcript)}${joined}`);
    } else console.log(`  on the call   OpenAI   ${quoted(turn.transcript)}${openaiSaid ? `  [${openaiSaid}]` : ''}`);
    console.log(`                Deepgram ${quoted(turn.live)}${deepgramSaid ? `  [${deepgramSaid}]` : ''}`);
    if (!mulaw || !turnsDir) return;
    const slice = turnAudio(mulaw, turn);
    if (slice.length === 0) {
      console.log('  no audio for this turn: the call kept less audio than it lasted.');
      return;
    }
    const wav = mulawToPcmWav(slice);
    const file = join(turnsDir, `turn-${String(turn.turn).padStart(2, '0')}.wav`);
    writeFileSync(file, wav);
    if (transcribe) {
      const [openai, deepgram] = await Promise.all([
        set.openaiKey && !cascade ? openaiWrites(wav, set.openaiKey, model, prompt).catch((error: unknown) => `(failed: ${error instanceof Error ? error.message : String(error)})`) : null,
        set.deepgramKey
          ? deepgramWrites(slice, set.deepgramKey, set.deepgramModel!, keyterms).catch((error: unknown) => ({ text: `(failed: ${error instanceof Error ? error.message : String(error)})`, confidence: null }))
          : null,
      ]);
      if (openai !== null) console.log(`  written again OpenAI   "${openai}"  [${model}${prompt ? ', with the prompt' : ''}]`);
      if (deepgram !== null) {
        const sure = deepgram.confidence !== null ? `, confidence ${deepgram.confidence.toFixed(2)}` : '';
        console.log(`                Deepgram "${deepgram.text}"  [${set.deepgramModel}${keyterms.length > 0 ? `, key terms: ${keyterms.join(', ')}` : ''}${sure}]`);
      }
    }
    console.log(`  listen        ${file}`);
  };

  // One at a time: the lines of a turn stay together, and neither service is sent a burst.
  for (const turn of turns) await show(turn);

  // By the call's own measure of two readings of one turn (`sameWords`).
  const differ = turns.filter((turn) => turn.transcript && turn.live && !sameWords(turn.transcript, turn.live));
  const which = differ.length > 0 ? ` (turn${differ.length === 1 ? '' : 's'} ${differ.map((turn) => turn.turn).join(', ')})` : '';
  const compared = cascade ? 'the words used differ from what Deepgram settled while the turn was the latest' : 'the two transcribers read the caller differently on the call';
  console.log(`\n${turns.length} turn${turns.length === 1 ? '' : 's'}; on ${differ.length} ${compared}${which}.`);
  if (mulaw && !transcribe) console.log(`Add --transcribe to have ${cascade ? 'Deepgram' : 'both'} write each turn again (a fraction of a cent).`);

  // What was said and decided, from the database, beside the audio.
  const callId = journal.header.callId;
  if (!callId) console.log('\nNo transcript written: this journal does not name its call.');
  else if (!set.databaseUrl) console.log('\nNo transcript written: DATABASE_MIGRATION_URL is not set in .env.');
  else {
    try {
      const trace = await readTrace(set.databaseUrl, callId);
      if (!trace) console.log(`\nNo transcript written: the database has no call ${callId}.`);
      else {
        const who = (speaker: string) => (/^(customer|caller)$/i.test(speaker) ? 'Caller' : 'Receptionist');
        const lines = trace.transcript.map((line) => `${who(line.speaker).padEnd(13)} ${line.text}`);
        const transcriptFile = join(turnsDir, 'transcript.txt');
        writeFileSync(transcriptFile, `Call ${callId}\n${trace.call.startedAt ? localTime(trace.call.startedAt) : ''}\n\n${lines.join('\n')}\n`);
        const decisionsFile = join(turnsDir, 'decisions.txt');
        writeFileSync(decisionsFile, `${renderTimeline(trace.call, trace.transcript, trace.events, { notes: true })}\n`);
        written.push(`${'who said what'.padEnd(19)}${transcriptFile}`, `${'every decision'.padEnd(19)}${decisionsFile}`);
      }
    } catch (error) {
      console.log(`\nNo transcript written: the database could not be read (${error instanceof Error ? error.message : String(error)}). Start Postgres and run this again.`);
    }
  }
  if (written.length > 0) console.log(`\nWritten:\n  ${written.join('\n  ')}${mulaw ? `\n  ${'each turn'.padEnd(19)}${join(turnsDir, 'turn-NN.wav')}` : ''}`);
  console.log('');
}

main().catch((error: unknown) => fail(error instanceof Error ? error.message : String(error)));
