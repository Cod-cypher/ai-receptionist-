import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Logger } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ALL_FILLER_LINES, RealtimeFillerBank } from './filler-bank';
import { RECORDED_LINES } from './spoken-lines';
import { GreetingBank } from './greeting-bank';
import { FileLineStore, createLineStore, lineFileName, voiceDirectory } from './line-store';
import type { RealtimeConversationCallbacks, ResponseRequest } from './openai-realtime-conversation';

const VOICE = { voice: 'marin', model: 'gpt-realtime-mini' };
const GREETING = 'Thanks for calling Liberty Towing. How can I help?';

/** A session that says each line it is asked for, in 0.2 s of audio, unless `say` has it say something else. */
function fakeFactory(say: (line: string) => string = (line) => line) {
  const requests: string[] = [];
  let sessions = 0;
  const factory = ({ callbacks }: { callbacks: RealtimeConversationCallbacks }) => {
    sessions += 1;
    return {
      appendAudio: vi.fn(),
      submitToolResults: vi.fn(),
      addNote: vi.fn(),
      cancelResponse: vi.fn(),
      truncate: vi.fn(),
      close: vi.fn(),
      requestResponse: (request: ResponseRequest = {}) => {
        const line = /"(.*)"/.exec(request.instructions ?? '')?.[1] ?? '';
        requests.push(line);
        setImmediate(() => {
          const id = `item-${requests.length}`;
          callbacks.onResponseStarted(`resp-${requests.length}`, true);
          callbacks.onSpokenText(id, say(line));
          callbacks.onAudio(id, Buffer.alloc(1600, 0x7f));
          callbacks.onResponseDone({ id: `resp-${requests.length}`, status: 'completed', toolCalls: [] });
        });
      },
    };
  };
  return { factory, requests, sessions: () => sessions };
}

