import type { AppConfig } from '../config/env.js';
import { FakeLlmProvider } from './fake.js';
import { LlmConfigurationError } from './errors.js';
import { OPENAI_BASE_URL, OPENCODE_GO_OPENAI_BASE_URL, OpenAiCompatibleProvider } from './openai.js';
import type { LlmFetch, LlmProvider } from './types.js';

export interface CreateLlmProviderOptions {
  fetchImpl?: LlmFetch;
}

export function createLlmProviderFromConfig(
  config: Pick<AppConfig, 'LLM_PROVIDER' | 'LLM_MODEL' | 'LLM_API_KEY' | 'LLM_BASE_URL'>,
  options: CreateLlmProviderOptions = {},
): LlmProvider {
  if (config.LLM_PROVIDER === 'fake') {
    return new FakeLlmProvider({ model: config.LLM_MODEL });
  }
  if (config.LLM_PROVIDER === 'opencode' || config.LLM_PROVIDER === 'openai') {
    if (config.LLM_API_KEY === undefined || config.LLM_API_KEY.length === 0) {
      throw new LlmConfigurationError(`LLM_API_KEY is required for provider ${config.LLM_PROVIDER}`);
    }
    const baseUrl =
      config.LLM_BASE_URL ??
      (config.LLM_PROVIDER === 'opencode' ? OPENCODE_GO_OPENAI_BASE_URL : OPENAI_BASE_URL);
    const model =
      config.LLM_MODEL === 'fake'
        ? config.LLM_PROVIDER === 'opencode'
          ? 'deepseek-v4.1-flash'
          : 'gpt-5.4-mini'
        : config.LLM_MODEL;
    return new OpenAiCompatibleProvider({
      providerName: config.LLM_PROVIDER,
      baseUrl,
      apiKey: config.LLM_API_KEY,
      model,
      ...(config.LLM_PROVIDER === 'opencode' ? { sendSessionHeaders: true } : {}),
      ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    });
  }
  throw new LlmConfigurationError(`LLM provider "${config.LLM_PROVIDER}" is not implemented in this gateway`);
}
