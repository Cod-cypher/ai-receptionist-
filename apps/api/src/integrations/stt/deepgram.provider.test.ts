import { afterEach, describe, expect, it, vi } from 'vitest';

import { DeepgramSttProvider, deepgramResultMeta } from './deepgram.provider';

/** A stand-in for the `ws` socket to Deepgram: plays server messages back. */
const fake = vi.hoisted(() => {
  class FakeSocket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static instances: FakeSocket[] = [];

    readyState = FakeSocket.CONNECTING;
    private readonly listeners = new Map<string, Array<(...args: unknown[]) => void>>();

    constructor(readonly url: string) {
      FakeSocket.instances.push(this);
    }

    on(event: string, listener: (...args: unknown[]) => void): this {
      this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
      return this;
    }

    send(): void {}

    close(): void {
      this.readyState = 3;
    }

    /** One message from Deepgram, as it sends them. */
    receive(message: unknown): void {
      const raw = typeof message === 'string' ? message : JSON.stringify(message);
      for (const listener of this.listeners.get('message') ?? []) listener(Buffer.from(raw));
    }
  }
  return { FakeSocket };
});

vi.mock('ws', () => ({ default: fake.FakeSocket }));

afterEach(() => {
  fake.FakeSocket.instances.length = 0;
});

async function listening() {
  const callbacks = {
    onSpeechStarted: vi.fn(),
    onInterimTranscript: vi.fn(),
    onSettledSegment: vi.fn(),
    onFinalTranscript: vi.fn(),
    onUtteranceEnd: vi.fn(),
    onError: vi.fn(),
    onClose: vi.fn(),
  };
  const session = await new DeepgramSttProvider({ apiKey: 'test-key' }).open({ encoding: 'mulaw', sampleRate: 8000, language: 'en', callbacks });
  const socket = fake.FakeSocket.instances.at(-1)!;
  return { session, socket, callbacks };
}

/** A result as Deepgram sends it for streaming audio, cut to what is read. */
const result = (over: Record<string, unknown>, alternative: Record<string, unknown>) => ({
  type: 'Results',
  channel_index: [0, 1],
  duration: 2.12,
  start: 8.9,
  is_final: false,
  speech_final: false,
  from_finalize: false,
  channel: { alternatives: [alternative] },
  metadata: { request_id: 'r1' },
  ...over,
});

const WORDS = [
  { word: 'so', start: 9.31, end: 9.47, confidence: 0.71, punctuated_word: 'So' },
  { word: "it's", start: 9.47, end: 9.7, confidence: 0.83, punctuated_word: "it's" },
  { word: 'not', start: 9.7, end: 9.95, confidence: 0.97, punctuated_word: 'not' },
  { word: 'static', start: 9.95, end: 10.52, confidence: 0.41, punctuated_word: 'static.' },
];

const SETTLED_META = {
  confidence: 0.6767578,
  startMs: 8900,
  endMs: 11020,
  isFinal: true,
  speechFinal: true,
  fromFinalize: false,
  words: [
    { word: 'So', startMs: 9310, endMs: 9470, confidence: 0.71 },
    { word: "it's", startMs: 9470, endMs: 9700, confidence: 0.83 },
    { word: 'not', startMs: 9700, endMs: 9950, confidence: 0.97 },
    { word: 'static.', startMs: 9950, endMs: 10520, confidence: 0.41 },
  ],
};

describe('the moment the socket opens', () => {
  it('is told when the socket opens, not when the session is handed back', async () => {
    const { session, socket, callbacks } = await listening();
    const onOpen = vi.fn();
    (callbacks as Record<string, unknown>).onOpen = onOpen;
    expect(session.reportsOpen).toBe(true);
    expect(onOpen).not.toHaveBeenCalled();
    socket.readyState = fake.FakeSocket.OPEN;
    for (const listener of (socket as unknown as { listeners: Map<string, Array<() => void>> }).listeners.get('open') ?? []) listener();
    expect(onOpen).toHaveBeenCalledWith({ openedAt: expect.any(Number) });
  });
});

