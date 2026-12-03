import type Anthropic from '@anthropic-ai/sdk';
import type OpenAI from 'openai';
import { describe, expect, it } from 'vitest';

import { AnthropicTextModel } from './anthropic-text-model';
import { OpenAiTextModel } from './openai-text-model';
import type { TextModelEvent, TextModelRequest, ToolSpec } from './text-model';
import { createTextModel, readTextModelProvider } from './text-model.factory';

const SAVE_TOOL: ToolSpec = {
  name: 'save_details',
  description: 'Saves what the caller said.',
  parameters: {
    type: 'object',
    properties: { location: { type: 'string' } },
    required: ['location'],
  },
};

function request(overrides: Partial<TextModelRequest> = {}): TextModelRequest {
  return {
    system: 'You are the receptionist.',
    messages: [{ role: 'user', content: 'My car broke down on Main Street.' }],
    tools: [SAVE_TOOL],
    maxTokens: 300,
    ...overrides,
  };
}

async function collect(stream: AsyncIterable<TextModelEvent>): Promise<TextModelEvent[]> {
  const events: TextModelEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

interface FakeCall {
  body: Record<string, unknown>;
  options: { signal?: AbortSignal } | undefined;
}

/**
 * A stream of canned chunks, as the SDKs' streams are async iterables. Each
 * chunk waits a tick, and the stream throws once the signal is aborted, as
 * the real SDK streams do.
 */
function fakeStream<T>(chunks: T[], signal?: AbortSignal, failAfter?: Error): AsyncIterable<T> {
  return {
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (signal?.aborted) throw new Error('Request was aborted.');
        yield chunk;
      }
      if (failAfter) throw failAfter;
    },
  };
}

function fakeOpenAi(chunks: unknown[], failure?: Error) {
  const calls: FakeCall[] = [];
  const client = {
    chat: {
      completions: {
        create: async (body: Record<string, unknown>, options?: { signal?: AbortSignal }) => {
          calls.push({ body, options });
          if (failure) throw failure;
          return fakeStream(chunks, options?.signal);
        },
      },
    },
  };
  return { client: client as unknown as OpenAI, calls };
}

function fakeAnthropic(events: unknown[], failure?: Error) {
  const calls: FakeCall[] = [];
  const client = {
    messages: {
      create: async (body: Record<string, unknown>, options?: { signal?: AbortSignal }) => {
        calls.push({ body, options });
        if (failure) throw failure;
        return fakeStream(events, options?.signal);
      },
    },
  };
  return { client: client as unknown as Anthropic, calls };
}

const openAiText = (content: string) => ({ choices: [{ index: 0, delta: { content } }] });
const openAiTool = (index: number, part: { id?: string; name?: string; arguments?: string }) => ({
  choices: [
    {
      index: 0,
      delta: {
        tool_calls: [
          {
            index,
            ...(part.id ? { id: part.id, type: 'function' } : {}),
            function: {
              ...(part.name ? { name: part.name } : {}),
              ...(part.arguments !== undefined ? { arguments: part.arguments } : {}),
            },
          },
        ],
      },
    },
  ],
});
const openAiFinish = (reason: string) => ({ choices: [{ index: 0, delta: {}, finish_reason: reason }] });
const openAiUsage = {
  choices: [],
  usage: { prompt_tokens: 1200, completion_tokens: 40, prompt_tokens_details: { cached_tokens: 1024 } },
};

