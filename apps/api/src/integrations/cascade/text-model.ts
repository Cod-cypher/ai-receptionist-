/**
 * The text model of the cascade pipeline (VOICE_PIPELINE=cascade): one call
 * per caller turn, which streams the words of the reply and may also call
 * tools. Never forced to call one. Behind one interface, so the provider is a
 * setting (CASCADE_TEXT_MODEL).
 */

/** The text model that writes what the cascade pipeline says (`TextModel`): fast, given no tools. */
export const CASCADE_TEXT_MODEL = Symbol('CASCADE_TEXT_MODEL');
/** The text model that reads the details from the caller's words (`TextModel`): reliable, tools only, no prose. */
export const CASCADE_EXTRACT_MODEL = Symbol('CASCADE_EXTRACT_MODEL');
/** The lead model of the model-led mode (CASCADE_LEAD=model): it writes the whole reply on every caller turn. */
export const CASCADE_LEAD_MODEL = Symbol('CASCADE_LEAD_MODEL');
/** The model that words a reaction (CASCADE_REACT_MODEL); null when the reply model does. */
export const CASCADE_REACT_MODEL = Symbol('CASCADE_REACT_MODEL');
/** The model that looks over a call after it, with no one waiting. */
export const CASCADE_CHECK_MODEL = Symbol('CASCADE_CHECK_MODEL');

/** One entry of the conversation as the model is given it. */
export type ChatMessage =
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string };

/** A tool the model may call: its name, what it is for, and its arguments as JSON Schema. */
export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface TextModelRequest {
  /**
   * The instructions, the same, byte for byte, on every turn of a call and
   * every call: what a provider's prompt cache keys on.
   */
  system: string;
  /** The conversation so far, oldest first. The last is a `user` entry: the state note and what the caller just said. */
  messages: ChatMessage[];
  /** May be empty: then the model only speaks. */
  tools: ToolSpec[];
  /** The most tokens the reply may run to. */
  maxTokens: number;
  /** The reply must be a tool call, with no words before it. Anthropic's models only; the others do it unasked. */
  mustCall?: boolean;
  /** Aborted: the model is to stop, and the stream to end, at once. */
  signal?: AbortSignal;
}

/** What comes of a request, as it comes. */
export type TextModelEvent =
  /** More of the spoken reply's text. */
  | { type: 'text'; text: string }
  /** A whole tool call: its arguments are the JSON text the model wrote, unchecked. */
  | { type: 'tool'; id: string; name: string; arguments: string }
  /** What the request cost, once known: tokens in (of them, read from the cache) and out. */
  | { type: 'usage'; inputTokens: number; cachedInputTokens: number; outputTokens: number };

export interface TextModel {
  /** Which provider and model, for the journal: "openai:gpt-4.1-mini". */
  readonly name: string;
  /**
   * Streams the reply to `request`. Ends when the model is done, or the
   * request is aborted. Throws for a request that fails (the provider refused
   * it, or could not be reached): what was streamed before then stands.
   */
  stream(request: TextModelRequest): AsyncIterable<TextModelEvent>;
  /** Opens the connection to the provider ahead of the first request, for next to nothing. Optional. */
  warm?(): Promise<void>;
}

/** Which provider the cascade pipeline's text model is (CASCADE_TEXT_MODEL). */
/** openrouter: OpenAI's wire format through https://openrouter.ai, with OPENROUTER_API_KEY; models named with their maker. */
export type TextModelProvider = 'openai' | 'anthropic' | 'openrouter';
