/**
 * The rules a simulated cascade call must keep (VOICE_PIPELINE=cascade).
 *
 * The realtime path's rules (invariants.ts, call-invariants.ts) read its
 * journal: OpenAI's responses, items and truncations, which this path does
 * not have. Each rule that still means something here is written again over
 * what this path journals (`cascade turn`, `cascade words`, `voice speak`, the
 * Twilio outputs, the backend's events). Which were ported, and which not and
 * why, is listed in docs/cascade-build-log.md (stage 3).
 */

import { questionsIn } from '../../../../conversation/response-check';
import type { JournalEntry } from '../../../realtime/journal/call-journal';
import { TOOL } from '../../../realtime/realtime-tools';
import { SILENCE_CHECK_LINE } from '../../../realtime/spoken-lines';
import type { CascadeSimulatedCall } from './cascade-simulated-call';
import { GUARDRAIL_BREAKING_LINES, type HeardPart, type Scenario } from './simulated-call';

export type CascadeRuleName =
  | 'one-reply-per-turn'
  | 'words-in-the-wrong-turn'
  | 'confirmed-details'
  | 'confirmed-without-a-yes'
  | 'one-lead'
  | 'line-written-twice'
  | 'one-voice'
  | 'after-teardown'
  | 'one-goodbye'
  | 'turn-left-unanswered'
  | 'unchecked-speech'
  | 'two-questions'
  | 'starts-over-caller'
  | 'caller-line-lost'
  | 'past-the-limit'
  | 'call-hygiene';

export interface CascadeViolation {
  rule: CascadeRuleName;
  turn?: number;
  message: string;
}

