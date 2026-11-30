/**
 * The receptionist's echo on recorded calls, and what an echo-aware voice
 * test would change (`call-echo.ts`, `call-turns.ts`).
 *
 *   npm run call:echo -- [journal.jsonl | directory] [more] [--threads 2]
 *
 * No place given: CALL_JOURNAL_DIR. Free, offline.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

import '../../../../database/load-env';
import { turnModelsDir } from '../../../audio/fetch-turn-models';
import { SileroVad } from '../../../audio/silero-vad';
import { SmartTurnModel } from '../../../audio/smart-turn';
import { parseJournal, type JournalEntry } from '../../../realtime/journal/call-journal';
import { mulawOfWav } from '../../../realtime/journal/caller-audio';
import {
  callerSpokeThen,
  echoAwareMask,
  echoModel,
  eventVoice,
  floorEvents,
  labelPhantom,
  maskedVoiceMs,
  segmentEcho,
  withSegmentEcho,
  type EchoModel,
  type LabelledPhantom,
} from './call-echo';
import { ALL_WAYS, SmartTurnCache, WAYS, loadCall, median, pct, phantomSegment, playWay, summarise, turnsOf, type CallData, type Way, type WayResult } from './call-turns';

const MARGINS = [3, 6, 9] as const;
const f1 = (n: number | null | undefined) => (n === null || n === undefined || !Number.isFinite(n) ? 'n/a' : n.toFixed(1));

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const threadsAt = args.indexOf('--threads');
  const threads = threadsAt >= 0 ? Number(args[threadsAt + 1]) : 2;
  /** Each Smart Turn answer taken to take 150 ms, so runs compare (`SmartTurnCache`). */
  const smartTurnMs = 150;
  const places = args.filter((arg, i) => !arg.startsWith('--') && i !== threadsAt + 1);
  const where = places.length > 0 ? places : process.env.CALL_JOURNAL_DIR ? [process.env.CALL_JOURNAL_DIR] : [];
  if (where.length === 0) throw new Error('No journals: give a file or directory, or set CALL_JOURNAL_DIR.');
  const files = where
    .flatMap((place) => {
      const path = [resolve(process.cwd(), place), resolve(process.env.INIT_CWD ?? process.cwd(), place)].find((candidate) => existsSync(candidate));
      if (!path) throw new Error(`Nothing at ${place}`);
      return statSync(path).isDirectory() ? readdirSync(path).filter((name) => name.endsWith('.jsonl')).map((name) => join(path, name)) : [path];
    })
    .filter((file) => existsSync(file.replace(/\.jsonl$/, '.wav')))
    .sort();

  const dir = turnModelsDir();
  const silero = await SileroVad.load(join(dir, 'silero_vad.onnx'));
  const smartTurn = await SmartTurnModel.load(join(dir, 'smart-turn-v3.2-cpu.onnx'), threads);
  const cache = new SmartTurnCache((turn) => smartTurn.predict(turn), smartTurnMs);

  interface Loaded {
    data: CallData;
    entries: readonly JournalEntry[];
    model: EchoModel;
    masks: Record<string, Uint8Array>;
    phantoms: WayResult['phantoms'];
  }
  const calls: Loaded[] = [];
  for (const file of files) {
    const call = basename(file).slice(0, 8);
    process.stdout.write(`  ${call} ...`);
    const journal = parseJournal(readFileSync(file, 'utf8'));
    const sentFile = file.replace(/\.jsonl$/, '-receptionist.wav');
    const sent = existsSync(sentFile) ? mulawOfWav(readFileSync(sentFile)) : null;
    const data = await loadCall(call, journal.entries, mulawOfWav(readFileSync(file.replace(/\.jsonl$/, '.wav'))), sent, silero.stream());
    // The phantoms of c, and each one's own echo search: where whole stretches show no echo, the call's lag and level come from these.
    const stretchModel = echoModel(data);
    const phantoms = (await playWay(data, 'c', cache)).phantoms;
    const searches = phantoms.flatMap((phantom) => {
      const segment = phantomSegment(data, phantom);
      const found = segmentEcho(stretchModel, segment.startMs, segment.startMs + segment.durationMs);
      return found ? [found] : [];
    });
    const model = withSegmentEcho(stretchModel, searches);
    const masks = Object.fromEntries(MARGINS.map((m) => [`echo ${m} dB`, echoAwareMask(model, m)]));
    calls.push({ data, entries: journal.entries, model, masks, phantoms });
    console.log(' read');
  }
  const out: string[] = [];

  // E1, E2: the echo of each call, and of its greeting.
  out.push('E1. ECHO, from 20 ms energy envelopes, lags 0 to 2,500 ms, against what was played on the playback timeline (sends queued as Twilio plays them, cut at each clear, moved by the median mark-echo trip).');
  out.push('    call      stretches  echoing  lag ms: median [min, p25, p75, max]   level dB  r median   noise floor  speech level');
  for (const { data, model } of calls) {
    if (!model.stretches) {
      out.push(`    ${data.call}  the receptionist's audio was not kept: no echo measure.   noise floor ${f1(model.noiseFloorDb)} dBFS, speech ${f1(model.speechLevelDb)} dBFS`);
      continue;
    }
    const echoing = model.stretches.filter((stretch) => stretch.r >= 0.5 && !stretch.greeting);
    if (model.fromSegments) {
      out.push(
        `    ${data.call}  ${String(model.stretches.length).padStart(9)}  ${String(echoing.length).padStart(7)}  none from whole stretches; from ${model.fromSegments} phantom segments: lag ${model.lagMs} ms [${model.lagSpread!.join(', ')}], level ${f1(model.levelDb)} dB   ${f1(model.noiseFloorDb).padStart(7)} dBFS  ${f1(model.speechLevelDb).padStart(6)} dBFS`,
      );
      continue;
    }
    const spread = model.lagSpread ? `[${model.lagSpread.join(', ')}]` : '';
    out.push(
      `    ${data.call}  ${String(model.stretches.length).padStart(9)}  ${String(echoing.length).padStart(7)}  ${String(model.lagMs ?? 'none').padStart(6)} ${spread.padEnd(26)}  ${f1(model.levelDb).padStart(8)}  ${f1(median(echoing.map((stretch) => stretch.r * 100)) === null ? null : median(echoing.map((stretch) => stretch.r * 100))! / 100).padStart(8)}   ${f1(model.noiseFloorDb).padStart(7)} dBFS  ${f1(model.speechLevelDb).padStart(6)} dBFS`,
    );
  }
  out.push('');
  out.push('E2. THE GREETING ALONE: lag and level, against the rest of the call (a match: lag within 40 ms and level within 3 dB).');
  for (const { data, model } of calls) {
    if (!model.stretches) continue;
    const g = model.greeting;
    if (!g) {
      out.push(`    ${data.call}  no greeting of a second or more before the caller's first turn.`);
      continue;
    }
    const match = g.r >= 0.5 && model.lagMs !== null && model.levelDb !== null && Math.abs(g.lagMs - model.lagMs) <= 40 && Math.abs(g.levelDb - model.levelDb) <= 3;
    out.push(`    ${data.call}  greeting: lag ${g.lagMs} ms, level ${f1(g.levelDb)} dB, r ${g.r.toFixed(2)};  rest: lag ${model.lagMs ?? 'none'} ms, level ${f1(model.levelDb)} dB;  ${g.r < 0.5 ? 'no echo found in the greeting' : match ? 'MATCHES' : 'does not match'}`);
  }

  // E6 first: the phantoms of c, labelled, and the requirements that would remove each.
  const labelled: LabelledPhantom[] = [];
  for (const { data, model, masks, phantoms } of calls) for (const phantom of phantoms) labelled.push(labelPhantom(data, model, phantom, masks));
  out.push('');
  out.push(`E1/E6. THE ${labelled.length} PHANTOMS OF c. echo share: of the frames above the noise floor, those the predicted echo explains within 6 dB. r: envelope correlation at the call's lag, the segment and 300 ms each side.`);
  out.push(`    Labels: echo when the segment's own search finds r >= 0.7 and 0.2 above its far r, or the call's echo explains 70% of it; mix at r >= 0.5 (0.15 above far) or 30%; otherwise faint noise (peak more than 10 dB below the caller's speech level) or caller speech.`);
  out.push('    call      before  start s  dur ms  label                              search: lag ms  r (far r)  r@call  share  peak dB  mean dB  speech dB  live words');
  for (const p of labelled) {
    out.push(
      `    ${p.call}  ${String(p.beforeTurn).padStart(6)}  ${(p.startMs / 1000).toFixed(2).padStart(7)}  ${String(p.durationMs).padStart(6)}  ${p.label.padEnd(33)}  ${p.search ? `${String(p.search.lagMs).padStart(6)}  ${p.search.r.toFixed(2)} (${p.search.farR.toFixed(2)})` : '       not kept'}  ${p.r === null ? '  n/a' : p.r.toFixed(2).padStart(5)}  ${p.echoShare === null ? '  n/a' : p.echoShare.toFixed(2).padStart(5)}  ${f1(p.peakDb).padStart(7)}  ${f1(p.meanDb).padStart(7)}  ${f1(p.speechLevelDb).padStart(9)}  ${p.words.join(' ') || '-'}`,
    );
  }
  const byLabel = new Map<string, LabelledPhantom[]>();
  for (const p of labelled) byLabel.set(p.label, [...(byLabel.get(p.label) ?? []), p]);
  out.push(`    By label: ${[...byLabel].map(([label, items]) => `${label} ${items.length}`).join(', ')}`);
  out.push('    Per call, phantoms the echo explains (echo + mix): ' + calls.map(({ data }) => `${data.call} ${labelled.filter((p) => p.call === data.call && (p.label === 'echo' || p.label === 'mix')).length}/${labelled.filter((p) => p.call === data.call).length}`).join(', '));
  out.push('');
  out.push('E6. WHICH REQUIREMENT REMOVES WHICH PHANTOMS (a phantom is removed when less than 96 ms of its Silero speech passes, so Smart Turn is never asked):');
  const requirements = Object.keys(labelled[0]?.removedBy ?? {});
  out.push(`    ${'group'.padEnd(34)} ${'n'.padStart(3)}  ${requirements.map((r) => r.padStart(16)).join('')}`);
  for (const [label, items] of [...byLabel].sort()) {
    out.push(`    ${label.padEnd(34)} ${String(items.length).padStart(3)}  ${requirements.map((r) => String(items.filter((p) => p.removedBy[r]).length).padStart(16)).join('')}`);
  }

  // E3, E4: the floor's events on the real calls.
  out.push('');
  out.push('E4. TODAY: the floor paused or stopped the receptionist on the caller line; how many of those were its own voice (70% or more of the voiced frames in the floor\'s window explained by the predicted echo within 6 dB).');
  type Event = ReturnType<typeof floorEvents>[number] & { call: string; voicedMs: number; echoMs: number; spoke: string | null; data: CallData; masks: Record<string, Uint8Array> };
  const events: Event[] = [];
  for (const { data, entries, model, masks } of calls) {
    if (!model.played || model.lagMs === null) continue;
    for (const event of floorEvents(entries)) events.push({ ...event, call: data.call, ...eventVoice(data, model, event), spoke: callerSpokeThen(data, event), data, masks });
  }
  const isEcho = (event: Event) => event.voicedMs >= 60 && event.echoMs / event.voicedMs >= 0.7;
  for (const kind of ['hold resumed', 'interrupted', 'clear'] as const) {
    const of = events.filter((event) => event.kind === kind);
    const paused = of.filter((event) => event.paused);
    out.push(`    ${kind.padEnd(13)} ${String(of.length).padStart(3)}, of which paused ${paused.length}; its own voice: ${of.filter(isEcho).length} (paused ${paused.filter(isEcho).length})`);
  }
  out.push('    Only the calls with the receptionist\'s audio kept and an echo found are counted.');

  out.push('');
  out.push('E3. THE ECHO-AWARE VOICE TEST: real interruptions still heard (voice the gauge and the test both pass, in the floor\'s window, at least 120 ms / at least 300 ms).');
  const interruptions = events.filter((event) => event.kind === 'interrupted');
  out.push(`    The journals hold ${interruptions.length} interruptions (AI_INTERRUPTED: holds that ended in a stop) on calls with an echo measure; ${interruptions.filter((event) => event.spoke).length} with a caller turn OpenAI wrote words for around them.`);
  for (const event of interruptions) {
    out.push(
      `      ${event.call} at ${(event.atMs / 1000).toFixed(1).padStart(6)} s: voiced ${event.voicedMs} ms, of it echo ${event.echoMs} ms; ${MARGINS.map((m) => `${m} dB keeps ${maskedVoiceMs(event.data, event.masks[`echo ${m} dB`]!, event)} ms`).join(', ')}; OpenAI heard: ${event.spoke ? `"${event.spoke}"` : 'nothing'}`,
    );
  }

  // E3 phantoms remaining and E5: the table with and without the test.
  out.push('');
  out.push('E3/E5. EVERY WAY, without and with the echo-aware voice test (ms from the last voiced frame; a turn not ended by a way timed at OpenAI\'s end):');
  out.push(`    ${'way'.padEnd(38)} ${'test'.padEnd(9)} ${'median'.padStart(6)} ${'p90'.padStart(6)}  false: words sound  phantoms  missed  interruptions heard >=120/>=300 ms`);
  for (const config of ['off', ...MARGINS.map((m) => `echo ${m} dB`)]) {
    const rows = new Map<Way, Array<{ data: CallData; result: WayResult }>>();
    for (const { data, masks } of calls) {
      const masked = config === 'off' ? data : { ...data, voiceMask: masks[config]! };
      const turns = turnsOf(masked);
      for (const way of ALL_WAYS) rows.set(way, [...(rows.get(way) ?? []), { data: masked, result: await playWay(masked, way, cache, turns) }]);
    }
    const heard = (min: number) =>
      config === 'off'
        ? interruptions.filter((event) => event.voicedMs >= min).length
        : interruptions.filter((event) => maskedVoiceMs(event.data, event.masks[config]!, event) >= min).length;
    for (const way of ALL_WAYS) {
      const s = summarise(rows.get(way)!, ['e', 'f', 'g', 'h'].includes(way));
      out.push(
        `    ${`${way}) ${WAYS[way]}`.padEnd(38)} ${config.padEnd(9)} ${String(median(s.endedMs) ?? 'n/a').padStart(6)} ${String(pct(s.endedMs, 0.9) ?? 'n/a').padStart(6)}  ${String(s.falseWords).padStart(12)} ${String(s.falseSound).padStart(5)}  ${String(s.phantoms).padStart(8)}  ${String(['e', 'f', 'g', 'h'].includes(way) ? s.missed : '-').padStart(6)}  ${way === 'a' ? `${heard(120)}/${heard(300)} of ${interruptions.length}` : ''}`,
      );
    }
  }
  console.log(`\n${out.join('\n')}\n`);
  await silero.close();
  await smartTurn.close();
}

main().catch((error: unknown) => {
  console.error(`\n✗ ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
  process.exit(1);
});
