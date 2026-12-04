import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Logger } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { linearToMulaw, mulawToWav } from '../../audio/g711';
import { CallJournal, type JournalSettings } from './call-journal';
import { CALLER_AUDIO_BYTES_PER_MS, CallerAudio, callerTurns, mulawOfWav, mulawToPcmWav, turnAudio } from './caller-audio';
import { FileJournalSink, audioFileOf, createJournalSink, defaultJournalFileName, latestJournalFile } from './file-sink';

const SETTINGS: JournalSettings = { wordsWaitMs: 500, speakFirst: false, liveWords: true, fillers: true, gate: true, greetings: true, judge: false };
const FRAME_MS = 20;
const FRAME_BYTES = FRAME_MS * CALLER_AUDIO_BYTES_PER_MS;

/** A frame of caller audio whose every sample is `value`, so a cut can be told by what is in it. */
const frame = (value: number) => Buffer.alloc(FRAME_BYTES, value);

describe('CallerAudio', () => {
  it('keeps the frames in the order they came, byte for byte', () => {
    const audio = new CallerAudio();
    audio.push(frame(1));
    audio.push(frame(2));
    expect(audio.bytes).toBe(2 * FRAME_BYTES);
    expect(audio.mulaw()).toEqual(Buffer.concat([frame(1), frame(2)]));
  });

  it('keeps no more than its limit: a call that goes on has its start', () => {
    const audio = new CallerAudio(FRAME_BYTES * 2);
    for (const value of [1, 2, 3, 4]) audio.push(frame(value));
    expect(audio.mulaw()).toEqual(Buffer.concat([frame(1), frame(2)]));
  });
});

describe('the caller audio as files', () => {
  it('comes back out of the WAV it is kept in', () => {
    const mulaw = Buffer.from([0xff, 0x7f, 0x00, 0x80, 0x55]);
    expect(mulawOfWav(mulawToWav(mulaw))).toEqual(mulaw);
    expect(() => mulawOfWav(Buffer.from('not audio at all'))).toThrow('Not a WAV file');
  });

  it('is turned into 16-bit sound of the same length for a player or a transcriber', () => {
    const loud = linearToMulaw(12000);
    const wav = mulawToPcmWav(Buffer.from([loud, loud, 0xff]));
    expect(wav.toString('latin1', 0, 4)).toBe('RIFF');
    expect(wav.readUInt16LE(20)).toBe(1); // PCM
    expect(wav.readUInt32LE(24)).toBe(8000);
    expect(wav.readUInt32LE(40)).toBe(6);
    // mu-law is lossy: within a step of what went in.
    expect(Math.abs(wav.readInt16LE(44) - 12000)).toBeLessThan(600);
    expect(wav.readInt16LE(48)).toBe(0);
  });
});