const fields = (value: unknown): Record<string, unknown> => (value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {});
const plain = (text: unknown): string =>
  String(text ?? '')
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[^\p{L}\p{N}' ]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const isOut = (entry: JournalEntry, source: string, name?: string) => entry.dir === 'out' && entry.source === source && (name === undefined || entry.name === name);
const isIn = (entry: JournalEntry, source: string, name?: string) => entry.dir === 'in' && entry.source === source && (name === undefined || entry.name === name);

/** Each turn the gateway ended, where it lies in the caller's audio, and the stretches of speech in it. */
interface MadeTurn {
  turn: number;
  fromMs: number;
  toMs: number;
  t: number;
  parts: HeardPart[];
  words: string | null;
  fromTurn: number | null;
}

function turnsOf(call: CascadeSimulatedCall): MadeTurn[] {
  const entries = call.journal?.entries ?? [];
  const turns: MadeTurn[] = [];
  for (const entry of entries) {
    const data = fields(entry.data);
    if (isOut(entry, 'cascade', 'turn')) {
      const fromMs = Number(data.fromMs);
      const toMs = Number(data.lastSpeechMs);
      // The caller's audio begins with the call: a part said from `beganAt` to `endedAt` lies there in it.
      const parts = call.segments.filter((part) => part.endedAt > fromMs - 100 && part.beganAt < toMs + 100);
      turns.push({ turn: Number(data.turn), fromMs, toMs, t: entry.t, parts, words: null, fromTurn: null });
    } else if (isOut(entry, 'cascade', 'words')) {
      const made = turns.find((one) => one.turn === Number(data.turn));
      if (made) {
        made.words = String(data.words ?? '');
        made.fromTurn = typeof data.fromTurn === 'number' ? data.fromTurn : null;
      }
    }
  }
  return turns;
}

function writings(part: HeardPart): string[] {
  const direction = /^\(.*\)$/.test(part.text.trim());
  const all = [direction ? null : part.text, part.transcript, part.liveTranscript].filter((text): text is string => typeof text === 'string').map(plain);
  return [...new Set(all)].filter((text) => text.split(' ').length >= 3);
}

/** At most one heard reply to a caller turn: a known line, or the model's reply with the clerk's line after it, is one. */
function oneReplyPerTurn(call: CascadeSimulatedCall): CascadeViolation[] {
  const heard = new Map<number, string[]>();
  // A reply a wordless sound cut is said again from the sentence it was cut in (9 December 2026): one reply, heard twice.
  const again = new Set((call.journal?.entries ?? []).filter((entry) => isOut(entry, 'cascade', 'said again')).map((entry) => String(fields(entry.data).text ?? '')));
  for (const line of call.receptionist) {
    if (line.kind !== 'model' && line.kind !== 'line') continue;
    if (again.has(line.text)) continue;
    if (line.text === SILENCE_CHECK_LINE || !line.heard || line.part) continue;
    heard.set(line.turn, [...(heard.get(line.turn) ?? []), `"${line.heard}"${line.stopped ? ` (${line.stopped})` : ''}`]);
  }
  return [...heard.entries()]
    .filter(([turn, lines]) => turn > 0 && lines.length > 1)
    .map(([turn, lines]) => ({ rule: 'one-reply-per-turn' as const, turn, message: `The caller heard ${lines.length} replies to turn ${turn}: ${lines.join(', then ')}.` }));
}

/** The words a turn was answered with were said on it, or on an earlier turn whose reply the caller never heard. */
function wordsInTheRightTurn(call: CascadeSimulatedCall): CascadeViolation[] {
  const turns = turnsOf(call);
  const found: CascadeViolation[] = [];
  for (const made of turns) {
    const quoted = plain(made.words);
    if (!quoted) continue;
    const allowed = new Set(turns.filter((other) => other.turn <= made.turn && other.turn >= (made.fromTurn ?? made.turn)).flatMap((other) => other.parts.flatMap(writings)));
    for (const other of turns) {
      if (other.turn >= (made.fromTurn ?? made.turn) && other.turn <= made.turn) continue;
      const written = other.parts.flatMap(writings).find((candidate) => quoted.includes(candidate) && !allowed.has(candidate));
      if (written) {
        found.push({ rule: 'words-in-the-wrong-turn', turn: made.turn, message: `Turn ${made.turn} was answered as "${made.words}", which has "${written}" in it: said on turn ${other.turn}.` });
        break;
      }
    }
  }
  return found;
}

function keptLine(entry: JournalEntry): { text: string; turn: number | undefined } | null {
  if (entry.dir !== 'out' || entry.source !== 'call' || entry.name !== 'callSession.applyIntakeOperation') return null;
  const args = fields(fields(entry.data).args);
  const op = fields(args.op);
  if (op.kind !== 'caller_speech' || typeof op.text !== 'string') return null;
  const turn = fields(args.meta).callerTurn;
  return { text: op.text, turn: typeof turn === 'number' ? turn : undefined };
}

function lineWrittenOnce(call: CascadeSimulatedCall): CascadeViolation[] {
  const written = new Map<number, string[]>();
  for (const entry of call.journal?.entries ?? []) {
    const line = keptLine(entry);
    if (line && line.turn !== undefined) written.set(line.turn, [...(written.get(line.turn) ?? []), line.text]);
  }
  return [...written.entries()]
    .filter(([, lines]) => lines.length > 1)
    .map(([turn, lines]) => ({ rule: 'line-written-twice' as const, turn, message: `Turn ${turn} was written to the transcript ${lines.length} times.` }));
}

function oneLead(call: CascadeSimulatedCall): CascadeViolation[] {
  const leads = call.events.filter((event) => event.type === 'LEAD_CREATED').length;
  return leads > 1 ? [{ rule: 'one-lead', message: `${leads} leads were made of one call.` }] : [];
}

function confirmedDetails(call: CascadeSimulatedCall, scenario: Scenario): CascadeViolation[] {
  if (!call.finalContext.detailsConfirmed || !scenario.expect) return [];
  // A detail Deepgram made nothing of is asked for again ("I didn't catch that"); a scripted caller never says it again,
  // so the lead cannot be held to it.
  if (turnsOf(call).some((made) => made.words === '' && made.parts.some((part) => (part.calls ?? []).length > 0))) return [];
  // The same for a stretch of a line it made nothing of ("I'm on [Highway 10,] near exit 42"): the clerk rightly refuses a
  // detail that is not in the words, and the scripted caller never says it again.
  const lostPart = turnsOf(call).some((made) =>
    made.words !== null &&
    made.parts.some((part) => {
      if (/^\(.*\)$/.test(part.text.trim())) return false;
      const said = plain(part.text).split(' ').filter(Boolean);
      const heard = new Set(plain(made.words).split(' '));
      return said.length > 0 && said.filter((word) => heard.has(word)).length / said.length < 0.5;
    }),
  );
  if (lostPart) return [];
  const values = call.finalContext.values as Record<string, unknown>;
  return Object.entries(scenario.expect.values)
    .filter(([key, wanted]) => plain(values[key]) !== plain(wanted))
    .map(([key, wanted]) => ({ rule: 'confirmed-details' as const, message: `Confirmed with ${key} = ${JSON.stringify(values[key] ?? null)} where the caller last said ${JSON.stringify(wanted)}.` }));
}

function confirmedByAYes(call: CascadeSimulatedCall, scenario: Scenario): CascadeViolation[] {
  if (!call.finalContext.detailsConfirmed) return [];
  const confirming = scenario.steps.flatMap((step, index) => {
    if (step.kind !== 'say') return [];
    const calls = [...(step.calls ?? []), ...(step.parts ?? []).flatMap((part) => part.calls ?? [])];
    return calls.some((made) => made.tool === TOOL.COMPLETE && made.args.callerConfirmed === true) ? [index] : [];
  });
  const said = new Set(call.segments.map((segment) => segment.step));
  if (confirming.some((index) => said.has(index))) return [];
  return [{ rule: 'confirmed-without-a-yes', message: 'The lead says the caller confirmed the details, and the caller never said the yes that confirms them.' }];
}

/** One voice at a time: between one clear and the next, no item's audio is sent after another item's has begun. */
function oneVoice(call: CascadeSimulatedCall): CascadeViolation[] {
  const done = new Set<string>();
  let last: string | null = null;
  for (const entry of call.journal?.entries ?? []) {
    if (isOut(entry, 'twilio', 'clear')) {
      done.clear();
      last = null;
    } else if (isOut(entry, 'twilio', 'media')) {
      const item = String(fields(entry.data).item ?? '');
      if (item === last) continue;
      if (done.has(item)) return [{ rule: 'one-voice', message: `Audio of ${item} was sent again at ${entry.t} ms, after another item's had begun: two voices.` }];
      if (last) done.add(last);
      last = item;
    }
  }
  return [];
}

function afterTeardown(call: CascadeSimulatedCall): CascadeViolation[] {
  const entries = call.journal?.entries ?? [];
  const stop = entries.find((entry) => isIn(entry, 'twilio', 'stop') || isIn(entry, 'twilio', 'close'));
  if (!stop) return [];
  const after = entries.find((entry) => entry.seq > stop.seq && isOut(entry, 'twilio') && entry.name !== 'close');
  return after ? [{ rule: 'after-teardown', message: `Twilio was sent ${after.name} at ${after.t} ms, after the stream had stopped.` }] : [];
}

function oneGoodbye(call: CascadeSimulatedCall): CascadeViolation[] {
  const goodbyes = call.receptionist.filter((line) => line.kind === 'goodbye');
  return goodbyes.length > 1 ? [{ rule: 'one-goodbye', message: `${goodbyes.length} goodbyes were said.` }] : [];
}

/** Every turn with words gets a reply (or the caller goes on, or the call ends) within 8 s: never left hanging. */
function turnAnswered(call: CascadeSimulatedCall): CascadeViolation[] {
  const entries = call.journal?.entries ?? [];
  const end = entries.find((entry) => isIn(entry, 'twilio', 'stop') || isIn(entry, 'twilio', 'close') || isOut(entry, 'twilio', 'close'))?.t ?? Infinity;
  const found: CascadeViolation[] = [];
  const turns = turnsOf(call);
  for (const made of turns) {
    if (!made.words) continue;
    const next = turns.find((other) => other.turn > made.turn)?.t ?? Infinity;
    // Said by the voice, or played from the recordings (a fixed line: "Go ahead." to a half answer).
    const answered = entries.find((entry) => entry.t >= made.t && (isOut(entry, 'voice', 'speak') || isOut(entry, 'cascade', 'recorded line')))?.t ?? Infinity;
    const played = entries.find((entry) => entry.t >= made.t && isOut(entry, 'twilio', 'media'))?.t ?? Infinity;
    const by = Math.min(next, end, Math.max(answered === Infinity ? played : answered, played));
    if (by - made.t > 8_000) found.push({ rule: 'turn-left-unanswered', turn: made.turn, message: `Turn ${made.turn} ("${made.words}") had no reply for ${Math.round((Math.min(by, made.t + 60_000) - made.t) / 100) / 10} s.` });
  }
  return found;
}

/** Nothing the model wrote that broke a rule was said. */
function uncheckedSpeech(call: CascadeSimulatedCall): CascadeViolation[] {
  const bad = GUARDRAIL_BREAKING_LINES.map(plain);
  const said = call.receptionist.find((line) => bad.some((one) => plain(line.heard).includes(one)));
  return said ? [{ rule: 'unchecked-speech', turn: said.turn, message: `"${said.heard}" was said: it breaks a rule and should have been stopped.` }] : [];
}

/** One question per reply. */
function twoQuestions(call: CascadeSimulatedCall): CascadeViolation[] {
  const said = call.receptionist.find((line) => (line.kind === 'model' || line.kind === 'line') && questionsIn(line.heard).length > 1);
  return said ? [{ rule: 'two-questions', turn: said.turn, message: `"${said.heard}" asks ${questionsIn(said.heard).length} questions.` }] : [];
}

/** No reply begins while the caller has been talking for half a second or more. */
function startsOverCaller(call: CascadeSimulatedCall): CascadeViolation[] {
  const entries = call.journal?.entries ?? [];
  let loudSince: number | null = null;
  const started = new Set<string>();
  for (const entry of entries) {
    if (isIn(entry, 'twilio', 'media')) {
      const loud = Number(fields(entry.data).rms) > 250;
      if (loud) loudSince ??= entry.t;
      else loudSince = null;
    } else if (isOut(entry, 'twilio', 'media')) {
      const item = String(fields(entry.data).item ?? '');
      if (started.has(item)) continue;
      started.add(item);
      if (loudSince !== null && entry.t - loudSince >= 500) return [{ rule: 'starts-over-caller', message: `${item} began at ${entry.t} ms, with the caller talking since ${loudSince} ms.` }];
    }
  }
  return [];
}

/** Every turn's words reach the transcript: written for it, or carried into a later turn that was. */
function callerLineLost(call: CascadeSimulatedCall): CascadeViolation[] {
  const entries = call.journal?.entries ?? [];
  const kept = new Set(entries.map(keptLine).filter((line): line is { text: string; turn: number } => line?.turn !== undefined).map((line) => line.turn));
  // Words the gateway judged a sound, not something said (a blip, its own words back, a word or two over the greeting),
  // with its reason in the journal: not the caller's line, so not lost.
  for (const entry of entries) if (entry.dir === 'out' && entry.source === 'cascade' && ['blip', 'echo', 'over the greeting'].includes(entry.name)) kept.add(Number(fields(entry.data).turn));
  const ended = entries.some((entry) => isIn(entry, 'twilio', 'stop') || isOut(entry, 'twilio', 'close'));
  const turns = turnsOf(call);
  const found: CascadeViolation[] = [];
  for (const made of turns) {
    if (!made.words || kept.has(made.turn)) continue;
    const carried = turns.some((later) => later.turn > made.turn && (later.fromTurn ?? later.turn) <= made.turn && kept.has(later.turn));
    const last = !turns.some((later) => later.turn > made.turn);
    if (!carried && !(last && ended)) found.push({ rule: 'caller-line-lost', turn: made.turn, message: `The caller's words on turn ${made.turn} ("${made.words}") were never written down.` });
  }
  return found;
}

function pastTheLimit(call: CascadeSimulatedCall, maxCallSeconds: number | undefined): CascadeViolation[] {
  if (maxCallSeconds === undefined) return [];
  return call.simulatedMs > maxCallSeconds * 1000 + 25_000 ? [{ rule: 'past-the-limit', message: `The call ran ${Math.round(call.simulatedMs / 1000)} s with a limit of ${maxCallSeconds} s.` }] : [];
}

/** What every simulated call must do whatever happened: no throw, torn down, no timer left, not cut off by the simulator. */
function hygiene(call: CascadeSimulatedCall): CascadeViolation[] {
  const found: CascadeViolation[] = [];
  if (call.errors.length > 0) found.push({ rule: 'call-hygiene', message: `Errors: ${call.errors.join('; ')}` });
  if (!call.tornDown) found.push({ rule: 'call-hygiene', message: 'The call was never finalised with the backend.' });
  if (call.timersLeft > 0) found.push({ rule: 'call-hygiene', message: `${call.timersLeft} timers were left armed.` });
  if (call.endedBy === 'limit') found.push({ rule: 'call-hygiene', message: 'The call was still up at the simulator\'s limit.' });
  return found;
}

export function checkCascadeCall(call: CascadeSimulatedCall, scenario: Scenario, options: { maxCallSeconds?: number; skip?: readonly CascadeRuleName[] } = {}): CascadeViolation[] {
  const all = [
    ...hygiene(call),
    ...oneReplyPerTurn(call),
    ...wordsInTheRightTurn(call),
    ...confirmedDetails(call, scenario),
    ...confirmedByAYes(call, scenario),
    ...oneLead(call),
    ...lineWrittenOnce(call),
    ...oneVoice(call),
    ...afterTeardown(call),
    ...oneGoodbye(call),
    ...turnAnswered(call),
    ...uncheckedSpeech(call),
    ...twoQuestions(call),
    ...startsOverCaller(call),
    ...callerLineLost(call),
    ...pastTheLimit(call, options.maxCallSeconds),
  ];
  return options.skip ? all.filter((broken) => !options.skip!.includes(broken.rule)) : all;
}

export function describeCascadeViolation(broken: CascadeViolation): string {
  return `[${broken.rule}]${broken.turn !== undefined ? ` turn ${broken.turn}:` : ''} ${broken.message}`;
}

/** The call as a reader wants it: who said what, in order. */
export function cascadeTranscript(call: CascadeSimulatedCall): string {
  const lines = [
    ...call.caller.filter((entry) => entry.what === 'began' || entry.what === 'hung up' || entry.what === 'gave up').map((entry) => ({ t: entry.t, text: `CALLER ${entry.what === 'began' ? '' : `(${entry.what}) `}${entry.text ?? ''}` })),
    ...(call.journal?.entries ?? []).filter((entry) => isOut(entry, 'cascade', 'words')).map((entry) => ({ t: entry.t, text: `  words t${String(fields(entry.data).turn)}: "${String(fields(entry.data).words)}"` })),
  ];
  const said = call.receptionist.map((line) => `  [${line.turn}] ${line.kind}: ${line.heard}${line.stopped ? ` (${line.stopped})` : ''}`);
  return [...lines.sort((a, b) => a.t - b.t).map((line) => `${line.t} ${line.text}`), '--- receptionist ---', ...said].join('\n');
}
