/**
 * The caller's side of a call, kept as sound (CALL_JOURNAL_AUDIO=on).
 *
 * The journal has what each transcriber wrote and no way to tell which of
 * them was right. On a real call (4dbce454) the caller said "It's not
 * starting" three times; one transcriber wrote "He's not signing.", the
 * other "So it's not static.", and what was said had to be guessed from the
 * two. With the sound kept, a line that was misheard can be listened to, cut
 * out, and given to both transcribers again under other settings.
 *
 * Only what Twilio sent: the caller's audio, 8 kHz mu-law, every frame from
 * the first, so a position in it is the sum of the frames before it and the
 * journal's own `media` entries say where any moment of the call is. What
 * the receptionist said is not in it: that is kept beside it, in a file of
 * its own (receptionist-audio.ts).
 *
 * It is a recording of a person. Nothing is kept unless the setting is on;
 * the file goes beside the call's journal, outside the repository, and is
 * deleted with it (CALL_JOURNAL_KEEP_DAYS).
 */

import { mulawToLinear } from '../../audio/g711';
import type { JournalEntry, ParsedJournal } from './call-journal';

/** Bytes of caller audio per millisecond: 8 kHz, one byte a sample. */
export const CALLER_AUDIO_BYTES_PER_MS = 8;

/** An hour of it. A call that goes on longer keeps its first hour. */
export const CALLER_AUDIO_MAX_BYTES = 60 * 60 * 1000 * CALLER_AUDIO_BYTES_PER_MS;

/**
 * The caller's audio of one call, gathered in memory as it arrives and
 * handed over with the journal when the call is torn down: like the journal,
 * it never puts the disk between a caller and their reply.
 */
export class CallerAudio {
  private readonly frames: Buffer[] = [];
  private size = 0;

  constructor(private readonly maxBytes = CALLER_AUDIO_MAX_BYTES) {}

  /** Keeps a frame as Twilio sent it. Past the limit nothing more is kept. */
  push(frame: Buffer): void {
    if (this.size + frame.length > this.maxBytes) return;
    this.frames.push(frame);
    this.size += frame.length;
  }

  get bytes(): number {
    return this.size;
  }

  /** All of it, as raw mu-law. */
  mulaw(): Buffer {
    return Buffer.concat(this.frames, this.size);
  }
}

/** The mu-law samples of a WAV file written by `mulawToWav`, or of any WAV with a `data` chunk. */
export function mulawOfWav(wav: Buffer): Buffer {
  if (wav.length < 12 || wav.toString('latin1', 0, 4) !== 'RIFF' || wav.toString('latin1', 8, 12) !== 'WAVE') throw new Error('Not a WAV file');
  let at = 12;
  while (at + 8 <= wav.length) {
    const id = wav.toString('latin1', at, at + 4);
    const size = wav.readUInt32LE(at + 4);
    if (id === 'data') return wav.subarray(at + 8, Math.min(wav.length, at + 8 + size));
    // Chunks are padded to an even length.
    at += 8 + size + (size % 2);
  }
  throw new Error('A WAV file with no audio in it');
}

/** 8 kHz mu-law as a 16-bit WAV: what every player opens and every transcriber accepts. */
export function mulawToPcmWav(mulaw: Buffer): Buffer {
  const header = Buffer.alloc(44);
  const dataBytes = mulaw.length * 2;
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(8000, 24);
  header.writeUInt32LE(16000, 28); // bytes a second
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(dataBytes, 40);
  const samples = Buffer.alloc(dataBytes);
  for (let i = 0; i < mulaw.length; i += 1) samples.writeInt16LE(mulawToLinear(mulaw[i]!), i * 2);
  return Buffer.concat([header, samples]);
}

