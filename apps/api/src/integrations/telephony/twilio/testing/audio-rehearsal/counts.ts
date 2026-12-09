/**
 * What the audio rehearsal counts on every run (9 December 2026), from a call's journal alone: the caller's frames,
 * what was sent to the line and when, each clear, each turn and its words. A real call's own journal is counted the
 * same way, so a fault found on a call can be looked for in a rehearsal of it.
 *
 *  1. a reply cut by a sound with no words, and not said again
 *  2. a filler played after a wordless sound
 *  3. a filler that does not fit the kind of turn
 *  4. the same question wording heard twice
 *  5. more than 4 s of silence while the receptionist owes the next line
 *  6. real caller speech that did not stop the receptionist within 600 ms
 *
 * With them, for choosing the thresholds of stopping: every sound that came while a reply was playing, with its voice
 * by level and by Silero, whether it had words, and what the reply did (`overReplies`).
 */

import { questionsIn } from '../../../../../conversation/response-check';
import { READ_BACK_QUESTION, SILENCE_CHECK_LINE } from '../../../../realtime/spoken-lines';

export interface Entry {
  seq?: number;
  t: number;
  dir?: string;
  source: string;
  name: string;
  data?: unknown;
}

/** What a caller turn was, for whether a filler fits it. */
export type TurnKind = 'answer' | 'question' | 'complaint' | 'greeting' | 'line_check' | 'correction' | 'other' | 'no_words';

/** A stretch of the call's caller audio, in its own milliseconds. */
export interface Span {
  fromMs: number;
  toMs: number;
  text?: string;
}

export interface Truth {
  /** Where the caller really spoke (with words), when the run knows it: a replayed call's own turns, a persona's lines. */
  speech: Span[];
  /** Wordless sounds put on the line on purpose. */
  noise: Span[];
}

export interface CountOptions {
  truth?: Truth;
  /** The kind of a caller line, by its words, when it is known (`turn-kinds.json`, or the reliable model's labels). */
  kindOf?: (words: string) => TurnKind | undefined;
}

export interface Played {
  item: string;
  kind: 'greeting' | 'filler' | 'reply';
  text: string;
  /** On the clock. */
  from: number;
  to: number;
}

export interface TurnSeen {
  turn: number;
  fromMs: number;
  lastSpeechMs: number;
  /** On the clock. */
  from: number;
  to: number;
  openedBy?: string;
  words: string;
  /** Its words were read with a later turn's: not known apart. */
  joined: boolean;
}

export interface OverReply {
  atMs: number;
  /** Seconds into the call, for reading. */
  at: number;
  lengthMs: number;
  words: string;
  /** Voice by level (the gauge's count of frames over its bar), and by Silero at 0.5 and 0.7, within the turn. */
  levelMs: number;
  silero50Ms: number;
  silero70Ms: number;
  sileroPeak: number;
  outcome: 'stopped' | 'paused' | 'played through';
  /** From the sound's start to the line going quiet, when it did. */
  stopAfterMs: number | null;
  noise: boolean;
}

export interface Counts {
  cutByNoWordsNotSaidAgain: number;
  fillerAfterWordless: number;
  fillerMisfit: number;
  sameWordingTwice: number;
  silenceOwedOver4s: number;
  speechNotStoppedIn600: number;
  /** Replies stopped by a sound with no words, said again or not: the false stops. */
  falseStops: number;
  /** Real speech over a reply, of the length that should stop it: what `speechNotStoppedIn600` is out of. */
  speechOverReplies: number;
  detail: {
    cuts: Array<{ at: number; cut: string; heard: string; by: string; saidAgain: boolean }>;
    fillersAfterWordless: Array<{ at: number; text: string; turn: number }>;
    fillerMisfits: Array<{ at: number; text: string; turn: number; words: string; kind: TurnKind }>;
    repeated: Array<{ question: string; times: number }>;
    topicsHeard: Record<string, number>;
    silences: Array<{ at: number; ms: number; after: string }>;
    notStopped: Array<{ at: number; words: string; overMs: number }>;
  };
  overReplies: OverReply[];
  replyWaitsMs: number[];
}

