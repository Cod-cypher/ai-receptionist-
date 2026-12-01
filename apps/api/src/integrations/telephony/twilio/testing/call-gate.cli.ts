/**
 * Opening and ending turns on our own, on recorded calls (`call-gate.ts`):
 * the gate sweep, which of OpenAI's turns were speech, the caller-speech
 * phantoms, the live transcriber's timeliness, and the standalone numbers.
 *
 *   npm run call:gate -- [journal.jsonl | directory] [more] [--threads 2] [--gate P,L,D]
 *
 * No place given: CALL_JOURNAL_DIR. `--gate`: the strong-voice gate for the
 * standalone numbers; otherwise the sweep's best. Free, offline.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

import '../../../../database/load-env';
import { turnModelsDir } from '../../../audio/fetch-turn-models';
import { SileroVad } from '../../../audio/silero-vad';
import { SmartTurnModel } from '../../../audio/smart-turn';
import { parseJournal, type JournalEntry } from '../../../realtime/journal/call-journal';
import { mulawOfWav } from '../../../realtime/journal/caller-audio';
import { echoModel, envelope, labelPhantom, segmentEcho, withSegmentEcho, FRAME_MS, type EchoModel } from './call-echo';
import {
  CEILINGS_A,
  CEILINGS_B,
  inTurn,
  openOf,
  segmentsOf,
  standalone,
  stalls,
  sttLags,
  type Ceilings,
  type Gate,
  type OwnEnd,
  type Segment,
  type SttLag,
} from './call-gate';
import { SmartTurnCache, falseEndKind, isFalseEnd, loadCall, median, pct, phantomSegment, playWay, turnsOf, wordsAfterEnd, type CallData, type Turn, type WayResult } from './call-turns';

/**
 * Step 2: OpenAI's turns with no live word placed in them, judged by hand
 * from OpenAI's transcript, the live transcriber's text near them (however
 * late) and their level against the caller's own. `call:turn` → real speech,
 * and why.
 */
const MISSED_TURNS: Record<string, { real: boolean; why: string }> = {
  '073065aa:7': { real: true, why: 'the live transcriber heard "Trevor Johnson." too, 26 s late (its stall); loud, Silero 0.91' },
  '073065aa:8': { real: true, why: 'the live transcriber heard "I don\'t know." too, 27 s late (its stall)' },
  '073065aa:9': { real: true, why: 'in the stall; 4 s of voice at the caller\'s level and above, Silero 0.91' },
  '073065aa:10': { real: true, why: 'in the stall; a full sentence from OpenAI, Silero 0.90' },
  '073065aa:12': { real: true, why: 'in the stall; a full sentence from OpenAI, Silero 0.76' },
  '073065aa:14': { real: true, why: 'in the stall; "Yeah" to the close, Silero 0.77, at the caller\'s level' },
  '0cf1736c:2': { real: true, why: '1.2 s of voice 11 dB above the caller\'s level, Silero 0.75; OpenAI caught the first word only' },
  '0cf1736c:10': { real: false, why: '"Hmm." with Silero 0.32: OpenAI\'s word for a noise' },
  '0cf1736c:11': { real: false, why: '15 dB below the caller, Silero 0.31' },
  '0cf1736c:12': { real: false, why: '"Hmm." again, 240 ms, Silero 0.52, no words from the live transcriber' },
  '0cf1736c:13': { real: false, why: 'voice-like (Silero 0.99) but no English words from either transcriber: OpenAI wrote Tamil' },
  '0cf1736c:14': { real: false, why: '60 ms, 17 dB below the caller' },
  '116f03e7:1': { real: false, why: 'at the call\'s start, 240 ms, OpenAI wrote Tamil, no live words' },
  '116f03e7:6': { real: false, why: '140 ms with Silero 0.49: too short for the "Yeah" OpenAI wrote' },
  '116f03e7:7': { real: true, why: 'the live transcriber heard words ("Joe Poby") 2 s later; loud' },
  '116f03e7:16': { real: false, why: '"it." with Silero 0.60 and no live words: OpenAI\'s word for a noise' },
  '18120637:12': { real: true, why: '"Well", Silero 0.94, at the caller\'s level' },
  '18120637:13': { real: true, why: '"Yes." to the confirmation, Silero 0.99, 7 dB above the caller\'s level; the live transcriber missed it' },
  'ada4611e:1': { real: true, why: 'the live transcriber heard "Yeah. How\'s it going?" 2.2 s later' },
  'ada4611e:9': { real: false, why: 'voice-like (Silero 0.98) but no English words from either transcriber: OpenAI wrote Urdu' },
};