describe('OpenAiTextModel', () => {
  const model = (client: OpenAI) =>
    new OpenAiTextModel({ apiKey: 'test', model: 'gpt-4.1-mini', client });

  it('streams text in order and reports usage', async () => {
    const { client, calls } = fakeOpenAi([
      openAiText('Sorry '),
      openAiText('to hear '),
      openAiText('that.'),
      openAiFinish('stop'),
      openAiUsage,
    ]);
    const events = await collect(model(client).stream(request()));

    expect(events).toEqual([
      { type: 'text', text: 'Sorry ' },
      { type: 'text', text: 'to hear ' },
      { type: 'text', text: 'that.' },
      { type: 'usage', inputTokens: 1200, cachedInputTokens: 1024, outputTokens: 40 },
    ]);
    expect(calls[0]!.body).toMatchObject({
      model: 'gpt-4.1-mini',
      stream: true,
      stream_options: { include_usage: true },
      max_completion_tokens: 300,
      messages: [
        { role: 'system', content: 'You are the receptionist.' },
        { role: 'user', content: 'My car broke down on Main Street.' },
      ],
      tools: [{ type: 'function', function: { name: 'save_details', parameters: SAVE_TOOL.parameters } }],
    });
    expect(model(client).name).toBe('openai:gpt-4.1-mini');
  });

  it('emits a tool call split across deltas once, whole, after the text', async () => {
    const { client } = fakeOpenAi([
      openAiText('Got it.'),
      openAiTool(0, { id: 'call_1', name: 'save_details', arguments: '' }),
      openAiTool(0, { arguments: '{"loca' }),
      openAiTool(0, { arguments: 'tion":"Main ' }),
      openAiTool(0, { arguments: 'Street"}' }),
      openAiFinish('tool_calls'),
      openAiUsage,
    ]);
    const events = await collect(model(client).stream(request()));

    expect(events.filter((event) => event.type === 'tool')).toEqual([
      { type: 'tool', id: 'call_1', name: 'save_details', arguments: '{"location":"Main Street"}' },
    ]);
    expect(events.map((event) => event.type)).toEqual(['text', 'tool', 'usage']);
  });

  it('leaves tools out of the request when there are none', async () => {
    const { client, calls } = fakeOpenAi([openAiText('Hello.'), openAiFinish('stop')]);
    await collect(model(client).stream(request({ tools: [] })));
    expect(calls[0]!.body).not.toHaveProperty('tools');
  });

  it('ends without throwing when aborted, and passes the signal on', async () => {
    const controller = new AbortController();
    const { client, calls } = fakeOpenAi([
      openAiText('One '),
      openAiText('two '),
      openAiTool(0, { id: 'call_1', name: 'save_details', arguments: '{"loc' }),
      openAiFinish('tool_calls'),
    ]);
    const events: TextModelEvent[] = [];
    for await (const event of model(client).stream(request({ signal: controller.signal }))) {
      events.push(event);
      controller.abort();
    }
    expect(events).toEqual([{ type: 'text', text: 'One ' }]);
    expect(calls[0]!.options?.signal).toBe(controller.signal);
  });

  it('throws a failed request from the iterator', async () => {
    const { client } = fakeOpenAi([], new Error('401 Incorrect API key'));
    await expect(collect(model(client).stream(request()))).rejects.toThrow('401 Incorrect API key');
  });
});

const anthropicStart = {
  type: 'message_start',
  message: {
    usage: { input_tokens: 20, cache_creation_input_tokens: 0, cache_read_input_tokens: 1500, output_tokens: 1 },
  },
};
const anthropicStop = [
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 35, input_tokens: null, cache_creation_input_tokens: null, cache_read_input_tokens: null } },
  { type: 'message_stop' },
];
const textBlock = (index: number, pieces: string[]) => [
  { type: 'content_block_start', index, content_block: { type: 'text', text: '' } },
  ...pieces.map((text) => ({ type: 'content_block_delta', index, delta: { type: 'text_delta', text } })),
  { type: 'content_block_stop', index },
];
const toolBlock = (index: number, pieces: string[]) => [
  { type: 'content_block_start', index, content_block: { type: 'tool_use', id: 'toolu_1', name: 'save_details', input: {} } },
  ...pieces.map((partial_json) => ({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json } })),
  { type: 'content_block_stop', index },
];

