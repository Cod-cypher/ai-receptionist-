import { describe, expect, it } from 'vitest';

import { validateEnv } from '../../config/configuration';
import { AssemblyAiVoice } from './assemblyai-voice';
import { lineVoiceOf } from './line-bank';

const MULAW = 'audio/PCMU;rate=8000;channels=1';

/** One request as the test sees it: what was asked, and a body the test feeds by hand. */
class FakeRequest {
  private controller!: ReadableStreamDefaultController<Uint8Array>;
  readonly response: Response;
  aborted = false;

  constructor(
    readonly url: string,
    readonly headers: Record<string, string>,
    readonly body: Record<string, unknown>,
    signal: AbortSignal | undefined,
    contentType: string,
  ) {
    const stream = new ReadableStream<Uint8Array>({ start: (controller) => void (this.controller = controller) });
    this.response = new Response(stream, { status: 200, headers: { 'content-type': contentType } });
    signal?.addEventListener('abort', () => {
      this.aborted = true;
      try {
        this.controller.error(new Error('aborted'));
      } catch {
        // Already closed.
      }
    });
  }

  push(bytes: number): void {
    this.controller.enqueue(new Uint8Array(bytes).fill(0x7f));
  }

  finish(): void {
    this.controller.close();
  }
}

function fakeVoice(options: { contentType?: string; timeoutMs?: number; answers?: Array<Response | undefined> } = {}) {
  const requests: FakeRequest[] = [];
  const pings: string[] = [];
  const answers = [...(options.answers ?? [])];
  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    if (init.method === 'HEAD') {
      pings.push(url);
      return new Response(null, { status: 200 });
    }
    const canned = answers.shift();
    if (canned) return canned;
    const request = new FakeRequest(url, init.headers as Record<string, string>, JSON.parse(String(init.body)) as Record<string, unknown>, init.signal ?? undefined, options.contentType ?? MULAW);
    requests.push(request);
    return request.response;
  }) as unknown as typeof fetch;
  const voice = new AssemblyAiVoice({ apiKey: 'key-1', fetchImpl, sleep: async () => undefined, ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}) });
  const events: string[] = [];
  const session = voice.open({
    onAudio: (id, audio) => events.push(`${id}:audio:${audio.length}`),
    onDone: (id) => events.push(`${id}:done`),
    onError: (id, error) => events.push(`${id}:error:${error.message}`),
  });
  return { voice, session, requests, events, pings };
}

