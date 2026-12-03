/**
 * Twilio and gpt-realtime, replaced by fakes, for driving the realtime gateway
 * in tests, in a replay and in a simulated call.
 */

import { EventEmitter } from 'node:events';
import { vi } from 'vitest';

import type {
  RealtimeConversation,
  RealtimeConversationCallbacks,
  ResponseRequest,
} from '../../../realtime/openai-realtime-conversation';

export type Sent = { event: string; mark?: { name: string } };

export class FakeTwilioSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  readonly sent: Sent[] = [];
  closed = false;
  private echoed = 0;

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Sent);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.emit('close');
  }

  fromTwilio(message: unknown): void {
    this.emit('message', Buffer.from(JSON.stringify(message)));
  }

  count(event: string): number {
    return this.sent.filter((m) => m.event === event).length;
  }

  /** Twilio reporting that playback reached the next `n` marks (all by default). */
  play(n = Infinity): void {
    const marks = this.sent.filter((m) => m.event === 'mark').slice(this.echoed);
    for (const mark of marks.slice(0, n)) {
      this.echoed += 1;
      this.fromTwilio({ event: 'mark', streamSid: 'MZ1', mark: { name: mark.mark!.name } });
    }
  }
}

export class FakeConversation implements RealtimeConversation {
  readonly appendAudio = vi.fn();
  readonly requestResponse = vi.fn<(request?: ResponseRequest) => void>();
  readonly submitToolResults = vi.fn();
  readonly addNote = vi.fn<(text: string) => void>();
  readonly addAssistantMessage = vi.fn<(text: string) => void>();
  readonly cancelResponse = vi.fn();
  readonly truncate = vi.fn();
  readonly forget = vi.fn();
  readonly close = vi.fn();
  private responses = 0;
  private predictions = 0;
  /** A reply asked for ahead of time, outside the conversation: named, and nothing more until `predicted` says what came of it. */
  readonly predict = vi.fn<(request: { instructions: string; input: ReadonlyArray<{ role: 'system' | 'user'; text: string }> }) => string>(() => `pred-${++this.predictions}`);
  readonly cancelPrediction = vi.fn<(tag: string) => void>();

  /** The predicted reply `tag` says `text` as `chunks` × 0.2 s of audio, and optionally comes to its end. */
  predicted(tag: string, text: string, options: { chunks?: number; finish?: boolean } = {}): void {
    this.callbacks.onPredictionText?.(tag, text);
    for (let i = 0; i < (options.chunks ?? 1); i += 1) this.callbacks.onPredictionAudio?.(tag, Buffer.alloc(1600, 0xff));
    if (options.finish !== false) this.callbacks.onPredictionDone?.(tag, 'completed');
  }

  constructor(
    readonly instructions: string,
    readonly callbacks: RealtimeConversationCallbacks,
    readonly transcriptionPrompt?: string,
  ) {}

  /** The latest request for a reply, as OpenAI would hand its reason and number back. */
  private lastAsked(): { reason?: string; tag?: string } | undefined {
    const asked = this.requestResponse.mock.calls.map(([request], i) => ({
      order: this.requestResponse.mock.invocationCallOrder[i]!,
      reason: request?.reason,
      tag: request?.tag,
    }));
    // Tool results returned with `null` asked for no reply.
    const afterTools = this.submitToolResults.mock.calls.flatMap(([, , request], i) => {
      if (request === null) return [];
      const asked = request as ResponseRequest | undefined;
      return [{ order: this.submitToolResults.mock.invocationCallOrder[i]!, reason: asked?.reason ?? 'tool-results', tag: asked?.tag }];
    });
    return [...asked, ...afterTools].sort((a, b) => a.order - b.order).at(-1);
  }

  /**
   * The model starts a response, says `text` as `chunks` × 0.2 s of audio, and
   * optionally finishes. It answers the latest request unless `reason` names
   * an earlier one.
   */
  say(
    itemId: string,
    text: string,
    options: { chunks?: number; finish?: boolean; requested?: boolean; reason?: string; tag?: string } = {},
  ): string {
    const id = `resp-${++this.responses}`;
    // A reason named here is an earlier request's: its number is not known, so none is handed back.
    const asked = this.lastAsked();
    this.callbacks.onResponseStarted(id, options.requested ?? true, options.reason ?? asked?.reason, options.tag ?? (options.reason ? undefined : asked?.tag));
    this.callbacks.onSpokenText(itemId, text);
    for (let i = 0; i < (options.chunks ?? 1); i += 1) this.callbacks.onAudio(itemId, Buffer.alloc(1600, 0xff));
    if (options.finish !== false) this.callbacks.onResponseDone({ id, status: 'completed', toolCalls: [] });
    return id;
  }

  /** A response that only calls tools. */
  callTools(calls: Array<{ callId: string; name: string; arguments: unknown }>): void {
    const id = `resp-${++this.responses}`;
    this.callbacks.onResponseStarted(id, true);
    this.callbacks.onResponseDone({
      id,
      status: 'completed',
      toolCalls: calls.map((c) => ({ ...c, arguments: JSON.stringify(c.arguments) })),
    });
  }

  lastRequest(): ResponseRequest | undefined {
    return this.requestResponse.mock.calls.at(-1)?.[0];
  }

  lastNote(): string | undefined {
    return this.addNote.mock.calls.at(-1)?.[0];
  }
}

/** Lets every promise the gateway is waiting on run. */
export const settle = async () => {
  for (let i = 0; i < 30; i += 1) await new Promise((r) => setImmediate(r));
};