/** Fillers that say a question was asked. */
export const QUESTION_FILLERS: readonly string[] = ['Let me see.', 'Hmm.', 'Good question.'];

/** Whether a filler fits a turn of this kind: a thinking sound only to a question, an acknowledgement only to an answer. */
export function fillerFits(text: string, kind: TurnKind): boolean {
  if (kind === 'no_words' || kind === 'greeting' || kind === 'complaint' || kind === 'line_check') return false;
  if (QUESTION_FILLERS.includes(text)) return kind === 'question';
  // "One moment." covers a wait whatever was said.
  if (/moment|bear with me/i.test(text)) return true;
  return kind === 'answer' || kind === 'correction' || kind === 'other';
}

const SILENCE_OWED_MS = 4_000;
const STOP_WITHIN_MS = 600;
/** Speech that should stop a reply: longer than a word of listening. */
const REAL_SPEECH_MIN_MS = 1_000;
const REAL_SPEECH_MIN_WORDS = 3;

export const plainWords = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[‘’ʼ]/g, "'")
    .replace(/[^a-z0-9' ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const sentencesOf = (text: string): string[] => (text.match(/[^.!?]+[.!?]+|[^.!?]+$/g) ?? []).map((one) => one.trim()).filter(Boolean);

/** The sentence of `text` the caller was hearing when it was cut after `heard`. */
export function cutSentence(text: string, heard: string): string {
  let at = 0;
  for (const sentence of sentencesOf(text)) {
    const end = text.indexOf(sentence, at) + sentence.length;
    if (end > heard.trim().length) return sentence;
    at = end;
  }
  return sentencesOf(text).at(-1) ?? text;
}

interface CallEvent {
  t: number;
  type: string;
  payload: Record<string, unknown>;
}

export function readEntries(jsonl: string): Entry[] {
  const out: Entry[] = [];
  for (const line of jsonl.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line) as Entry;
      if (typeof entry.t === 'number' && typeof entry.name === 'string') out.push(entry);
    } catch {
      // Not an entry.
    }
  }
  return out;
}

