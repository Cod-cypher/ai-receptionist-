/**
 * The hearing scoreboard (B7): the stored audio of each real caller turn in `hearing-truth.json`, transcribed again,
 * and how often its important words come out right (`hearing-score.ts`).
 *
 *   npm run cascade:hearing -- --live [--out <file>]   transcribe (costs a few cents) and score
 *   npm run cascade:hearing -- --replay <file>         score a --live run's kept transcripts again, free
 *
 * Three transcribers, on the same audio (each turn's wav, as `npm run call:audio` cut it, in CALL_JOURNAL_DIR):
 *  - Deepgram as configured now: Nova-3 (DEEPGRAM_MODEL), punctuation and smart formatting, no key terms;
 *  - Deepgram with the cascade's key terms (`cascadeKeyterms`, B6);
 *  - Gemini 3.8 Flash through OpenRouter (audio in, the words out): another option the keys in .env reach.
 * And, for reference, what the call itself heard at the time (from the turn's decisions.txt), which for the older calls
 * was OpenAI's transcription. Deepgram is asked through its pre-recorded API here, the calls stream: the same model, not
 * the same path. Nothing is switched by this.
 */

import '../../../database/load-env';

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { joinSplitOrdinals } from '../fragments';
import { cascadeKeyterms } from '../keyterms';
import { loadTruth, normalisedWords, keyHeard, tallyHearing, type TruthTurn } from './hearing-score';

/** Deepgram's pre-recorded price a minute for Nova-3 (pay as you go), for the estimate. */
const DEEPGRAM_PREPAID_PER_MINUTE = 0.0043;
const GEMINI = process.env.HEARING_OTHER_MODEL || 'google/gemini-3.8-flash';
const BUSINESS = { name: 'Liberty Towing', serviceAreas: [] as string[] };

type Who = 'deepgram' | 'deepgram+keyterms' | 'deepgram+keyterms, numbers joined' | 'gemini' | 'call at the time';
type Kept = Record<string, Partial<Record<Who, string>>>;

function turnsDir(call: string): string | null {
  const dir = process.env.CALL_JOURNAL_DIR;
  if (!dir) throw new Error('CALL_JOURNAL_DIR is not set in .env.');
  const found = readdirSync(dir).find((name) => name.startsWith(call) && name.endsWith('-turns'));
  return found ? join(dir, found) : null;
}

/** What the call heard at the time on each turn, from decisions.txt. */
function heardAtTheTime(dir: string): Map<number, string> {
  const out = new Map<number, string>();
  let turn: number | null = null;
  for (const line of readFileSync(join(dir, 'decisions.txt'), 'utf8').split(/\r?\n/)) {
    const head = /^Turn (\d+)/.exec(line);
    if (head) {
      turn = Number(head[1]);
      continue;
    }
    const said = /^\s*Caller: "(.*)"/.exec(line);
    if (said && turn !== null) out.set(turn, [out.get(turn), said[1]].filter(Boolean).join(' '));
  }
  return out;
}