describe('what Deepgram says of a result beside its text', () => {
  // Kept for the call's journal. On a real call (4dbce454) the wrong "So it's
  // not static." came with a confidence of 0.68 and the right "It's not
  // starting." with 0.99; the confidence went no further than a final
  // transcript, and where in the audio either lay was never read.
  it('hands on how sure it is, where in the audio the result lies, how settled it is and its words, with a settled and a final transcript', async () => {
    const { socket, callbacks } = await listening();
    socket.receive(result({ is_final: true, speech_final: true }, { transcript: "So it's not static.", confidence: 0.6767578, words: WORDS }));

    expect(callbacks.onSettledSegment.mock.calls).toEqual([["So it's not static.", SETTLED_META]]);
    // The text and the confidence are where they were; the rest is beside them.
    expect(callbacks.onFinalTranscript.mock.calls).toEqual([["So it's not static.", 0.6767578, SETTLED_META]]);
    expect(callbacks.onInterimTranscript).not.toHaveBeenCalled();
  });

  it('hands it on with a running transcript too, and with a segment that is settled while the caller goes on', async () => {
    const { socket, callbacks } = await listening();
    socket.receive(result({ duration: 1 }, { transcript: 'So', confidence: 0.52, words: [WORDS[0]] }));
    socket.receive(result({ is_final: true, duration: 1.6 }, { transcript: "So it's not", confidence: 0.9, words: WORDS.slice(0, 3) }));

    expect(callbacks.onInterimTranscript.mock.calls).toEqual([
      ['So', { confidence: 0.52, startMs: 8900, endMs: 9900, isFinal: false, speechFinal: false, fromFinalize: false, words: [SETTLED_META.words[0]] }],
    ]);
    expect(callbacks.onSettledSegment.mock.calls).toEqual([
      ["So it's not", { confidence: 0.9, startMs: 8900, endMs: 10500, isFinal: true, speechFinal: false, fromFinalize: false, words: SETTLED_META.words.slice(0, 3) }],
    ]);
    expect(callbacks.onFinalTranscript).not.toHaveBeenCalled();
  });

  it('says where in the audio speech began, when Deepgram says', async () => {
    const { socket, callbacks } = await listening();
    socket.receive({ type: 'SpeechStarted', channel: [0, 1], timestamp: 9.18 });
    socket.receive({ type: 'UtteranceEnd', channel: [0, 1], last_word_end: 10.52 });
    socket.receive({ type: 'SpeechStarted' });
    socket.receive({ type: 'UtteranceEnd', last_word_end: 'late' });

    expect(callbacks.onSpeechStarted.mock.calls).toEqual([[{ atMs: 9180 }], []]);
    expect(callbacks.onUtteranceEnd.mock.calls).toEqual([[{ atMs: 10520 }], []]);
  });

  it('calls as it always did for a result that says nothing else, and gives what a half-filled one has', async () => {
    const { socket, callbacks } = await listening();
    // The least Deepgram could send: text alone.
    socket.receive({ channel: { alternatives: [{ transcript: 'Hello?' }] } });
    // Finality and nothing else.
    socket.receive({ is_final: true, channel: { alternatives: [{ transcript: 'Yes.' }] } });
    // A start with no length: no end is made up for it.
    socket.receive({ start: 3, speech_final: true, channel: { alternatives: [{ transcript: 'No.', confidence: 0.9 }] } });

    expect(callbacks.onInterimTranscript.mock.calls).toEqual([['Hello?']]);
    expect(callbacks.onSettledSegment.mock.calls).toEqual([
      ['Yes.', { isFinal: true }],
      ['No.', { confidence: 0.9, startMs: 3000, speechFinal: true }],
    ]);
    expect(callbacks.onFinalTranscript.mock.calls).toEqual([['No.', 0.9, { confidence: 0.9, startMs: 3000, speechFinal: true }]]);
  });

  it('never loses a result to fields of another kind than expected', async () => {
    const { socket, callbacks } = await listening();
    socket.receive({
      type: 'Results',
      start: 'now',
      duration: null,
      is_final: 'yes',
      speech_final: true,
      from_finalize: 1,
      channel: { alternatives: [{ transcript: 'A tow.', confidence: 'high', words: [null, 'tow', { word: 5 }, { word: 'tow', start: '1', end: 2.5, confidence: Number.NaN }] }] },
    });
    socket.receive('not json at all');
    socket.receive({ type: 'Results', channel: { alternatives: 'none' } });

    // The text reaches the call as before; of the rest, only what can be read.
    expect(callbacks.onSettledSegment.mock.calls).toEqual([['A tow.', { speechFinal: true, words: [{ word: 'tow', endMs: 2500 }] }]]);
    expect(callbacks.onFinalTranscript.mock.calls).toEqual([['A tow.', 'high', { speechFinal: true, words: [{ word: 'tow', endMs: 2500 }] }]]);
    expect(callbacks.onError).not.toHaveBeenCalled();
  });

  it('reads nothing out of what is not a result', () => {
    for (const given of [undefined, null, 'text', 7, [], {}, { channel: null }, { channel: { alternatives: [] } }, { channel: { alternatives: [null] } }]) {
      expect(deepgramResultMeta(given)).toBeUndefined();
    }
  });
});

describe('key terms (B6, 5 December 2026)', () => {
  const callbacks = { onFinalTranscript: vi.fn(), onError: vi.fn() };

  it('sends each key term the call has as a keyterm on Nova-3, and none when it has none', async () => {
    await new DeepgramSttProvider({ apiKey: 'test-key' }).open({ encoding: 'mulaw', sampleRate: 8000, language: 'en', keyterms: ['tow truck', 'Corolla', 'Liberty Towing'], callbacks });
    const url = new URL(fake.FakeSocket.instances.at(-1)!.url);
    expect(url.searchParams.getAll('keyterm')).toEqual(['tow truck', 'Corolla', 'Liberty Towing']);
    await new DeepgramSttProvider({ apiKey: 'test-key' }).open({ encoding: 'mulaw', sampleRate: 8000, language: 'en', callbacks });
    expect(new URL(fake.FakeSocket.instances.at(-1)!.url).searchParams.getAll('keyterm')).toEqual([]);
  });

  it('sends none to a model that does not take them', async () => {
    await new DeepgramSttProvider({ apiKey: 'test-key', model: 'nova-2' }).open({ encoding: 'mulaw', sampleRate: 8000, language: 'en', keyterms: ['tow truck'], callbacks });
    expect(new URL(fake.FakeSocket.instances.at(-1)!.url).searchParams.getAll('keyterm')).toEqual([]);
  });
});