/** The call as the counts see it: what played, the caller's turns, the trail's events. */
export function readCall(entries: readonly Entry[]) {
  let callerMs = 0;
  let t0: number | null = null;
  const frames: Array<{ atMs: number; rms: number }> = [];
  const windows: Array<{ endMs: number; p: number }> = [];
  const pieces: Array<{ item: string; from: number; to: number }> = [];
  let playhead = 0;
  const labels: Array<{ t: number; kind: Played['kind']; text: string; id?: string }> = [];
  const spoken = new Map<string, string>();
  const turns = new Map<number, TurnSeen>();
  const events: CallEvent[] = [];
  const clears: number[] = [];
  let end = 0;

  for (const entry of entries) {
    end = Math.max(end, entry.t);
    const data = (entry.data ?? {}) as Record<string, unknown>;
    if (entry.source === 'twilio' && entry.name === 'media') {
      if (entry.dir === 'in') {
        t0 ??= entry.t;
        frames.push({ atMs: callerMs, rms: Number(data.rms ?? 0) });
        callerMs += Number(data.bytes ?? 160) / 8;
      } else {
        const from = Math.max(playhead, entry.t);
        const to = from + Number(data.bytes ?? 0) / 8;
        const last = pieces.at(-1);
        if (last && last.item === data.item && Math.abs(last.to - from) < 2) last.to = to;
        else pieces.push({ item: String(data.item), from, to });
        playhead = to;
      }
    } else if (entry.source === 'twilio' && entry.name === 'clear') {
      clears.push(entry.t);
      playhead = entry.t;
      for (let i = pieces.length - 1; i >= 0; i -= 1) {
        const piece = pieces[i]!;
        if (piece.from >= entry.t) pieces.splice(i, 1);
        else if (piece.to > entry.t) piece.to = entry.t;
      }
    } else if (entry.source === 'turns' && entry.name === 'window') windows.push({ endMs: Number(data.endMs), p: Number(data.p) });
    else if (entry.source === 'cascade' && (entry.name === 'filler' || entry.name === 'ack')) labels.push({ t: entry.t, kind: 'filler', text: String(data.text ?? '') });
    else if (entry.source === 'cascade' && entry.name === 'recorded line') labels.push({ t: entry.t, kind: data.kind === 'greeting' ? 'greeting' : 'reply', text: String(data.text ?? ''), id: String(data.id ?? '') });
    else if (entry.source === 'voice' && entry.name === 'speak') spoken.set(String(data.id), `${spoken.get(String(data.id)) ?? ''} ${String(data.text ?? '')}`.trim());
    else if (entry.source === 'cascade' && entry.name === 'turn') {
      const turn = Number(data.turn);
      turns.set(turn, { turn, fromMs: Number(data.fromMs), lastSpeechMs: Number(data.lastSpeechMs), from: 0, to: 0, openedBy: data.openedBy as string | undefined, words: '', joined: false });
    } else if (entry.source === 'cascade' && entry.name === 'words') {
      const turn = turns.get(Number(data.turn));
      const words = String(data.words ?? '').trim();
      if (turn && words) turn.words = words;
      if (words && typeof data.fromTurn === 'number') for (const earlier of turns.values()) if (earlier.turn >= data.fromTurn && earlier.turn < Number(data.turn) && !earlier.words) earlier.joined = true;
    } else if (entry.source === 'cascade' && entry.name === 'overlap') {
      // Turns said over a reply that carried on, read together once it was heard out.
      const words = String(data.words ?? '').trim();
      for (const key of (data.keys as string[] | undefined) ?? []) {
        const turn = turns.get(Number(String(key).replace(/\D/g, '')));
        if (turn && words && !turn.words) turn.words = words;
      }
    } else if (entry.source === 'call' && entry.name === 'callSession.logCallEvent') {
      const args = data.args as { type?: string; payload?: Record<string, unknown> } | unknown[] | undefined;
      const type = Array.isArray(args) ? (args[2] as string) : args?.type;
      const payload = Array.isArray(args) ? (args[3] as Record<string, unknown>) : args?.payload;
      if (type) events.push({ t: entry.t, type, payload: payload ?? {} });
    }
  }
  const start = t0 ?? entries[0]?.t ?? 0;
  for (const turn of turns.values()) {
    turn.from = start + turn.fromMs;
    turn.to = start + turn.lastSpeechMs;
  }

  // Each stretch of audio, with what it was.
  const played: Played[] = [];
  for (const piece of pieces) {
    if (piece.to - piece.from < 1) continue;
    let kind: Played['kind'] = 'reply';
    let text = spoken.get(piece.item) ?? '';
    if (piece.item === 'greeting') kind = 'greeting';
    if (!text) {
      const label = labels.filter((one) => Math.abs(one.t - piece.from) <= 250).sort((a, b) => Math.abs(a.t - piece.from) - Math.abs(b.t - piece.from))[0];
      if (label) {
        kind = piece.item === 'greeting' ? 'greeting' : label.kind;
        text = label.text;
      }
    }
    const last = played.at(-1);
    if (last && last.item === piece.item) {
      // The same thing carried on after a pause: one more stretch of it.
      played.push({ item: piece.item, kind: last.kind, text: last.text, from: piece.from, to: piece.to });
    } else played.push({ item: piece.item, kind, text, from: piece.from, to: piece.to });
  }
  return { start, end, frames, windows, played, turns: [...turns.values()].sort((a, b) => a.turn - b.turn), events, clears };
}