describe('recorded lines kept between starts', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'realtime-lines-'));
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it('keeps a take as a file a person can find and play, and gives it back byte for byte', () => {
    const store = new FileLineStore(dir, VOICE);
    const audio = Buffer.from([0xff, 0x7f, 0x00, 0x55, 0xd5]);
    expect(store.read('Got it.')).toBeNull();
    store.write('Got it.', audio);

    expect(store.read('Got it.')).toEqual(audio);
    expect(store.where).toBe(join(dir, 'marin-gpt-realtime-mini-speed1'));
    expect(readdirSync(store.where)).toEqual([lineFileName('Got it.')]);
    expect(lineFileName('Got it.')).toMatch(/^got-it-[0-9a-f]{10}\.wav$/);
    expect(lineFileName(GREETING)).toMatch(/^thanks-for-calling-liberty-towing-how-[0-9a-f]{10}\.wav$/);
  });

  it('keeps a line apart from any other, however alike', () => {
    expect(lineFileName('Okay.')).not.toBe(lineFileName('Okay'));
    expect(lineFileName(GREETING)).not.toBe(lineFileName(GREETING.replace('help', 'help you')));
  });

  it('keeps the takes of one voice, model or speed away from the calls of another', () => {
    new FileLineStore(dir, VOICE).write('Got it.', Buffer.alloc(1600, 1));
    expect(new FileLineStore(dir, { ...VOICE, voice: 'cedar' }).read('Got it.')).toBeNull();
    expect(new FileLineStore(dir, { ...VOICE, model: 'gpt-realtime-2.1-mini' }).read('Got it.')).toBeNull();
    expect(new FileLineStore(dir, { ...VOICE, speed: 1.1 }).read('Got it.')).toBeNull();
    expect(voiceDirectory({ ...VOICE, model: 'gpt-realtime-2.1-mini', speed: 1.1 })).toBe('marin-gpt-realtime-2.1-mini-speed1.1');
  });

  it('reads a file that is not a recording as no take, and can be turned off', () => {
    const store = new FileLineStore(dir, VOICE);
    store.write('Got it.', Buffer.alloc(1600, 1));
    writeFileSync(join(store.where, lineFileName('Got it.')), 'half a fi');
    expect(store.read('Got it.')).toBeNull();

    expect(createLineStore('off', VOICE)).toBeNull();
    expect(createLineStore('', VOICE)).toBeNull();
    expect(createLineStore(dir, VOICE)).toBeInstanceOf(FileLineStore);
  });

  describe('the filler bank', () => {
    it('asks the model for each line once, and for none of them at the next start', async () => {
      const first = fakeFactory();
      const bank = new RealtimeFillerBank(first.factory as never, new FileLineStore(dir, VOICE));
      await bank.warmUp();
      expect(first.requests).toEqual([...ALL_FILLER_LINES, ...RECORDED_LINES]);

      // The API starts again: the same lines, ready at once, and no session opened at all.
      const second = fakeFactory();
      const again = new RealtimeFillerBank(second.factory as never, new FileLineStore(dir, VOICE));
      await again.warmUp();
      expect(second.sessions()).toBe(0);
      expect(again.size).toBe(ALL_FILLER_LINES.length);
      for (const line of RECORDED_LINES) expect(again.line(line)?.text).toBe(line);
      expect(again.next('detail')).toEqual({ text: 'Okay.', audio: Buffer.alloc(1600, 0x7f) });
    });

    it('asks at the next start only for the lines the model would not say', async () => {
      // "Mm-hm." comes back as an offer of help on every try: it is the one line missing.
      const first = fakeFactory((line) => (line === 'Mm-hm.' ? 'Sure, how can I help you today?' : line));
      const bank = new RealtimeFillerBank(first.factory as never, new FileLineStore(dir, VOICE));
      await bank.warmUp();
      expect(bank.size).toBe(ALL_FILLER_LINES.length - 1);

      const second = fakeFactory();
      const again = new RealtimeFillerBank(second.factory as never, new FileLineStore(dir, VOICE));
      await again.warmUp();
      expect(second.requests).toEqual(['Mm-hm.']);
      expect(again.size).toBe(ALL_FILLER_LINES.length);
    });

    it('does not play a kept file that is not a filler\'s length: it is recorded again', async () => {
      const store = new FileLineStore(dir, VOICE);
      store.write('Got it.', Buffer.alloc(8 * 9000, 1)); // nine seconds
      store.write('Okay.', Buffer.alloc(8 * 20, 1)); // a click
      const { factory, requests } = fakeFactory();
      const bank = new RealtimeFillerBank(factory as never, store);
      await bank.warmUp(['Got it.', 'Okay.']);
      expect(requests).toEqual(['Got it.', 'Okay.']);
      expect(store.read('Got it.')).toEqual(Buffer.alloc(1600, 0x7f));
    });

    it('records at every start, as before, with no store', async () => {
      for (let start = 0; start < 2; start += 1) {
        const { factory, requests } = fakeFactory();
        await new RealtimeFillerBank(factory as never).warmUp(['Got it.']);
        expect(requests).toEqual(['Got it.']);
      }
    });
  });

  describe('the greeting bank', () => {
    it('records a greeting once, and has it ready at the next start without asking', async () => {
      const first = fakeFactory();
      await new GreetingBank(first.factory as never, 'marin', new FileLineStore(dir, VOICE)).warmUp([GREETING]);
      expect(first.requests).toEqual([GREETING]);

      const second = fakeFactory();
      const bank = new GreetingBank(second.factory as never, 'marin', new FileLineStore(dir, VOICE));
      await bank.warmUp([GREETING]);
      expect(second.sessions()).toBe(0);
      expect(bank.get(GREETING)).toEqual({ text: GREETING, audio: Buffer.alloc(1600, 0x7f) });
    });

    it('takes a greeting first seen on a call from disk too, and records one whose words were changed', async () => {
      new FileLineStore(dir, VOICE).write(GREETING, Buffer.alloc(1600, 0x7f));
      const { factory, requests } = fakeFactory();
      const bank = new GreetingBank(factory as never, 'marin', new FileLineStore(dir, VOICE));

      expect(await bank.record(GREETING)).toEqual({ text: GREETING, audio: Buffer.alloc(1600, 0x7f) });
      expect(requests).toEqual([]);

      const changed = 'Liberty Towing, how can I help?';
      expect((await bank.record(changed))?.text).toBe(changed);
      expect(requests).toEqual([changed]);
    });
  });
});
