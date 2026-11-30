/**
 * When each way of ending a caller's turn would have ended it on recorded
 * calls, how often too soon, and what the sound before OpenAI's turns that
 * Silero took for speech was (`call-turns.ts`).
 *
 *   npm run call:turns -- [journal.jsonl | directory] [more] [--threads 2] [--turns] [--clips <dir>] [--echo-margin <dB>] [--smart-turn-ms 150|measured]
 *
 * `--echo-margin M`: Silero's speech counts only in frames the echo-aware
 * voice test passes (call-echo.ts) at margin M dB.
 *
 * No place given: CALL_JOURNAL_DIR. Only journals with the caller's audio
 * beside them (CALL_JOURNAL_AUDIO=on) are measured. `--turns`: every turn,
 * a line each. `--clips <dir>`: each phantom segment of (c) as two .wav
 * files, the caller's side and what was being played, over the same span
 * (from 1.3 s before it to 0.5 s after), to listen to side by side. Free,
 * and nothing leaves this machine: the two models run here.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

import '../../../../database/load-env';
import { turnModelsDir } from '../../../audio/fetch-turn-models';
import { SileroVad } from '../../../audio/silero-vad';
import { SmartTurnModel } from '../../../audio/smart-turn';
import { parseJournal } from '../../../realtime/journal/call-journal';
import { mulawOfWav } from '../../../realtime/journal/caller-audio';
import { samplesToWav } from '../../../realtime/journal/receptionist-audio';
import { echoAwareMask, echoModel } from './call-echo';
import {
  ALL_WAYS,
  SMART_TURN_TIMEOUT_MS,
  SmartTurnCache,
  WAYS,
  clipOf,
  disagreement,
  endOf,
  falseEndKind,
  isFalseEnd,
  loadCall,
  median,
  pct,
  phantomSegment,
  playWay,
  summarise,
  turnsOf,
  withCeiling,
  wordsAfterEnd,
  type CallData,
  type Way,
  type WayResult,
} from './call-turns';

const ms = (value: number | null) => (value === null ? '  n/a' : String(value).padStart(5));

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const valueOf = (flag: string) => {
    const at = args.indexOf(flag);
    return at >= 0 ? args[at + 1] : undefined;
  };
  const threads = Number(valueOf('--threads') ?? 2);
  /** Each Smart Turn answer taken to take this long (`SmartTurnCache`); `--smart-turn-ms measured` uses the time each took here. */
  const smartTurnMs = valueOf('--smart-turn-ms') === 'measured' ? null : Number(valueOf('--smart-turn-ms') ?? 150);
  const clipsDir = valueOf('--clips');
  const echoMargin = valueOf('--echo-margin') === undefined ? null : Number(valueOf('--echo-margin'));
  const skip = new Set([valueOf('--threads'), valueOf('--clips'), valueOf('--echo-margin'), valueOf('--smart-turn-ms')].filter(Boolean));
  const places = args.filter((arg) => !arg.startsWith('--') && !skip.has(arg));
  const where = places.length > 0 ? places : process.env.CALL_JOURNAL_DIR ? [process.env.CALL_JOURNAL_DIR] : [];
  if (where.length === 0) throw new Error('No journals: give a file or directory, or set CALL_JOURNAL_DIR.');
  const files = where.flatMap((place) => {
    const path = [resolve(process.cwd(), place), resolve(process.env.INIT_CWD ?? process.cwd(), place)].find((candidate) => existsSync(candidate));
    if (!path) throw new Error(`Nothing at ${place}`);
    return statSync(path).isDirectory() ? readdirSync(path).filter((name) => name.endsWith('.jsonl')).map((name) => join(path, name)) : [path];
  });
  const withAudio = files.filter((file) => existsSync(file.replace(/\.jsonl$/, '.wav'))).sort();
  if (withAudio.length === 0) throw new Error("None of these journals has the caller's audio beside it.");

  const dir = turnModelsDir();
  const silero = await SileroVad.load(join(dir, 'silero_vad.onnx'));
  const smartTurn = await SmartTurnModel.load(join(dir, 'smart-turn-v3.2-cpu.onnx'), threads);
  const cache = new SmartTurnCache((turn) => smartTurn.predict(turn), smartTurnMs);
  console.log(`\nSmart Turn with ${threads} thread${threads === 1 ? '' : 's'}; ${withAudio.length} of ${files.length} journals have the caller's audio.${echoMargin === null ? '' : ` Echo-aware voice test on, margin ${echoMargin} dB.`}\n`);

  const calls: CallData[] = [];
  const results = new Map<Way, Array<{ data: CallData; result: WayResult }>>(ALL_WAYS.map((way) => [way, []]));
  for (const file of withAudio) {
    const call = basename(file).slice(0, 8);
    process.stdout.write(`  ${call} ...`);
    const started = performance.now();
    const journal = parseJournal(readFileSync(file, 'utf8'));
    const mulaw = mulawOfWav(readFileSync(file.replace(/\.jsonl$/, '.wav')));
    const sentFile = file.replace(/\.jsonl$/, '-receptionist.wav');
    const sent = existsSync(sentFile) ? mulawOfWav(readFileSync(sentFile)) : null;
    const loaded = await loadCall(call, journal.entries, mulaw, sent, silero.stream());
    const data = echoMargin === null ? loaded : { ...loaded, voiceMask: echoAwareMask(echoModel(loaded), echoMargin) };
    calls.push(data);
    const turns = turnsOf(data);
    for (const way of ALL_WAYS) results.get(way)!.push({ data, result: await playWay(data, way, cache, turns) });
    console.log(` ${turns.length} turns, ${((performance.now() - started) / 1000).toFixed(1)} s${sent ? '' : " (the receptionist's audio was not kept)"}`);
  }

  const out: string[] = [];
  const turnCount = results.get('a')!.reduce((sum, item) => sum + item.result.turns.length, 0);
  out.push(`${calls.length} calls, ${turnCount} OpenAI turns with speech in them.`);
  const mismatched = calls.filter((call) => !call.audioMatches).map((call) => call.call);
  if (mismatched.length > 0) out.push(`Caller audio shorter or longer than the journal says on: ${mismatched.join(', ')} (measured as far as both go).`);
  out.push('');
  out.push("From the caller's last voiced frame to the end of the turn, ms; false ends counted, not timed; a turn a way did not end itself is timed at OpenAI's end.");
  out.push('');
  out.push(
    `${'way'.padEnd(40)} ${'median'.padStart(6)} ${'p90'.padStart(6)}  false: words sound  phantoms  own ends  missed  later by gate: n, median, max   no word by end`,
  );
  const line = (label: string, rows: Array<{ data: CallData; result: WayResult }>, gated: boolean) => {
    const s = summarise(rows, gated);
    return `${label.padEnd(40)} ${ms(median(s.endedMs)).padStart(6)} ${ms(pct(s.endedMs, 0.9)).padStart(6)}  ${String(s.falseWords).padStart(12)} ${String(s.falseSound).padStart(5)}  ${String(s.phantoms).padStart(8)}  ${String(s.ownEnds).padStart(8)}  ${String(gated ? s.missed : '-').padStart(6)}  ${`${s.lateMs.length}, ${ms(median(s.lateMs))}, ${ms(s.lateMs.length > 0 ? Math.max(...s.lateMs) : null)}`.padStart(28)}   ${String(s.noWordByEnd).padStart(14)}`;
  };
  for (const way of ALL_WAYS) out.push(line(`${way}) ${WAYS[way]}`, results.get(way)!, ['e', 'f', 'g', 'h'].includes(way)));
  const ceiling = results.get('h')!.map(({ data, result }) => ({ data, result: { ...result, turns: result.turns.map(withCeiling) } }));
  out.push(line('h, Part B ceilings, no OpenAI behind it', ceiling, true));
  const slow = results.get('h')!.flatMap(({ result }) => result.turns).filter((item) => item.slow).length;
  out.push(`   (Smart Turn over ${SMART_TURN_TIMEOUT_MS} ms on an ask of ${slow} turns; the ceiling line does not wait for it there.)`);

  // What the gate missed, and every false end.
  out.push('');
  out.push('TURNS THE WORDS GATE NEVER OPENS (no live word placed in them), for e to h:');
  for (const item of results.get('e')!.flatMap(({ result }) => result.turns).filter((row) => row.turn.firstWordMs === null)) {
    const turn = item.turn;
    out.push(`   ${turn.call} turn ${String(turn.index).padStart(2)} ${(turn.action ?? '-').padEnd(24)} voiced ${turn.voiced.reduce((sum, [a, b]) => sum + b - a, 0)} ms; OpenAI wrote "${turn.transcript ?? ''}"`);
  }
  for (const way of ALL_WAYS) {
    const wrong = results.get(way)!.flatMap(({ data, result }) => result.turns.filter(isFalseEnd).map((item) => ({ data, item })));
    if (wrong.length === 0) continue;
    out.push('');
    out.push(`FALSE ENDS of ${way}) ${WAYS[way]}: ${wrong.length}`);
    for (const { data, item } of wrong) {
      const turn = item.turn;
      out.push(
        `   ${turn.call} turn ${String(turn.index).padStart(2)} ${(turn.action ?? '-').padEnd(24)} ${falseEndKind(data, item) === 'words' ? 'MORE WORDS' : 'sound     '} ended ${Math.round(endOf(item) - turn.lastVoicedMs)} ms before their last voice, by ${item.by}${item.probability !== undefined ? ` ${item.probability.toFixed(2)}` : ''}; after: "${wordsAfterEnd(data, item)}"; turn: "${turn.transcript ?? ''}"`,
      );
    }
  }
  const heldH = results.get('h')!.flatMap(({ result }) => result.turns).filter((item) => item.heldBy);
  out.push('');
  const reason = (why: string | undefined) => (why ?? '').replace(/ on ".*$/, '');
  out.push(`HELD BY h: ${heldH.length} turns (${[...new Set(heldH.map((item) => reason(item.heldBy)))].map((why) => `${why} ${heldH.filter((item) => reason(item.heldBy) === why).length}`).join(', ')}); the words are the live words at that moment.`);
  for (const item of heldH) out.push(`   ${item.turn.call} turn ${String(item.turn.index).padStart(2)} ${(item.turn.action ?? '-').padEnd(24)} ${item.heldBy}; OpenAI wrote "${item.turn.transcript ?? ''}"`);

  out.push('');
  const phantomsH = results.get('h')!.flatMap(({ data, result }) => result.phantoms.map((phantom) => ({ phantom, segment: phantomSegment(data, phantom) })));
  out.push(`PHANTOM TURNS OF h: ${phantomsH.length}`);
  for (const { phantom, segment } of phantomsH) {
    out.push(
      `   ${segment.call} before turn ${String(segment.beforeTurn).padStart(2)}: ${phantom.candidate.by}${phantom.candidate.probability !== undefined ? ` ${phantom.candidate.probability.toFixed(2)}` : ''}, sound at ${(segment.startMs / 1000).toFixed(2)} s for ${segment.durationMs} ms, ${segment.playingMs} ms of it over playback; live words: ${segment.words.join(' ') || '-'}`,
    );
  }

  // The phantom segments of c: what each was.
  out.push('');
  const phantoms = results.get('c')!.flatMap(({ data, result }) => result.phantoms.map((phantom) => ({ data, segment: phantomSegment(data, phantom), phantom })));
  out.push(`PHANTOM SEGMENTS OF c: ${phantoms.length}. Silero heard speech, Smart Turn said complete, and OpenAI had no turn there.`);
  out.push('   call      before  start s   dur ms  Silero mean/max  gauge ms  playing ms  played 800 ms before  echo ncc @lag (unrelated)  live words');
  for (const { segment } of phantoms) {
    const echo = segment.echo ? `${segment.echo.ncc.toFixed(2)} @${String(Math.round(segment.echo.lagMs)).padStart(3)} (${segment.echo.baseline.toFixed(2)})` : 'not kept';
    out.push(
      `   ${segment.call}  ${String(segment.beforeTurn).padStart(6)}  ${(segment.startMs / 1000).toFixed(2).padStart(7)}  ${String(segment.durationMs).padStart(7)}  ${segment.sileroMean.toFixed(2)}/${segment.sileroMax.toFixed(2)}        ${String(segment.gaugeVoicedMs).padStart(8)}  ${String(segment.playingMs).padStart(10)}  ${String(segment.playedBeforeMs).padStart(20)}  ${echo.padStart(25)}  ${segment.words.length > 0 ? segment.words.join(' ') : '-'}`,
    );
  }
  if (clipsDir) {
    const target = resolve(process.env.INIT_CWD ?? process.cwd(), clipsDir);
    mkdirSync(target, { recursive: true });
    for (const { data, segment } of phantoms) {
      const clip = clipOf(data, segment.startMs - 1_300, segment.startMs + segment.durationMs + 500);
      const name = `${segment.call}-before-turn-${String(segment.beforeTurn).padStart(2, '0')}-at-${(segment.startMs / 1000).toFixed(1)}s`;
      writeFileSync(join(target, `${name}-caller.wav`), samplesToWav(clip.caller));
      if (clip.played) writeFileSync(join(target, `${name}-played.wav`), samplesToWav(clip.played));
    }
    out.push(`   Clips in ${target}: each from 1.3 s before the segment to 0.5 s after; "-played" is what the caller was hearing, on the same timeline.`);
  }

  // Silero against the gauge while the receptionist played.
  const play = calls.map(disagreement).reduce(
    (sum, item) => ({ frames: sum.frames + item.frames, both: sum.both + item.both, gaugeOnly: sum.gaugeOnly + item.gaugeOnly, sileroOnly: sum.sileroOnly + item.sileroOnly, neither: sum.neither + item.neither }),
    { frames: 0, both: 0, gaugeOnly: 0, sileroOnly: 0, neither: 0 },
  );
  const share = (n: number) => `${((100 * n) / Math.max(1, play.frames)).toFixed(1)}%`;
  out.push('');
  out.push(`WHILE THE RECEPTIONIST WAS PLAYING: ${play.frames} caller frames; gauge voice and Silero not ${play.gaugeOnly} (${share(play.gaugeOnly)}); Silero speech and gauge not ${play.sileroOnly} (${share(play.sileroOnly)}).`);

  const sileroTimes = calls.flatMap((call) => call.sileroMs);
  const smart = cache.measured().map((result) => result.featuresMs + result.inferenceMs);
  out.push(`ON THIS MACHINE: Silero median ${(median(sileroTimes.map((v) => v * 100)) ?? 0) / 100} ms a window; Smart Turn ${smart.length} asks, features + model median ${ms(median(smart))} ms, p90 ${ms(pct(smart, 0.9))} ms.`);
  console.log(`\n${out.join('\n')}\n`);

  if (args.includes('--turns')) {
    for (let i = 0; i < turnCount; i += 1) {
      const rows = ALL_WAYS.map((way) => results.get(way)!.flatMap(({ result }) => result.turns)[i]!);
      const turn = rows[0]!.turn;
      const cell = (way: Way, row: (typeof rows)[number]) => (row.endMs === null && way !== 'a' ? `${way}    -` : `${way}${String(Math.round(endOf(row) - turn.lastVoicedMs)).padStart(5)}${isFalseEnd(row) ? '!' : ' '}`);
      console.log(`${turn.call} ${String(turn.index).padStart(2)} ${(turn.action ?? '-').padEnd(24)} ${ALL_WAYS.map((way, k) => cell(way, rows[k]!)).join(' ')}  "${turn.transcript ?? ''}"`);
    }
  }
  await silero.close();
  await smartTurn.close();
}

main().catch((error: unknown) => {
  console.error(`\n✗ ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exit(1);
});