export function countCall(entries: readonly Entry[], options: CountOptions = {}): Counts {
  const call = readCall(entries);
  const { start, played, turns, events } = call;
  const seconds = (t: number) => Math.round((t - start) / 100) / 10;
  const wordless = (turn: TurnSeen | undefined) => Boolean(turn) && !turn!.words && !turn!.joined;
  const responses = events.filter((event) => event.type === 'AI_RESPONSE').map((event) => ({ t: event.t, text: String(event.payload.text ?? ''), heard: String(event.payload.heard ?? ''), kind: String(event.payload.kind ?? ''), stopped: (event.payload.stopped ?? null) as string | null, turn: Number(event.payload.turn ?? 0) }));
  const said = responses.filter((one) => one.kind !== 'filler' && one.heard);
  const truth = options.truth;
  const inNoise = (fromMs: number, toMs: number) => Boolean(truth?.noise.some((one) => one.fromMs < toMs + 200 && one.toMs > fromMs - 200));
  const inSpeech = (fromMs: number, toMs: number) => Boolean(truth?.speech.some((one) => one.fromMs < toMs && one.toMs > fromMs));

  // 1. Replies cut by a sound with no words.
  const cuts: Counts['detail']['cuts'] = [];
  for (const event of events) {
    if (event.type !== 'AI_INTERRUPTED') continue;
    const text = String(event.payload.text ?? '');
    const heard = String(event.payload.heard ?? '');
    // The turn that cut it: the one under way as it stopped, else the first to end after.
    const by = turns.find((turn) => turn.from - 400 <= event.t && turn.to + 1_500 >= event.t) ?? turns.find((turn) => turn.from > event.t - 400 && turn.from < event.t + 3_000);
    const noWords = by ? wordless(by) && !(truth && inSpeech(by.fromMs, by.lastSpeechMs)) : !truth || !inSpeech(event.t - start - 1_000, event.t - start + 300);
    if (!noWords) continue;
    const cut = cutSentence(text, heard);
    const nextWords = turns.find((turn) => turn.from > event.t && turn.words);
    const until = Math.min(nextWords ? nextWords.to + 4_000 : Number.POSITIVE_INFINITY, event.t + 15_000);
    const saidAgain = said.some((one) => one.t > event.t + 50 && one.t <= until + 20_000 && saidAfter(one, event.t, until, played) && plainWords(one.heard).includes(plainWords(cut)));
    cuts.push({ at: seconds(event.t), cut, heard, by: by ? `turn ${by.turn}, ${by.lastSpeechMs - by.fromMs} ms, no words` : 'no turn', saidAgain });
  }

  // 2 and 3. Fillers, against the turn they followed.
  const fillersAfterWordless: Counts['detail']['fillersAfterWordless'] = [];
  const fillerMisfits: Counts['detail']['fillerMisfits'] = [];
  const fillerStarts = played.filter((one, i) => one.kind === 'filler' && played[i - 1]?.item !== one.item);
  for (const filler of fillerStarts) {
    const turn = [...turns].reverse().find((one) => one.to <= filler.from + 200);
    if (!turn) continue;
    if (wordless(turn)) {
      fillersAfterWordless.push({ at: seconds(filler.from), text: filler.text, turn: turn.turn });
      continue;
    }
    // Words read with a later turn's are that turn's: the kind is the whole line's.
    const words = turn.words || turns.find((later) => later.turn > turn.turn && later.words)?.words || '';
    const kind = words ? options.kindOf?.(words) : undefined;
    if (kind && !fillerFits(filler.text, kind)) fillerMisfits.push({ at: seconds(filler.from), text: filler.text, turn: turn.turn, words, kind });
  }

  // 4. The same wording of a question, heard more than once.
  const heardQuestions = new Map<string, { question: string; times: number }>();
  const topicsHeard: Record<string, number> = {};
  for (const one of said) {
    if (one.stopped === 'stale') continue;
    for (const question of questionsIn(one.heard)) {
      for (const topic of question.topics) topicsHeard[topic] = (topicsHeard[topic] ?? 0) + 1;
      const key = plainWords(question.text);
      if (!key || key === plainWords(SILENCE_CHECK_LINE) || key === plainWords(READ_BACK_QUESTION)) continue;
      const seen = heardQuestions.get(key);
      if (seen) seen.times += 1;
      else heardQuestions.set(key, { question: question.text, times: 1 });
    }
  }
  const repeated = [...heardQuestions.values()].filter((one) => one.times > 1);

  // 5. Silence while the next line is owed: from a caller line with words, or a reply cut short, until a reply plays.
  type Mark = { t: number; what: 'owed' | 'reply' | 'sound' | 'caller'; to?: number; note?: string };
  const marks: Mark[] = [];
  for (const turn of turns) {
    marks.push({ t: turn.from, what: 'caller', to: turn.to });
    if (turn.words) marks.push({ t: turn.to, what: 'owed', note: `"${turn.words.slice(0, 40)}"` });
  }
  for (const event of events) if (event.type === 'AI_INTERRUPTED') marks.push({ t: event.t, what: 'owed', note: `the cut of "${String(event.payload.heard ?? '').slice(0, 40)}"` });
  for (const one of played) marks.push({ t: one.from, what: one.kind === 'filler' ? 'sound' : 'reply', to: one.to });
  marks.push({ t: call.end, what: 'caller', to: call.end });
  marks.sort((a, b) => a.t - b.t || (a.what === 'owed' ? -1 : 1));
  const silences: Counts['detail']['silences'] = [];
  let owed: string | null = null;
  let quietFrom = start;
  for (const mark of marks) {
    if (mark.what === 'owed') {
      owed = mark.note ?? '';
      quietFrom = Math.max(quietFrom, mark.t);
      continue;
    }
    if (owed !== null && mark.t - quietFrom > SILENCE_OWED_MS) silences.push({ at: seconds(quietFrom), ms: Math.round(mark.t - quietFrom), after: owed });
    quietFrom = Math.max(quietFrom, mark.to ?? mark.t);
    if (mark.what === 'reply') owed = null;
  }

  // 6. Real speech that did not stop the receptionist within 600 ms. And every sound over a reply, for the thresholds.
  const replyAt = (t: number) => played.find((one) => one.kind !== 'filler' && one.from <= t && one.to > t);
  const speech: Span[] = truth?.speech ?? turns.filter((turn) => turn.words).map((turn) => ({ fromMs: turn.fromMs, toMs: turn.lastSpeechMs, text: turn.words }));
  const notStopped: Counts['detail']['notStopped'] = [];
  let speechOverReplies = 0;
  for (const span of speech) {
    const words = (span.text ?? '').trim().split(/\s+/).filter(Boolean).length;
    if (span.toMs - span.fromMs < REAL_SPEECH_MIN_MS || (span.text !== undefined && words < REAL_SPEECH_MIN_WORDS)) continue;
    const from = start + span.fromMs;
    // Talked over: a reply playing as they begin, or beginning while they talk.
    const over = played.filter((one) => one.kind !== 'filler' && one.to > from + 100 && one.from < start + span.toMs - 200);
    if (over.length === 0) continue;
    speechOverReplies += 1;
    const overMs = over.reduce((sum, one) => sum + Math.max(0, Math.min(one.to, start + span.toMs) - Math.max(one.from, from + STOP_WITHIN_MS)), 0);
    if (overMs > 60) notStopped.push({ at: seconds(from), words: (span.text ?? '').slice(0, 60), overMs: Math.round(overMs) });
  }

  const overReplies: OverReply[] = [];
  const sounds: Array<{ fromMs: number; toMs: number; words: string; noise: boolean }> = [
    ...turns.map((turn) => ({ fromMs: turn.fromMs, toMs: turn.lastSpeechMs, words: turn.words || (turn.joined ? '(joined)' : ''), noise: inNoise(turn.fromMs, turn.lastSpeechMs) })),
    // A noise put on the line that opened no turn at all.
    ...(truth?.noise ?? []).filter((one) => !turns.some((turn) => turn.fromMs < one.toMs + 200 && turn.lastSpeechMs > one.fromMs - 200)).map((one) => ({ fromMs: one.fromMs, toMs: one.toMs, words: '', noise: true })),
  ];
  for (const sound of sounds) {
    const from = start + sound.fromMs;
    const reply = replyAt(from) ?? replyAt(from + 200);
    if (!reply) continue;
    const inside = (ms: number) => ms >= sound.fromMs - 100 && ms <= sound.toMs + 100;
    const bar = 250;
    const levelMs = call.frames.filter((frame) => inside(frame.atMs) && frame.rms >= bar).length * 20;
    const under = call.windows.filter((window) => inside(window.endMs));
    const stoppedEvent = events.find((event) => event.type === 'AI_INTERRUPTED' && event.t >= from - 100 && event.t <= start + sound.toMs + 400);
    const quiet = call.clears.find((t) => t >= from - 50 && t <= start + sound.toMs + 400);
    overReplies.push({
      atMs: sound.fromMs,
      at: seconds(from),
      lengthMs: sound.toMs - sound.fromMs,
      words: sound.words,
      levelMs,
      silero50Ms: under.filter((window) => window.p >= 0.5).length * 32,
      silero70Ms: under.filter((window) => window.p >= 0.7).length * 32,
      sileroPeak: Math.round(Math.max(0, ...under.map((window) => window.p)) * 100) / 100,
      outcome: stoppedEvent ? 'stopped' : quiet !== undefined ? 'paused' : 'played through',
      stopAfterMs: quiet !== undefined ? Math.round(quiet - from) : null,
      noise: sound.noise || !sound.words,
    });
  }

  const replyWaitsMs = events
    .filter((event) => event.type === 'TURN_TIMING')
    .map((event) => (event.payload.fromLastSoundMs as Record<string, number | undefined> | undefined)?.firstFrameSent)
    .filter((ms): ms is number => typeof ms === 'number');

  return {
    cutByNoWordsNotSaidAgain: cuts.filter((one) => !one.saidAgain).length,
    fillerAfterWordless: fillersAfterWordless.length,
    fillerMisfit: fillerMisfits.length,
    sameWordingTwice: repeated.reduce((sum, one) => sum + one.times - 1, 0),
    silenceOwedOver4s: silences.length,
    speechNotStoppedIn600: notStopped.length,
    falseStops: cuts.length,
    speechOverReplies,
    detail: { cuts, fillersAfterWordless, fillerMisfits, repeated, topicsHeard, silences, notStopped },
    overReplies,
    replyWaitsMs,
  };
}

