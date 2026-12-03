import { afterEach, describe, expect, it, vi } from 'vitest';

import type { SttProvider, SttSession, SttSessionCallbacks, SttSessionOptions } from '../stt/stt-provider.interface';
import { SttPreopener } from './stt-preopen';

/** A provider whose connections the test opens and closes. */
function provider() {
  const opened: Array<{ callbacks: SttSessionCallbacks; session: SttSession & { closed: boolean } }> = [];
  const given: SttProvider = {
    name: 'fake',
    open: vi.fn(async (options: SttSessionOptions) => {
      const session = { closed: false, reportsOpen: true, write: () => undefined, finish: async () => undefined, close: vi.fn(() => (session.closed = true)) } as SttSession & { closed: boolean };
      opened.push({ callbacks: options.callbacks, session });
      return session;
    }),
  };
  return { given, opened };
}

const callbacks = (): SttSessionCallbacks & { onOpen: ReturnType<typeof vi.fn> } => ({
  onFinalTranscript: vi.fn(),
  onInterimTranscript: vi.fn(),
  onError: vi.fn(),
  onClose: vi.fn(),
  onOpen: vi.fn(),
});
const options = (given: SttSessionCallbacks): SttSessionOptions => ({ encoding: 'mulaw', sampleRate: 8000, language: 'en', callbacks: given });
const settled = () => new Promise((resolve) => setImmediate(resolve));

afterEach(() => {
  vi.useRealTimers();
});

describe('the live transcriber opened at the voice webhook', () => {
  it('is the connection the call takes first: opened once, and what it hears goes to the call', async () => {
    const { given, opened } = provider();
    const preopener = new SttPreopener(given);
    preopener.open('CA1');
    expect(given.open).toHaveBeenCalledTimes(1);
    // Its socket opens before the stream starts: the call hears of it once it takes it.
    opened[0]!.callbacks.onOpen?.({ openedAt: 1_000 });

    const call = callbacks();
    const forCall = preopener.forCall('CA1');
    const session = await forCall.open(options(call));
    await settled();
    expect(given.open).toHaveBeenCalledTimes(1);
    expect(session).toBe(opened[0]!.session);
    expect(call.onOpen).toHaveBeenCalledWith({ openedAt: 1_000 });
    opened[0]!.callbacks.onFinalTranscript('Hello.');
    expect(call.onFinalTranscript).toHaveBeenCalledWith('Hello.', undefined, undefined);
    expect(preopener.size).toBe(0);

    // A new connection for one that stalled is opened as before.
    await forCall.open(options(callbacks()));
    expect(given.open).toHaveBeenCalledTimes(2);
  });

  it('is not used once it has closed, nor for another call, nor once its wait is over', async () => {
    vi.useFakeTimers();
    const { given, opened } = provider();
    const preopener = new SttPreopener(given, 20_000);
    preopener.open('CA1');
    opened[0]!.callbacks.onClose?.();
    await preopener.forCall('CA1').open(options(callbacks()));
    expect(given.open).toHaveBeenCalledTimes(2);

    preopener.open('CA2');
    await preopener.forCall('CA3').open(options(callbacks()));
    expect(given.open).toHaveBeenCalledTimes(4);
    expect(preopener.size).toBe(1);

    // A stream that never came: the connection is closed.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(preopener.size).toBe(0);
    expect(opened[2]!.session.closed).toBe(true);
  });
});