/** One turn of the caller's, as the journal has it. */
export interface CallerTurn {
  /** 1 for the caller's first turn. */
  turn: number;
  /** The session's id for the turn's audio. */
  itemId: string;
  /** Where the turn's speech is in the caller's audio, in milliseconds from its first frame. */
  startMs: number;
  endMs: number;
  /** What the session's own transcriber wrote, or null when it wrote nothing. */
  transcript: string | null;
  /** What the live transcriber settled on while the turn was the latest, in the order it came, or null. */
  live: string | null;
  /**
   * What each provider said beside its words, on a journal that has it
   * (`meta`, see call-journal.ts). Left out where the journal has none.
   *
   * `sessionAudio`: where the realtime session's turn detector places the
   * speech, counted in the audio it was sent. `liveAudio`: the stretch the
   * live transcriber's segments cover, counted in the audio it was sent.
   * Two clocks of their own, neither of them `startMs` / `endMs` above,
   * which count the call's audio as the gateway received it.
   */
  sessionAudio?: { startMs?: number; endMs?: number };
  liveAudio?: { startMs?: number; endMs?: number };
  /** The lowest confidence the live transcriber gave any of the turn's segments, 0 to 1. */
  liveConfidence?: number;
  /** How the session's transcription of the turn ended. */
  transcriptStatus?: string;
  /**
   * Which pipeline took the call. On the cascade there is no session transcriber: `transcript` is the words the
   * gateway used for the turn (joined with the turns before it when it carried them on), and `joinedTo` the turn
   * they were joined from.
   */
  pipeline?: 'realtime' | 'cascade';
  joinedTo?: number;
}

/** Sound kept before the speech the session measured, which it may have clipped the start of. */
const TURN_LEAD_MS = 250;
/** Sound kept after a cascade turn's last speech: the turn detector places it at the last loud frame, before the word's tail. */
const TURN_TAIL_MS = 250;

const dataOf = (entry: JournalEntry) => (entry.data ?? {}) as Record<string, unknown>;
/** What the provider said beside what the call used, when the journal kept it: never assumed to be there, or of any shape. */
const metaOf = (data: Record<string, unknown>): Record<string, unknown> => (typeof data.meta === 'object' && data.meta !== null ? (data.meta as Record<string, unknown>) : {});
const count = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
/** A stretch with whichever of its ends is known, or undefined with neither. */
function stretch(startMs: number | undefined, endMs: number | undefined): { startMs?: number; endMs?: number } | undefined {
  if (startMs === undefined && endMs === undefined) return undefined;
  return { ...(startMs !== undefined ? { startMs } : {}), ...(endMs !== undefined ? { endMs } : {}) };
}

/**
 * The caller's turns in a journal, each with where its speech lies in the
 * kept audio. The session says when a turn's speech stopped and how long it
 * had been (`onSpeechStopped`, which counts the silence that ended it); the
 * `media` entries before that moment say how much audio had arrived by then.
 *
 * The live transcriber's words are matched by when they arrived, as the call
 * itself matched them: a segment that came late is shown on the turn it came
 * during, which is the turn the call used it on.
 */
