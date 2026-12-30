/**
 * Where a caller turn's wait went, stage by stage, and which layer to blame for it: what answers "which part failed?"
 * on a bad call. Every stage is a moment, counted in ms from the caller's last sound.
 *
 * Used as the call runs (`recordTiming` in the gateway: the turn's `slow` and the server's warning) and afterwards,
 * from a journal (`npm run call:layers`), old journals included. Pure.
 */

export interface Stages {
  /** Our detector said the caller had finished. */
  turnEnd?: number;
  /** The transcriber's last settled words arrived. */
  sttFinal?: number;
  /** The words were taken as the turn's: the wait for the transcriber was over. */
  wordsIn?: number;
  /** The line was read (what it means, what to save) and the code had its next step. */
  clerkDone?: number;
  /** The small model had said what the line meant, when the rules were not sure and it was waited for. */
  verdictIn?: number;
  modelAsked?: number;
  /** The reply model's first words. */
  modelFirstText?: number;
  /** The first sentence was whole, and passed the checks. */
  firstSentenceApproved?: number;
  voiceAsked?: number;
  voiceFirstAudio?: number;
  /** The first sound went to the phone line. */
  firstFrameSent?: number;
}

export type Layer = 'turn end' | 'transcriber' | 'reading' | 'reply model' | 'voice' | 'our code';

export const LAYER_NAME: Readonly<Record<Layer, string>> = {
  'turn end': 'turn end (deciding the caller had finished)',
  transcriber: 'transcriber (Deepgram)',
  reading: 'reading the line (small models)',
  'reply model': 'reply model',
  voice: 'voice (text to speech)',
  'our code': 'our own code',
};

/** The stages in the order they happen, and the layer waited for until each. */
const ORDER: ReadonlyArray<[keyof Stages, Layer]> = [
  ['turnEnd', 'turn end'],
  ['sttFinal', 'transcriber'],
  ['wordsIn', 'transcriber'],
  ['clerkDone', 'reading'],
  ['verdictIn', 'reading'],
  ['modelAsked', 'our code'],
  ['modelFirstText', 'reply model'],
  ['firstSentenceApproved', 'reply model'],
  ['voiceAsked', 'our code'],
  ['voiceFirstAudio', 'voice'],
  ['firstFrameSent', 'our code'],
];

/** What each layer takes when nothing is wrong (ms): about its median over the real calls of December 2026. */
export const USUAL_MS: Readonly<Record<Layer, number>> = { 'turn end': 400, transcriber: 350, reading: 450, 'reply model': 650, voice: 650, 'our code': 50 };

/** A first sound later than this is a slow turn: one layer is named for it. */
export const SLOW_TURN_MS = 2500;

/** The wait split between the layers: each ms counted once, for the layer then waited for. */
export function waits(stages: Stages): Record<Layer, number> {
  const spent: Record<Layer, number> = { 'turn end': 0, transcriber: 0, reading: 0, 'reply model': 0, voice: 0, 'our code': 0 };
  let reached = 0;
  for (const [stage, layer] of ORDER) {
    const at = stages[stage];
    if (at === undefined || at <= reached) continue;
    // A line of the code's own, with no model asked: the time to it is the code's.
    const by = stage === 'firstSentenceApproved' && stages.modelFirstText === undefined && stages.modelAsked === undefined ? 'our code' : layer;
    spent[by] += at - reached;
    reached = at;
  }
  return spent;
}

/** The layer furthest over what it usually takes, whether the turn was slow or not; null when none was over. */
export function worstLayer(stages: Stages): { layer: Layer; ms: number; overMs: number } | null {
  const spent = waits(stages);
  let worst: { layer: Layer; ms: number; overMs: number } | null = null;
  for (const layer of Object.keys(spent) as Layer[]) {
    const overMs = spent[layer] - USUAL_MS[layer];
    if (overMs > 0 && (!worst || overMs > worst.overMs)) worst = { layer, ms: spent[layer], overMs };
  }
  return worst;
}

/** The layer to blame for a slow turn; null for a turn that was not slow, or that nothing was said to. */
export function slowLayer(stages: Stages): { layer: Layer; ms: number } | null {
  if (stages.firstFrameSent === undefined || stages.firstFrameSent <= SLOW_TURN_MS) return null;
  const worst = worstLayer(stages);
  return worst ? { layer: worst.layer, ms: worst.ms } : null;
}

