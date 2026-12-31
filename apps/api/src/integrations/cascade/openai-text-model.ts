/**
 * The cascade pipeline's text model on OpenAI's Chat Completions API.
 *
 * One streamed request per caller turn. The reply's text is passed on piece
 * by piece as it arrives, so speech can start on the first clause; a tool
 * call is passed on only once whole, because its arguments are JSON and a
 * half-written object is of no use to anyone.
 */

import OpenAI from 'openai';

import type {
  TextModel,
  TextModelEvent,
  TextModelRequest,
  ToolSpec,
} from './text-model';

export interface OpenAiTextModelOptions {
  apiKey: string;
  model: string;
  /** An OpenAI-compatible gateway; the wire format is the same. */
  baseURL?: string;
  /** A ready client, so tests can hand in a fake and make no network calls. */
  client?: OpenAI;
  /**
   * More of the request's body, as the gateway takes it: OpenRouter's `provider` (which host serves the model) and
   * `reasoning`. For the measuring scripts; the app sets none.
   */
  extra?: Record<string, unknown>;
}

/** A tool call as its pieces arrive: the first delta for an index carries the id and name, later ones more of the arguments. */
interface PendingToolCall {
  id: string;
  name: string;
  arguments: string;
}

export class OpenAiTextModel implements TextModel {
  readonly name: string;

  private readonly client: OpenAI;
  private readonly model: string;
  private readonly extra: Record<string, unknown>;

  constructor(options: OpenAiTextModelOptions) {
    this.extra = options.extra ?? {};
    this.client =
      options.client ??
      new OpenAI({
        apiKey: options.apiKey,
        ...(options.baseURL ? { baseURL: options.baseURL } : {}),
        // Node's own fetch: the SDK's bundled node-fetch ended every streamed reply with "Premature close" on
        // Node 24 on this machine (3 December 2026), before a word of it came.
        ...(typeof globalThis.fetch === 'function' ? { fetch: globalThis.fetch as never } : {}),
      });
    this.model = options.model;
    this.name = `openai:${options.model}`;
  }

  /** One request of a single token: the connection, and the provider's side of it, are ready when the caller first speaks. */
  async warm(): Promise<void> {
    await this.client.chat.completions.create({ model: this.model, max_completion_tokens: 16, ...(reasoningOff(this.model) as Record<string, never>), messages: [{ role: 'user', content: 'Say ok.' }] });
  }

  async *stream(request: TextModelRequest): AsyncIterable<TextModelEvent> {
    const { signal } = request;
    if (signal?.aborted) return;

    const pending = new Map<number, PendingToolCall>();
    let toolsSent = false;

    // Tool calls are kept by the index OpenAI gives them, and handed on in
    // that order once the model says it is done, or the stream ends.
    function* flushToolCalls(): Generator<TextModelEvent> {
      if (toolsSent) return;
      toolsSent = true;
      const indexes = [...pending.keys()].sort((a, b) => a - b);
      for (const index of indexes) {
        const call = pending.get(index)!;
        yield { type: 'tool', id: call.id, name: call.name, arguments: call.arguments };
      }
    }

    try {
      const stream = await this.client.chat.completions.create(
        {
          model: this.model,
          // max_completion_tokens, not max_tokens: OpenAI has deprecated
          // max_tokens, and its reasoning models (o-series, gpt-5) refuse it,
          // while every current chat model, gpt-4.1-mini included, takes this
          // one. A switch of model is then a setting and nothing more.
          max_completion_tokens: request.maxTokens,
          // A gpt-5 model thinks before it writes unless told not to: on a call that is time the caller waits in silence.
          // ('none' and 'minimal' are newer than this SDK's types; the API takes them.)
          ...(reasoningOff(this.model) as Record<string, never>),
          stream: true,
          // The usage comes in one last chunk with no choices in it.
          stream_options: { include_usage: true },
          messages: [
            { role: 'system', content: request.system },
            ...request.messages.map((message) => ({ ...message })),
          ],
          // An empty tools list is refused by the API, so it is left out.
          ...(request.tools.length > 0 ? { tools: request.tools.map(toOpenAiTool) } : {}),
          ...(this.extra as Record<string, never>),
        },
        { signal },
      );

      for await (const chunk of stream) {
        if (signal?.aborted) return;

        const choice = chunk.choices[0];
        const delta = choice?.delta;
        if (delta?.content) yield { type: 'text', text: delta.content };

        for (const part of delta?.tool_calls ?? []) {
          const call = pending.get(part.index) ?? { id: '', name: '', arguments: '' };
          if (part.id) call.id = part.id;
          if (part.function?.name) call.name += part.function.name;
          if (part.function?.arguments) call.arguments += part.function.arguments;
          pending.set(part.index, call);
        }

        // The model is done: its tool calls are whole, and need not wait the
        // extra chunk the usage comes in.
        if (choice?.finish_reason) yield* flushToolCalls();

        if (chunk.usage) {
          yield {
            type: 'usage',
            inputTokens: chunk.usage.prompt_tokens,
            cachedInputTokens: chunk.usage.prompt_tokens_details?.cached_tokens ?? 0,
            outputTokens: chunk.usage.completion_tokens,
          };
        }
      }

      yield* flushToolCalls();
    } catch (error) {
      // An abort surfaces from the SDK as an error; the caller asked for it,
      // so the stream just ends. Anything else is a failed request.
      if (signal?.aborted) return;
      throw error;
    }
  }
}

/** The least thinking a reasoning model allows: none from gpt-5.1 on, minimal for the first gpt-5 models; nothing for others. */
export function reasoningOff(model: string): { reasoning_effort?: 'none' | 'minimal'; reasoning?: { effort: 'none' | 'minimal' } } {
  // Through OpenRouter the model is named with its maker ("openai/gpt-5.4-nano"), and the setting is OpenRouter's own. It is
  // sent for every model there: Claude Haiku 5.5 chose to think, unseen, on most turn notes (4 December 2026) and spent
  // all 80 tokens of a reply on it, saying nothing.
  const routed = model.includes('/');
  const name = model.startsWith('openai/') ? model.slice('openai/'.length) : model;
  const effort = /^gpt-5(?:-|$)/.test(name) ? 'minimal' : /^gpt-5\.\d/.test(name) || routed ? 'none' : null;
  if (!effort) return {};
  return routed ? { reasoning: { effort } } : { reasoning_effort: effort };
}

function toOpenAiTool(tool: ToolSpec): OpenAI.Chat.ChatCompletionTool {
  return {
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  };
}
