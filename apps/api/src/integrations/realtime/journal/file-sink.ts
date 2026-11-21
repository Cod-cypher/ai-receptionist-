/**
 * Finished call journals, kept as files: one `.jsonl` per call in one
 * directory, and the old ones cleared out.
 *
 * A journal holds what the caller said, their name, number and location. It
 * holds no audio. So nothing is written unless a directory has been set
 * (CALL_JOURNAL_DIR), and files older than CALL_JOURNAL_KEEP_DAYS are deleted
 * when the sink is built, which for the API is at boot.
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

import { serializeJournal, type CallJournal, type JournalSink } from './call-journal';

const JOURNAL_EXTENSION = '.jsonl';
const DAY_MS = 24 * 60 * 60 * 1000;

export interface FileJournalSinkOptions {
  /** Journals older than this many days are deleted when the sink is built. 0 or unset: everything is kept. */
  keepDays?: number;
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
    // Not waited for: nothing that is built here should wait on the disk.
    void this.sweep();
  }

  /**
   * Writes the journal to its file. Resolves whether or not it could: a
   * failure is logged and the journal is lost.
   */
  async write(journal: CallJournal): Promise<void> {
    let temporary: string | null = null;
    try {
      const path = join(this.dir, this.fileName(journal));
      // Written under another name and renamed, so a reader never finds half
      // a journal. The temporary name does not end in .jsonl: neither the
      // sweep nor `latestJournalFile` takes it for a journal.
      temporary = `${path}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`;
      await mkdir(dirname(path), { recursive: true });
      await writeFile(temporary, serializeJournal(journal), 'utf8');
      await rename(temporary, path);
    } catch (error) {
      this.logger.error(`The journal of call ${journal.header.callId ?? '(unnamed)'} could not be written to ${this.dir}: ${describe(error)}`);
      if (temporary) await rm(temporary, { force: true }).catch(() => undefined);
    }
  }

  /**
   * Deletes the journals older than `keepDays`, by when each was last
   * written. Only `.jsonl` files directly inside the directory: nothing else
   * in it, and nothing below it, is touched. Resolves with how many were
   * deleted; never rejects.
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
      names = journalNames(await readdir(this.dir, { withFileTypes: true }));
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
    if (deleted > 0) this.logger.log(`Deleted ${deleted} journal${deleted === 1 ? '' : 's'} older than ${this.keepDays} day${this.keepDays === 1 ? '' : 's'} from ${this.dir}.`);
    return deleted;
  }
}

/** The sink for the directory CALL_JOURNAL_DIR names, or null when none is set: no journal is kept. */
export function createJournalSink(dir: string | undefined | null, keepDays?: number): FileJournalSink | null {
  if (typeof dir !== 'string' || dir.trim() === '') return null;
  return new FileJournalSink(dir.trim(), { keepDays });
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

/** The `.jsonl` files among a directory's own entries. */
function journalNames(entries: readonly { name: string; isFile(): boolean }[]): string[] {
  return entries.filter((entry) => entry.isFile() && entry.name.endsWith(JOURNAL_EXTENSION)).map((entry) => entry.name);
}

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
