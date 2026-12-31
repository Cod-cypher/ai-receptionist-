/**
 * Requests begun before they are known to be wanted (brief B, `readAhead`), moved from the gateway as they were.
 */

import type { TextModelEvent } from './text-model';
import type { Turn } from './cascade-call';
import { SentenceCutter } from './sentences';

/**
 * A reply begun at our turn end on the words so far (brief B), before Deepgram has settled them. Its events are
 * kept as they come; it is adopted if the settled words are the same after normalising, else given up.
 */
/** A request begun before it is known to be wanted: what comes of it is kept, and played to whoever takes it up. */
export class BegunEarly {
  readonly events: TextModelEvent[] = [];
  readonly abort = new AbortController();
  done = false;
  error: unknown = null;
  readonly begunAt = Date.now();
  firstTextAt?: number;
  private wake: (() => void) | null = null;

  constructor(
    start: (signal: AbortSignal) => AsyncIterable<TextModelEvent>,
    counted: (event: TextModelEvent) => void,
  ) {
    // Given up: whoever is replaying it stops at once, whether or not the request itself has ended yet.
    this.abort.signal.addEventListener('abort', () => this.nudge());
    void (async () => {
      try {
        for await (const event of start(this.abort.signal)) {
          if (event.type === 'usage') {
            counted(event);
            continue;
          }
          if (event.type === 'text') this.firstTextAt ??= Date.now();
          this.events.push(event);
          this.nudge();
        }
      } catch (error) {
        this.error = error;
      } finally {
        this.done = true;
        this.nudge();
      }
    })();
  }

  /** Its events from the first, then as they come. */
  async *replay(): AsyncIterable<TextModelEvent> {
    let next = 0;
    for (;;) {
      if (this.abort.signal.aborted) return;
      if (next < this.events.length) {
        yield this.events[next++]!;
        continue;
      }
      if (this.done) {
        if (this.error && !this.abort.signal.aborted) throw this.error;
        return;
      }
      await new Promise<void>((resolve) => (this.wake = resolve));
    }
  }

  private nudge(): void {
    const wake = this.wake;
    this.wake = null;
    wake?.();
  }
}

export class EarlyReply extends BegunEarly {
  /** Model-led: the request it was begun with, whole. Kept only for a turn whose own request is the same. */
  key?: string;

  constructor(
    readonly turn: Turn,
    readonly from: Turn,
    readonly words: string,
    readonly acked: string | null,
    start: (signal: AbortSignal) => AsyncIterable<TextModelEvent>,
    counted: (event: TextModelEvent) => void,
  ) {
    super(start, counted);
  }
}

/** The first whole sentence a request writes; null when it writes none, fails or is given up. */
export async function firstSentence(source: AsyncIterable<TextModelEvent>): Promise<string | null> {
  const cutter = new SentenceCutter();
  try {
    for await (const event of source) {
      if (event.type !== 'text') continue;
      const [sentence] = cutter.push(event.text, false);
      if (sentence) return sentence;
    }
  } catch {
    return null;
  }
  return cutter.flush();
}

/**
 * A reaction to a turn's words, asked for as early as the words allow (CASCADE_REACT, `react.ts`). Only its first
 * sentence is wanted: the request is let go once that is written.
 */
export class EarlySentence extends BegunEarly {
  /** Its first sentence, once written: null when it wrote none or failed. Undefined while it is being written. */
  written: string | null | undefined;
  writtenAt?: number;
  /** Settles when `written` is known. */
  readonly sentence: Promise<string | null>;

  constructor(
    readonly turn: Turn,
    readonly words: string,
    start: (signal: AbortSignal) => AsyncIterable<TextModelEvent>,
    counted: (event: TextModelEvent) => void,
  ) {
    super(start, counted);
    this.sentence = firstSentence(this.replay()).then((sentence) => {
      this.written = this.abort.signal.aborted ? null : sentence;
      this.writtenAt = Date.now();
      // The rest is not wanted.
      this.abort.abort();
      return this.written;
    });
  }
}
