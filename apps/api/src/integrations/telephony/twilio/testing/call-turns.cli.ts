/**
 * When OpenAI's VAD, kernel/endpoint.ts, Silero + Smart Turn, and the last
 * two together would have ended each caller turn on recorded calls, and how
 * often each would have ended one too soon (`call-turns.ts`).
 *
 *   npm run call:turns -- [journal.jsonl | directory] [more] [--threads 2] [--turns]
 *
 * No place given: CALL_JOURNAL_DIR. Only journals with the caller's audio
 * beside them (CALL_JOURNAL_AUDIO=on) are measured. `--turns`: every turn,
 * a line each. Free, and nothing leaves this machine: the two models run
 * here (npm run models:fetch).
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

import '../../../../database/load-env';
import { turnModelsDir } from '../../../audio/fetch-turn-models';
import { SileroVad } from '../../../audio/silero-vad';
import { SmartTurnModel } from '../../../audio/smart-turn';
import { parseJournal } from '../../../realtime/journal/call-journal';
import { mulawOfWav } from '../../../realtime/journal/caller-audio';
import { WAYS, callTurns, describeTurns, falseEnd, type Way } from './call-turns';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const threadsAt = args.indexOf('--threads');
  const threads = threadsAt >= 0 ? Number(args[threadsAt + 1]) : 2;
  const places = args.filter((arg, i) => !arg.startsWith('--') && i !== threadsAt + 1);
  const where = places.length > 0 ? places : process.env.CALL_JOURNAL_DIR ? [process.env.CALL_JOURNAL_DIR] : [];
  if (where.length === 0) throw new Error('No journals: give a file or directory, or set CALL_JOURNAL_DIR.');
  const files = where.flatMap((place) => {
    const path = [resolve(process.cwd(), place), resolve(process.env.INIT_CWD ?? process.cwd(), place)].find((candidate) => existsSync(candidate));
    if (!path) throw new Error(`Nothing at ${place}`);
    return statSync(path).isDirectory() ? readdirSync(path).filter((name) => name.endsWith('.jsonl')).map((name) => join(path, name)) : [path];
  });
  const withAudio = files.filter((file) => existsSync(file.replace(/\.jsonl$/, '.wav'))).sort();
  if (withAudio.length === 0) throw new Error('None of these journals has the caller\'s audio beside it.');

  const dir = turnModelsDir();
  const silero = await SileroVad.load(join(dir, 'silero_vad.onnx'));
  const smartTurn = await SmartTurnModel.load(join(dir, 'smart-turn-v3.2-cpu.onnx'), threads);
  console.log(`\nSmart Turn with ${threads} thread${threads === 1 ? '' : 's'}; ${withAudio.length} of ${files.length} journals have the caller's audio.\n`);

  const calls = [];
  for (const file of withAudio) {
    const call = basename(file).slice(0, 8);
    process.stdout.write(`  ${call} ...`);
    const started = performance.now();
    const journal = parseJournal(readFileSync(file, 'utf8'));
    const mulaw = mulawOfWav(readFileSync(file.replace(/\.jsonl$/, '.wav')));
    calls.push(await callTurns(call, journal.entries, mulaw, { silero: () => silero.stream(), smartTurn }));
    console.log(` ${calls.at(-1)!.turns.length} turns, ${((performance.now() - started) / 1000).toFixed(1)} s`);
  }
  console.log(`\n${describeTurns(calls)}\n`);

  if (args.includes('--turns')) {
    for (const turn of calls.flatMap((call) => call.turns)) {
      const at = (way: Way) => {
        const end = turn.ends[way];
        return end === null ? '   -' : `${String(Math.round(end - turn.lastVoicedMs)).padStart(5)}${falseEnd(turn, way) ? '!' : ' '}`;
      };
      console.log(
        `${turn.call} ${String(turn.turn).padStart(2)} ${(turn.action ?? '-').padEnd(24)} ${(Object.keys(WAYS) as Way[]).map((way) => `${way}${at(way)}`).join(' ')}  ST ${turn.asked.map((item) => `${item.probability.toFixed(2)}/${item.shape}${item.resumed ? "(went on)" : ""}`).join(',') || '-'}  "${turn.transcript ?? ''}"`,
      );
    }
  }
  await silero.close();
  await smartTurn.close();
}

main().catch((error: unknown) => {
  console.error(`\n✗ ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
