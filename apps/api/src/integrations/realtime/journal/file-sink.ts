/**
 * Finished call journals, kept as files: one `.jsonl` per call in one
 * directory, and the old ones cleared out.
 *
 * A journal holds what the caller said, their name, number and location. It
 * holds no audio. So nothing is written unless a directory has been set
 * (CALL_JOURNAL_DIR), and files older than CALL_JOURNAL_KEEP_DAYS are deleted
 * when the sink is built, which for the API is at boot.
 *
 * With CALL_JOURNAL_AUDIO=on the two sides of the call are kept as well, each
 * as a `.wav` beside the journal and under its name: the caller's
 * (caller-audio.ts) and what was sent to them (receptionist-audio.ts). Both
 * are deleted by the same rule.
 *
 * Never in the way of a call: the journal is handed over as the call is torn
 * down, and a disk that is full or a directory that cannot be written costs
 * that call's journal and a line in the log, nothing else.
 */

import { randomBytes } from 'node:crypto';
import { readdirSync, statSync } from 'node:fs';
import { mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { Logger } from '@nestjs/common';

import { mulawToWav } from '../../audio/g711';
import { serializeJournal, type CallJournal, type JournalSink } from './call-journal';

const JOURNAL_EXTENSION = '.jsonl';
/** The caller's audio of a call, beside its journal and under the same name (CALL_JOURNAL_AUDIO=on). */
export const AUDIO_EXTENSION = '.wav';
const DAY_MS = 24 * 60 * 60 * 1000;

/** What was sent to the caller on a call, beside its journal: the journal's name, then this. A `.wav`, so it is deleted as the caller's is. */
export const RECEPTIONIST_AUDIO_SUFFIX = '-receptionist.wav';

/** The file the audio sent to the caller is kept in: the journal's own path with `-receptionist.wav` for `.jsonl`. */
export function receptionistAudioFileOf(journalPath: string): string {
  return journalPath.endsWith(JOURNAL_EXTENSION) ? `${journalPath.slice(0, -JOURNAL_EXTENSION.length)}${RECEPTIONIST_AUDIO_SUFFIX}` : `${journalPath}${RECEPTIONIST_AUDIO_SUFFIX}`;
}

/** The file a journal's caller audio is kept in: the journal's own path with `.wav` for `.jsonl`. */
export function audioFileOf(journalPath: string): string {
  return journalPath.endsWith(JOURNAL_EXTENSION) ? `${journalPath.slice(0, -JOURNAL_EXTENSION.length)}${AUDIO_EXTENSION}` : `${journalPath}${AUDIO_EXTENSION}`;
}

export interface FileJournalSinkOptions {
  /** Journals older than this many days are deleted when the sink is built. 0 or unset: everything is kept. */
  keepDays?: number;
  /**
   * Keep the audio of each call beside its journal, the caller's side and
   * what was sent to them (CALL_JOURNAL_AUDIO=on). A recording of a person:
   * off unless asked for, and deleted with the journals.
   */
  audio?: boolean;
  /** The file's name within the directory. Default: `<callId>-<startedAt>.jsonl`. */
  fileName?: (journal: CallJournal) => string;
}

/** `<callId>-<startedAt>.jsonl`, or `unnamed-<startedAt>.jsonl` for a stream that never named its call. */
export function defaultJournalFileName(journal: Pick<CallJournal, 'header'>): string {
  // A call id is a uuid. Anything else is kept from naming a path.
  const callId = (journal.header.callId ?? 'unnamed').replace(/[^A-Za-z0-9._-]/g, '_');
  return `${callId}-${journal.header.startedAt}${JOURNAL_EXTENSION}`;
}

export class FileJournalSink implements JournalSink {
  /** The directory, as an absolute path. */
  readonly dir: string;
  readonly keepsAudio: boolean;
  private readonly logger = new Logger('CallJournal');
  private readonly keepDays: number;
  private readonly fileName: (journal: CallJournal) => string;
  /** A sweep under way. A second one asked for meanwhile joins it. */
  private sweeping: Promise<number> | null = null;

  constructor(dir: string, options: FileJournalSinkOptions = {}) {
    this.dir = resolve(dir);
    const keepDays = Number(options.keepDays ?? 0);
    this.keepDays = Number.isFinite(keepDays) && keepDays > 0 ? keepDays : 0;
    this.fileName = options.fileName ?? defaultJournalFileName;
    this.keepsAudio = options.audio === true;
    // Not waited for: nothing that is built here should wait on the disk.
    void this.sweep();
  }

  /**
   * Writes the journal to its file and, where audio is kept and the call had
   * any, each side's audio beside it. Resolves whether or not it could: a
   * failure is logged and that file is lost. The audio first: a journal that
   * is there has its audio there already.
   */
  async write(journal: CallJournal, callerAudio?: Buffer, receptionistAudio?: Buffer): Promise<void> {
    const call = journal.header.callId ?? '(unnamed)';
    let path: string;
    try {
      path = join(this.dir, this.fileName(journal));
    } catch (error) {
      this.logger.error(`The journal of call ${call} could not be written to ${this.dir}: ${describe(error)}`);
      return;
    }
    if (this.keepsAudio && callerAudio && callerAudio.length > 0) {
      await this.put(audioFileOf(path), mulawToWav(callerAudio), `The caller audio of call ${call}`);
    }
    if (this.keepsAudio && receptionistAudio && receptionistAudio.length > 0) {
      await this.put(receptionistAudioFileOf(path), mulawToWav(receptionistAudio), `The receptionist audio of call ${call}`);
    }
    await this.put(path, serializeJournal(journal), `The journal of call ${call}`);
  }

  /** Writes one file whole, or not at all. */
  private async put(path: string, content: string | Buffer, what: string): Promise<void> {
    let temporary: string | null = null;
    try {
      // Written under another name and renamed, so a reader never finds half
      // a file. The temporary name ends in neither .jsonl nor .wav: neither
      // the sweep nor `latestJournalFile` takes it for a journal.
      temporary = `${path}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`;
      await mkdir(dirname(path), { recursive: true });
      await writeFile(temporary, content);
      await rename(temporary, path);
    } catch (error) {
      this.logger.error(`${what} could not be written to ${this.dir}: ${describe(error)}`);
      if (temporary) await rm(temporary, { force: true }).catch(() => undefined);
    }
  }

  /**
   * Deletes the journals older than `keepDays`, and the caller audio kept
   * with them, by when each was last written. Only `.jsonl` and `.wav` files
   * directly inside the directory: nothing else in it, and nothing below it,
   * is touched. Resolves with how many were deleted; never rejects.
   */
  sweep(): Promise<number> {
    if (this.keepDays <= 0) return Promise.resolve(0);
    this.sweeping ??= this.deleteOld().finally(() => {
      this.sweeping = null;
    });
    return this.sweeping;
  }

  private async deleteOld(): Promise<number> {
    const before = Date.now() - this.keepDays * DAY_MS;
    let names: string[];
    try {
      // Audio is swept whether or not it is kept now: what an earlier setting left is a recording all the same.
      names = journalNames(await readdir(this.dir, { withFileTypes: true }), [JOURNAL_EXTENSION, AUDIO_EXTENSION]);
    } catch (error) {
      // No directory yet: no call has been journalled, and there is nothing to delete.
      if (!isMissing(error)) this.logger.warn(`Old journals in ${this.dir} could not be looked for: ${describe(error)}`);
      return 0;
    }
    let deleted = 0;
    for (const name of names) {
      const path = join(this.dir, name);
      try {
        if ((await stat(path)).mtimeMs >= before) continue;
        await rm(path);
        deleted += 1;
      } catch (error) {
        if (!isMissing(error)) this.logger.warn(`The old journal ${path} could not be deleted: ${describe(error)}`);
      }
    }
    if (deleted > 0) this.logger.log(`Deleted ${deleted} journal and audio file${deleted === 1 ? '' : 's'} older than ${this.keepDays} day${this.keepDays === 1 ? '' : 's'} from ${this.dir}.`);
    return deleted;
  }
}

/** The sink for the directory CALL_JOURNAL_DIR names, or null when none is set: no journal is kept, and no audio. */
export function createJournalSink(dir: string | undefined | null, keepDays?: number, audio = false): FileJournalSink | null {
  if (typeof dir !== 'string' || dir.trim() === '') return null;
  return new FileJournalSink(dir.trim(), { keepDays, audio });
}

/** The path of the journal written last in the directory, or null when it holds none or is not there. */
export function latestJournalFile(dir: string): string | null {
  let names: string[];
  try {
    names = journalNames(readdirSync(dir, { withFileTypes: true }));
  } catch {
    return null;
  }
  let latest: { path: string; at: number } | null = null;
  for (const name of names) {
    const path = join(dir, name);
    let at: number;
    try {
      at = statSync(path).mtimeMs;
    } catch {
      // Deleted since the directory was listed.
      continue;
    }
    // Two written in the same millisecond: the later name, so the answer does not depend on the order the disk lists them in.
    if (!latest || at > latest.at || (at === latest.at && path > latest.path)) latest = { path, at };
  }
  return latest?.path ?? null;
}

/** The `.jsonl` files among a directory's own entries, or those with any of the `extensions` given. */
function journalNames(entries: readonly { name: string; isFile(): boolean }[], extensions: readonly string[] = [JOURNAL_EXTENSION]): string[] {
  return entries.filter((entry) => entry.isFile() && extensions.some((extension) => entry.name.endsWith(extension))).map((entry) => entry.name);
}

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
