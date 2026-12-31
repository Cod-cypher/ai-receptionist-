import { afterEach, describe, expect, it, vi } from 'vitest';

import { AssemblyAiSttProvider, assemblyKeyterms } from './assemblyai.provider';

/** A stand-in for the `ws` socket to AssemblyAI: keeps what is sent, and plays server messages back. */
const fake = vi.hoisted(() => {
  class FakeSocket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static instances: FakeSocket[] = [];

    readyState = FakeSocket.OPEN;
    bufferedAmount = 0;
    /** Everything sent, in order: audio as a Buffer, a control message as the object it was. */
    readonly sent: Array<Buffer | Record<string, unknown>> = [];
    private readonly listeners = new Map<string, Array<(...args: unknown[]) => void>>();

    constructor(
      readonly url: string,
      readonly options: { headers?: Record<string, string> },
    ) {
      FakeSocket.instances.push(this);
    }

    on(event: string, listener: (...args: unknown[]) => void): this {
      this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
      return this;
    }

    send(data: Buffer | string): void {
      this.sent.push(typeof data === 'string' ? (JSON.parse(data) as Record<string, unknown>) : Buffer.from(data));
    }

    close(): void {
      this.readyState = 3;
    }

    emit(event: string, ...args: unknown[]): void {
      for (const listener of this.listeners.get(event) ?? []) listener(...args);
    }

    /** One message from AssemblyAI, as it sends them. */
    receive(message: unknown): void {
      this.emit('message', Buffer.from(typeof message === 'string' ? message : JSON.stringify(message)), false);
    }
  }
  return { FakeSocket };
});

vi.mock('ws', () => ({ default: fake.FakeSocket }));

afterEach(() => {
  fake.FakeSocket.instances.length = 0;
});

const KEY = 'aai-secret-key-0123456789';

async function listening(keyterms?: readonly string[]) {
  const order: string[] = [];
  const callbacks = {
    onOpen: vi.fn(() => void order.push('open')),
    onSpeechStarted: vi.fn(() => void order.push('speech')),
    onInterimTranscript: vi.fn((text: string) => void order.push(`interim:${text}`)),
    onSettledSegment: vi.fn((text: string) => void order.push(`settled:${text}`)),
    onFinalTranscript: vi.fn((text: string) => void order.push(`final:${text}`)),
    onUtteranceEnd: vi.fn(() => void order.push('end')),
    onError: vi.fn(),
    onClose: vi.fn(),
  };
  const session = await new AssemblyAiSttProvider({ apiKey: KEY }).open({ encoding: 'mulaw', sampleRate: 8000, language: 'en', ...(keyterms ? { keyterms } : {}), callbacks });
  const socket = fake.FakeSocket.instances.at(-1)!;
  return { session, socket, callbacks, order };
}

const BEGIN = { type: 'Begin', id: 's1', expires_at: 1798704239 };
/** A turn as AssemblyAI sends it (the agent model, 31 December 2026), cut to what is read. */
const turn = (order: number, transcript: string, end: boolean, over: Record<string, unknown> = {}) => ({
  type: 'Turn',
  turn_order: order,
  turn_is_formatted: true,
  end_of_turn: end,
  transcript,
  end_of_turn_confidence: end ? 1 : 0.15,
  utterance: end ? transcript : '',
  words: transcript.split(' ').filter(Boolean).map((text, i) => ({ start: i * 300, end: i * 300 + 250, text, confidence: 0.9, word_is_final: end })),
  ...over,
});
/** One of a call's frames: 20 ms of mu-law, every byte `fill`. */
const frame = (fill: number) => Buffer.alloc(160, fill);
const audio = (socket: { sent: Array<Buffer | Record<string, unknown>> }) => socket.sent.filter((one): one is Buffer => Buffer.isBuffer(one));
const control = (socket: { sent: Array<Buffer | Record<string, unknown>> }) => socket.sent.filter((one): one is Record<string, unknown> => !Buffer.isBuffer(one));

