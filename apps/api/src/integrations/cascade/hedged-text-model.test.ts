import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { HedgedTextModel, hedged } from './hedged-text-model';
import type { TextModel, TextModelEvent, TextModelRequest } from './text-model';

/** A model whose requests the test answers by hand. */
function fakeModel() {
  const requests: Array<{ signal: AbortSignal; give: (event: TextModelEvent) => void; end: () => void; fail: (error: Error) => void }> = [];
  const model: TextModel = {
    name: 'fake:model',
    stream(request: TextModelRequest): AsyncIterable<TextModelEvent> {
      const queue: Array<TextModelEvent | null | Error> = [];
      let wake: (() => void) | null = null;
      const push = (item: TextModelEvent | null | Error): void => {
        queue.push(item);
        wake?.();
      };
      request.signal!.addEventListener('abort', () => push(null));
      requests.push({ signal: request.signal!, give: push, end: () => push(null), fail: push });
      return (async function* () {
        for (;;) {
          const item = queue.shift();
          if (item === undefined) {
            await new Promise<void>((resolve) => (wake = resolve));
            wake = null;
            continue;
          }
          if (item === null) return;
          if (item instanceof Error) throw item;
          yield item;
        }
      })();
    },
  };
  return { model, requests };
}

async function collect(stream: AsyncIterable<TextModelEvent>): Promise<string> {
  let text = '';
  for await (const event of stream) if (event.type === 'text') text += event.text;
  return text;
}

const request: TextModelRequest = { system: 's', messages: [{ role: 'user', content: 'You sound old, bro.' }], tools: [], maxTokens: 60 };

describe('HedgedTextModel (real call 05cc3f4e, turn 7: 2,648 ms to the first word)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('asks once when the reply starts in time', async () => {
    const { model, requests } = fakeModel();
    const hedge = new HedgedTextModel(model, 1_500);
    const reply = collect(hedge.stream(request));
    await vi.advanceTimersByTimeAsync(700);
    requests[0]!.give({ type: 'text', text: 'Fair enough, bro.' });
    requests[0]!.end();
    expect(await reply).toBe('Fair enough, bro.');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(requests).toHaveLength(1);
    expect(hedge.hedged).toBe(0);
  });

  it('asks again when nothing has come by the limit, and the second answers', async () => {
    const { model, requests } = fakeModel();
    const told: number[] = [];
    const hedge = new HedgedTextModel(model, 1_500, (ms) => told.push(ms));
    const reply = collect(hedge.stream(request));
    await vi.advanceTimersByTimeAsync(1_499);
    expect(requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(requests).toHaveLength(2);
    requests[1]!.give({ type: 'text', text: 'Fair enough. ' });
    await vi.advanceTimersByTimeAsync(0);
    // The slow one is stopped the moment the other speaks, and what it says later is not heard.
    expect(requests[0]!.signal.aborted).toBe(true);
    requests[1]!.give({ type: 'text', text: 'And where are you?' });
    requests[1]!.end();
    expect(await reply).toBe('Fair enough. And where are you?');
    expect(told).toEqual([1_500]);
  });

  it('keeps the first when it speaks before the second does, and stops the second', async () => {
    const { model, requests } = fakeModel();
    const hedge = new HedgedTextModel(model, 1_500);
    const reply = collect(hedge.stream(request));
    await vi.advanceTimersByTimeAsync(1_600);
    expect(requests).toHaveLength(2);
    requests[0]!.give({ type: 'text', text: 'One.' });
    await vi.advanceTimersByTimeAsync(0);
    expect(requests[1]!.signal.aborted).toBe(true);
    requests[0]!.end();
    expect(await reply).toBe('One.');
  });

  it('never mixes the two replies', async () => {
    const { model, requests } = fakeModel();
    const hedge = new HedgedTextModel(model, 1_500);
    const reply = collect(hedge.stream(request));
    await vi.advanceTimersByTimeAsync(1_600);
    requests[1]!.give({ type: 'text', text: 'B1 ' });
    requests[0]!.give({ type: 'text', text: 'A1 ' });
    requests[1]!.give({ type: 'text', text: 'B2' });
    requests[1]!.end();
    expect(await reply).toBe('B1 B2');
  });

  it('takes the second when the first fails after it was asked again', async () => {
    const { model, requests } = fakeModel();
    const hedge = new HedgedTextModel(model, 1_500);
    const reply = collect(hedge.stream(request));
    await vi.advanceTimersByTimeAsync(1_600);
    requests[0]!.fail(new Error('502'));
    requests[1]!.give({ type: 'text', text: 'Still here.' });
    requests[1]!.end();
    expect(await reply).toBe('Still here.');
  });

  it('fails as before when the first fails early, or when both fail', async () => {
    const early = fakeModel();
    const one = collect(new HedgedTextModel(early.model, 1_500).stream(request));
    const caught = one.catch((error: Error) => error.message);
    early.requests[0]!.fail(new Error('401'));
    expect(await caught).toBe('401');
    expect(early.requests).toHaveLength(1);

    const both = fakeModel();
    const two = collect(new HedgedTextModel(both.model, 1_500).stream(request)).catch((error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(1_600);
    both.requests[0]!.fail(new Error('502'));
    both.requests[1]!.fail(new Error('503'));
    expect(await two).toBe('503');
  });

  it('stops both when the reply is no longer wanted, and asks for no second after that', async () => {
    const { model, requests } = fakeModel();
    const abort = new AbortController();
    const reply = collect(new HedgedTextModel(model, 1_500).stream({ ...request, signal: abort.signal }));
    await vi.advanceTimersByTimeAsync(500);
    abort.abort();
    expect(await reply).toBe('');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.signal.aborted).toBe(true);
  });

  it('is off at 0, and 1,500 ms when not set', () => {
    const { model } = fakeModel();
    expect(hedged(model, 0)).toBe(model);
    expect(hedged(model, undefined)).toBeInstanceOf(HedgedTextModel);
    expect(hedged(model, 900).name).toBe('fake:model');
  });
});
