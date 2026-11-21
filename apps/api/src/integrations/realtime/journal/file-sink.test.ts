import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { Logger } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CallJournal, parseJournal, type JournalSettings } from './call-journal';
import { FileJournalSink, createJournalSink, defaultJournalFileName, latestJournalFile } from './file-sink';

const SETTINGS: JournalSettings = {
  wordsWaitMs: 500,
  speakFirst: false,
  liveWords: true,
  fillers: true,
  gate: true,
  greetings: true,
  judge: false,
};

const STARTED_AT = 1_795_000_000_000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** A short call, on a clock that moves 20 ms with every entry. */
function aJournal(callId: string | null = 'call-1'): CallJournal {
  let now = STARTED_AT;
  const journal = new CallJournal(SETTINGS, () => {
    const at = now;
    now += 20;
    return at;
  });
  if (callId) journal.identify('business-1', callId);
  journal.input('twilio', 'start', { streamSid: 'MZ1', callSid: 'CA1', customParameters: {} });
  journal.input('twilio', 'media', { bytes: 160, rms: 0.12 });
  journal.input('model', 'onCallerTranscript', { itemId: 'item-1', text: "I'm on Route 9, by the gas station." });
  journal.output('model', 'requestResponse', { request: { note: 'Ask for the vehicle.' } });
  journal.output('twilio', 'media', { item: 'item-2', bytes: Buffer.alloc(320) });
  return journal;
}

/** A file whose last write was that many days ago. */
function fileOfAge(path: string, days: number): void {
  writeFileSync(path, '{}\n');
  const at = new Date(Date.now() - days * DAY_MS);
  utimesSync(path, at, at);
}

/** The log, silenced and watched. */
function quietLog() {
  return {
    log: vi.spyOn(Logger.prototype, 'log').mockImplementation(() => {}),
    warn: vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {}),
    error: vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {}),
  };
}

