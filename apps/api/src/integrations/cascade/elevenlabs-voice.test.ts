import { afterEach, describe, expect, it, vi } from 'vitest';

import type { LineStore } from '../realtime/line-store';
import { ElevenLabsVoice, type VoiceSocket } from './elevenlabs-voice';
import { LineBank, lineVoiceOf } from './line-bank';

/** A stand-in for the socket to ElevenLabs: records what is sent and plays server events back. */
class FakeSocket implements VoiceSocket {
  readonly sent: Array<Record<string, unknown>> = [];
  closed = false;
  private readonly listeners = new Map<string, Array<(arg?: unknown) => void>>();

  constructor(
    readonly url: string,
    readonly headers: Record<string, string>,
  ) {}

  on(event: string, listener: (arg?: unknown) => void): this {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
    return this;
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(): void {
    this.closed = true;
  }

  emit(event: string, arg?: unknown): void {
    for (const listener of this.listeners.get(event) ?? []) listener(arg);
  }

  receive(message: unknown): void {
    this.emit('message', Buffer.from(JSON.stringify(message)));
  }

  /** What was sent on behalf of utterances, without the keep-warm context. */
  forUtterances(): Array<Record<string, unknown>> {
    return this.sent.filter((message) => message.context_id !== 'keep-warm');
  }
}

const audio = (id: string, bytes: number[]) => ({ audio: Buffer.from(bytes).toString('base64'), contextId: id });

function opened() {
  const sockets: FakeSocket[] = [];
  const voice = new ElevenLabsVoice({
    apiKey: 'test-key',
    voiceId: 'voice123',
    socketFactory: (url, headers) => {
      const socket = new FakeSocket(url, headers);
      sockets.push(socket);
      return socket;
    },
  });
  const callbacks = { onAudio: vi.fn(), onDone: vi.fn(), onError: vi.fn() };
  const session = voice.open(callbacks);
  return { voice, session, callbacks, sockets };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('ElevenLabsVoice', () => {
  it('opens its socket at open(), with the model, format and key', () => {
    const { voice, sockets } = opened();
    expect(voice.name).toBe('elevenlabs:eleven_flash_v2_5:voice123');
    expect(sockets).toHaveLength(1);
    const url = new URL(sockets[0]!.url);
    expect(url.origin + url.pathname).toBe('wss://api.elevenlabs.io/v1/text-to-speech/voice123/multi-stream-input');
    expect(url.searchParams.get('model_id')).toBe('eleven_flash_v2_5');
    expect(url.searchParams.get('output_format')).toBe('ulaw_8000');
    expect(url.searchParams.get('inactivity_timeout')).toBe('180');
    expect(sockets[0]!.headers).toEqual({ 'xi-api-key': 'test-key' });
  });

  it('queues messages until the socket opens, then initialises the context and flushes the first text', () => {
    const { session, sockets } = opened();
    const socket = sockets[0]!;
    session.speak('a', 'Hello there.');
    expect(socket.sent).toHaveLength(0);
    socket.emit('open');
    expect(socket.sent[0]).toEqual({ text: ' ', context_id: 'keep-warm' });
    expect(socket.forUtterances()).toEqual([
      { text: ' ', context_id: 'a', voice_settings: expect.any(Object) },
      { text: 'Hello there. ', context_id: 'a', flush: true },
    ]);
    session.speak('a', 'How can I help?');
    expect(socket.forUtterances().at(-1)).toEqual({ text: 'How can I help? ', context_id: 'a', flush: true });
    expect(socket.forUtterances().filter((message) => message.voice_settings)).toHaveLength(1);
    expect(session.characters).toBe('Hello there.'.length + 'How can I help?'.length);
  });

  it('keeps the socket warm while idle', () => {
    vi.useFakeTimers();
    const { sockets } = opened();
    sockets[0]!.emit('open');
    vi.advanceTimersByTime(60_000);
    expect(sockets[0]!.sent.at(-1)).toEqual({ text: '', context_id: 'keep-warm' });
  });

  it('gives each context its own audio, and is done after the final message once ended', () => {
    const { session, callbacks, sockets } = opened();
    const socket = sockets[0]!;
    socket.emit('open');
    session.speak('a', 'One.');
    session.speak('b', 'Two.');
    socket.receive(audio('a', [1, 2]));
    socket.receive(audio('b', [3]));
    socket.receive(audio('keep-warm', [9]));
    expect(callbacks.onAudio.mock.calls).toEqual([
      ['a', Buffer.from([1, 2])],
      ['b', Buffer.from([3])],
    ]);
    // A final message before end is for a flush: not the end of the utterance.
    socket.receive({ isFinal: true, contextId: 'a' });
    expect(callbacks.onDone).not.toHaveBeenCalled();
    session.end('a');
    expect(socket.forUtterances().at(-1)).toEqual({ context_id: 'a', close_context: true });
    socket.receive(audio('a', [4]));
    expect(callbacks.onAudio).toHaveBeenLastCalledWith('a', Buffer.from([4]));
    socket.receive({ isFinal: true, contextId: 'a' });
    expect(callbacks.onDone.mock.calls).toEqual([['a']]);
  });

  it('cancel closes the context, is done once, and drops later audio for it', () => {
    const { session, callbacks, sockets } = opened();
    const socket = sockets[0]!;
    socket.emit('open');
    session.speak('a', 'One.');
    session.cancel('a');
    session.cancel('a');
    expect(socket.forUtterances().at(-1)).toEqual({ context_id: 'a', close_context: true });
    expect(callbacks.onDone.mock.calls).toEqual([['a']]);
    socket.receive(audio('a', [1]));
    socket.receive({ isFinal: true, contextId: 'a' });
    session.speak('a', 'More.');
    expect(callbacks.onAudio).not.toHaveBeenCalled();
    expect(callbacks.onDone).toHaveBeenCalledTimes(1);
  });

  it('fails unfinished contexts when the socket closes, and reopens once on the next speak', () => {
    const { session, callbacks, sockets } = opened();
    sockets[0]!.emit('open');
    session.speak('a', 'One.');
    session.speak('b', 'Two.');
    session.end('b');
    sockets[0]!.receive({ isFinal: true, contextId: 'b' });
    sockets[0]!.emit('close');
    expect(callbacks.onError.mock.calls.map(([id]) => id)).toEqual(['a']);
    expect(callbacks.onDone.mock.calls).toEqual([['b']]);

    session.speak('c', 'Three.');
    expect(sockets).toHaveLength(2);
    // The reopened socket never opens: the next utterance fails at once, with no third socket.
    sockets[1]!.emit('error', new Error('refused'));
    expect(callbacks.onError.mock.calls.map(([id]) => id)).toEqual(['a', 'c']);
    session.speak('d', 'Four.');
    expect(sockets).toHaveLength(2);
    expect(callbacks.onError.mock.calls.map(([id]) => id)).toEqual(['a', 'c', 'd']);
  });

  it('says nothing after close()', () => {
    const { session, callbacks, sockets } = opened();
    sockets[0]!.emit('open');
    session.speak('a', 'One.');
    session.close();
    expect(sockets[0]!.closed).toBe(true);
    sockets[0]!.receive(audio('a', [1]));
    sockets[0]!.receive({ isFinal: true, contextId: 'a' });
    sockets[0]!.emit('close');
    session.cancel('a');
    expect(callbacks.onAudio).not.toHaveBeenCalled();
    expect(callbacks.onDone).not.toHaveBeenCalled();
    expect(callbacks.onError).not.toHaveBeenCalled();
  });

  it('synthesizes a whole line over HTTP with the flash model', async () => {
    const fetchImpl = vi.fn(async () => new Response(new Uint8Array([5, 6, 7]), { status: 200 }));
    const voice = new ElevenLabsVoice({ apiKey: 'k', voiceId: 'v', fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(await voice.synthesize('Mm-hm.')).toEqual(Buffer.from([5, 6, 7]));
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.elevenlabs.io/v1/text-to-speech/v/stream?output_format=ulaw_8000');
    expect(JSON.parse(String(init.body))).toMatchObject({ text: 'Mm-hm.', model_id: 'eleven_flash_v2_5' });
  });
});

describe('LineBank', () => {
  function memoryStore(initial: Record<string, Buffer> = {}) {
    const lines = new Map(Object.entries(initial));
    const store: LineStore & { writes: string[] } = {
      where: 'memory',
      writes: [],
      read: (line) => lines.get(line) ?? null,
      write: (line, audio) => {
        store.writes.push(line);
        lines.set(line, audio);
      },
    };
    return store;
  }

  it('maps a voice name to the store key', () => {
    expect(lineVoiceOf('elevenlabs:eleven_flash_v2_5:voice123')).toEqual({ voice: 'voice123', model: 'eleven_flash_v2_5' });
  });

  it('reads a line from the store', () => {
    const store = memoryStore({ Hello: Buffer.from([1]) });
    const bank = new LineBank({ name: 'x', synthesize: vi.fn() }, store);
    expect(bank.get('Hello')).toEqual(Buffer.from([1]));
    expect(bank.has('Other')).toBe(false);
  });

  it('makes each missing line once and writes it, skipping lines already held', async () => {
    const store = memoryStore({ Held: Buffer.from([1]) });
    const synthesize = vi.fn(async (text: string) => Buffer.from(text));
    const bank = new LineBank({ name: 'x', synthesize }, store);
    await bank.make(['Held', 'New', 'New']);
    await bank.make(['New']);
    expect(synthesize.mock.calls).toEqual([['New']]);
    expect(store.writes).toEqual(['New']);
    expect(bank.get('New')).toEqual(Buffer.from('New'));
  });

  it('skips a line that fails and goes on with the rest', async () => {
    const synthesize = vi.fn(async (text: string) => {
      if (text === 'Bad') throw new Error('nope');
      return Buffer.from(text);
    });
    const bank = new LineBank({ name: 'x', synthesize }, null);
    await expect(bank.make(['Bad', 'Good'])).resolves.toBeUndefined();
    expect(bank.has('Bad')).toBe(false);
    expect(bank.get('Good')).toEqual(Buffer.from('Good'));
  });
});