/** A reply heard after `after`: its audio began after the cut, and before the caller's next words were answered. */
function saidAfter(response: { t: number }, after: number, until: number, played: readonly Played[]): boolean {
  // Settled when its audio ended: one whose audio began after the cut and no later than `until`.
  const began = [...played].reverse().find((one) => one.kind !== 'filler' && one.to <= response.t + 300);
  return Boolean(began) && began!.from >= after && began!.from <= until;
}

export const COUNT_NAMES: Array<[keyof Counts, string]> = [
  ['cutByNoWordsNotSaidAgain', 'cut by a wordless sound, not said again'],
  ['fillerAfterWordless', 'filler after a wordless sound'],
  ['fillerMisfit', 'filler that does not fit the turn'],
  ['sameWordingTwice', 'same question wording heard twice'],
  ['silenceOwedOver4s', 'over 4 s of silence while a line is owed'],
  ['speechNotStoppedIn600', 'speech that did not stop it in 600 ms'],
];

export function countsLine(counts: Counts): string {
  return `cut-not-said-again ${counts.cutByNoWordsNotSaidAgain} | filler-after-wordless ${counts.fillerAfterWordless} | filler-misfit ${counts.fillerMisfit} | same-wording ${counts.sameWordingTwice} | silence>4s ${counts.silenceOwedOver4s} | not-stopped ${counts.speechNotStoppedIn600}/${counts.speechOverReplies} | false-stops ${counts.falseStops}`;
}
