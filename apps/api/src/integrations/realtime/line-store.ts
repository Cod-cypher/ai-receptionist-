/**
 * Recorded lines (fillers, greetings) kept on disk, so each is recorded once
 * and not again every time the API starts.
 *
 * A line is made by asking the realtime model to say it, and that model is a
 * conversation partner, not a reader: asked to say "Mm-hm." it answers as a
 * receptionist about half the time, the take is thrown away, and it is asked
 * again (`recordLines`). Each start of the API went through that for every
 * line: a dozen or more replies of the model and ten seconds or more in
 * which a call had no fillers and no recorded greeting, with a different
 * set of lines lost each time. Under `nest start --watch` that is every
 * saved file.
 *
 * A take that passed the check is the line, in the call voice, for as long
 * as the voice is the same. So it is written here as it is kept, and read
 * back at the next start: nothing is asked of the model for a line that is
 * here, and a line that was lost is the only one tried again, until the set
 * is whole.
 *
 * One directory per voice, model and speed, since a take is only right for
 * the calls it sounds like. Each line is a `.wav` a person can play: a take
 * that sounds wrong is deleted by hand and recorded again at the next start.
 * The files hold the receptionist's fixed lines and no caller's data.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { Logger } from '@nestjs/common';

import { mulawToWav } from '../audio/g711';
import { mulawOfWav } from './journal/caller-audio';

/** Where recorded lines are kept between starts of the API. */
export interface LineStore {
  /** The directory, for the logs. */
  readonly where: string;
  /** The audio kept for exactly this line (8 kHz mu-law), or null when there is none that can be read. */
  read(line: string): Buffer | null;
  /** Keeps a take of the line. Never throws: a take that cannot be written is recorded again at the next start. */
  write(line: string, audio: Buffer): void;
}

/** The voice a take was made in: a take is only kept for calls that sound the same. */
export interface LineVoice {
  voice: string;
  model: string;
  /** AI_REALTIME_SPEED; undefined is OpenAI's own 1. */
  speed?: number;
}

const safe = (text: string) => text.toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/^-+|-+$/g, '');

/** The directory name for a voice: `marin-gpt-realtime-mini-speed1`. */
export function voiceDirectory(voice: LineVoice): string {
  return `${safe(voice.voice)}-${safe(voice.model)}-speed${safe(String(voice.speed ?? 1))}`;
}

/**
 * The file a line is kept in: its first words, to be found by eye, and a
 * hash of the whole line, so two lines never share a file and a greeting that
 * was changed by one word is another file.
 */
export function lineFileName(line: string): string {
  const words = safe(line.replace(/\./g, ' ')).split('-').filter(Boolean).slice(0, 6).join('-') || 'line';
  return `${words}-${createHash('sha256').update(line).digest('hex').slice(0, 10)}.wav`;
}

export class FileLineStore implements LineStore {
  readonly where: string;
  private readonly logger = new Logger('RealtimeLines');

  constructor(dir: string, voice: LineVoice) {
    this.where = join(resolve(dir), voiceDirectory(voice));
  }

  read(line: string): Buffer | null {
    const path = join(this.where, lineFileName(line));
    try {
      if (!existsSync(path)) return null;
      const audio = mulawOfWav(readFileSync(path));
      return audio.length > 0 ? Buffer.from(audio) : null;
    } catch (error) {
      // A file cut short or not ours: left where it is, and the line is recorded again over it.
      this.logger.warn(`The recorded line ${path} could not be read (${describe(error)}); it will be recorded again.`);
      return null;
    }
  }

  write(line: string, audio: Buffer): void {
    const path = join(this.where, lineFileName(line));
    const temporary = `${path}.${process.pid}.tmp`;
    try {
      mkdirSync(this.where, { recursive: true });
      // Whole or not at all: a start-up that reads half a take would play half a word to every caller.
      writeFileSync(temporary, mulawToWav(audio));
      renameSync(temporary, path);
    } catch (error) {
      this.logger.warn(`The recorded line "${line}" could not be kept in ${this.where} (${describe(error)}); it will be recorded again at the next start.`);
      try {
        rmSync(temporary, { force: true });
      } catch {
        // Nothing more to do about a temporary file that will not go.
      }
    }
  }
}

/**
 * The store for the directory AI_REALTIME_LINES_DIR names, or null for `off`:
 * then every line is recorded at each start, as before.
 */
export function createLineStore(dir: string | undefined | null, voice: LineVoice): FileLineStore | null {
  const setting = dir?.trim();
  if (!setting || setting.toLowerCase() === 'off') return null;
  return new FileLineStore(setting, voice);
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