describe('callerTurns', () => {
  /** A journal on a clock that moves with the audio, 20 ms a frame. */
  function recorded() {
    let now = 1_795_000_000_000;
    const journal = new CallJournal(SETTINGS, () => now);
    const audio = new CallerAudio();
    let value = 0;
    const hears = (ms: number) => {
      for (let i = 0; i < ms / FRAME_MS; i += 1) {
        value = (value % 250) + 1;
        journal.input('twilio', 'media', { bytes: FRAME_BYTES, rms: 0 });
        audio.push(frame(value));
        now += FRAME_MS;
      }
    };
    return { journal, audio, hears };
  }

  it('finds each turn in the audio from when its speech stopped and how long it had been', () => {
    const { journal, audio, hears } = recorded();
    hears(5000);
    journal.input('model', 'onSpeechStarted', {});
    hears(2000);
    journal.input('stt', 'onSettledSegment', { text: "So it's not static." });
    journal.input('model', 'onSpeechStopped', { durationMs: 2000 });
    journal.input('model', 'onCallerTurn', { itemId: 'item-1' });
    hears(400);
    journal.input('model', 'onCallerTranscript', { itemId: 'item-1', text: "He's not signing." });
    hears(6000);
    journal.input('model', 'onSpeechStopped', { durationMs: 1000 });
    journal.input('model', 'onCallerTurn', { itemId: 'item-2' });
    // The live transcriber's words for the second turn, a moment after it ended.
    hears(100);
    journal.input('stt', 'onSettledSegment', { text: 'At Coke.' });
    journal.input('model', 'onCallerTranscript', { itemId: 'item-2', text: 'Artó?' });

    const turns = callerTurns(journal);
    expect(turns).toEqual([
      { turn: 1, itemId: 'item-1', startMs: 4750, endMs: 7000, transcript: "He's not signing.", live: "So it's not static." },
      { turn: 2, itemId: 'item-2', startMs: 12150, endMs: 13400, transcript: 'Artó?', live: 'At Coke.' },
    ]);

    // The cut is those frames of the call and no others.
    const all = audio.mulaw();
    const first = turnAudio(all, turns[0]!);
    expect(first.length).toBe(2250 * CALLER_AUDIO_BYTES_PER_MS);
    expect(first).toEqual(all.subarray(4750 * CALLER_AUDIO_BYTES_PER_MS, 7000 * CALLER_AUDIO_BYTES_PER_MS));
  });

  it('starts a turn no earlier than the one before it ended, and reads a turn nobody transcribed as having no words', () => {
    const { journal, hears } = recorded();
    hears(1000);
    journal.input('model', 'onSpeechStopped', { durationMs: 900 });
    journal.input('model', 'onCallerTurn', { itemId: 'item-1' });
    hears(300);
    journal.input('model', 'onSpeechStopped', { durationMs: 2000 });
    journal.input('model', 'onCallerTurn', { itemId: 'item-2' });

    expect(callerTurns(journal)).toEqual([
      { turn: 1, itemId: 'item-1', startMs: 0, endMs: 1000, transcript: null, live: null },
      { turn: 2, itemId: 'item-2', startMs: 1000, endMs: 1300, transcript: null, live: null },
    ]);
  });

  it('shows beside each turn what the providers said of it, on a journal that kept it, each on its own clock', () => {
    const { journal, hears } = recorded();
    hears(5000);
    journal.input('model', 'onSpeechStarted', { meta: { audioStartMs: 9180, itemId: 'item-1' } });
    hears(1200);
    journal.input('stt', 'onSettledSegment', { text: "So it's", meta: { confidence: 0.9, startMs: 8900, endMs: 9700, isFinal: true, speechFinal: false } });
    hears(800);
    journal.input('stt', 'onSettledSegment', { text: 'not static.', meta: { confidence: 0.68, startMs: 9700, endMs: 11020, isFinal: true, speechFinal: true } });
    journal.input('model', 'onSpeechStopped', { durationMs: 2000, meta: { audioStartMs: 9180, audioEndMs: 11784, itemId: 'item-1' } });
    journal.input('model', 'onCallerTurn', { itemId: 'item-1' });
    journal.input('model', 'onCallerTranscript', { itemId: 'item-1', text: "He's not signing.", meta: { status: 'completed' } });

    expect(callerTurns(journal)).toEqual([
      {
        turn: 1,
        itemId: 'item-1',
        // The call's own audio, as before.
        startMs: 4750,
        endMs: 7000,
        transcript: "He's not signing.",
        live: "So it's not static.",
        sessionAudio: { startMs: 9180, endMs: 11784 },
        liveAudio: { startMs: 8900, endMs: 11020 },
        // The least sure of its segments: the one that was wrong.
        liveConfidence: 0.68,
        transcriptStatus: 'completed',
      },
    ]);
  });

  it('reads a journal whose `meta` is missing, half there or of another shape, with nothing made up', () => {
    const { journal, hears } = recorded();
    hears(2000);
    journal.input('stt', 'onSettledSegment', { text: 'A tow.', meta: { confidence: 'high', startMs: 1200 } });
    journal.input('model', 'onSpeechStopped', { durationMs: 900, meta: 'none' });
    journal.input('model', 'onCallerTurn', { itemId: 'item-1' });
    journal.input('model', 'onCallerTranscript', { itemId: 'item-1', text: 'Artó?', meta: null });

    expect(callerTurns(journal)).toEqual([{ turn: 1, itemId: 'item-1', startMs: 850, endMs: 2000, transcript: 'Artó?', live: 'A tow.', liveAudio: { startMs: 1200 } }]);
  });

  it('reads the cascade pipeline’s own turns and the words it used, joined turns marked (real call df64611e)', () => {
    const { journal, audio, hears } = recorded();
    // Turn 4 of the call: a sound with no words.
    hears(15000);
    journal.output('cascade', 'turn', { turn: 4, key: 't4', fromMs: 14756, lastSpeechMs: 15748, endedBy: 'ceiling', openedBy: 'strong voice' });
    journal.output('cascade', 'words', { turn: 4, words: '', final: false });
    // Turns 10 and 11: "Street, Texas." and then the same words carried on.
    hears(46000);
    journal.input('stt', 'onSettledSegment', { text: 'Street, Texas.' });
    journal.output('cascade', 'turn', { turn: 10, key: 't10', fromMs: 60100, lastSpeechMs: 61028, endedBy: 'smart turn', openedBy: 'strong voice' });
    journal.output('cascade', 'words', { turn: 10, words: 'Street, Texas.', final: true });
    hears(4000);
    journal.input('stt', 'onSettledSegment', { text: 'And the nearby town I see is hospital.' });
    journal.output('cascade', 'turn', { turn: 11, key: 't11', fromMs: 62596, lastSpeechMs: 65444, endedBy: 'smart turn', openedBy: 'words' });
    journal.output('cascade', 'words', { turn: 11, words: 'Street, Texas. And the nearby town I see is hospital.', final: true, fromTurn: 10 });

    const turns = callerTurns(journal);
    expect(turns).toEqual([
      { turn: 1, itemId: 't4', startMs: 14506, endMs: 15998, transcript: null, live: null, pipeline: 'cascade' },
      { turn: 2, itemId: 't10', startMs: 59850, endMs: 61278, transcript: 'Street, Texas.', live: 'Street, Texas.', pipeline: 'cascade' },
      {
        turn: 3,
        itemId: 't11',
        startMs: 62346,
        endMs: 65694,
        transcript: 'Street, Texas. And the nearby town I see is hospital.',
        live: 'And the nearby town I see is hospital.',
        pipeline: 'cascade',
        joinedTo: 2,
      },
    ]);
    // The cascade counts the audio the gateway received: the cut is those frames.
    const all = audio.mulaw();
    expect(turnAudio(all, turns[1]!)).toEqual(all.subarray(59850 * CALLER_AUDIO_BYTES_PER_MS, 61278 * CALLER_AUDIO_BYTES_PER_MS));
  });

  it('cuts nothing out of audio that ends before the turn does', () => {
    expect(turnAudio(Buffer.alloc(800), { startMs: 500, endMs: 900 }).length).toBe(0);
    expect(turnAudio(Buffer.alloc(800), { startMs: 50, endMs: 900 }).length).toBe(400);
  });
});