describe('the AssemblyAI connection', () => {
  it('asks for the realtime model and 8 kHz mu-law, with the key as it is, or for the model named', async () => {
    const { socket } = await listening();
    expect(socket.url).toBe('wss://streaming.assemblyai.com/v3/ws?speech_model=assemblyai-stt-3-7-realtime&encoding=pcm_mulaw&sample_rate=8000');
    await new AssemblyAiSttProvider({ apiKey: KEY, model: 'assemblyai-stt-3-7-realtime-agent' }).open({ encoding: 'mulaw', sampleRate: 8000, language: 'en', callbacks: { onFinalTranscript: vi.fn(), onError: vi.fn() } });
    expect(fake.FakeSocket.instances.at(-1)!.url).toContain('speech_model=assemblyai-stt-3-7-realtime-agent&');
    expect(socket.options.headers).toEqual({ Authorization: KEY });
    expect(socket.url).not.toContain(KEY);
  });

  it('is open at Begin, not before, and sends the key terms right after it', async () => {
    const { session, socket, callbacks } = await listening(['Honda Civic', 'tow truck', 'Honda Civic', ' ']);
    expect(session.reportsOpen).toBe(true);
    socket.emit('open');
    expect(callbacks.onOpen).not.toHaveBeenCalled();
    expect(session.health?.()).toMatchObject({ backlogBytes: null, ready: false });
    socket.receive(BEGIN);
    expect(callbacks.onOpen).toHaveBeenCalledTimes(1);
    expect(socket.sent[0]).toEqual({ type: 'UpdateConfiguration', keyterms_prompt: ['Honda Civic', 'tow truck'] });
    expect(session.health?.()).toMatchObject({ backlogBytes: 0, ready: true, heardMs: null, behindMs: null });
  });

  it('sends no more than 100 key terms, and none longer than 50 characters', async () => {
    const many = Array.from({ length: 130 }, (_, i) => `term ${i}`);
    const { socket } = await listening(['x'.repeat(51), ...many]);
    socket.receive(BEGIN);
    const sent = control(socket)[0]!.keyterms_prompt as string[];
    expect(sent).toHaveLength(100);
    expect(sent[0]).toBe('term 0');
    expect(assemblyKeyterms(undefined)).toEqual([]);
  });

  it('sends no key terms message when the call has none', async () => {
    const { socket } = await listening();
    socket.receive(BEGIN);
    expect(socket.sent).toEqual([]);
  });

  it('keeps audio written before Begin and sends it after, in order, behind the key terms', async () => {
    const { session, socket } = await listening(['tow truck']);
    for (const fill of [1, 2, 3, 4]) session.write(frame(fill));
    expect(socket.sent).toEqual([]);
    socket.receive(BEGIN);
    session.write(frame(5));
    session.write(frame(6));
    expect(control(socket)).toEqual([{ type: 'UpdateConfiguration', keyterms_prompt: ['tow truck'] }]);
    expect(Buffer.isBuffer(socket.sent[0])).toBe(false);
    expect(audio(socket).map((one) => [one.length, one[0], one[160]])).toEqual([
      [320, 1, 2],
      [320, 3, 4],
      [320, 5, 6],
    ]);
    expect(session.health?.().sentMs).toBe(120);
  });

  it('puts two 20 ms frames in one 40 ms message, and holds an odd one for the next', async () => {
    const { session, socket } = await listening();
    socket.receive(BEGIN);
    session.write(frame(1));
    expect(audio(socket)).toHaveLength(0);
    session.write(frame(2));
    session.write(frame(3));
    expect(audio(socket).map((one) => one.length)).toEqual([320]);
    session.write(frame(4));
    expect(audio(socket).map((one) => one.length)).toEqual([320, 320]);
  });

  it('passes on a turn as it is made out, then settled, in the order Deepgram gives a finished line', async () => {
    const { socket, callbacks, order } = await listening();
    socket.receive(BEGIN);
    socket.receive({ type: 'SpeechStarted', timestamp: 0, confidence: 0.7 });
    socket.receive(turn(0, "It's", false));
    // The same text again, with only its sense of the turn's end changed: not a new text.
    socket.receive(turn(0, "It's", false, { end_of_turn_confidence: 0.4 }));
    socket.receive(turn(0, "It's a Honda", false));
    socket.receive(turn(0, "It's a Honda Civic.", true));
    expect(order).toEqual(['open', 'speech', "interim:It's", "interim:It's a Honda", "settled:It's a Honda Civic.", "final:It's a Honda Civic.", 'end']);
    // No positions: AssemblyAI's word times are not of the audio sent.
    expect(callbacks.onInterimTranscript.mock.calls[0]).toEqual(["It's", { confidence: 0.9, isFinal: false, words: [{ word: "It's", confidence: 0.9 }] }]);
    const meta = (callbacks.onFinalTranscript.mock.calls[0] as unknown[])[2] as Record<string, unknown>;
    expect(meta).toMatchObject({ isFinal: true, speechFinal: true, fromFinalize: false });
    expect(meta).not.toHaveProperty('startMs');
    expect(meta).not.toHaveProperty('endMs');
    expect(callbacks.onSpeechStarted).toHaveBeenCalledWith();
    expect(callbacks.onUtteranceEnd).toHaveBeenCalledWith();
  });

  it('says speech began at the first words when no SpeechStarted came, and again for the next turn', async () => {
    const { socket, order } = await listening();
    socket.receive(BEGIN);
    socket.receive(turn(0, 'Yes', false));
    socket.receive(turn(0, 'Yes.', true));
    socket.receive(turn(1, 'A tow', false));
    expect(order).toEqual(['open', 'speech', 'interim:Yes', 'settled:Yes.', 'final:Yes.', 'end', 'speech', 'interim:A tow']);
  });

  it('passes a turn sent settled twice (plain, then formatted) on once', async () => {
    const { socket, callbacks } = await listening();
    socket.receive(BEGIN);
    socket.receive(turn(3, 'its a honda civic', true, { turn_is_formatted: false }));
    socket.receive(turn(3, "It's a Honda Civic.", true));
    expect(callbacks.onFinalTranscript).toHaveBeenCalledTimes(1);
    expect(callbacks.onSettledSegment).toHaveBeenCalledTimes(1);
    expect(callbacks.onFinalTranscript.mock.calls[0]![0]).toBe('its a honda civic');
    // The next turn is its own.
    socket.receive(turn(4, 'Yes.', true));
    expect(callbacks.onFinalTranscript).toHaveBeenCalledTimes(2);
  });

  it('ends the turn when told to: what is held is sent, then ForceEndpoint, and the answer is marked as forced', async () => {
    const { session, socket, callbacks } = await listening();
    socket.receive(BEGIN);
    session.write(frame(1));
    session.write(frame(2));
    session.write(frame(3));
    socket.receive(turn(0, 'A Honda', false));
    session.finalize?.();
    expect(socket.sent.at(-1)).toEqual({ type: 'ForceEndpoint' });
    // The odd frame went first: 20 ms, the least AssemblyAI takes.
    expect(audio(socket).map((one) => one.length)).toEqual([320, 160]);
    socket.receive(turn(0, 'A Honda Civic.', true));
    expect(callbacks.onFinalTranscript).toHaveBeenCalledTimes(1);
    expect((callbacks.onFinalTranscript.mock.calls[0] as unknown[])[2]).toMatchObject({ fromFinalize: true, speechFinal: true });
    // The turn after it ended by itself.
    socket.receive(turn(1, 'Yes.', true));
    expect((callbacks.onFinalTranscript.mock.calls[1] as unknown[])[2]).toMatchObject({ fromFinalize: false });
  });

  it('passes nothing on, and waits for nothing, when told to end a turn in which nothing was said', async () => {
    const { session, socket, callbacks, order } = await listening();
    socket.receive(BEGIN);
    session.finalize?.();
    expect(control(socket)).toEqual([{ type: 'ForceEndpoint' }]);
    // AssemblyAI answers with an empty turn.
    socket.receive(turn(0, '', true, { words: [] }));
    expect(order).toEqual(['open']);
    // The session goes on: the next turn is heard as any other.
    session.write(frame(1));
    session.write(frame(2));
    socket.receive(turn(1, 'Hello?', true));
    expect(callbacks.onFinalTranscript).toHaveBeenCalledTimes(1);
    expect((callbacks.onFinalTranscript.mock.calls[0] as unknown[])[2]).toMatchObject({ fromFinalize: false });
  });

  it('does not ask to end a turn before the session has begun', async () => {
    const { session, socket } = await listening();
    session.finalize?.();
    expect(socket.sent).toEqual([]);
  });

  it('passes an error on once, without the key, and says what a refusal for too many sessions means', async () => {
    const { socket, callbacks } = await listening();
    socket.receive(BEGIN);
    socket.receive({ type: 'Error', error_code: 1008, error: `Unauthorized Connection: Too many concurrent sessions (${KEY})` });
    socket.emit('close', 1008, Buffer.from('Too many concurrent sessions'));
    expect(callbacks.onError).toHaveBeenCalledTimes(1);
    const message = (callbacks.onError.mock.calls[0]![0] as Error).message;
    expect(message).toContain('1008');
    expect(message).toContain('new sessions a minute');
    expect(message).not.toContain(KEY);
    expect(callbacks.onClose).toHaveBeenCalledTimes(1);
  });

  it('takes a close with one of its error codes as an error, and an ordinary close as none', async () => {
    const refused = await listening();
    refused.socket.emit('close', 3007, Buffer.from('Audio transmission rate exceeded'));
    expect((refused.callbacks.onError.mock.calls[0]![0] as Error).message).toBe('AssemblyAI: 3007 Audio transmission rate exceeded');
    expect(refused.callbacks.onClose).toHaveBeenCalledTimes(1);

    const ended = await listening();
    ended.socket.receive(BEGIN);
    ended.socket.emit('close', 1000, Buffer.from('Session Ended'));
    expect(ended.callbacks.onError).not.toHaveBeenCalled();
    expect(ended.callbacks.onClose).toHaveBeenCalledTimes(1);
  });

  it('ends the session when finished or closed, so that it is not billed on', async () => {
    const finished = await listening();
    finished.socket.receive(BEGIN);
    finished.session.write(frame(1));
    await finished.session.finish();
    expect(finished.socket.sent.map((one) => (Buffer.isBuffer(one) ? one.length : one.type))).toEqual([160, 'Terminate']);

    const closed = await listening();
    closed.socket.receive(BEGIN);
    closed.session.close();
    expect(closed.socket.sent).toEqual([{ type: 'Terminate' }]);
    expect(closed.socket.readyState).toBe(3);
    // Closed by us: what the socket says after that is not an error, and audio is no longer taken.
    closed.socket.emit('error', new Error('WebSocket was closed before the connection was established'));
    closed.session.write(frame(2));
    expect(closed.callbacks.onError).not.toHaveBeenCalled();
    expect(closed.socket.sent).toHaveLength(1);
  });

  it('is not thrown by a message of another shape', async () => {
    const { socket, callbacks } = await listening();
    socket.receive(BEGIN);
    socket.receive('not json');
    socket.receive('null');
    socket.receive({ type: 'Heartbeat', total_audio_received_ms: 5000 });
    socket.receive({ type: 'Turn', turn_order: 0, end_of_turn: true, transcript: 'Yes.', words: 'none' });
    expect(callbacks.onError).not.toHaveBeenCalled();
    expect(callbacks.onFinalTranscript).toHaveBeenCalledWith('Yes.', undefined, { isFinal: true, speechFinal: true, fromFinalize: false });
  });
});
