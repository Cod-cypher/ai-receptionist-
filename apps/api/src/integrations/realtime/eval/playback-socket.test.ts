import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PlaybackSocket } from './harness';

/** 100 ms of μ-law audio, as one media message. */
const media = (ms = 100) => JSON.stringify({ event: 'media', media: { payload: Buffer.alloc(ms * 8, 0xff).toString('base64') } });
const mark = (name: string) => JSON.stringify({ event: 'mark', mark: { name } });
const clear = JSON.stringify({ event: 'clear' });

/** A socket at real time, and the names of the marks it has sent back so far. */
function socket(speed = 1) {
  const line = new PlaybackSocket(speed);
  const echoed: string[] = [];
  line.on('message', (raw: Buffer) => {
    const message = JSON.parse(raw.toString()) as { event: string; mark?: { name: string } };
    if (message.event === 'mark' && message.mark) echoed.push(message.mark.name);
  });
  return { line, echoed };
}

describe('PlaybackSocket', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('sends a mark back when playback reaches it, and not before', () => {
    const { line, echoed } = socket();
    line.send(media(100));
    line.send(mark('p1'));
    line.send(media(100));
    line.send(mark('p2'));

    expect(line.playing).toBe(true);
    vi.advanceTimersByTime(99);
    expect(echoed).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(echoed).toEqual(['p1']);
    vi.advanceTimersByTime(100);
    expect(echoed).toEqual(['p1', 'p2']);
    expect(line.playing).toBe(false);
  });

  it('plays faster at a higher speed', () => {
    const { line, echoed } = socket(4);
    line.send(media(400));
    line.send(mark('p1'));
    vi.advanceTimersByTime(99);
    expect(echoed).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(echoed).toEqual(['p1']);
  });

  it('sends a mark straight back when no audio is buffered, once the send has returned', () => {
    const { line, echoed } = socket();
    line.send(mark('p1'));
    expect(echoed).toEqual([]);
    vi.advanceTimersByTime(0);
    expect(echoed).toEqual(['p1']);
  });

  it('sends back the marks of cleared audio after the clear has been sent, never from inside it', () => {
    const { line, echoed } = socket();
    line.send(media(500));
    line.send(mark('p1'));
    line.send(media(500));
    line.send(mark('p2'));
    vi.advanceTimersByTime(200);

    line.send(clear);
    // The `send` has returned and nothing has come back yet: the sender has had its chance to forget those marks.
    expect(echoed).toEqual([]);
    // Nothing is left to play.
    expect(line.playing).toBe(false);

    vi.advanceTimersByTime(0);
    expect(echoed).toEqual(['p1', 'p2']);
    // Once each: the timers of the cleared audio do not fire as well.
    vi.advanceTimersByTime(2_000);
    expect(echoed).toEqual(['p1', 'p2']);
  });

  it('lets a sender that forgets its marks after a clear count none of the cleared audio as heard', () => {
    // What the gateway does on a pause: it sends the clear, then forgets the
    // marks it had sent. Echoed from inside `send`, they arrived before it
    // had forgotten them, and all the buffered audio counted as heard.
    const line = new PlaybackSocket(1);
    const known = new Set<string>();
    const heard: string[] = [];
    line.on('message', (raw: Buffer) => {
      const message = JSON.parse(raw.toString()) as { event: string; mark?: { name: string } };
      if (message.event === 'mark' && message.mark && known.has(message.mark.name)) heard.push(message.mark.name);
    });
    const send = (name: string) => {
      line.send(media(300));
      known.add(name);
      line.send(mark(name));
    };
    send('p1');
    send('p2');
    send('p3');
    vi.advanceTimersByTime(300);
    expect(heard).toEqual(['p1']);

    line.send(clear);
    known.clear();
    vi.advanceTimersByTime(1_000);
    expect(heard).toEqual(['p1']);
  });

  it('plays what is sent after a clear from then on', () => {
    const { line, echoed } = socket();
    line.send(media(1_000));
    line.send(mark('p1'));
    vi.advanceTimersByTime(100);
    line.send(clear);
    line.send(media(200));
    line.send(mark('p2'));

    vi.advanceTimersByTime(0);
    expect(echoed).toEqual(['p1']);
    vi.advanceTimersByTime(199);
    expect(echoed).toEqual(['p1']);
    vi.advanceTimersByTime(1);
    expect(echoed).toEqual(['p1', 'p2']);
  });

  it('sends nothing back once it is closed, and leaves no timer armed', () => {
    const { line, echoed } = socket();
    let closes = 0;
    line.on('close', () => (closes += 1));
    line.send(media(500));
    line.send(mark('p1'));
    line.send(clear);
    line.send(media(500));
    line.send(mark('p2'));

    line.close();
    line.close();
    expect(closes).toBe(1);
    expect(line.readyState).not.toBe(line.OPEN);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(5_000);
    expect(echoed).toEqual([]);
  });
});
