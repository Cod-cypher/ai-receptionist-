/**
 * The receptionist's side of a call, as sound, laid where it was heard
 * (CALL_JOURNAL_AUDIO=on).
 *
 * What is kept on the call is every frame sent to Twilio, in the order sent,
 * as one run of 8 kHz mu-law with nothing between the frames. That is not
 * what the caller heard: a reply is sent faster than it plays, Twilio holds
 * it and plays it at speaking pace, and a `clear` drops whatever it had not
 * played yet. When each frame was sent, and each `clear`, is in the journal
 * (`twilio media` / `clear` outputs). So the sound is laid out afterwards,
 * from the two together, on the clock the caller's audio is counted on: both
 * sides can then be put in one file, and line up.
 *
 * THE CLOCK. A moment of the call is how much of the caller's audio had
 * reached the gateway by then (the `twilio media` inputs), as everywhere
 * else. A frame sent at a moment starts playing then, or when the one before
 * it has finished, whichever is later.
 *
 * THE TRIP TO TWILIO AND BACK. A frame sent at a moment is played by Twilio a
 * little after it, and the caller's audio that reaches the gateway at that
 * moment left Twilio a little before. Twilio says when it has played each
 * stretch (it echoes the `mark` sent after it), and the echo comes back on
 * the same line as the caller's audio: where the echo falls in the caller's
 * audio is where, in that audio, the stretch ended. The middle distance
 * between that and where the sending alone would put it is the trip, and
 * everything is laid that much later. What neither side of this can know is
 * the last leg, from Twilio to the phone and back: on the phone a reply is
 * heard a little later still than these files have it.
 */

import { mulawToLinear } from '../../audio/g711';
import type { JournalEntry, ParsedJournal } from './call-journal';
import { CALLER_AUDIO_BYTES_PER_MS } from './caller-audio';

/** A stretch of the kept sound, and where in the call it was heard. */
export interface HeardStretch {
  /** Where the stretch begins in the kept sound, in bytes from its first. */
  offset: number;
  bytes: number;
  /** When it began to play, in milliseconds of the caller's audio. */
  atMs: number;
}

export interface ReceptionistTimeline {
  /** What was heard, in the order heard. Sound that was sent and cleared before it played is in none of them. */
  stretches: HeardStretch[];
  /** How much sound the journal says was sent, in bytes: what the kept sound should hold. */
  sentBytes: number;
  /** The trip to Twilio and back, as its mark echoes measure it; 0 when no echo could be used. Already in every `atMs`. */
  tripMs: number;
  /** How many echoes that was taken from. */
  echoes: number;
}

/** Time since the last frame of the caller's is counted this far and no further: past it, their audio has stopped coming, not the clock. */
const SINCE_LAST_FRAME_MAX_MS = 200;
/** An echo this long after its stretch should have ended is not the trip: something else held it. */
const TRIP_MAX_MS = 1_500;

const dataOf = (entry: JournalEntry) => (entry.data ?? {}) as Record<string, unknown>;
const bytesOf = (entry: JournalEntry) => {
  const bytes = dataOf(entry).bytes;
  return typeof bytes === 'number' && Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
};

/**
 * Where in the call each frame sent to Twilio was heard, from the journal
 * alone: no sound is needed for it, so it can be worked out, and checked, on
 * any journal.
 */
