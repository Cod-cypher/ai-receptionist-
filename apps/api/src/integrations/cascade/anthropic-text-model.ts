/**
 * The cascade pipeline's text model on Anthropic's Messages API.
 *
 * One streamed request per caller turn. The reply's text is passed on piece
 * by piece as it arrives; a tool call is passed on once its block closes,
 * with the JSON the model wrote for it, whole.
 *
 * The system prompt carries the prompt cache breakpoint. The API renders
 * tools before the system prompt, so the one breakpoint caches the tool list
 * and the instructions together: both are the same on every turn, and from
 * the second turn on they are read from the cache instead of processed again.
 */

import Anthropic from '@anthropic-ai/sdk';

import type {
  TextModel,
  TextModelEvent,
  TextModelRequest,
  ToolSpec,
} from './text-model';

export interface AnthropicTextModelOptions {
  apiKey: string;
  model: string;
  /** A ready client, so tests can hand in a fake and make no network calls. */
  client?: Anthropic;
}

/** A tool_use block while its input streams in, by the block's index. */
interface PendingToolUse {
  id: string;
  name: string;
  input: string;
  /** The input the block opened with: what is sent when no delta follows (a tool with no arguments). */
  startInput: unknown;
}

export class AnthropicTextModel implements TextModel {
  readonly name: string;

  private readonly client: Anthropic;
  private readonly model: string;

  constructor(options: AnthropicTextModelOptions) {
    this.client = options.client ?? new Anthropic({ apiKey: options.apiKey });
    this.model = options.model;
    this.name = `anthropic:${options.model}`;
  }

  async *stream(request: TextModelRequest): AsyncIterable<TextModelEvent> {
    const { signal } = request;
    if (signal?.aborted) return;

    const pending = new Map<number, PendingToolUse>();
    // Anthropic counts cached input apart from input_tokens; the interface
    // wants all the input, with the cached part as a share of it, as OpenAI
    // reports it.
    let uncachedInput = 0;
    let cacheWrite = 0;
    let cacheRead = 0;
    let output = 0;
    let usageSent = false;

    const usage = (): TextModelEvent => {
      usageSent = true;
      return {
        type: 'usage',
        inputTokens: uncachedInput + cacheWrite + cacheRead,
        cachedInputTokens: cacheRead,
        outputTokens: output,
      };
    };

    try {
      const stream = await this.client.messages.create(
        {
          model: this.model,
          max_tokens: request.maxTokens,
          stream: true,
          ...(thinksUnlessTold(this.model) ? { thinking: { type: 'disabled' as const } } : {}),
          system: [
            { type: 'text', text: request.system, cache_control: { type: 'ephemeral' } },
          ],
          messages: request.messages.map((message) => ({ ...message })),
          // Left out when empty, so a speak-only turn sends no tool list at all.
          ...(request.tools.length > 0 ? { tools: request.tools.map(toAnthropicTool) } : {}),
          ...(request.mustCall && request.tools.length > 0 ? { tool_choice: { type: 'any' as const } } : {}),
        },
        { signal },
      );

      for await (const event of stream) {
        if (signal?.aborted) return;

        switch (event.type) {
          case 'message_start': {
            const start = event.message.usage;
            uncachedInput = start.input_tokens;
            cacheWrite = start.cache_creation_input_tokens ?? 0;
            cacheRead = start.cache_read_input_tokens ?? 0;
            output = start.output_tokens;
            break;
          }
          case 'content_block_start':
            if (event.content_block.type === 'tool_use') {
              pending.set(event.index, {
                id: event.content_block.id,
                name: event.content_block.name,
                input: '',
                startInput: event.content_block.input,
              });
            }
            break;
          case 'content_block_delta':
            if (event.delta.type === 'text_delta' && event.delta.text.length > 0) {
              yield { type: 'text', text: event.delta.text };
            } else if (event.delta.type === 'input_json_delta') {
              const call = pending.get(event.index);
              if (call) call.input += event.delta.partial_json;
            }
            break;
          case 'content_block_stop': {
            const call = pending.get(event.index);
            if (call) {
              pending.delete(event.index);
              yield {
                type: 'tool',
                id: call.id,
                name: call.name,
                arguments: call.input || JSON.stringify(call.startInput ?? {}),
              };
            }
            break;
          }
          case 'message_delta': {
            // The counts here are running totals; input may be left null.
            const delta = event.usage;
            output = delta.output_tokens;
            if (delta.input_tokens != null) uncachedInput = delta.input_tokens;
            if (delta.cache_creation_input_tokens != null) cacheWrite = delta.cache_creation_input_tokens;
            if (delta.cache_read_input_tokens != null) cacheRead = delta.cache_read_input_tokens;
            break;
          }
          case 'message_stop':
            yield usage();
            break;
        }
      }

      if (!usageSent) yield usage();
    } catch (error) {
      // An abort surfaces from the SDK as an error; the caller asked for it,
      // so the stream just ends. Anything else is a failed request.
      if (signal?.aborted) return;
      throw error;
    }
  }
}

/** Claude Haiku 5.5 thinks unless told not to, and would spend a short reply's whole limit on it. Off, as for every model here (`reasoningOff`). */
function thinksUnlessTold(model: string): boolean {
  return /haiku-5/.test(model);
}

function toAnthropicTool(tool: ToolSpec): Anthropic.Tool {
  return {
    name: tool.name,
    description: tool.description,
    // The specs are JSON Schema objects already; the SDK's type only insists
    // on `type: 'object'`, which every tool's parameters have.
    input_schema: tool.parameters as Anthropic.Tool.InputSchema,
  };
}
