import { describe, expect, it } from 'vitest';

import { OpenRouterVoice, piecesOf, type SpeechPost, type SpeechResponse } from './openrouter-voice';

/** A response whose body the test feeds by hand. */
class FakeResponse {
  private readonly queue: Array<Buffer | null> = [];
  private wake: (() => void) | null = null;
  aborted = false;

  constructor(
    readonly body: Record<string, unknown>,
    readonly signal: AbortSignal,
    readonly contentType = 'audio/pcm;rate=24000;channels=1',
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

function fakeVoice(contentType?: string) {
  const requests: FakeResponse[] = [];
  const post: SpeechPost = async (body, signal) => {
    const fake = new FakeResponse(body, signal, contentType);
    requests.push(fake);
    return fake.response();
  };
  const voice = new OpenRouterVoice({ apiKey: 'test', post, ping: async () => undefined });
  const events: string[] = [];
  const session = voice.open({
    onAudio: (id, audio) => events.push(`${id}:audio:${audio.length}`),
    onDone: (id) => events.push(`${id}:done`),
    onError: (id, error) => events.push(`${id}:error:${error.message}`),
  });
  return { voice, session, requests, events };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('OpenRouterVoice', () => {
  it('asks for PCM in the chosen model and voice, one request per sentence', async () => {
    const { session, requests } = fakeVoice();
    session.speak('r1', 'Got it.');
    session.speak('r1', 'Where is the car now?');
    await tick();
    expect(requests.map((one) => one.body)).toEqual([
      { model: 'elevenlabs/eleven-flash-v2.5', input: 'Got it.', voice: 'sarah', response_format: 'pcm' },
      { model: 'elevenlabs/eleven-flash-v2.5', input: 'Where is the car now?', voice: 'sarah', response_format: 'pcm' },
    ]);
    expect(session.characters).toBe('Got it.'.length + 'Where is the car now?'.length);
    session.close();
  });

  it('turns 24 kHz PCM into 8 kHz μ-law, a third as many bytes as samples', async () => {
    const { session, requests, events } = fakeVoice();
    session.speak('r1', 'Hello.');
    await tick();
    requests[0]!.push(2_400);
    await tick();
    expect(events).toEqual(['r1:audio:800']);
    session.close();
  });

  it("hands on a later sentence's audio only after the one before it is done", async () => {
    const { session, requests, events } = fakeVoice();
    session.speak('r1', 'One.');
    session.speak('r1', 'Two.');
    session.end('r1');
    await tick();
    const [one, two] = requests;
    two!.push(300);
    two!.finish();
    await tick();
    expect(events).toEqual([]);
    one!.push(600);
    await tick();
    expect(events).toEqual(['r1:audio:200']);
    one!.finish();
    await tick();
    await tick();
    expect(events).toEqual(['r1:audio:200', 'r1:audio:100', 'r1:done']);
  });

  it('on cancel aborts what is in flight, drops what waits, and says it is done', async () => {
    const { session, requests, events } = fakeVoice();
    session.speak('r1', 'One.');
    session.speak('r1', 'Two.');
    await tick();
    requests[1]!.push(300);
    session.cancel('r1');
    await tick();
    expect(requests.every((one) => one.aborted)).toBe(true);
    expect(events).toEqual(['r1:done']);
    // A new utterance under another id is not touched by it.
    session.speak('r2', 'Three.');
    await tick();
    requests[2]!.push(300);
    requests[2]!.finish();
    session.end('r2');
    await tick();
    await tick();
    expect(events).toEqual(['r1:done', 'r2:audio:100', 'r2:done']);
  });

  it('reports a failed request as an error of the utterance, which can then be spoken again', async () => {
    const requests: number[] = [];
    let fail = true;
    const voice = new OpenRouterVoice({
      apiKey: 'test',
      ping: async () => undefined,
      post: async () => {
        requests.push(1);
        if (fail) throw new Error('OpenRouter speech answered 502');
        return { status: 200, contentType: 'audio/pcm;rate=24000', body: (async function* () { yield Buffer.alloc(60); })() };
      },
    });
    const events: string[] = [];
    const session = voice.open({ onAudio: (id, audio) => events.push(`${id}:audio:${audio.length}`), onDone: (id) => events.push(`${id}:done`), onError: (id, error) => events.push(`${id}:error:${error.message}`) });
    session.speak('r1', 'One.');
    await tick();
    expect(events).toEqual(['r1:error:OpenRouter speech answered 502']);
    fail = false;
    session.speak('r1', 'One.');
    session.end('r1');
    await tick();
    await tick();
    expect(events.slice(1)).toEqual(['r1:audio:10', 'r1:done']);
  });

  it('refuses audio it cannot convert rather than guessing at it', async () => {
    const mp3 = fakeVoice('audio/mpeg');
    mp3.session.speak('r1', 'One.');
    await tick();
    await tick();
    expect(mp3.events).toEqual(['r1:error:OpenRouter speech sent audio/mpeg, not PCM']);
    const other = fakeVoice('audio/pcm;rate=44100');
    other.session.speak('r1', 'One.');
    await tick();
    await tick();
    expect(other.events).toEqual(['r1:error:OpenRouter speech sent PCM at 44100 Hz; only 24000 Hz is converted']);
  });

  it('sends a long sentence in pieces where it pauses, so its first audio comes sooner (real call df64611e)', async () => {
    // The read-back on df64611e: 198 characters as one request, 1.27 s to first audio.
    const readBack = "The 2027 sedan at Pakistan one two three Street Number 4, Street, Texas. We'll call you back on this number. Did I get all that right?";
    expect(piecesOf(readBack)).toEqual(['The 2027 sedan at Pakistan one two three Street Number 4,', "Street, Texas. We'll call you back on this number.", 'Did I get all that right?']);
    expect(piecesOf(readBack).join(' ')).toBe(readBack);
    // Short sentences, and numbers with commas in them, are left whole.
    expect(piecesOf('Where is the car now?')).toEqual(['Where is the car now?']);
    expect(piecesOf('It is at 3,114 Holloway Street, by the old gas station near the corner of Fifth and Main, in town.')).toEqual(['It is at 3,114 Holloway Street,', 'by the old gas station near the corner of Fifth and Main, in town.']);
    const { session, requests } = fakeVoice();
    session.speak('r1', readBack);
    await tick();
    expect(requests.map((one) => one.body['input'])).toEqual(piecesOf(readBack));
    expect(session.characters).toBe(readBack.length);
    session.close();
  });

  it('when asked, wakes the speech route as the call opens with a short sentence it throws away', async () => {
    const asked: string[] = [];
    const post: SpeechPost = async (body) => {
      asked.push(String(body['input']));
      return { status: 200, contentType: 'audio/pcm;rate=24000', body: (async function* () { yield Buffer.alloc(60); })() };
    };
    const events: string[] = [];
    const callbacks = { onAudio: (id: string) => events.push(id), onDone: (id: string) => events.push(`${id}:done`), onError: () => undefined };
    new OpenRouterVoice({ apiKey: 'test', post, ping: async () => undefined, primeSpeech: true }).open(callbacks).close();
    await tick();
    expect(asked).toEqual(['Okay.']);
    // Its audio reaches no one; and off by default.
    expect(events).toEqual([]);
    new OpenRouterVoice({ apiKey: 'test', post, ping: async () => undefined }).open(callbacks).close();
    await tick();
    expect(asked).toEqual(['Okay.']);
  });

  it('names itself by model and voice, for the cache of recorded lines', () => {
    expect(new OpenRouterVoice({ apiKey: 'x', voice: 'eric', post: async () => { throw new Error('no'); }, ping: async () => undefined }).name).toBe('openrouter:elevenlabs/eleven-flash-v2.5:eric');
  });
});