export function callerTurns(journal: Pick<ParsedJournal, 'entries'>): CallerTurn[] {
  const turns: CallerTurn[] = [];
  const byItem = new Map<string, CallerTurn>();
  let position = 0;
  let stopped: { endMs: number; durationMs: number; session?: { startMs?: number; endMs?: number } } | null = null;
  const liveAt: Array<{ atMs: number; text: string; confidence?: number; startMs?: number; endMs?: number }> = [];

  const cascadeTurns = new Map<number, CallerTurn>();
  for (const entry of journal.entries) {
    if (entry.source === 'cascade' && entry.dir === 'out') {
      // The cascade pipeline (real call df64611e): its turn detector counts the same audio the gateway received.
      const data = dataOf(entry);
      const number = count(data.turn);
      if (entry.name === 'turn' && number !== undefined) {
        const fromMs = count(data.fromMs) ?? position / CALLER_AUDIO_BYTES_PER_MS;
        const lastMs = count(data.lastSpeechMs) ?? position / CALLER_AUDIO_BYTES_PER_MS;
        const turn: CallerTurn = {
          turn: turns.length + 1,
          itemId: typeof data.key === 'string' ? data.key : `t${number}`,
          startMs: Math.max(turns.at(-1)?.endMs ?? 0, fromMs - TURN_LEAD_MS, 0),
          endMs: lastMs + TURN_TAIL_MS,
          transcript: null,
          live: null,
          pipeline: 'cascade',
        };
        turns.push(turn);
        cascadeTurns.set(number, turn);
      } else if (entry.name === 'words' && number !== undefined && typeof data.words === 'string') {
        const turn = cascadeTurns.get(number);
        if (turn && data.words.trim()) {
          turn.transcript = data.words.trim();
          const from = count(data.fromTurn);
          const joined = from !== undefined ? cascadeTurns.get(from) : undefined;
          if (joined) turn.joinedTo = joined.turn;
          else delete turn.joinedTo;
        }
      }
      continue;
    }
    if (entry.dir !== 'in') continue;
    const data = dataOf(entry);
    const meta = metaOf(data);
    if (entry.source === 'twilio' && entry.name === 'media') {
      position += typeof data.bytes === 'number' ? data.bytes : 0;
    } else if (entry.source === 'model' && entry.name === 'onSpeechStopped') {
      const session = stretch(count(meta.audioStartMs), count(meta.audioEndMs));
      stopped = { endMs: position / CALLER_AUDIO_BYTES_PER_MS, durationMs: typeof data.durationMs === 'number' ? data.durationMs : 0, ...(session ? { session } : {}) };
    } else if (entry.source === 'model' && entry.name === 'onCallerTurn' && typeof data.itemId === 'string') {
      const endMs = stopped?.endMs ?? position / CALLER_AUDIO_BYTES_PER_MS;
      const startMs = Math.max(turns.at(-1)?.endMs ?? 0, endMs - (stopped?.durationMs ?? 0) - TURN_LEAD_MS, 0);
      const turn: CallerTurn = { turn: turns.length + 1, itemId: data.itemId, startMs, endMs, transcript: null, live: null };
      if (stopped?.session) turn.sessionAudio = stopped.session;
      turns.push(turn);
      byItem.set(data.itemId, turn);
      stopped = null;
    } else if (entry.source === 'model' && entry.name === 'onCallerTranscript' && typeof data.itemId === 'string') {
      const turn = byItem.get(data.itemId);
      const text = typeof data.text === 'string' ? data.text.trim() : '';
      if (turn && text) turn.transcript = text;
      if (turn && typeof meta.status === 'string') turn.transcriptStatus = meta.status;
    } else if (entry.source === 'stt' && entry.name === 'onSettledSegment' && typeof data.text === 'string' && data.text.trim()) {
      const confidence = count(meta.confidence);
      const startMs = count(meta.startMs);
      const endMs = count(meta.endMs);
      liveAt.push({
        atMs: position / CALLER_AUDIO_BYTES_PER_MS,
        text: data.text.trim(),
        ...(confidence !== undefined ? { confidence } : {}),
        ...(startMs !== undefined ? { startMs } : {}),
        ...(endMs !== undefined ? { endMs } : {}),
      });
    }
  }

  for (const turn of turns) if (turn.endMs < turn.startMs) turn.endMs = turn.startMs;
  for (const segment of liveAt) {
    // The latest turn whose speech had begun when the words came; before any had, the first.
    const turn = [...turns].reverse().find((candidate) => candidate.startMs <= segment.atMs) ?? turns[0];
    if (!turn) continue;
    turn.live = turn.live ? `${turn.live} ${segment.text}` : segment.text;
    if (segment.confidence !== undefined) turn.liveConfidence = Math.min(turn.liveConfidence ?? 1, segment.confidence);
    const covered = stretch(
      segment.startMs !== undefined ? Math.min(turn.liveAudio?.startMs ?? Infinity, segment.startMs) : turn.liveAudio?.startMs,
      segment.endMs !== undefined ? Math.max(turn.liveAudio?.endMs ?? -Infinity, segment.endMs) : turn.liveAudio?.endMs,
    );
    if (covered) turn.liveAudio = covered;
  }
  return turns;
}

/** The part of the caller's audio a turn was spoken in. */
export function turnAudio(mulaw: Buffer, turn: Pick<CallerTurn, 'startMs' | 'endMs'>): Buffer {
  const from = Math.max(0, Math.floor(turn.startMs) * CALLER_AUDIO_BYTES_PER_MS);
  const to = Math.min(mulaw.length, Math.ceil(turn.endMs) * CALLER_AUDIO_BYTES_PER_MS);
  return mulaw.subarray(from, Math.max(from, to));
}