export function receptionistTimeline(journal: Pick<ParsedJournal, 'entries'>): ReceptionistTimeline {
  const stretches: HeardStretch[] = [];
  let callerBytes = 0;
  let lastFrameAt: number | null = null;
  let sentBytes = 0;
  /** When what has been sent so far will have finished playing. */
  let playedUntil = 0;
  /** The marks sent and not echoed yet: when the sound before each should have finished. */
  const marks = new Map<string, number>();
  const trips: number[] = [];

  const now = (entry: JournalEntry) =>
    callerBytes / CALLER_AUDIO_BYTES_PER_MS + (lastFrameAt === null ? 0 : Math.min(Math.max(entry.t - lastFrameAt, 0), SINCE_LAST_FRAME_MAX_MS));

  /** Twilio drops what it has not played: nothing is heard from `at` on. */
  const cut = (at: number) => {
    while (stretches.length > 0) {
      const last = stretches.at(-1)!;
      if (last.atMs >= at) {
        stretches.pop();
        continue;
      }
      const heardBytes = Math.floor((at - last.atMs) * CALLER_AUDIO_BYTES_PER_MS);
      if (heardBytes < last.bytes) last.bytes = heardBytes;
      break;
    }
    playedUntil = Math.min(playedUntil, at);
    // Twilio echoes the marks of what it dropped at once: those say nothing of when anything played.
    marks.clear();
  };

  for (const entry of journal.entries) {
    if (entry.source !== 'twilio') continue;
    if (entry.dir === 'in') {
      if (entry.name === 'media') {
        callerBytes += bytesOf(entry);
        lastFrameAt = entry.t;
      } else if (entry.name === 'mark') {
        const name = dataOf(entry).name;
        const due = typeof name === 'string' ? marks.get(name) : undefined;
        if (typeof name === 'string' && due !== undefined) {
          marks.delete(name);
          const trip = now(entry) - due;
          if (trip >= 0 && trip <= TRIP_MAX_MS) trips.push(trip);
        }
      } else if (entry.name === 'stop') {
        // The call is over: what Twilio still held was never played.
        cut(now(entry));
      }
      continue;
    }
    if (entry.name === 'media') {
      const bytes = bytesOf(entry);
      if (bytes === 0) continue;
      const atMs = Math.max(playedUntil, now(entry));
      const last = stretches.at(-1);
      // One stretch for sound that plays without a break: a reply is a few of them, not thousands of frames.
      if (last && last.offset + last.bytes === sentBytes && Math.abs(last.atMs + last.bytes / CALLER_AUDIO_BYTES_PER_MS - atMs) < 0.001) last.bytes += bytes;
      else stretches.push({ offset: sentBytes, bytes, atMs });
      sentBytes += bytes;
      playedUntil = atMs + bytes / CALLER_AUDIO_BYTES_PER_MS;
    } else if (entry.name === 'mark') {
      const name = dataOf(entry).name;
      if (typeof name === 'string') marks.set(name, playedUntil);
    } else if (entry.name === 'clear' || entry.name === 'close') {
      cut(now(entry));
    }
  }

  const tripMs = trips.length > 0 ? Math.round(median(trips)) : 0;
  return { stretches: stretches.filter((stretch) => stretch.bytes > 0).map((stretch) => ({ ...stretch, atMs: stretch.atMs + tripMs })), sentBytes, tripMs, echoes: trips.length };
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/** 8 kHz mu-law as 16-bit samples. */
export function mulawToSamples(mulaw: Buffer): Int16Array {
  const samples = new Int16Array(mulaw.length);
  for (let i = 0; i < mulaw.length; i += 1) samples[i] = mulawToLinear(mulaw[i]!);
  return samples;
}

/**
 * The receptionist's side of the call as 16-bit samples at 8 kHz, each
 * stretch where it was heard and silence between them. `sent`: the kept
 * sound. At least `minSamples` long, so it can be as long as the caller's
 * side. A stretch the kept sound does not reach (a call longer than is kept)
 * is left silent.
 */
export function receptionistSamples(sent: Buffer, stretches: readonly HeardStretch[], minSamples = 0): Int16Array {
  // A sample a byte, and a byte of mu-law a sample of the call: positions in milliseconds are positions in samples times 8.
  const startOf = (stretch: HeardStretch) => Math.max(0, Math.round(stretch.atMs * CALLER_AUDIO_BYTES_PER_MS));
  const end = stretches.reduce((latest, stretch) => Math.max(latest, startOf(stretch) + stretch.bytes), 0);
  const samples = new Int16Array(Math.max(minSamples, end));
  for (const stretch of stretches) {
    const start = startOf(stretch);
    const have = Math.min(stretch.bytes, Math.max(0, sent.length - stretch.offset));
    for (let i = 0; i < have; i += 1) samples[start + i] = mulawToLinear(sent[stretch.offset + i]!);
  }
  return samples;
}

/** The same samples, as long as `length` with silence after them. */
export function padded(samples: Int16Array, length: number): Int16Array {
  if (samples.length >= length) return samples;
  const longer = new Int16Array(length);
  longer.set(samples);
  return longer;
}

/** Two sides in one: each sample the sum of the two, kept within what 16 bits hold. */
export function mixed(a: Int16Array, b: Int16Array): Int16Array {
  const out = new Int16Array(Math.max(a.length, b.length));
  for (let i = 0; i < out.length; i += 1) out[i] = Math.max(-32768, Math.min(32767, (a[i] ?? 0) + (b[i] ?? 0)));
  return out;
}

/** 16-bit samples at 8 kHz, one channel, as a WAV file. */
export function samplesToWav(samples: Int16Array): Buffer {
  const dataBytes = samples.length * 2;
  const wav = Buffer.alloc(44 + dataBytes);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + dataBytes, 4);
  wav.write('WAVE', 8);
  wav.write('fmt ', 12);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); // PCM
  wav.writeUInt16LE(1, 22); // mono
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(16000, 28); // bytes a second
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < samples.length; i += 1) wav.writeInt16LE(samples[i]!, 44 + i * 2);
  return wav;
}