const P_VALUES = [0.6, 0.7, 0.8];
const L_VALUES = [250, 350, 450];
const D_VALUES = [6, 10, 14];
const GROUPS = ['echo', 'mix', 'faint noise', 'caller speech'] as const;
type Group = (typeof GROUPS)[number];
const groupOf = (label: string): Group => (label.startsWith('faint') ? 'faint noise' : label.startsWith('caller') ? 'caller speech' : (label as Group));

const f0 = (n: number | null | undefined) => (n === null || n === undefined || !Number.isFinite(n) ? 'n/a' : String(Math.round(n)));
const f1 = (n: number | null | undefined) => (n === null || n === undefined || !Number.isFinite(n) ? 'n/a' : n.toFixed(1));
const s2 = (ms: number) => (ms / 1000).toFixed(2);

interface Loaded {
  data: CallData;
  entries: readonly JournalEntry[];
  model: EchoModel;
  env: Float64Array;
  turns: Turn[];
  cPhantoms: WayResult['phantoms'];
  lags: SttLag[];
  stalled: Array<{ fromMs: number; toMs: number; worstMs: number }>;
}

const key = (turn: Turn) => `${turn.call}:${turn.index}`;

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const valueOf = (flag: string) => {
    const at = args.indexOf(flag);
    return at >= 0 ? args[at + 1] : undefined;
  };
  const threads = Number(valueOf('--threads') ?? 2);
  const gateArg = valueOf('--gate');
  const skip = new Set([valueOf('--threads'), gateArg].filter(Boolean));
  const places = args.filter((arg) => !arg.startsWith('--') && !skip.has(arg));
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
  const cache = new SmartTurnCache((turn) => smartTurn.predict(turn), 150);

  const calls: Loaded[] = [];
  for (const file of files) {
    const call = basename(file).slice(0, 8);
    process.stdout.write(`  ${call} ...`);
    const journal = parseJournal(readFileSync(file, 'utf8'));
    const sentFile = file.replace(/\.jsonl$/, '-receptionist.wav');
    const sent = existsSync(sentFile) ? mulawOfWav(readFileSync(sentFile)) : null;
    const data = await loadCall(call, journal.entries, mulawOfWav(readFileSync(file.replace(/\.jsonl$/, '.wav'))), sent, silero.stream());
    // The echo model as call:echo makes it, for the same labels.
    const stretchModel = echoModel(data);
    const cPhantoms = (await playWay(data, 'c', cache)).phantoms;
    const searches = cPhantoms.flatMap((phantom) => {
      const segment = phantomSegment(data, phantom);
      const found = segmentEcho(stretchModel, segment.startMs, segment.startMs + segment.durationMs);
      return found ? [found] : [];
    });
    const lags = sttLags(journal.entries);
    calls.push({
      data,
      entries: journal.entries,
      model: withSegmentEcho(stretchModel, searches),
      env: envelope(data.caller8k),
      turns: turnsOf(data),
      cPhantoms,
      lags,
      stalled: stalls(lags, data.caller8k.length / 8),
    });
    console.log(' read');
  }
  const out: string[] = [];
  const isReal = (turn: Turn) => (turn.firstWordMs !== null ? true : (MISSED_TURNS[key(turn)]?.real ?? true));
  const inStall = (loaded: Loaded, ms: number) => loaded.stalled.some((stall) => ms >= stall.fromMs && ms <= stall.toMs);
  const allTurns = calls.flatMap((loaded) => loaded.turns.map((turn) => ({ loaded, turn })));
  const realTurns = allTurns.filter(({ turn }) => isReal(turn));
  out.push(`${calls.length} calls, ${allTurns.length} OpenAI turns with speech in them; ${realTurns.length} real speech (step 2).`);

  /* ------------------------------------------------------------ step 4 */
  out.push('');
  out.push("STEP 4. THE LIVE TRANSCRIBER'S TIMELINESS: lag = where the caller's audio was when a result arrived, minus where its last word ends. ms.");
  out.push('    call      interims: n  median   p90    max     finals: n  median   p90    max   stalled (lag > 5 s)');
  for (const loaded of calls) {
    const row = (kind: 'interim' | 'final') => {
      const lags = loaded.lags.filter((lag) => lag.kind === kind).map((lag) => lag.lagMs);
      return `${String(lags.length).padStart(4)}  ${f0(median(lags)).padStart(6)} ${f0(pct(lags, 0.9)).padStart(6)} ${f0(lags.length ? Math.max(...lags) : null).padStart(6)}`;
    };
    const stallText = loaded.stalled.map((stall) => `${s2(stall.fromMs)} s to ${stall.toMs >= loaded.data.caller8k.length / 8 - 1 ? 'the end' : `${s2(stall.toMs)} s`} (worst ${s2(stall.worstMs)} s)`).join('; ') || '-';
    out.push(`    ${loaded.data.call}       ${row('interim')}        ${row('final')}   ${stallText}`);
  }
  const all = (kind: 'interim' | 'final') => calls.flatMap((loaded) => loaded.lags.filter((lag) => lag.kind === kind && !inStall(loaded, lag.lastWordMs)).map((lag) => lag.lagMs));
  out.push(`    all, outside stalls: interims median ${f0(median(all('interim')))} p90 ${f0(pct(all('interim'), 0.9))}; finals median ${f0(median(all('final')))} p90 ${f0(pct(all('final'), 0.9))}`);
  const noWordBy = (ms: number) =>
    realTurns.filter(({ loaded, turn }) => {
      const arrivals = loaded.data.words.filter((word) => (word.fromMs + word.toMs) / 2 >= turn.startMs - 420 && (word.fromMs + word.toMs) / 2 <= turn.openAiEndMs + 120).map((word) => word.arrivedMs);
      return !arrivals.some((at) => at <= turn.lastVoicedMs + ms);
    });
  for (const by of [300, 600, 1_000]) {
    const late = noWordBy(by);
    const outside = late.filter(({ loaded, turn }) => !inStall(loaded, turn.lastVoicedMs));
    out.push(`    Real-speech turns with no word placed in them by ${by} ms after their last voiced frame: ${late.length} of ${realTurns.length} (${outside.length} outside stalls).`);
  }

  /* ------------------------------------------------------------ step 2 */
  out.push('');
  out.push("STEP 2. OPENAI'S TURNS WITH NO LIVE WORD PLACED IN THEM (the words gate never opens them). Level: loudest and mean of the gauge's voiced frames, against the caller's speech level.");
  for (const { loaded, turn } of allTurns.filter(({ turn }) => turn.firstWordMs === null)) {
    const { data, env, model } = loaded;
    const voicedDb = data.frames.filter((frame) => frame.voiced && frame.atMs >= turn.startMs && frame.atMs < turn.openAiEndMs).map((frame) => env[Math.floor(frame.atMs / FRAME_MS)]!);
    const near = data.words.filter((word) => word.toMs > turn.startMs - 500 && word.fromMs < turn.openAiEndMs + 500);
    const dg = near.length > 0 ? `"${[...new Set(near.map((word) => `${word.final ? '' : '~'}${word.text}`))].join(' ')}" arriving ${s2(Math.min(...near.map((word) => word.arrivedMs)) - turn.lastVoicedMs)} s after the last voice` : 'none';
    const windows = data.windows.filter((window) => window.endMs > turn.startMs && window.endMs <= turn.lastVoicedMs);
    const label = MISSED_TURNS[key(turn)];
    out.push(
      `    ${turn.call} turn ${String(turn.index).padStart(2)} ${(turn.action ?? '-').padEnd(22)} at ${s2(turn.startMs).padStart(6)} s  voiced ${String(turn.voiced.reduce((sum, [a, b]) => sum + b - a, 0)).padStart(4)} ms  peak ${f1(Math.max(...voicedDb))} mean ${f1(10 * Math.log10(voicedDb.reduce((sum, db) => sum + 10 ** (db / 10), 0) / Math.max(1, voicedDb.length)))} (speech ${f1(model.speechLevelDb)}) dB  Silero mean ${(windows.reduce((sum, window) => sum + window.probability, 0) / Math.max(1, windows.length)).toFixed(2)}${inStall(loaded, turn.lastVoicedMs) ? '  IN STALL' : ''}`,
    );
    out.push(`        OpenAI: "${turn.transcript ?? ''}"   live words: ${dg}   => ${label ? `${label.real ? 'REAL SPEECH' : 'NOT SPEECH'}: ${label.why}` : 'not labelled yet'}`);
  }

  /* ------------------------------------------------------------ step 1 */
  out.push('');
  out.push(`STEP 1. THE GATE, segment by segment (Silero as in (g), cut at OpenAI's commits). A word opens a segment when it arrives within 2 s of its last speech.`);
  const segs = calls.map((loaded) => ({ loaded, segments: segmentsOf(loaded.data) }));
  // Segments outside real speech, each labelled once.
  const outside: Array<{ loaded: Loaded; segment: Segment; group: Group }> = [];
  const turnSegments = new Map<string, Segment[]>();
  for (const { loaded, segments } of segs) {
    for (const segment of segments) {
      const turn = loaded.turns.find((item) => inTurn(item, segment.lastSpeechMs));
      if (turn && isReal(turn)) {
        turnSegments.set(key(turn), [...(turnSegments.get(key(turn)) ?? []), segment]);
        continue;
      }
      const next = loaded.turns.find((item) => item.startMs >= segment.lastSpeechMs) ?? turn;
      const labelled = labelPhantom(
        loaded.data,
        loaded.model,
        {
          call: loaded.data.call,
          beforeTurn: next?.index ?? 0,
          turnStartMs: next?.startMs ?? segment.lastSpeechMs,
          candidate: { atMs: segment.askMs, lastSpeechMs: segment.lastSpeechMs, by: 'smart turn' },
          asked: { atMs: segment.askMs, lastSpeechMs: segment.lastSpeechMs, segmentStartMs: segment.startMs, bufferFromMs: segment.bufferFromMs },
        },
        {},
      );
      outside.push({ loaded, segment, group: groupOf(labelled.label) });
    }
  }
  const missedBy = (gate: Gate) =>
    realTurns.filter(({ turn }) => !(turnSegments.get(key(turn)) ?? []).some((segment) => openOf(segment, gate) !== null));
  out.push(
    `    ${outside.length} segments outside real speech (${GROUPS.map((group) => `${group} ${outside.filter((item) => item.group === group).length}`).join(', ')}); ${realTurns.length} real-speech turns, ${realTurns.filter(({ turn }) => !turnSegments.has(key(turn))).length} with no segment at all.`,
  );
  out.push(`    ${'gate'.padEnd(26)} phantoms opened: all  ${GROUPS.map((group) => group.padStart(13)).join('')}   real turns missed: all  in stall  outside`);
  const sweep: Array<{ gate: Gate; name: string; phantoms: number; missedOutside: number; missed: number }> = [];
  const row = (name: string, gate: Gate) => {
    const opened = outside.filter(({ segment }) => openOf(segment, gate) !== null);
    const missed = missedBy(gate);
    const missedOutside = missed.filter(({ loaded, turn }) => !inStall(loaded, turn.lastVoicedMs)).length;
    sweep.push({ gate, name, phantoms: opened.length, missedOutside, missed: missed.length });
    out.push(
      `    ${name.padEnd(26)} ${String(opened.length).padStart(20)}  ${GROUPS.map((group) => String(opened.filter((item) => item.group === group).length).padStart(13)).join('')}   ${String(missed.length).padStart(22)}  ${String(missed.length - missedOutside).padStart(8)}  ${String(missedOutside).padStart(7)}`,
    );
  };
  row('words only', { words: true, strong: null });
  for (const p of P_VALUES) for (const l of L_VALUES) for (const d of D_VALUES) row(`words or P ${p} L ${l} D ${d}`, { words: true, strong: { p, l, d } });
  const ranked = [...sweep].sort((x, y) => x.missedOutside - y.missedOutside || x.phantoms - y.phantoms || x.missed - y.missed);
  const best = gateArg
    ? (() => {
        const [p, l, d, shortL, shortP] = gateArg.split(',').map(Number);
        const gate: Gate = { words: true, strong: { p: p!, l: l!, d: d!, ...(shortL ? { shortL, shortP: shortP ?? 0.9 } : {}) } };
        const name = `words or P ${p} L ${l}${shortL ? ` (${shortL} at P ${shortP ?? 0.9})` : ''} D ${d}`;
        row(name, gate);
        return { gate, name };
      })()
    : ranked[0]!;
  out.push(`    Best (fewest real turns missed outside the stall, then fewest phantoms opened): ${ranked[0]!.name}.${gateArg ? ` Standalone uses --gate: ${best.name}.` : ''}`);
  const bestMissed = missedBy(best.gate);
  out.push(`    Real-speech turns ${best.name} misses:`);
  for (const { loaded, turn } of bestMissed) {
    const segments = turnSegments.get(key(turn)) ?? [];
    out.push(
      `      ${turn.call} turn ${String(turn.index).padStart(2)} "${turn.transcript ?? ''}"${inStall(loaded, turn.lastVoicedMs) ? ' IN STALL' : ''}: ${segments.length === 0 ? 'no segment (Silero never heard 96 ms of speech in it)' : segments.map((segment) => `segment ${segment.lengthMs} ms, Silero ${segment.sileroMean.toFixed(2)}, peak ${f1(segment.peakDb)} dB, level ${f1(segment.levelDb)} dB, words ${segment.firstWordMs === null ? 'none' : `${s2(segment.firstWordMs - segment.lastSpeechMs)} s after`}`).join('; ')}`,
    );
  }

  /* ------------------------------------------------------------ step 3 */
  out.push('');
  out.push("STEP 3. THE PHANTOMS OF (c) LABELLED CALLER SPEECH: what was said, and what OpenAI did around them (positions in the caller's audio, s).");
  for (const loaded of calls) {
    for (const phantom of loaded.cPhantoms) {
      const labelled = labelPhantom(loaded.data, loaded.model, phantom, {});
      if (!labelled.label.startsWith('caller speech')) continue;
      const from = labelled.startMs;
      const to = labelled.startMs + labelled.durationMs;
      const near = loaded.data.words.filter((word) => word.toMs > from - 1_000 && word.fromMs < to + 1_000);
      const before = loaded.turns.filter((turn) => turn.openAiEndMs <= from).at(-1);
      const after = loaded.turns.find((turn) => turn.startMs >= from);
      out.push(`    ${loaded.data.call} at ${s2(from)}-${s2(to)} s, peak ${f1(labelled.peakDb)} dB (speech ${f1(labelled.speechLevelDb)}), Silero ${labelled.sileroMean.toFixed(2)}, ${labelled.playingMs} ms over playback`);
      out.push(`        live words within 1 s: ${near.length ? near.map((word) => `${word.final ? '' : '~'}${word.text}@${s2(word.fromMs)}`).join(' ') : 'none'}`);
      out.push(`        OpenAI turn before: ${before ? `#${before.index} "${before.transcript ?? ''}" ended ${s2(before.openAiEndMs)}` : '-'};  after: ${after ? `#${after.index} "${after.transcript ?? ''}" ${s2(after.startMs)}-${s2(after.openAiEndMs)}, answering ${after.action ?? '-'}` : '-'}`);
      for (const line of eventsNear(loaded.entries, from - 2_000, to + 2_000)) out.push(`        ${line}`);
    }
  }

  /* ------------------------------------------------------------ step 5 */
  out.push('');
  out.push(`STEP 5. STANDALONE, no OpenAI turn end behind it: gate ${best.name}; Smart Turn asked at 128 ms of quiet, an end at 250 ms when it says complete; ceilings from the last speech. Judged on real-speech turns; ms from the last voiced frame.`);
  out.push('    ceilings                     median    p90  false: words sound  phantoms  missed (stall/outside)  merged  by Smart Turn  by ceiling  Smart Turn p at ceiling ends: median [min, max]');
  const details: string[] = [];
  for (const ceilings of [CEILINGS_A, CEILINGS_B]) {
    for (const gate of [best.gate, { words: true, strong: null } as Gate]) {
      const label = `${ceilings.name} ${ceilings.yesNo}/${ceilings.default}/${ceilings.long}${gate.strong ? '' : ', words only'}`;
      const result = await standaloneSummary(calls, gate, ceilings, cache, isReal, inStall);
      out.push(
        `    ${label.padEnd(28)} ${f0(median(result.endedMs)).padStart(6)} ${f0(pct(result.endedMs, 0.9)).padStart(6)}  ${String(result.falseWords).padStart(12)} ${String(result.falseSound).padStart(5)}  ${String(result.phantoms.length).padStart(8)}  ${`${result.missed.length} (${result.missedInStall}/${result.missed.length - result.missedInStall})`.padStart(22)}  ${String(result.merged.length).padStart(6)}  ${String(result.bySmart).padStart(13)}  ${String(result.byCeiling).padStart(10)}  ${f1(median(result.ceilingP.map((p) => p * 100)) === null ? null : median(result.ceilingP.map((p) => p * 100))! / 100)} [${result.ceilingP.length ? `${Math.min(...result.ceilingP).toFixed(2)}, ${Math.max(...result.ceilingP).toFixed(2)}` : '-'}]`,
      );
      if (!gate.strong) {
        details.push('', `  ${label}: phantoms by group: ${GROUPS.map((group) => `${group} ${result.phantoms.filter((item) => item.group === group).length}`).join(', ')}`);
        for (const line of result.lines.filter((text) => /^(MISSED|PHANTOM|FALSE)/.test(text))) details.push(`    ${line}`);
        continue;
      }
      details.push('', `  ${label}: phantoms by group: ${GROUPS.map((group) => `${group} ${result.phantoms.filter((item) => item.group === group).length}`).join(', ')}; ended turns ${result.endedMs.length}; Smart Turn ended ${pctOf(result.bySmart, result.bySmart + result.byCeiling)}, the ceiling ${pctOf(result.byCeiling, result.bySmart + result.byCeiling)} (of those, ${result.wordsAlone} turns of words alone, where Silero heard no speech).`);
      details.push(`    Smart Turn's probability on the ceiling ends: ${histogram(result.ceilingP)}`);
      for (const line of result.lines) details.push(`    ${line}`);
    }
  }
  out.push(...details);

  console.log(`\n${out.join('\n')}\n`);
  await silero.close();
  await smartTurn.close();
}