describe('AnthropicTextModel', () => {
  const model = (client: Anthropic) =>
    new AnthropicTextModel({ apiKey: 'test', model: 'claude-haiku-5-5', client });

  it('streams text in order, reports usage, and caches the system prompt', async () => {
    const { client, calls } = fakeAnthropic([
      anthropicStart,
      ...textBlock(0, ['Sorry ', 'to hear ', 'that.']),
      ...anthropicStop,
    ]);
    const events = await collect(model(client).stream(request()));

    expect(events).toEqual([
      { type: 'text', text: 'Sorry ' },
      { type: 'text', text: 'to hear ' },
      { type: 'text', text: 'that.' },
      { type: 'usage', inputTokens: 1520, cachedInputTokens: 1500, outputTokens: 35 },
    ]);
    expect(calls[0]!.body).toMatchObject({
      model: 'claude-haiku-5-5',
      max_tokens: 300,
      stream: true,
      system: [{ type: 'text', text: 'You are the receptionist.', cache_control: { type: 'ephemeral' } }],
      messages: [{ role: 'user', content: 'My car broke down on Main Street.' }],
      tools: [{ name: 'save_details', input_schema: SAVE_TOOL.parameters }],
    });
    expect(model(client).name).toBe('anthropic:claude-haiku-5-5');
  });

  it('emits text and a tool call split across deltas, the tool once and whole', async () => {
    const { client } = fakeAnthropic([
      anthropicStart,
      ...textBlock(0, ['Got it.']),
      ...toolBlock(1, ['{"loca', 'tion":"Main ', 'Street"}']),
      ...anthropicStop,
    ]);
    const events = await collect(model(client).stream(request()));

    expect(events.filter((event) => event.type === 'tool')).toEqual([
      { type: 'tool', id: 'toolu_1', name: 'save_details', arguments: '{"location":"Main Street"}' },
    ]);
    expect(events.map((event) => event.type)).toEqual(['text', 'tool', 'usage']);
  });

  it('sends a tool call with no input deltas as an empty object', async () => {
    const { client } = fakeAnthropic([anthropicStart, ...toolBlock(0, []), ...anthropicStop]);
    const events = await collect(model(client).stream(request()));
    expect(events[0]).toEqual({ type: 'tool', id: 'toolu_1', name: 'save_details', arguments: '{}' });
  });

  it('leaves tools out of the request when there are none', async () => {
    const { client, calls } = fakeAnthropic([anthropicStart, ...textBlock(0, ['Hello.']), ...anthropicStop]);
    await collect(model(client).stream(request({ tools: [] })));
    expect(calls[0]!.body).not.toHaveProperty('tools');
  });

  it('ends without throwing when aborted, and passes the signal on', async () => {
    const controller = new AbortController();
    const { client, calls } = fakeAnthropic([
      anthropicStart,
      ...textBlock(0, ['One ', 'two ']),
      ...toolBlock(1, ['{"loc']),
      ...anthropicStop,
    ]);
    const events: TextModelEvent[] = [];
    for await (const event of model(client).stream(request({ signal: controller.signal }))) {
      events.push(event);
      controller.abort();
    }
    expect(events).toEqual([{ type: 'text', text: 'One ' }]);
    expect(calls[0]!.options?.signal).toBe(controller.signal);
  });

  it('throws a failed request from the iterator', async () => {
    const { client } = fakeAnthropic([], new Error('529 Overloaded'));
    await expect(collect(model(client).stream(request()))).rejects.toThrow('529 Overloaded');
  });
});

describe('createTextModel', () => {
  it('builds the chosen provider with its default model', () => {
    expect(createTextModel({ provider: 'openai', openaiApiKey: 'k' }).name).toBe('openai:gpt-5.4-mini');
    expect(createTextModel({ provider: 'anthropic', anthropicApiKey: 'k' }).name).toBe(
      'anthropic:claude-haiku-5-5',
    );
  });

  it('throws when the chosen provider has no key', () => {
    expect(() => createTextModel({ provider: 'anthropic', openaiApiKey: 'k' })).toThrow(/Anthropic API key/);
    expect(() => createTextModel({ provider: 'openai' })).toThrow(/OpenAI API key/);
  });

  it('reads the provider setting, openai when unset', () => {
    expect(readTextModelProvider(undefined)).toBe('openai');
    expect(readTextModelProvider(' Anthropic ')).toBe('anthropic');
    expect(() => readTextModelProvider('gemini')).toThrow(/openai.*anthropic/);
    expect(readTextModelProvider('OpenRouter')).toBe('openrouter');
  });

  it('reaches OpenRouter with its own key, the model named with its maker', () => {
    expect(createTextModel({ provider: 'openrouter', openrouterApiKey: 'k', openaiModel: 'gpt-5.4-nano' }).name).toBe('openai:openai/gpt-5.4-nano');
    expect(createTextModel({ provider: 'openrouter', openrouterApiKey: 'k', openaiModel: 'claude-haiku-5-5' }).name).toBe('openai:anthropic/claude-haiku-5.5');
    expect(createTextModel({ provider: 'openrouter', openrouterApiKey: 'k', openaiModel: 'anthropic/claude-haiku-5.5' }).name).toBe('openai:anthropic/claude-haiku-5.5');
    expect(() => createTextModel({ provider: 'openrouter', openaiApiKey: 'k' })).toThrow(/OPENROUTER_API_KEY/);
  });
});
