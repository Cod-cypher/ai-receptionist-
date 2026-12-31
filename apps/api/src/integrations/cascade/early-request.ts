/**
 * Requests begun before they are known to be wanted (brief B, `readAhead`), moved from the gateway as they were.
 */

import type { TextModelEvent } from './text-model';
import type { Turn } from './cascade-call';
import type { PreparedVoice } from './voice-ahead';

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
  /** Its first sentence's audio, asked of the voice ahead (CASCADE_VOICE_AHEAD, `voice-ahead.ts`). */
  voice?: PreparedVoice;
  /** Everyone waiting for its next event: it may be played to more than one at once (the reply, and the voice asked ahead). */
  private readonly wakes = new Set<() => void>();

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
      await new Promise<void>((resolve) => this.wakes.add(resolve));
    }
  }

  private nudge(): void {
    const wakes = [...this.wakes];
    this.wakes.clear();
    for (const wake of wakes) wake();
  }
}

export class EarlyReply extends BegunEarly {
  /** Model-led: the request it was begun with, whole. Kept only for a turn whose own request is the same. */
  key?: string;
  /** The request begun in the quiet before the turn ended that this one is (CASCADE_REPLY_AHEAD): its events are played from it. */
  source?: BegunEarly;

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