const pctOf = (n: number, of: number) => `${of === 0 ? 0 : Math.round((100 * n) / of)}%`;
function histogram(values: readonly number[]): string {
  const bins = [0, 0.1, 0.3, 0.5, 0.7, 0.9, 1.01];
  return bins
    .slice(0, -1)
    .map((low, i) => `${low.toFixed(1)}-${Math.min(1, bins[i + 1]!).toFixed(1)}: ${values.filter((value) => value >= low && value < bins[i + 1]!).length}`)
    .join(', ');
}

async function standaloneSummary(
  calls: readonly Loaded[],
  gate: Gate,
  ceilings: Ceilings,
  cache: SmartTurnCache,
  isReal: (turn: Turn) => boolean,
  inStall: (loaded: Loaded, ms: number) => boolean,
) {
  const result = {
    endedMs: [] as number[],
    falseWords: 0,
    falseSound: 0,
    phantoms: [] as Array<{ end: OwnEnd; group: Group }>,
    missed: [] as Turn[],
    missedInStall: 0,
    merged: [] as Turn[],
    bySmart: 0,
    byCeiling: 0,
    ceilingP: [] as number[],
    /** Turns of words alone, where Silero heard no speech: ended at the ceiling, Smart Turn never asked. */
    wordsAlone: 0,
    lines: [] as string[],
  };
  for (const loaded of calls) {
    const { ends, segments } = await standalone(loaded.data, gate, ceilings, cache);
    const real = loaded.turns.filter(isReal);
    // An end is a real turn's when the sound it ends overlaps that turn's voice.
    const covers = (end: OwnEnd, turn: Turn) => end.turnFromMs < turn.lastVoicedMs && end.lastSpeechMs > turn.startMs;
    for (const end of ends) {
      if (real.some((turn) => covers(end, turn))) continue;
      const turn = loaded.turns.find((item) => inTurn(item, end.lastSpeechMs));
      const next = loaded.turns.find((item) => item.startMs >= end.lastSpeechMs) ?? turn;
      const labelled = labelPhantom(
        loaded.data,
        loaded.model,
        {
          call: loaded.data.call,
          beforeTurn: next?.index ?? 0,
          turnStartMs: next?.startMs ?? end.lastSpeechMs,
          candidate: { atMs: end.endMs, lastSpeechMs: end.lastSpeechMs, by: 'smart turn' },
          asked: { atMs: end.segment.askMs, lastSpeechMs: end.lastSpeechMs, segmentStartMs: end.turnFromMs, bufferFromMs: end.segment.bufferFromMs },
        },
        {},
      );
      const group = groupOf(labelled.label);
      result.phantoms.push({ end, group });
      result.lines.push(
        `PHANTOM ${loaded.data.call} ${s2(end.turnFromMs)}-${s2(end.lastSpeechMs)} s ${group}${turn ? ` (OpenAI turn ${turn.index} "${turn.transcript ?? ''}", not speech)` : ''}: opened by ${end.openedBy}, ended by ${end.by} ${end.probability.toFixed(2)}; peak ${f1(labelled.peakDb)} dB, Silero ${labelled.sileroMean.toFixed(2)}; words: ${labelled.words.join(' ') || '-'}`,
      );
    }
    real.forEach((turn, i) => {
      const first = ends.find((end) => covers(end, turn));
      if (!first) {
        result.missed.push(turn);
        if (inStall(loaded, turn.lastVoicedMs)) result.missedInStall += 1;
        const opened = segments.some((segment) => inTurn(turn, segment.lastSpeechMs) && segment.opened);
        result.lines.push(`MISSED  ${turn.call} turn ${String(turn.index).padStart(2)} "${turn.transcript ?? ''}"${inStall(loaded, turn.lastVoicedMs) ? ' IN STALL' : ''}${opened ? ' (opened, never ended)' : ''}`);
        return;
      }
      const next = real[i + 1];
      if (next && covers(first, next)) {
        result.merged.push(turn);
        result.lines.push(`merged  ${turn.call} turn ${String(turn.index).padStart(2)} "${turn.transcript ?? ''}" with turn ${next.index} "${next.transcript ?? ''}": no end between them (${s2(next.startMs - turn.lastVoicedMs)} s apart)`);
        return;
      }
      const item = { turn, endMs: first.endMs };
      if (first.by === 'smart turn') result.bySmart += 1;
      else {
        result.byCeiling += 1;
        if (Number.isFinite(first.probability)) result.ceilingP.push(first.probability);
        else result.wordsAlone += 1;
      }
      if (isFalseEnd(item)) {
        const kind = falseEndKind(loaded.data, item);
        if (kind === 'words') result.falseWords += 1;
        else result.falseSound += 1;
        result.lines.push(
          `FALSE   ${turn.call} turn ${String(turn.index).padStart(2)} ${(turn.action ?? '-').padEnd(22)} ${kind === 'words' ? 'MORE WORDS' : 'sound     '} ended ${s2(turn.lastVoicedMs - first.endMs)} s before the last voice, by ${first.by} ${first.probability.toFixed(2)}; after: "${wordsAfterEnd(loaded.data, item)}"; turn: "${turn.transcript ?? ''}"`,
        );
        return;
      }
      const tookMs = first.endMs - turn.lastVoicedMs;
      result.endedMs.push(tookMs);
      if (tookMs > 1_900) result.lines.push(`late    ${turn.call} turn ${String(turn.index).padStart(2)} ${(turn.action ?? '-').padEnd(22)} ended ${s2(tookMs)} s after the last voice, by ${first.by} ${first.probability.toFixed(2)} (the sound it ended: ${s2(first.turnFromMs)}-${s2(first.lastSpeechMs)} s; OpenAI's turn ${s2(turn.startMs)}-${s2(turn.openAiEndMs)} s); "${turn.transcript ?? ''}"`);
    });
  }
  return result;
}