/** One turn's stages on a line: "first sound 2153 ms | turn end 304, transcriber 327, ...". */
export function stageLine(stages: Stages): string {
  const spent = waits(stages);
  const parts = (Object.keys(spent) as Layer[]).filter((layer) => spent[layer] > 0).map((layer) => `${layer} ${spent[layer]}`);
  const slow = slowLayer(stages);
  return `${stages.firstFrameSent === undefined ? 'nothing said' : `first sound ${stages.firstFrameSent} ms`} | ${parts.join(', ')}${slow ? ` | SLOW: ${LAYER_NAME[slow.layer]}` : ''}`;
}

/* -------------------------------------------------------------------------- */
/*  From a journal                                                             */
/* -------------------------------------------------------------------------- */

export interface LoggedEntry {
  t: number;
  source: string;
  name: string;
  data: unknown;
}

export interface TurnLayers {
  turn: number;
  /** When the caller's last sound was (ms since the epoch). */
  lastSoundAt: number;
  words: string;
  stages: Stages;
  /** Why nothing was said to it, when nothing was. */
  unanswered?: string;
  /** What broke on it, layer by layer. */
  failures: Array<{ layer: Layer; what: string }>;
}

const WHY_UNANSWERED: Readonly<Record<string, string>> = {
  'only a blip': 'only a noise, no words',
  blip: 'only a noise, no words',
  fragment: 'half a sentence: waited for the rest',
  'no words, caller speaking': 'no words yet, and the caller was still talking',
};

/** What a journal line says broke, and in which layer; null for a line that is no failure. */
function failureIn(entry: LoggedEntry): { layer: Layer; what: string } | null {
  const said = entry.data && typeof entry.data === 'object' ? (entry.data as Record<string, unknown>) : {};
  const error = String(said.error ?? said.message ?? '').slice(0, 120);
  const key = `${entry.source}.${entry.name}`;
  if (key === 'cascade.stalled') return { layer: 'transcriber', what: 'stalled: the words were never settled' };
  if (entry.source === 'stt' && entry.name === 'onError') return { layer: 'transcriber', what: `error: ${error}` };
  if (key === 'text.extract failed') return { layer: 'reading', what: `saving failed: ${error}` };
  if (key === 'text.understand failed') return { layer: 'reading', what: `understanding failed: ${error}` };
  if (key === 'text.reply failed') return { layer: 'reply model', what: `failed: ${error}` };
  if (key === 'voice.error') return { layer: 'voice', what: `failed: ${error}` };
  return null;
}

/** Every caller turn of a cascade call, with its stages, what was never answered, and what broke. */
export function turnLayers(entries: readonly LoggedEntry[]): TurnLayers[] {
  const turns: TurnLayers[] = [];
  const begun = new Map<number, number>();
  const timed = new Map<number, Record<string, unknown>>();
  for (const { source, name, data, t } of entries) {
    if (source !== 'cascade') continue;
    const said = (data ?? {}) as Record<string, unknown>;
    if (name === 'turn') begun.set(Number(said.turn), t);
    if (name === 'timing') timed.set(Number(said.turn), said);
  }
  const order = [...begun.entries()].sort((a, b) => a[1] - b[1]);
  order.forEach(([turn, startedAt], i) => {
    const until = order[i + 1]?.[1] ?? Infinity;
    const timing = timed.get(turn);
    const kept = (timing?.fromLastSoundMs ?? {}) as Stages;
    const lastSoundAt = startedAt - (kept.turnEnd ?? 0);
    const stages: Stages = { ...kept };
    const failures: TurnLayers['failures'] = [];
    let words = typeof timing?.words === 'string' ? timing.words : '';
    let why = '';
    for (const entry of entries) {
      if (entry.t < lastSoundAt || entry.t >= until) continue;
      const said = (entry.data ?? {}) as Record<string, unknown>;
      const key = `${entry.source}.${entry.name}`;
      const at = entry.t - lastSoundAt;
      const failure = failureIn(entry);
      // A failure that names its turn is that turn's, whenever it came; the rest are the turn's they came in.
      if (failure && (said.turn === undefined || said.turn === turn)) failures.push(failure);
      // An older journal's timing has not these: they are read off the events themselves.
      if (timing && kept.sttFinal === undefined && key === 'stt.onSettledSegment' && at <= (kept.wordsIn ?? -1)) stages.sttFinal = at;
      if (timing && kept.modelAsked === undefined && kept.modelFirstText !== undefined && key === 'text.request' && said.turn === turn && (said.kind === 'reply' || said.kind === 'lead')) stages.modelAsked ??= at;
      if (timing && kept.voiceAsked === undefined && key === 'voice.speak' && at >= (kept.firstSentenceApproved ?? Infinity) && at <= (kept.voiceFirstAudio ?? -1)) stages.voiceAsked ??= at;
      if (timing && kept.verdictIn === undefined && key === 'cascade.verdict waited' && said.turn === turn && at <= (kept.voiceFirstAudio ?? Infinity)) stages.verdictIn = at;
      if (key === 'cascade.words' && said.turn === turn && !words) words = String(said.words ?? '');
      if (entry.source === 'cascade' && said.turn === turn && WHY_UNANSWERED[entry.name]) why = WHY_UNANSWERED[entry.name]!;
    }
    const silent = stages.firstFrameSent === undefined;
    turns.push({
      turn,
      lastSoundAt,
      words,
      stages,
      ...(silent ? { unanswered: why || (timing ? 'the reply was stopped before any of it played' : i + 1 < order.length ? 'the caller went on before a reply' : 'the call ended first') } : {}),
      failures,
    });
  });
  return turns;
}

