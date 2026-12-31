import { describe, expect, it } from 'vitest';

import { validateEnv } from '../../config/configuration';
import type { LineStore } from '../realtime/line-store';
import { LineBank, lineVoiceOf } from './line-bank';
import { LocalVoice, helperArguments, helperPython, localOnly, type LocalSpeechPost } from './local-voice';
import type { SpeechResponse } from './openrouter-voice';

/** A response of the helper whose body the test feeds by hand. */
class FakeResponse {
  private readonly queue: Array<Buffer | null> = [];
  private wake: (() => void) | null = null;
  aborted = false;

  constructor(
    readonly text: string,
    readonly signal: AbortSignal,
    readonly contentType: string,
  ) {
    signal.addEventListener('abort', () => {
      this.aborted = true;
      this.wake?.();
    });
  }

  push(samples: number): void {
    this.queue.push(Buffer.alloc(samples * 2, 0x10));
    this.wake?.();
  }

  finish(): void {
    this.queue.push(null);
    this.wake?.();
  }

  response(): SpeechResponse {
    const self = this;
    return {
      status: 200,
      contentType: this.contentType,
      body: (async function* () {
        for (;;) {
          if (self.aborted) throw new Error('aborted');
          const next = self.queue.shift();
          if (next === null) return;
          if (next) {
            yield next;
            continue;
          }
          await new Promise<void>((resolve) => (self.wake = resolve));
          self.wake = null;
        }
      })(),
    };
  }
}

function fakeVoice(options: { contentType?: string; timeoutMs?: number; ready?: Promise<void>; engine?: 'kokoro' | 'piper' } = {}) {
  const requests: FakeResponse[] = [];
  const post: LocalSpeechPost = async (text, signal) => {
    const fake = new FakeResponse(text, signal, options.contentType ?? 'audio/pcm;rate=24000;channels=1');
    requests.push(fake);
    return fake.response();
  };
  const voice = new LocalVoice({ post, ...(options.engine ? { engine: options.engine } : {}), ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}), ...(options.ready ? { ready: options.ready } : {}) });
  const events: string[] = [];
  const session = voice.open({
    onAudio: (id, audio) => events.push(`${id}:audio:${audio.length}`),
    onDone: (id) => events.push(`${id}:done`),
    onError: (id, error) => events.push(`${id}:error:${error.message}`),
  });
  return { voice, session, requests, events };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const ticks = async (n = 4) => {
  for (let i = 0; i < n; i += 1) await tick();
};

