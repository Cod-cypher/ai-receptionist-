/**
 * The receptionist's own words, taken out of the caller's.
 *
 * What is played to the line can come back up it: a speaker beside a microphone, a canceller that lets a short line
 * through. The transcriber then writes the receptionist's words among the caller's, and they are read as if the caller
 * had said them.
 *
 * Not every such line is an echo. Real browser call 05cc3f4e: the recording "Go ahead." played, and the caller's next
 * words were heard as "Go ahead. Where?". By the journal they began 1.5 s after the recording had ended, as loud as
 * the caller's own speech, with the microphone quiet while it played: the caller said them. Words are removed only on
 * the evidence below, and that turn is a test that they are kept.
 *
 * Two things are known here that the transcriber does not know: what was played, and when. A log is kept, per call,
 * of each stretch of a line as it went to the line, in the caller's audio clock; a word of the caller's turn is the
 * receptionist's own only if it was heard while that line was playing (or just after: the echo's delay, and the
 * transcriber's slack in placing a word) AND it is one of a run of words that follow the line's words in order.
 *
 * Pure: the gateway keeps the log on the call and gives the words.
 */

/** 8 kHz μ-law: bytes of audio per millisecond. */
const BYTES_PER_MS = 8;
/** How long after a line has played its echo may still be heard: the way to the caller and back, and the transcriber's slack. */
export const OWN_TAIL_MS = 500;
/** Stretches kept: far more than one turn overlaps. */
const STRETCHES_KEPT = 16;
/** A line of at most this many words is removed only as a whole. */
const SHORT_LINE_WORDS = 3;
/** A run of this many words or more is the line's, in a longer line. */
const RUN_WORDS = 2;
/** A stretch this long or longer says where in it each word was played; a shorter one is all one place. */
const PLACED_FROM_MS = 2_500;
/** How far a word may be heard from where its place in the line's audio puts it. */
const PLACE_SLACK_MS = 1_200;

/** One unbroken stretch of a line as it played to the caller, in the caller's audio clock. */
export interface OwnStretch {
  /** The playback item it is audio of. */
  key: string;
  /** The line's words, as far as they were known when its audio last went out. */
  text: string;
  fromMs: number;
  toMs: number;
  /** Where in the line's audio this stretch begins: 0 unless it is the line taken up again after a pause. */
  offsetMs: number;
  /** The line's audio made so far, in ms: what `text` is spread over. */
  audioMs: number;
  /** Stopped before it had played out (`ownCleared`): nothing more is added to it. */
  cut?: true;
}

export type OwnVoice = readonly OwnStretch[];

export interface OwnSent {
  key: string;
  text: string;
  /** The bytes of the line's audio now sent: from where, to where. */
  fromByte: number;
  toByte: number;
  /** All of the line's audio made so far, in bytes. */
  receivedBytes?: number;
  /** The caller's audio clock as it is sent. */
  atMs: number;
}

/**
 * Audio of a line has gone to the line. It plays in real time from when it is sent, behind whatever was sent before it
 * and has not played yet.
 */
export function ownSent(log: OwnVoice, sent: OwnSent): OwnVoice {
  const ms = (sent.toByte - sent.fromByte) / BYTES_PER_MS;
  if (ms <= 0) return log;
  const audioMs = Math.max(sent.receivedBytes ?? 0, sent.toByte) / BYTES_PER_MS;
  const last = log.at(-1);
  // More of the stretch still playing: it goes on.
  if (last && last.key === sent.key && !last.cut && last.toMs >= sent.atMs && Math.abs(last.offsetMs + (last.toMs - last.fromMs) - sent.fromByte / BYTES_PER_MS) < 1) {
    return [...log.slice(0, -1), { ...last, text: sent.text || last.text, toMs: last.toMs + ms, audioMs: Math.max(last.audioMs, audioMs) }];
  }
  // A new stretch: behind anything still to play.
  const queuedTo = log.reduce((latest, one) => (one.cut ? latest : Math.max(latest, one.toMs)), sent.atMs);
  const stretch: OwnStretch = { key: sent.key, text: sent.text, fromMs: queuedTo, toMs: queuedTo + ms, offsetMs: sent.fromByte / BYTES_PER_MS, audioMs };
  return [...log, stretch].slice(-STRETCHES_KEPT);
}

