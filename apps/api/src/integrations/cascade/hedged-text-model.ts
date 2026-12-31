/**
 * A second try for a reply that is slow to start (CASCADE_REPLY_HEDGE_MS).
 *
 * The reply model usually writes its first words within a second of being
 * asked, but now and then a request sits for far longer before anything comes:
 * on real call 05cc3f4e one took 2,648 ms to its first word, where the other
 * thirteen replies of five calls took 708 to 1,331 ms. Nothing in the request
 * differed; it was the route that day.
 *
 * So a request that has given nothing after `afterMs` is asked a second time,
 * the same request, and whichever gives its first event first is the reply;
 * the other is stopped. One request in the usual case; two only when the first
 * is already late. The cost is a second request's input on those turns.
 *
 * Only for the model that writes replies. The reading requests are not hedged:
 * they are begun ahead and are seldom what a caller waits for.
 */

import type { TextModel, TextModelEvent, TextModelRequest } from './text-model';

export const DEFAULT_REPLY_HEDGE_MS = 1_500;

type Step = { from: number; result: IteratorResult<TextModelEvent> } | { from: number; error: unknown };

export class HedgedTextModel implements TextModel {
  readonly name: string;
  /** Second requests sent, for the log. */
  hedged = 0;

  constructor(
    private readonly inner: TextModel,
    private readonly afterMs: number,
    private readonly onHedge?: (afterMs: number) => void,
  ) {
    this.name = inner.name;
  }

  warm(): Promise<void> {
    return this.inner.warm?.() ?? Promise.resolve();
  }

  async *stream(request: TextModelRequest): AsyncIterable<TextModelEvent> {
    const aborts = [new AbortController(), new AbortController()];
    const stopAll = (): void => aborts.forEach((abort) => abort.abort());
    if (request.signal?.aborted) return;
    request.signal?.addEventListener('abort', stopAll, { once: true });

    const iterators: Array<AsyncIterator<TextModelEvent> | null> = [null, null];
    const next = (from: number): Promise<Step> =>
      iterators[from]!.next().then(
        (result) => ({ from, result }),
        (error: unknown) => ({ from, error }),
      );
    const begin = (from: number): Promise<Step> => {
      iterators[from] = this.inner.stream({ ...request, signal: aborts[from]!.signal })[Symbol.asyncIterator]();
      return next(from);
    };

    let timer: NodeJS.Timeout | null = null;
    const late = new Promise<'late'>((resolve) => {
      timer = setTimeout(() => resolve('late'), this.afterMs);
    });
    const pending: Array<Promise<Step> | null> = [begin(0), null];
    let failed: unknown = null;
    let winner = -1;
    let first: IteratorResult<TextModelEvent> | null = null;

    try {
      while (winner < 0) {
        const waiting: Array<Promise<Step | 'late'>> = pending.filter((one): one is Promise<Step> => one !== null);
        if (pending[1] === null && iterators[1] === null) waiting.push(late);
        if (waiting.length === 0) throw failed;
        const step = await Promise.race(waiting);
        if (step === 'late') {
          if (request.signal?.aborted) return;
          this.hedged += 1;
          this.onHedge?.(this.afterMs);
          pending[1] = begin(1);
          continue;
        }
        if ('error' in step) {
          // One that failed leaves the other to answer; both failed is the request's failure.
          failed = step.error;
          pending[step.from] = null;
          if (iterators[1] === null && !request.signal?.aborted) {
            // The first failed before the second was due: the failure stands, as without a hedge.
            throw failed;
          }
          continue;
        }
        winner = step.from;
        first = step.result;
      }
      // The other is not wanted.
      aborts[1 - winner]!.abort();
      pending[1 - winner]?.catch(() => undefined);
      let result = first!;
      const iterator = iterators[winner]!;
      while (!result.done) {
        yield result.value;
        result = await iterator.next();
      }
    } finally {
      if (timer) clearTimeout(timer);
      request.signal?.removeEventListener('abort', stopAll);
      stopAll();
    }
  }
}

/** The reply model with its second try, or as it is when the setting is 0. */
export function hedged(model: TextModel, afterMs: number | undefined, onHedge?: (afterMs: number) => void): TextModel {
  const after = afterMs ?? DEFAULT_REPLY_HEDGE_MS;
  return after > 0 ? new HedgedTextModel(model, after, onHedge) : model;
}