describe('FileJournalSink', () => {
  let dir: string;
  let logged: ReturnType<typeof quietLog>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'call-journal-'));
    logged = quietLog();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  describe('write', () => {
    it('writes a file that parseJournal reads back to the same header and entries', async () => {
      const journal = aJournal();
      await new FileJournalSink(dir).write(journal);

      const files = readdirSync(dir);
      expect(files).toEqual([`call-1-${STARTED_AT}.jsonl`]);
      const parsed = parseJournal(readFileSync(join(dir, files[0]!), 'utf8'));
      expect(parsed.header).toEqual(journal.header);
      expect(parsed.entries).toEqual(journal.entries);
      expect(parsed.entries).toHaveLength(5);
      expect(logged.error).not.toHaveBeenCalled();
    });

    it('names the file for the call and when it started', async () => {
      const journal = aJournal('3f1c9a52-7d0e-4b1a-9c55-0a6f5a1d2e77');
      await new FileJournalSink(dir).write(journal);
      expect(readdirSync(dir)).toEqual([`3f1c9a52-7d0e-4b1a-9c55-0a6f5a1d2e77-${STARTED_AT}.jsonl`]);
    });

    it('names the file "unnamed" for a stream that never named its call', async () => {
      await new FileJournalSink(dir).write(aJournal(null));
      expect(readdirSync(dir)).toEqual([`unnamed-${STARTED_AT}.jsonl`]);
    });

    it('keeps a call id from naming a path', () => {
      expect(defaultJournalFileName(aJournal('../../etc/passwd'))).toBe(`.._.._etc_passwd-${STARTED_AT}.jsonl`);
    });

    it('uses the file name it is given', async () => {
      const sink = new FileJournalSink(dir, { fileName: (journal) => `run-7-${journal.header.callId}.jsonl` });
      await sink.write(aJournal());
      expect(readdirSync(dir)).toEqual(['run-7-call-1.jsonl']);
    });

    it('creates the directory when it is not there', async () => {
      const nested = join(dir, 'not', 'yet');
      await new FileJournalSink(nested).write(aJournal());
      expect(readdirSync(nested)).toEqual([`call-1-${STARTED_AT}.jsonl`]);
    });

    it('writes a second journal of the same name over the first, leaving no temporary file', async () => {
      const sink = new FileJournalSink(dir, { fileName: () => 'same.jsonl' });
      await sink.write(aJournal('call-1'));
      await sink.write(aJournal('call-2'));
      expect(readdirSync(dir)).toEqual(['same.jsonl']);
      expect(parseJournal(readFileSync(join(dir, 'same.jsonl'), 'utf8')).header.callId).toBe('call-2');
    });

    it('resolves, and logs, when the directory cannot be written', async () => {
      // A directory cannot be made below a file, on any system.
      const blocker = join(dir, 'a-file');
      writeFileSync(blocker, 'not a directory');
      const sink = new FileJournalSink(join(blocker, 'journals'));

      await expect(sink.write(aJournal())).resolves.toBeUndefined();
      expect(logged.error).toHaveBeenCalledTimes(1);
      expect(String(logged.error.mock.calls[0]![0])).toContain('call-1');
      expect(readdirSync(dir)).toEqual(['a-file']);
    });

    it('resolves, and logs, when the file name cannot be made', async () => {
      const sink = new FileJournalSink(dir, {
        fileName: () => {
          throw new Error('no name');
        },
      });
      await expect(sink.write(aJournal())).resolves.toBeUndefined();
      expect(logged.error).toHaveBeenCalledTimes(1);
      expect(readdirSync(dir)).toEqual([]);
    });
  });

  describe('sweep', () => {
    it('deletes the old journals, keeps the recent ones and leaves every other file alone', async () => {
      fileOfAge(join(dir, 'old.jsonl'), 10);
      fileOfAge(join(dir, 'older.jsonl'), 400);
      fileOfAge(join(dir, 'recent.jsonl'), 1);
      fileOfAge(join(dir, 'old.txt'), 10);
      fileOfAge(join(dir, 'old.jsonl.tmp'), 10);
      mkdirSync(join(dir, 'below'));
      fileOfAge(join(dir, 'below', 'old.jsonl'), 10);
      mkdirSync(join(dir, 'a-directory.jsonl'));

      const sink = new FileJournalSink(dir, { keepDays: 7 });
      await expect(sink.sweep()).resolves.toBe(2);

      expect(readdirSync(dir).sort()).toEqual(['a-directory.jsonl', 'below', 'old.jsonl.tmp', 'old.txt', 'recent.jsonl']);
      expect(readdirSync(join(dir, 'below'))).toEqual(['old.jsonl']);
      expect(logged.warn).not.toHaveBeenCalled();
    });

    it('is run once when the sink is built, without being asked', async () => {
      fileOfAge(join(dir, 'old.jsonl'), 10);
      fileOfAge(join(dir, 'recent.jsonl'), 1);

      new FileJournalSink(dir, { keepDays: 7 });

      await vi.waitFor(() => expect(readdirSync(dir)).toEqual(['recent.jsonl']));
    });

    it('deletes nothing when keepDays is 0', async () => {
      fileOfAge(join(dir, 'old.jsonl'), 400);
      const sink = new FileJournalSink(dir, { keepDays: 0 });
      await expect(sink.sweep()).resolves.toBe(0);
      expect(readdirSync(dir)).toEqual(['old.jsonl']);
    });

    it('deletes nothing when keepDays is not given', async () => {
      fileOfAge(join(dir, 'old.jsonl'), 400);
      const sink = new FileJournalSink(dir);
      await expect(sink.sweep()).resolves.toBe(0);
      expect(readdirSync(dir)).toEqual(['old.jsonl']);
    });

    it('resolves, saying nothing, when the directory is not there yet', async () => {
      const sink = new FileJournalSink(join(dir, 'not-yet'), { keepDays: 7 });
      await expect(sink.sweep()).resolves.toBe(0);
      expect(existsSync(join(dir, 'not-yet'))).toBe(false);
      expect(logged.warn).not.toHaveBeenCalled();
      expect(logged.error).not.toHaveBeenCalled();
    });

    it('resolves, and logs, when the directory cannot be read', async () => {
      const blocker = join(dir, 'a-file');
      writeFileSync(blocker, 'not a directory');
      const sink = new FileJournalSink(blocker, { keepDays: 7 });
      await expect(sink.sweep()).resolves.toBe(0);
      expect(logged.warn).toHaveBeenCalled();
    });
  });

  describe('createJournalSink', () => {
    it('is null when no directory is set', () => {
      expect(createJournalSink(undefined)).toBeNull();
      expect(createJournalSink(null)).toBeNull();
      expect(createJournalSink('')).toBeNull();
      expect(createJournalSink('   ', 14)).toBeNull();
    });

    it('is a sink on the directory, with its retention', async () => {
      fileOfAge(join(dir, 'old.jsonl'), 30);
      const sink = createJournalSink(` ${dir} `, 14);
      expect(sink).toBeInstanceOf(FileJournalSink);
      expect(sink!.dir).toBe(resolve(dir));
      await sink!.sweep();
      expect(readdirSync(dir)).toEqual([]);
    });
  });

  describe('latestJournalFile', () => {
    it('is the journal written last', () => {
      fileOfAge(join(dir, 'a.jsonl'), 3);
      fileOfAge(join(dir, 'b.jsonl'), 1);
      fileOfAge(join(dir, 'c.jsonl'), 2);
      // Newer than any journal, and not one.
      fileOfAge(join(dir, 'notes.txt'), 0);
      mkdirSync(join(dir, 'below.jsonl'));
      expect(latestJournalFile(dir)).toBe(join(dir, 'b.jsonl'));
    });

    it('is the one a sink has just written', async () => {
      fileOfAge(join(dir, 'earlier.jsonl'), 1);
      await new FileJournalSink(dir).write(aJournal());
      expect(latestJournalFile(dir)).toBe(join(dir, `call-1-${STARTED_AT}.jsonl`));
    });

    it('is null for a directory with no journal in it', () => {
      expect(latestJournalFile(dir)).toBeNull();
      fileOfAge(join(dir, 'notes.txt'), 0);
      expect(latestJournalFile(dir)).toBeNull();
    });

    it('is null for a directory that is not there', () => {
      expect(latestJournalFile(join(dir, 'not-there'))).toBeNull();
    });
  });
});