describe('FileJournalSink with the caller audio', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'call-audio-'));
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  function aJournal(): CallJournal {
    const journal = new CallJournal(SETTINGS, () => 1_795_000_000_000);
    journal.identify('business-1', 'call-1');
    journal.input('twilio', 'media', { bytes: FRAME_BYTES, rms: 0 });
    return journal;
  }

  it('keeps no audio unless asked to, whatever it is handed', async () => {
    const sink = new FileJournalSink(dir);
    expect(sink.keepsAudio).toBe(false);
    expect(createJournalSink(dir)!.keepsAudio).toBe(false);
    await sink.write(aJournal(), frame(7));
    expect(readdirSync(dir)).toEqual([defaultJournalFileName(aJournal())]);
  });

  it('writes the audio beside the journal, under its name, when asked to', async () => {
    const sink = createJournalSink(dir, 14, true)!;
    expect(sink.keepsAudio).toBe(true);
    const journal = aJournal();
    await sink.write(journal, Buffer.concat([frame(7), frame(9)]));

    const journalFile = join(dir, defaultJournalFileName(journal));
    expect(readdirSync(dir).sort()).toEqual([defaultJournalFileName(journal), defaultJournalFileName(journal).replace(/\.jsonl$/, '.wav')].sort());
    expect(mulawOfWav(readFileSync(audioFileOf(journalFile)))).toEqual(Buffer.concat([frame(7), frame(9)]));
    // The journal is still the latest journal: the audio is not taken for one.
    expect(latestJournalFile(dir)).toBe(journalFile);
  });

  it('writes no audio file for a call that had none', async () => {
    const sink = new FileJournalSink(dir, { audio: true });
    await sink.write(aJournal());
    await sink.write(aJournal(), Buffer.alloc(0));
    expect(readdirSync(dir)).toEqual([defaultJournalFileName(aJournal())]);
  });

  it('deletes old audio with the old journals, also when audio is no longer kept', async () => {
    const DAY_MS = 24 * 60 * 60 * 1000;
    for (const [name, days] of [['old.jsonl', 20], ['old.wav', 20], ['new.jsonl', 1], ['new.wav', 1], ['notes.txt', 20]] as const) {
      const path = join(dir, name);
      writeFileSync(path, 'x');
      const at = new Date(Date.now() - days * DAY_MS);
      utimesSync(path, at, at);
    }
    const sink = new FileJournalSink(dir, { keepDays: 14 });
    await sink.sweep();
    expect(readdirSync(dir).sort()).toEqual(['new.jsonl', 'new.wav', 'notes.txt']);
    expect(existsSync(join(dir, 'old.wav'))).toBe(false);
  });
});