describe('LocalVoice', () => {
  it('is named provider:engine:voice, so its fixed lines are kept apart from every other voice', () => {
    expect(new LocalVoice({ post: async () => new FakeResponse('', new AbortController().signal, '').response() }).name).toBe('local:kokoro:af_heart');
    expect(fakeVoice({ engine: 'piper' }).voice.name).toBe('local:piper:en_US-ljspeech-medium');
    expect(lineVoiceOf('local:kokoro:af_heart')).toEqual({ voice: 'af_heart', model: 'kokoro' });
    expect(lineVoiceOf('local:piper:en_US-ljspeech-medium')).not.toEqual(lineVoiceOf('local:kokoro:af_heart'));
  });

  it('asks for one sentence at a time, in the order spoken', async () => {
    const { session, requests } = fakeVoice();
    session.speak('r1', 'Got it.');
    session.speak('r1', 'Where is the car now?');
    await ticks();
    // The engine uses every core: the second is not asked for while the first is being made.
    expect(requests.map((one) => one.text)).toEqual(['Got it.']);
    requests[0]!.finish();
    await ticks();
    expect(requests.map((one) => one.text)).toEqual(['Got it.', 'Where is the car now?']);
    expect(session.characters).toBe('Got it.'.length + 'Where is the car now?'.length);
    session.close();
  });

  it('turns 24 kHz PCM (Kokoro) into 8 kHz μ-law, a third as many bytes as samples', async () => {
    const { session, requests, events } = fakeVoice();
    session.speak('r1', 'Hello.');
    await ticks();
    requests[0]!.push(2_400);
    await ticks();
    expect(events).toEqual(['r1:audio:800']);
    session.close();
  });

  it('turns 22.05 kHz PCM (Piper) into 8 kHz μ-law, 8 000 bytes for 22 050 samples', async () => {
    const { session, requests, events } = fakeVoice({ contentType: 'audio/pcm;rate=22050;channels=1' });
    session.speak('r1', 'Hello.');
    session.end('r1');
    await ticks();
    requests[0]!.push(22_050);
    requests[0]!.finish();
    await ticks();
    const bytes = events.filter((event) => event.includes(':audio:')).reduce((sum, event) => sum + Number(event.split(':')[2]), 0);
    expect(bytes).toBe(8_000);
    expect(events.at(-1)).toBe('r1:done');
  });

  it('plays the sentences strictly in order, however slowly they come, and is done after the last', async () => {
    const { session, requests, events } = fakeVoice();
    session.speak('r1', 'One.');
    session.speak('r1', 'Two.');
    session.end('r1');
    await ticks();
    requests[0]!.push(600);
    await ticks();
    expect(events).toEqual(['r1:audio:200']);
    requests[0]!.finish();
    await ticks();
    expect(events).toEqual(['r1:audio:200']);
    requests[1]!.push(300);
    requests[1]!.finish();
    await ticks();
    expect(events).toEqual(['r1:audio:200', 'r1:audio:100', 'r1:done']);
  });

  it('on cancel stops at once: the sentence in flight is let go, what waits is never asked for, and it is done', async () => {
    const { session, requests, events } = fakeVoice();
    session.speak('r1', 'One.');
    session.speak('r1', 'Two.');
    await ticks();
    requests[0]!.push(300);
    await ticks();
    session.cancel('r1');
    requests[0]!.push(300);
    await ticks();
    expect(requests).toHaveLength(1);
    expect(requests[0]!.aborted).toBe(true);
    expect(events).toEqual(['r1:audio:100', 'r1:done']);
    // The next utterance is made as if nothing had been.
    session.speak('r2', 'Three.');
    session.end('r2');
    await ticks();
    requests[1]!.push(300);
    requests[1]!.finish();
    await ticks();
    expect(events).toEqual(['r1:audio:100', 'r1:done', 'r2:audio:100', 'r2:done']);
  });

  it('reports a failed sentence as an error of the utterance, which can then be spoken again', async () => {
    let fail = true;
    const post: LocalSpeechPost = async (text, signal) => {
      if (fail) throw new Error('connect ECONNREFUSED 127.0.0.1:5055');
      const fake = new FakeResponse(text, signal, 'audio/pcm;rate=24000;channels=1');
      fake.push(300);
      fake.finish();
      return fake.response();
    };
    const events: string[] = [];
    const session = new LocalVoice({ post }).open({
      onAudio: (id, audio) => events.push(`${id}:audio:${audio.length}`),
      onDone: (id) => events.push(`${id}:done`),
      onError: (id, error) => events.push(`${id}:error:${error.message}`),
    });
    session.speak('r1', 'One.');
    session.speak('r1', 'Two.');
    await ticks();
    expect(events).toEqual(['r1:error:connect ECONNREFUSED 127.0.0.1:5055']);
    fail = false;
    session.speak('r1', 'One.');
    session.end('r1');
    await ticks(8);
    expect(events).toEqual(['r1:error:connect ECONNREFUSED 127.0.0.1:5055', 'r1:audio:100', 'r1:done']);
  });

  it('reports a sentence with no audio by the limit as an error, and goes on with the next utterance', async () => {
    const { session, requests, events } = fakeVoice({ timeoutMs: 250 });
    session.speak('r1', 'One.');
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(requests[0]!.aborted).toBe(true);
    expect(events).toEqual(['r1:error:The local voice gave no audio in 250 ms']);
    session.speak('r2', 'Two.');
    session.end('r2');
    await ticks();
    requests[1]!.push(300);
    requests[1]!.finish();
    await ticks();
    expect(events.slice(1)).toEqual(['r2:audio:100', 'r2:done']);
  });

  it('does not time a sentence out once its audio is coming, however slow the rest', async () => {
    const { session, requests, events } = fakeVoice({ timeoutMs: 250 });
    session.speak('r1', 'One.');
    session.end('r1');
    await ticks();
    requests[0]!.push(300);
    await new Promise((resolve) => setTimeout(resolve, 500));
    requests[0]!.push(300);
    requests[0]!.finish();
    await ticks();
    expect(events).toEqual(['r1:audio:100', 'r1:audio:100', 'r1:done']);
  });

  it('refuses audio it cannot convert rather than guess its rate', async () => {
    const { session, events } = fakeVoice({ contentType: 'audio/pcm;rate=16000;channels=1' });
    session.speak('r1', 'One.');
    await ticks();
    expect(events).toEqual(['r1:error:The local voice sent PCM at 16000; only 24000 and 22050 Hz are converted']);
  });

  it('waits for the helper before the first sentence, and fails the sentence when the helper never starts', async () => {
    let up!: () => void;
    const started = fakeVoice({ ready: new Promise<void>((resolve) => (up = resolve)) });
    started.session.speak('r1', 'One.');
    await ticks();
    expect(started.requests).toHaveLength(0);
    up();
    await ticks();
    expect(started.requests).toHaveLength(1);
    started.session.close();

    const never = fakeVoice({ ready: Promise.reject(new Error('No Python for the local voice')) });
    never.session.speak('r1', 'One.');
    await ticks();
    expect(never.events).toEqual(['r1:error:No Python for the local voice']);
  });

  it('makes the fixed lines once through the line bank, in a directory of its own voice', async () => {
    const { voice, requests } = fakeVoice();
    const written = new Map<string, Buffer>();
    const store: LineStore = { read: (text) => written.get(text) ?? null, write: (text, audio) => void written.set(text, audio) } as LineStore;
    const bank = new LineBank(voice, store);
    const making = bank.make(['One moment.', 'Still there?']);
    await ticks();
    requests[0]!.push(2_400);
    requests[0]!.finish();
    await ticks();
    requests[1]!.push(1_200);
    requests[1]!.finish();
    await making;
    expect(bank.get('One moment.')?.length).toBe(800);
    expect(written.get('Still there?')?.length).toBe(400);
    // Made already: the voice is not asked again.
    await bank.make(['One moment.', 'Still there?']);
    expect(requests).toHaveLength(2);
  });
});