/** The line's buffer was cleared (a pause, a stop): nothing sent plays past now. */
export function ownCleared(log: OwnVoice, atMs: number): OwnVoice {
  if (!log.some((one) => one.toMs > atMs)) return log;
  return log.filter((one) => one.fromMs < atMs).map((one) => (one.toMs > atMs ? { ...one, toMs: atMs, cut: true as const } : one));
}

/** A word of the caller's turn, where the transcriber placed it in the caller's audio. */
export interface HeardWord {
  word: string;
  startMs: number;
  endMs: number;
}

export interface OwnRemoved {
  /** The words taken out, as the transcriber wrote them. */
  words: string;
  /** The line they are from. */
  line: string;
}

/** A word as it is compared: lower case, letters, digits and apostrophes only (as `sameWords` does). */
function plain(word: string): string {
  return word.toLowerCase().replace(/[‘’]/g, "'").replace(/[^a-z0-9']+/g, '');
}

/**
 * The caller's words with the receptionist's own taken out: each run of consecutive words that was heard while a line
 * was playing (or within `tailMs` of its end) and matches, in order, a run of that line's words. A run of two words or
 * more; or the whole of a line of one to three words ("Go ahead." is removed; the caller's own "okay", said over a
 * longer line that has the word in it, is kept).
 */
export function withoutOwnWords(heard: readonly HeardWord[], log: OwnVoice, tailMs = OWN_TAIL_MS): { kept: HeardWord[]; removed: OwnRemoved[] } {
  const gone = new Set<number>();
  const removed: OwnRemoved[] = [];
  const said = heard.map((one) => plain(one.word));
  for (const stretch of log) {
    const line = stretch.text.split(/\s+/).map(plain).filter(Boolean);
    if (line.length === 0) continue;
    // Where each word of the line begins in its audio, by its place in the text: what is known without the voice's timings.
    const letters = line.reduce((sum, word) => sum + word.length, 0);
    const starts: number[] = [];
    let before = 0;
    for (const word of line) {
      starts.push(before / letters);
      before += word.length;
    }
    const whileItPlayed = (index: number): boolean => {
      const middle = (heard[index]!.startMs + heard[index]!.endMs) / 2;
      return middle >= stretch.fromMs && middle <= stretch.toMs + tailMs;
    };
    const whereItWas = (index: number, at: number): boolean => {
      if (stretch.toMs - stretch.fromMs < PLACED_FROM_MS) return true;
      const expected = stretch.fromMs - stretch.offsetMs + starts[at]! * stretch.audioMs;
      const middle = (heard[index]!.startMs + heard[index]!.endMs) / 2;
      return middle >= expected - PLACE_SLACK_MS && middle <= expected + PLACE_SLACK_MS + tailMs;
    };
    for (let i = 0; i < heard.length; i += 1) {
      if (gone.has(i) || !said[i] || !whileItPlayed(i)) continue;
      let best = 0;
      for (let j = 0; j < line.length; j += 1) {
        let run = 0;
        while (i + run < heard.length && j + run < line.length && !gone.has(i + run) && said[i + run] === line[j + run] && whileItPlayed(i + run) && whereItWas(i + run, j + run)) run += 1;
        // A short line only whole, from its first word.
        if (line.length <= SHORT_LINE_WORDS && (j !== 0 || run !== line.length)) continue;
        best = Math.max(best, run);
      }
      if (best < (line.length <= SHORT_LINE_WORDS ? line.length : RUN_WORDS)) continue;
      removed.push({ words: heard.slice(i, i + best).map((one) => one.word).join(' '), line: stretch.text });
      for (let k = i; k < i + best; k += 1) gone.add(k);
      i += best - 1;
    }
  }
  return { kept: heard.filter((_, index) => !gone.has(index)), removed };
}

/** The words as one line of text again. */
export function textOf(words: readonly HeardWord[]): string {
  return words.map((one) => one.word).join(' ').replace(/\s+/g, ' ').trim();
}