/** What the journal says happened between two positions in the caller's audio. */
function eventsNear(entries: readonly JournalEntry[], fromMs: number, toMs: number): string[] {
  const lines: string[] = [];
  let callerBytes = 0;
  const record = (value: unknown): Record<string, unknown> => (typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {});
  for (const entry of entries) {
    const data = record(entry.data);
    if (entry.dir === 'in' && entry.source === 'twilio' && entry.name === 'media') {
      callerBytes += typeof data.bytes === 'number' ? data.bytes : 0;
      continue;
    }
    const at = callerBytes / 8;
    if (at < fromMs || at > toMs) continue;
    let text: string | null = null;
    if (entry.source === 'model' && ['onSpeechStarted', 'onSpeechStopped', 'onCallerTurn', 'onCallerTranscript', 'onResponseStarted', 'onResponseDone'].includes(entry.name)) {
      text = `OpenAI ${entry.name}${typeof data.text === 'string' ? ` "${data.text}"` : ''}`;
    } else if (entry.source === 'stt' && entry.name !== 'opened') {
      text = `live ${entry.name}${typeof data.text === 'string' ? ` "${data.text}"` : ''}`;
    } else if (entry.dir === 'out' && entry.source === 'twilio' && entry.name === 'clear') text = 'clear';
    else if (entry.dir === 'out' && entry.source === 'call' && entry.name === 'callSession.logCallEvent') {
      const args = record(data.args);
      const payload = record(args.payload);
      if (['TURN_TIMING', 'SPOKEN_TEXT'].includes(String(args.type))) continue;
      text = `event ${String(args.type)}${typeof payload.action === 'string' ? ` ${payload.action}` : ''}${typeof payload.reason === 'string' ? ` (${payload.reason})` : ''}`;
    }
    if (text) lines.push(`${s2(at).padStart(7)}  ${text}`);
  }
  return lines;
}

main().catch((error: unknown) => {
  console.error(`\n✗ ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
  process.exit(1);
});
