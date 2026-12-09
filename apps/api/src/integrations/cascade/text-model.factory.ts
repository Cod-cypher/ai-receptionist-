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
/** The words said: the fastest first sentence measured on 3 December 2026 (701 ms median), with no tools to get wrong. */
export const DEFAULT_REPLY_MODEL = 'gpt-5.4-nano';
/** The details read: the model that saved right most often (18 of 20), off the speech path. */
export const DEFAULT_EXTRACT_MODEL = DEFAULT_OPENAI_TEXT_MODEL;
/** Model-led mode (CASCADE_LEAD=model): the model that writes every reply, when CASCADE_LEAD_MODEL names none. */
export const DEFAULT_LEAD_MODEL = 'gpt-5.4-mini';

export const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';

export interface CreateTextModelOptions {
  provider: TextModelProvider;
  openaiApiKey?: string;
  anthropicApiKey?: string;
  openrouterApiKey?: string;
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

  if (options.provider === 'openrouter') {
    if (!options.openrouterApiKey) throw new Error('CASCADE_TEXT_MODEL is openrouter, but no OpenRouter API key is set (OPENROUTER_API_KEY).');
    return new OpenAiTextModel({ apiKey: options.openrouterApiKey, model: routedName(options.openaiModel || DEFAULT_OPENAI_TEXT_MODEL), baseURL: OPENROUTER_BASE_URL });
  }

  if (!options.openaiApiKey) {
    throw new Error('CASCADE_TEXT_MODEL is openai, but no OpenAI API key is set (OPENAI_API_KEY).');
  }
  return new OpenAiTextModel({
    apiKey: options.openaiApiKey,
    model: options.openaiModel || DEFAULT_OPENAI_TEXT_MODEL,
  });
}

/** OpenRouter names a model with its maker: "gpt-5.4-nano" is "openai/gpt-5.4-nano", "claude-haiku-5-5" is "anthropic/claude-haiku-5.5". */
export function routedName(model: string): string {
  if (model.includes('/')) return model;
  const claude = /^claude-(.+)-(\d+)-(\d+)$/.exec(model);
  if (claude) return `anthropic/claude-${claude[1]}-${claude[2]}.${claude[3]}`;
  // Already written with its dot ("claude-haiku-5.5").
  if (model.startsWith('claude-')) return `anthropic/${model}`;
  return `openai/${model}`;
}

export interface CascadeModelSettings {
  provider: TextModelProvider;
  openaiApiKey?: string;
  anthropicApiKey?: string;
  openrouterApiKey?: string;
  /** CASCADE_REPLY_MODEL. */
  replyModel?: string;
  /** CASCADE_EXTRACT_MODEL; CASCADE_OPENAI_MODEL / CASCADE_ANTHROPIC_MODEL before it, which named the one model of the first build. */
  extractModel?: string;
  /** CASCADE_LEAD_MODEL. */
  leadModel?: string;
  openaiModel?: string;
  anthropicModel?: string;
}

/**
 * The two models of the cascade path, on the chosen provider: one writes
 * what is said (no tools), the other reads the details (tools only). On
 * Anthropic both default to its one fast model.
 */
export function createCascadeModels(settings: CascadeModelSettings): { reply: TextModel; extract: TextModel; lead: TextModel } {
  const anthropic = settings.provider === 'anthropic';
  const reply = settings.replyModel || (anthropic ? DEFAULT_ANTHROPIC_TEXT_MODEL : DEFAULT_REPLY_MODEL);
  const extract = settings.extractModel || (anthropic ? settings.anthropicModel : settings.openaiModel) || (anthropic ? DEFAULT_ANTHROPIC_TEXT_MODEL : DEFAULT_EXTRACT_MODEL);
  const make = (model: string) =>
    createTextModel({ provider: settings.provider, openaiApiKey: settings.openaiApiKey, anthropicApiKey: settings.anthropicApiKey, openrouterApiKey: settings.openrouterApiKey, ...(anthropic ? { anthropicModel: model } : { openaiModel: model }) });
  // On OpenRouter any maker's model can lead; on a single provider, one of its own.
  const lead = settings.leadModel || (anthropic ? DEFAULT_ANTHROPIC_TEXT_MODEL : DEFAULT_LEAD_MODEL);
  const makeLead = () =>
    settings.provider === 'openrouter'
      ? createTextModel({ provider: 'openrouter', openrouterApiKey: settings.openrouterApiKey, openaiModel: lead })
      : make(lead);
  return { reply: make(reply), extract: make(extract), lead: makeLead() };
}

/** Reads CASCADE_TEXT_MODEL. Unset means openai; a value that names neither provider is an error, not a silent default. */
export function readTextModelProvider(value: string | undefined): TextModelProvider {
  const normalised = value?.trim().toLowerCase();
  if (!normalised) return 'openai';
  if (normalised === 'openai' || normalised === 'anthropic' || normalised === 'openrouter') return normalised;
  throw new Error(`CASCADE_TEXT_MODEL must be "openai", "anthropic" or "openrouter", not "${value}".`);
}
