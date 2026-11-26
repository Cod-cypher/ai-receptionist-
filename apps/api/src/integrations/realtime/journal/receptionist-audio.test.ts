import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Logger } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { linearToMulaw, mulawToLinear } from '../../audio/g711';
import { CallJournal, type JournalEntry, type JournalSettings } from './call-journal';
import { mulawOfWav } from './caller-audio';
import { FileJournalSink, audioFileOf, defaultJournalFileName, latestJournalFile, receptionistAudioFileOf } from './file-sink';
import { mixed, mulawToSamples, padded, receptionistSamples, receptionistTimeline, samplesToWav } from './receptionist-audio';

const SETTINGS: JournalSettings = { wordsWaitMs: 500, speakFirst: false, liveWords: true, fillers: true, gate: true, greetings: true, judge: false };
const FRAME_BYTES = 160;

/**
 * A journal written by hand: the caller's audio arrives a 20 ms frame at a
 * time and moves the clock, and what the gateway sends is written between
 * the frames, as on a call.
 */
function aCall() {
  const entries: JournalEntry[] = [];
  let t = 1_000_000;
  const add = (dir: 'in' | 'out', name: string, data: unknown) => void entries.push({ seq: entries.length, t, dir, source: 'twilio', name, data });
  return {
    entries,
    /** `ms` of the call goes by: the caller's frames arrive. */
    pass(ms: number) {
      for (let i = 0; i < ms / 20; i += 1) {
        t += 20;
        add('in', 'media', { bytes: FRAME_BYTES, rms: 0 });
      }
    },
    /** `ms` of sound is sent to the caller, all at once, as a reply is. */
    send(ms: number) {
      for (let i = 0; i < ms / 20; i += 1) add('out', 'media', { item: 'a1', bytes: FRAME_BYTES });
    },
    mark: (name: string) => add('out', 'mark', { name }),
    echo: (name: string) => add('in', 'mark', { name }),
    clear: () => add('out', 'clear', {}),
    stop: () => add('in', 'stop', {}),
  };
}

describe('where the receptionist was heard', () => {
  it('plays a reply sent all at once at speaking pace, from when it was sent', () => {
    const call = aCall();
    call.pass(1_000);
    call.send(600);
    call.pass(2_000);

    const { stretches, sentBytes } = receptionistTimeline(call);
    expect(stretches).toEqual([{ offset: 0, bytes: 600 * 8, atMs: 1_000 }]);
    expect(sentBytes).toBe(600 * 8);
  });

  it('plays what is sent while something is still playing after it, not on top of it', () => {
    const call = aCall();
    call.pass(1_000);
    call.send(600);
    call.pass(200); // 400 ms of the first still to play
    call.send(300);
    call.pass(2_000);

    // One unbroken stretch: the second begins where the first ends, at 1.6 s.
    expect(receptionistTimeline(call).stretches).toEqual([{ offset: 0, bytes: 900 * 8, atMs: 1_000 }]);
  });

  it('begins a reply sent into silence when it was sent', () => {
    const call = aCall();
    call.pass(1_000);
    call.send(200);
    call.pass(1_000);
    call.send(400);
    call.pass(1_000);

    expect(receptionistTimeline(call).stretches).toEqual([
      { offset: 0, bytes: 200 * 8, atMs: 1_000 },
      { offset: 200 * 8, bytes: 400 * 8, atMs: 2_000 },
    ]);
  });

  it('leaves out what a clear dropped before it played, and keeps its place in the sound that was kept', () => {
    const call = aCall();
    call.pass(1_000);
    call.send(2_000);
    call.pass(500); // half a second of it heard
    call.clear();
    call.pass(1_000);
    call.send(300); // what comes next is after all 2 s of the first in the file, not after the half second heard
    call.pass(1_000);

    expect(receptionistTimeline(call).stretches).toEqual([
      { offset: 0, bytes: 500 * 8, atMs: 1_000 },
      { offset: 2_000 * 8, bytes: 300 * 8, atMs: 2_500 },
    ]);
  });

  it('drops a reply cleared before any of it could play', () => {
    const call = aCall();
    call.pass(1_000);
    call.send(400);
    call.send(400); // queued behind the first
    call.pass(200);
    call.clear();
    call.pass(1_000);

    expect(receptionistTimeline(call).stretches).toEqual([{ offset: 0, bytes: 200 * 8, atMs: 1_000 }]);
  });

  it('counts nothing as heard after the call has stopped', () => {
    const call = aCall();
    call.pass(1_000);
    call.send(3_000);
    call.pass(1_000);
    call.stop();

    expect(receptionistTimeline(call).stretches).toEqual([{ offset: 0, bytes: 1_000 * 8, atMs: 1_000 }]);
  });

  it("lays everything later by the trip to Twilio and back, as Twilio's echoes of the marks measure it", () => {
    const call = aCall();
    call.pass(1_000);
    call.send(400);
    call.mark('p1');
    call.send(400);
    call.mark('p2');
    call.pass(660); // the first 400 ms played, and 260 ms for the trip
    call.echo('p1');
    call.pass(400);
    call.echo('p2');
    call.pass(1_000);

    const timeline = receptionistTimeline(call);
    expect(timeline.tripMs).toBe(260);
    expect(timeline.echoes).toBe(2);
    expect(timeline.stretches).toEqual([{ offset: 0, bytes: 800 * 8, atMs: 1_260 }]);
  });

  it('does not take the echo of a mark that was cleared for when anything played', () => {
    const call = aCall();
    call.pass(1_000);
    call.send(2_000);
    call.mark('p1');
    call.pass(200);
    call.clear();
    call.echo('p1'); // Twilio echoes the marks of what it dropped, at once
    call.pass(1_000);

    const timeline = receptionistTimeline(call);
    expect(timeline.echoes).toBe(0);
    expect(timeline.tripMs).toBe(0);
  });

  it('has nothing for a call on which nothing was sent', () => {
    const call = aCall();
    call.pass(1_000);
    expect(receptionistTimeline(call)).toEqual({ stretches: [], sentBytes: 0, tripMs: 0, echoes: 0 });
  });
});

