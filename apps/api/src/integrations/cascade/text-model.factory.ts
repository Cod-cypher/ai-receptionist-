/**
 * Builds the cascade pipeline's text model from settings, so which provider
 * answers is a matter of CASCADE_TEXT_MODEL and a key, not of code.
 */

import { AnthropicTextModel } from './anthropic-text-model';
import { OpenAiTextModel } from './openai-text-model';
import type { TextModel, TextModelProvider } from './text-model';

/** Measured 3 December 2026 (docs/cascade-build-log.md): of the OpenAI models, the one that saves right most often, at a first sentence in under a second. */
export const DEFAULT_OPENAI_TEXT_MODEL = 'gpt-5.4-mini';
export const DEFAULT_ANTHROPIC_TEXT_MODEL = 'claude-haiku-5-5';

export interface CreateTextModelOptions {
  provider: TextModelProvider;
  openaiApiKey?: string;
  anthropicApiKey?: string;
  openaiModel?: string;
  anthropicModel?: string;
}

/** Throws when the chosen provider has no key: better at start-up than on the first call. */
export function createTextModel(options: CreateTextModelOptions): TextModel {
  if (options.provider === 'anthropic') {
    if (!options.anthropicApiKey) {
      throw new Error(
        'CASCADE_TEXT_MODEL is anthropic, but no Anthropic API key is set (ANTHROPIC_API_KEY).',
      );
    }
    return new AnthropicTextModel({
      apiKey: options.anthropicApiKey,
      model: options.anthropicModel || DEFAULT_ANTHROPIC_TEXT_MODEL,
    });
  }

  if (!options.openaiApiKey) {
    throw new Error('CASCADE_TEXT_MODEL is openai, but no OpenAI API key is set (OPENAI_API_KEY).');
  }
  return new OpenAiTextModel({
    apiKey: options.openaiApiKey,
    model: options.openaiModel || DEFAULT_OPENAI_TEXT_MODEL,
  });
}

/** Reads CASCADE_TEXT_MODEL. Unset means openai; a value that names neither provider is an error, not a silent default. */
export function readTextModelProvider(value: string | undefined): TextModelProvider {
  const normalised = value?.trim().toLowerCase();
  if (!normalised) return 'openai';
  if (normalised === 'openai' || normalised === 'anthropic') return normalised;
  throw new Error(`CASCADE_TEXT_MODEL must be "openai" or "anthropic", not "${value}".`);
}