async function deepgram(audio: Buffer, keyterms: readonly string[]): Promise<{ text: string; seconds: number }> {
  const params = new URLSearchParams({ model: process.env.DEEPGRAM_MODEL || 'nova-3', punctuate: 'true', smart_format: 'true', language: 'en' });
  for (const term of keyterms) params.append('keyterm', term);
  const res = await fetch(`https://api.deepgram.com/v1/listen?${params.toString()}`, { method: 'POST', headers: { Authorization: `Token ${process.env.DEEPGRAM_API_KEY}`, 'Content-Type': 'audio/wav' }, body: audio });
  if (!res.ok) throw new Error(`Deepgram ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const body = (await res.json()) as { metadata?: { duration?: number }; results?: { channels?: Array<{ alternatives?: Array<{ transcript?: string }> }> } };
  return { text: body.results?.channels?.[0]?.alternatives?.[0]?.transcript ?? '', seconds: body.metadata?.duration ?? 0 };
}

async function gemini(audio: Buffer): Promise<string> {
  const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: GEMINI,
      temperature: 0,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'This is one line a caller said on a phone call to a towing company. Write down exactly the words they say, and nothing else. If nothing is said, write nothing.' },
            { type: 'input_audio', input_audio: { data: audio.toString('base64'), format: 'wav' } },
          ],
        },
      ],
    }),
  });
  if (!res.ok) throw new Error(`OpenRouter ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const body = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
  return (body.choices?.[0]?.message?.content ?? '').trim();
}

async function keyUsage(): Promise<number | null> {
  try {
    const res = await fetch('https://openrouter.ai/api/v1/key', { headers: { Authorization: `Bearer ${process.env.OPENROUTER_API_KEY}` } });
    const usage = ((await res.json()) as { data?: { usage?: number } }).data?.usage;
    return typeof usage === 'number' ? usage : null;
  } catch {
    return null;
  }
}

const pct = (part: number, whole: number) => (whole === 0 ? '-' : `${((100 * part) / whole).toFixed(1)}%`);

function report(truth: readonly TruthTurn[], kept: Kept): void {
  // Deepgram with key terms and the gateway's join of split street numbers (`joinSplitOrdinals`): from the kept words.
  for (const row of Object.values(kept)) if (row['deepgram+keyterms'] !== undefined) row['deepgram+keyterms, numbers joined'] = joinSplitOrdinals(row['deepgram+keyterms']);
  const whos: Who[] = ['deepgram', 'deepgram+keyterms', 'deepgram+keyterms, numbers joined', 'gemini', 'call at the time'];
  for (const [label, some] of [['all', truth], ['certain only', truth.filter((one) => one.certain)]] as const) {
    console.log(`\n${label}: ${some.length} turns, ${some.map((one: TruthTurn) => one.keys.length).reduce((a: number, b: number) => a + b, 0)} important words`);
    for (const who of whos) {
      const transcripts = new Map(Object.entries(kept).flatMap(([key, row]) => (row[who] !== undefined ? [[key, row[who]!] as const] : [])));
      const t = tallyHearing(some, transcripts);
      console.log(`  ${who.padEnd(34)} words right ${pct(t.right, t.keys).padStart(6)} (${t.right}/${t.keys})   turns all right ${pct(t.turnsRight, t.turns).padStart(6)} (${t.turnsRight}/${t.turns})`);
    }
  }
  console.log('\nturn by turn (x: an important word missed):');
  for (const one of truth) {
    const row = kept[`${one.call}:${one.turn}`] ?? {};
    console.log(`  ${one.call} t${String(one.turn).padStart(2, '0')} [${one.keys.join(' ')}]${one.certain ? '' : ' (unsure)'}`);
    for (const who of whos) {
      const text = row[who];
      if (text === undefined) continue;
      const words = normalisedWords(text);
      const missed = one.keys.filter((key) => !keyHeard(key, words));
      console.log(`      ${missed.length ? 'x' : ' '} ${who.padEnd(18)} "${text}"${missed.length ? `  missed: ${missed.join(', ')}` : ''}`);
    }
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const truth = loadTruth();
  const replayAt = argv.indexOf('--replay');
  if (replayAt >= 0) return report(truth, JSON.parse(readFileSync(argv[replayAt + 1]!, 'utf8')) as Kept);
  if (!argv.includes('--live')) {
    console.log('--live to transcribe (a few cents), --replay <file> to score kept transcripts.');
    return;
  }
  if (!process.env.DEEPGRAM_API_KEY || !process.env.OPENROUTER_API_KEY) throw new Error('--live needs DEEPGRAM_API_KEY and OPENROUTER_API_KEY in .env.');
  const keyterms = cascadeKeyterms(BUSINESS);
  const kept: Kept = {};
  let seconds = 0;
  const before = await keyUsage();
  for (const one of truth) {
    const dir = turnsDir(one.call);
    const file = dir ? join(dir, `turn-${String(one.turn).padStart(2, '0')}.wav`) : null;
    if (!dir || !file || !existsSync(file)) {
      console.error(`no audio for ${one.call} turn ${one.turn}`);
      continue;
    }
    const audio = readFileSync(file);
    const [plain, withTerms, other] = await Promise.all([deepgram(audio, []), deepgram(audio, keyterms), gemini(audio)]);
    seconds += plain.seconds + withTerms.seconds;
    kept[`${one.call}:${one.turn}`] = { deepgram: plain.text, 'deepgram+keyterms': withTerms.text, gemini: other, 'call at the time': heardAtTheTime(dir).get(one.turn) ?? '' };
    process.stderr.write('.');
  }
  const after = await keyUsage();
  report(truth, kept);
  const usd = before !== null && after !== null ? after - before : null;
  console.log(`\nspend: Deepgram ${(seconds / 60).toFixed(2)} min of audio, about $${((seconds / 60) * DEEPGRAM_PREPAID_PER_MINUTE).toFixed(3)} at the list price; ${GEMINI} through OpenRouter ${usd === null ? 'unknown' : `about $${usd.toFixed(4)} (the key's usage, can lag a minute)`}`);
  const outAt = argv.indexOf('--out');
  if (outAt >= 0) writeFileSync(argv[outAt + 1]!, JSON.stringify(kept, null, 1));
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