describe('the receptionist as sound', () => {
  const LOUD = linearToMulaw(8_000);
  const SOFT = linearToMulaw(2_000);

  it('puts each stretch where it was heard, with silence around it', () => {
    const sent = Buffer.concat([Buffer.alloc(80, LOUD), Buffer.alloc(80, SOFT)]);
    const samples = receptionistSamples(
      sent,
      [
        { offset: 0, bytes: 80, atMs: 10 },
        { offset: 80, bytes: 80, atMs: 40 },
      ],
      800,
    );

    expect(samples.length).toBe(800);
    expect(samples[79]).toBe(0);
    expect(samples[80]).toBe(mulawToLinear(LOUD));
    expect(samples[159]).toBe(mulawToLinear(LOUD));
    expect(samples[160]).toBe(0);
    expect(samples[320]).toBe(mulawToLinear(SOFT));
    expect(samples[399]).toBe(mulawToLinear(SOFT));
    expect(samples[400]).toBe(0);
  });

  it('is as long as what was heard when that runs past the length asked for', () => {
    expect(receptionistSamples(Buffer.alloc(160, LOUD), [{ offset: 0, bytes: 160, atMs: 100 }], 400).length).toBe(960);
  });

  it('leaves silent what the kept sound does not reach', () => {
    const samples = receptionistSamples(Buffer.alloc(40, LOUD), [{ offset: 0, bytes: 80, atMs: 0 }]);
    expect(samples[39]).toBe(mulawToLinear(LOUD));
    expect(samples[40]).toBe(0);
    expect(samples.length).toBe(80);
  });

  it('mixes two sides into one, within what a sample can hold', () => {
    const out = mixed(Int16Array.from([100, 30_000, -30_000, 5]), Int16Array.from([50, 30_000, -30_000]));
    expect([...out]).toEqual([150, 32_767, -32_768, 5]);
  });

  it('pads with silence, and leaves alone what is long enough', () => {
    const samples = Int16Array.from([1, 2]);
    expect([...padded(samples, 4)]).toEqual([1, 2, 0, 0]);
    expect(padded(samples, 2)).toBe(samples);
  });

  it('writes a WAV any player opens: 16-bit, 8 kHz, one channel', () => {
    const wav = samplesToWav(mulawToSamples(Buffer.alloc(8_000, LOUD)));
    expect(wav.toString('latin1', 0, 4)).toBe('RIFF');
    expect(wav.readUInt16LE(20)).toBe(1);
    expect(wav.readUInt16LE(22)).toBe(1);
    expect(wav.readUInt32LE(24)).toBe(8_000);
    expect(wav.readUInt16LE(34)).toBe(16);
    expect(wav.readUInt32LE(40)).toBe(16_000);
    expect(wav.length).toBe(44 + 16_000);
    expect(wav.readInt16LE(44)).toBe(mulawToLinear(LOUD));
  });
});

describe('FileJournalSink with the receptionist audio', () => {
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

  it('writes it beside the journal in a file of its own, when audio is kept', async () => {
    const sink = new FileJournalSink(dir, { audio: true });
    const journal = aJournal();
    await sink.write(journal, Buffer.alloc(FRAME_BYTES, 7), Buffer.alloc(FRAME_BYTES * 2, 9));

    const journalFile = join(dir, defaultJournalFileName(journal));
    expect(readdirSync(dir)).toHaveLength(3);
    expect(mulawOfWav(readFileSync(audioFileOf(journalFile)))).toEqual(Buffer.alloc(FRAME_BYTES, 7));
    expect(mulawOfWav(readFileSync(receptionistAudioFileOf(journalFile)))).toEqual(Buffer.alloc(FRAME_BYTES * 2, 9));
    // A .wav, so the sweep that deletes old journals deletes it with them; and not taken for a journal.
    expect(receptionistAudioFileOf(journalFile).endsWith('.wav')).toBe(true);
    expect(latestJournalFile(dir)).toBe(journalFile);
  });

  it('keeps none of it unless audio is kept, and none for a call that sent nothing', async () => {
    await new FileJournalSink(dir).write(aJournal(), Buffer.alloc(FRAME_BYTES, 7), Buffer.alloc(FRAME_BYTES, 9));
    expect(readdirSync(dir)).toEqual([defaultJournalFileName(aJournal())]);

    await new FileJournalSink(dir, { audio: true }).write(aJournal(), undefined, Buffer.alloc(0));
    expect(readdirSync(dir)).toEqual([defaultJournalFileName(aJournal())]);
  });
});