describe('the local voice helper', () => {
  it('is only ever on this computer', () => {
    expect(localOnly('http://127.0.0.1:5055/')).toBe('http://127.0.0.1:5055');
    expect(localOnly('http://localhost:5055')).toBe('http://localhost:5055');
    expect(() => localOnly('http://192.168.1.20:5055')).toThrow(/only talks to this computer/);
    expect(() => localOnly('https://voice.example.com')).toThrow(/only talks to this computer/);
  });

  it('is run by the Python of its own environment, with the engine, voice, models and port', () => {
    expect(helperPython('D:/ai-models', 'win32').replace(/\\/g, '/')).toBe('D:/ai-models/venv/Scripts/python.exe');
    expect(helperPython('/opt/voice', 'linux').replace(/\\/g, '/')).toBe('/opt/voice/venv/bin/python');
    const args = helperArguments('server.py', { engine: 'kokoro', voice: 'af_heart', dir: 'D:/ai-models', port: 5055, threads: 4 });
    expect(args.map((arg) => arg.replace(/\\/g, '/'))).toEqual(['server.py', '--engine', 'kokoro', '--voice', 'af_heart', '--models', 'D:/ai-models/kokoro', '--port', '5055', '--threads', '4']);
    expect(helperArguments('server.py', { engine: 'piper', voice: 'en_US-ljspeech-medium', dir: 'D:/ai-models', port: 5055 })).not.toContain('--threads');
  });
});

describe('CASCADE_VOICE_PROVIDER=local', () => {
  const base = {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgres://user:pass@localhost:5432/db',
    JWT_ACCESS_SECRET: 'a'.repeat(40),
    JWT_REFRESH_SECRET: 'b'.repeat(40),
    VOICE_PIPELINE: 'cascade',
    DEEPGRAM_API_KEY: 'test',
    OPENAI_API_KEY: 'test',
  };
  const issues = (raw: Record<string, unknown>): string => {
    try {
      validateEnv(raw);
      return '';
    } catch (error) {
      return String(error instanceof Error ? error.message : error);
    }
  };

  it('needs no voice key, where the paid voices need theirs', () => {
    expect(issues({ ...base, CASCADE_VOICE_PROVIDER: 'local' })).not.toMatch(/OPENROUTER_API_KEY|ELEVENLABS/);
    expect(issues({ ...base, CASCADE_VOICE_PROVIDER: 'openrouter' })).toMatch(/OPENROUTER_API_KEY/);
    expect(issues({ ...base, CASCADE_VOICE_PROVIDER: 'elevenlabs' })).toMatch(/ELEVENLABS_API_KEY/);
  });

  it('is Kokoro unless Piper is asked for, and refuses an engine it does not have', () => {
    expect(issues({ ...base, CASCADE_VOICE_PROVIDER: 'local', LOCAL_VOICE_ENGINE: 'piper' })).not.toMatch(/LOCAL_VOICE/);
    expect(issues({ ...base, CASCADE_VOICE_PROVIDER: 'local', LOCAL_VOICE_ENGINE: 'xtts' })).toMatch(/LOCAL_VOICE_ENGINE/);
  });

  it('refuses a helper address that is not this computer', () => {
    expect(issues({ ...base, CASCADE_VOICE_PROVIDER: 'local', LOCAL_VOICE_URL: 'http://127.0.0.1:5055' })).not.toMatch(/LOCAL_VOICE_URL/);
    expect(issues({ ...base, CASCADE_VOICE_PROVIDER: 'local', LOCAL_VOICE_URL: 'http://10.0.0.5:5055' })).toMatch(/LOCAL_VOICE_URL/);
  });
});