const median = (values: number[]): number | null => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)]! : null;
};

/** A whole call, as `npm run call:layers` prints it: the answer first, then every turn. */
export function layersReport(turns: readonly TurnLayers[], options: { clock?: (at: number) => string; moments?: boolean } = {}): string {
  const clock = options.clock ?? ((at: number) => new Date(at).toISOString().slice(11, 23));
  const out: string[] = [];
  const answered = turns.filter((one) => one.stages.firstFrameSent !== undefined);
  const slow = answered.filter((one) => slowLayer(one.stages));
  const blamed = new Map<Layer, number[]>();
  for (const one of slow) {
    const { layer } = slowLayer(one.stages)!;
    blamed.set(layer, [...(blamed.get(layer) ?? []), one.turn]);
  }
  const broke = turns.flatMap((one) => one.failures.map((failure) => ({ ...failure, turn: one.turn })));
  out.push(`${turns.length} caller turns, ${answered.length} answered. First sound after ${median(answered.map((one) => one.stages.firstFrameSent!)) ?? '-'} ms (middle turn).`);
  out.push(slow.length === 0 ? `No turn took over ${SLOW_TURN_MS} ms.` : `${slow.length} took over ${SLOW_TURN_MS} ms. To blame:`);
  for (const [layer, on] of [...blamed].sort((a, b) => b[1].length - a[1].length)) out.push(`  ${LAYER_NAME[layer]}: ${on.length} (turn ${on.join(', ')})`);
  out.push(broke.length === 0 ? 'Nothing broke.' : 'What broke:');
  for (const one of broke) out.push(`  turn ${one.turn}, ${LAYER_NAME[one.layer]}: ${one.what}`);
  out.push('', 'Middle and slowest wait on each layer (ms, usual in brackets):');
  for (const layer of Object.keys(LAYER_NAME) as Layer[]) {
    const all = answered.map((one) => waits(one.stages)[layer]);
    out.push(`  ${layer.padEnd(12)} ${String(median(all) ?? '-').padStart(5)} ${String(all.length ? Math.max(...all) : '-').padStart(5)}  (${USUAL_MS[layer]})`);
  }
  out.push('');
  for (const one of turns) {
    out.push(`${String(one.turn).padStart(3)}  ${clock(one.lastSoundAt)}  "${one.words.slice(0, 70)}"`);
    out.push(`       ${one.unanswered ? `NOT ANSWERED: ${one.unanswered}` : stageLine(one.stages)}`);
    for (const failure of one.failures) out.push(`       BROKE: ${LAYER_NAME[failure.layer]}, ${failure.what}`);
    if (options.moments) for (const [stage] of ORDER) if (one.stages[stage] !== undefined) out.push(`         ${clock(one.lastSoundAt + one.stages[stage]!)}  ${stage} (+${one.stages[stage]})`);
  }
  return out.join('\n');
}