const ticks = async (n = 8) => {
  for (let i = 0; i < n; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

describe('AssemblyAiVoice', () => {
  it('asks for 8 kHz mu-law in the chosen voice, with the key in the Authorization header', async () => {
    const { session, requests, pings } = fakeVoice();
    session.speak('a', 'Where are you now?');
    await ticks();
    expect(pings).toEqual(['https://tts.us.assemblyai.com/']);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe('https://tts.us.assemblyai.com/v1/speech');
    expect(requests[0]!.headers.Authorization).toBe('key-1');
    expect(requests[0]!.body).toEqual({ text: 'Where are you now?', voice_id: 'aai-montgomery', model_id: 'assemblyai-tts-1-1', language: 'english', sample_rate: 8000, encoding: 'pcm_mulaw' });
    expect(session.characters).toBe(18);
  });

  it('hands audio on as it comes, and is done once the last sentence is and no more is coming', async () => {
    const { session, requests, events } = fakeVoice();
    session.speak('a', 'One.');
    await ticks();
    requests[0]!.push(160);
    await ticks();
    expect(events).toEqual(['a:audio:160']);
    requests[0]!.finish();
    await ticks();
    expect(events).toEqual(['a:audio:160']);
    session.end('a');
    expect(events).toEqual(['a:audio:160', 'a:done']);
  });

  it('makes the second sentence while the first plays, and keeps their audio in the order spoken', async () => {
    const { session, requests, events } = fakeVoice();
    session.speak('a', 'One.');
    session.speak('a', 'Two.');
    session.end('a');
    await ticks();
    expect(requests).toHaveLength(2);
    requests[1]!.push(80);
    requests[1]!.finish();
    await ticks();
    expect(events).toEqual([]);
    requests[0]!.push(160);
    await ticks();
    expect(events).toEqual(['a:audio:160']);
    requests[0]!.finish();
    await ticks();
    expect(events).toEqual(['a:audio:160', 'a:audio:80', 'a:done']);
  });

  it('stops an utterance that is cancelled: its requests are let go and no more audio comes', async () => {
    const { session, requests, events } = fakeVoice();
    session.speak('a', 'One.');
    session.speak('a', 'Two.');
    await ticks();
    requests[0]!.push(160);
    await ticks();
    session.cancel('a');
    await ticks();
    expect(requests.map((request) => request.aborted)).toEqual([true, true]);
    expect(events).toEqual(['a:audio:160', 'a:done']);
    // The next utterance is untouched.
    session.speak('b', 'Three.');
    session.end('b');
    await ticks();
    requests[2]!.push(40);
    requests[2]!.finish();
    await ticks();
    expect(events.slice(2)).toEqual(['b:audio:40', 'b:done']);
  });

  it('is an error for the utterance when the service refuses, with what it said', async () => {
    const { session, events } = fakeVoice({ answers: [new Response('{"error":"bad voice"}', { status: 422 })] });
    session.speak('a', 'One.');
    await ticks();
    expect(events).toEqual(['a:error:AssemblyAI speech answered 422: {"error":"bad voice"}']);
  });

  it('refuses audio in any other format, never guessing', async () => {
    const { session, events } = fakeVoice({ contentType: 'audio/pcm;rate=24000;channels=1' });
    session.speak('a', 'One.');
    await ticks();
    expect(events).toEqual(['a:error:AssemblyAI speech sent audio/pcm;rate=24000;channels=1, not 8 kHz mu-law']);
  });

  it('is an error when no audio comes in time', async () => {
    const { session, requests, events } = fakeVoice({ timeoutMs: 20 });
    session.speak('a', 'One.');
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(requests[0]!.aborted).toBe(true);
    expect(events).toEqual(['a:error:The AssemblyAI voice gave no audio in 20 ms']);
  });

  it('says nothing after the call closes', async () => {
    const { session, requests, events } = fakeVoice();
    session.speak('a', 'One.');
    await ticks();
    session.close();
    await ticks();
    expect(requests[0]!.aborted).toBe(true);
    expect(events).toEqual([]);
  });

  it('makes a fixed line whole, asking again when refused for the rate', async () => {
    const { voice, requests } = fakeVoice({ answers: [new Response('slow down', { status: 429 })] });
    const line = voice.synthesize('One moment.');
    await ticks();
    requests[0]!.push(320);
    requests[0]!.finish();
    expect((await line).length).toBe(320);
  });

  it('keeps its fixed lines apart from the other voices', () => {
    const { voice } = fakeVoice();
    expect(voice.name).toBe('assemblyai:assemblyai-tts-1-1:aai-montgomery');
    expect(lineVoiceOf(voice.name)).toEqual({ voice: 'aai-montgomery', model: 'assemblyai-tts-1-1' });
  });
});

describe('CASCADE_VOICE_PROVIDER=assemblyai', () => {
  const base = {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgres://user:pass@localhost:5432/db',
    JWT_ACCESS_SECRET: 'a'.repeat(40),
    JWT_REFRESH_SECRET: 'b'.repeat(40),
    VOICE_PIPELINE: 'cascade',
    DEEPGRAM_API_KEY: 'd',
    OPENAI_API_KEY: 'o',
    CASCADE_TEXT_MODEL: 'openai',
  };
  const issues = (env: Record<string, string>): string => {
    try {
      validateEnv(env);
      return '';
    } catch (error) {
      return String((error as Error).message);
    }
  };

  it('needs the AssemblyAI key and no other voice key', () => {
    expect(issues({ ...base, CASCADE_VOICE_PROVIDER: 'assemblyai' })).toMatch(/ASSEMBLYAI_API_KEY/);
    expect(issues({ ...base, CASCADE_VOICE_PROVIDER: 'assemblyai', ASSEMBLYAI_API_KEY: 'a' })).not.toMatch(/ASSEMBLYAI|OPENROUTER|ELEVENLABS/);
  });
});
