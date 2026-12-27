import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { scrubString } from '../lib/redact.js';
import {
  LlmAbortError,
  LlmConfigurationError,
  LlmInvalidResponseError,
  LlmProviderError,
  LlmTimeoutError,
} from './errors.js';
import type {
  LlmCompletion,
  LlmCompletionRequest,
  LlmFetch,
  LlmFetchInit,
  LlmProvider,
} from './types.js';

export const OPENCODE_INFERENCE_BASE_URL = 'https://opencode.ai/inference/openai/v1';
/** OpenCode Go subscription endpoint (requires x-opencode-session header for routing). */
export const OPENCODE_GO_OPENAI_BASE_URL = 'https://opencode.ai/inference/go/openai/v1';
export const OPENAI_BASE_URL = 'https://api.openai.com/v1';

const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_TIMEOUT_MS = 120_000;

const openAiResponseSchema = z.looseObject({
  model: z.string().optional(),
  choices: z
    .array(
      z.looseObject({
        message: z.looseObject({
          content: z.string(),
        }),
      }),
    )
    .min(1),
  usage: z
    .looseObject({
      prompt_tokens: z.number().nonnegative().optional(),
      completion_tokens: z.number().nonnegative().optional(),
    })
    .optional(),
});

export interface OpenAiCompatibleProviderOptions {
  providerName?: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  fetchImpl?: LlmFetch;
  timeoutMs?: number;
  /** Send OpenCode Go routing headers (x-opencode-session + identifying User-Agent). */
  sendSessionHeaders?: boolean;
  defaultSessionId?: string;
  userAgent?: string;
}

const defaultFetch: LlmFetch = (url, init) => globalThis.fetch(url, init);

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sanitizeMessage(message: string | undefined, apiKey: string): string | undefined {
  if (message === undefined) return undefined;
  const scrubbed = scrubString(message).replaceAll(apiKey, '[REDACTED]').replace(/\s+/g, ' ').trim();
  return scrubbed.length > 0 ? scrubbed.slice(0, 200) : undefined;
}

function describeIssues(issues: readonly { path: PropertyKey[]; message: string }[]): string[] {
  return issues.map((issue) => {
    const path = issue.path.map(String).join('.');
    return `${path.length > 0 ? path : 'response'}: ${issue.message}`;
  });
}

/** OpenAI-compatible chat-completions provider (used for OpenCode Console and OpenAI). */
export class OpenAiCompatibleProvider implements LlmProvider {
  readonly name: string;
  readonly model: string;
  private readonly url: string;
  private readonly apiKey: string;
  private readonly fetchImpl: LlmFetch;
  private readonly timeoutMs: number;
  private readonly sendSessionHeaders: boolean;
  private readonly defaultSessionId: string;
  private readonly userAgent: string;

  constructor(options: OpenAiCompatibleProviderOptions) {
    if (typeof options.baseUrl !== 'string' || options.baseUrl.trim().length === 0) {
      throw new LlmConfigurationError('LLM baseUrl must be a non-empty http(s) URL');
    }
    let parsed: URL;
    try {
      parsed = new URL(options.baseUrl);
    } catch {
      throw new LlmConfigurationError('LLM baseUrl must be a valid http(s) URL');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new LlmConfigurationError('LLM baseUrl must use http or https');
    }
    if (parsed.username.length > 0 || parsed.password.length > 0) {
      throw new LlmConfigurationError('LLM baseUrl must not contain credentials');
    }
    if (
      typeof options.apiKey !== 'string' ||
      options.apiKey.trim().length === 0 ||
      options.apiKey.trim() !== options.apiKey ||
      /\s/.test(options.apiKey) ||
      hasControlCharacters(options.apiKey)
    ) {
      throw new LlmConfigurationError('LLM apiKey must be a non-empty string without whitespace or control characters');
    }
    if (typeof options.model !== 'string' || options.model.trim().length === 0) {
      throw new LlmConfigurationError('LLM model must be non-empty');
    }
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
      throw new LlmConfigurationError(`LLM timeoutMs must be an integer between 1 and ${MAX_TIMEOUT_MS}`);
    }

    this.name = options.providerName ?? 'openai';
    this.model = options.model;
    this.url = `${parsed.toString().replace(/\/+$/, '')}/chat/completions`;
    this.apiKey = options.apiKey;
    this.timeoutMs = timeoutMs;
    this.fetchImpl = options.fetchImpl ?? defaultFetch;
    this.sendSessionHeaders = options.sendSessionHeaders ?? false;
    this.defaultSessionId = options.defaultSessionId ?? `ndresponse-${randomUUID()}`;
    this.userAgent = options.userAgent ?? 'NDResponse/1.0';
  }

  async complete(request: LlmCompletionRequest): Promise<LlmCompletion> {
    const timeoutMs = request.timeoutMs ?? this.timeoutMs;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
      throw new LlmConfigurationError(`LLM timeoutMs must be an integer between 1 and ${MAX_TIMEOUT_MS}`);
    }
    if (request.signal?.aborted === true) throw new LlmAbortError();

    const payload: Record<string, unknown> = {
      model: this.model,
      messages: request.messages.map((message) => ({ role: message.role, content: message.content })),
    };
    if (request.temperature !== undefined) payload.temperature = request.temperature;
    if (request.maxTokens !== undefined) payload.max_tokens = request.maxTokens;
    if (request.responseFormat === 'json') payload.response_format = { type: 'json_object' };

    const controller = new AbortController();
    let timedOut = false;
    let rejectTimeout: (reason: unknown) => void = () => undefined;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      rejectTimeout = reject;
    });
    let rejectExternalAbort: (reason: unknown) => void = () => undefined;
    const abortPromise = new Promise<never>((_resolve, reject) => {
      rejectExternalAbort = reject;
    });
    const externalSignal = request.signal;
    const onExternalAbort = (): void => {
      controller.abort();
      rejectExternalAbort(new LlmAbortError());
    };
    if (externalSignal !== undefined) externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      rejectTimeout(new LlmTimeoutError(timeoutMs));
    }, timeoutMs);
    const race = async <T>(operation: Promise<T>): Promise<T> =>
      Promise.race([operation, timeoutPromise, abortPromise]);

    let response: Response;
    let rawText: string;
    try {
      const init: LlmFetchInit = {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
          ...(this.sendSessionHeaders
            ? {
                'User-Agent': this.userAgent,
                'x-opencode-session': request.sessionId ?? this.defaultSessionId,
              }
            : {}),
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      };
      response = await race(this.fetchImpl(this.url, init));
      rawText = await race(response.text());
    } catch (error) {
      if (error instanceof LlmTimeoutError || timedOut) throw new LlmTimeoutError(timeoutMs);
      if (error instanceof LlmAbortError || externalSignal?.aborted === true) throw new LlmAbortError();
      throw new LlmProviderError('LLM network request failed', { retryable: true });
    } finally {
      clearTimeout(timer);
      if (externalSignal !== undefined) externalSignal.removeEventListener('abort', onExternalAbort);
    }

    if (!response.ok) {
      let serverCode: string | undefined;
      let serverMessage: string | undefined;
      try {
        const parsed: unknown = JSON.parse(rawText) as unknown;
        if (isRecord(parsed) && isRecord(parsed.error)) {
          if (typeof parsed.error.code === 'string') serverCode = scrubString(parsed.error.code).slice(0, 80);
          if (typeof parsed.error.message === 'string') serverMessage = sanitizeMessage(parsed.error.message, this.apiKey);
        }
      } catch {
        // Ignore non-JSON error body; never include raw body in errors.
      }
      const detail = [serverCode, serverMessage].filter((part): part is string => part !== undefined).join(': ');
      const message =
        detail.length > 0
          ? `LLM request failed with status ${response.status}: ${detail}`
          : `LLM request failed with status ${response.status}`;
      const retryable = response.status === 429 || response.status >= 500;
      throw new LlmProviderError(message, {
        status: response.status,
        retryable,
        rateLimited: response.status === 429,
        serverCode,
        serverMessage,
      });
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText) as unknown;
    } catch {
      throw new LlmInvalidResponseError('LLM response was not valid JSON');
    }
    const parsed = openAiResponseSchema.safeParse(parsedJson);
    if (!parsed.success) {
      throw new LlmInvalidResponseError(
        'LLM response did not match the expected schema',
        describeIssues(parsed.error.issues),
      );
    }
    const content = parsed.data.choices[0]?.message.content;
    if (content === undefined) {
      throw new LlmInvalidResponseError('LLM response did not contain message content');
    }
    return {
      text: content,
      usage: {
        promptTokens: parsed.data.usage?.prompt_tokens ?? 0,
        completionTokens: parsed.data.usage?.completion_tokens ?? 0,
      },
      provider: this.name,
      model: parsed.data.model ?? this.model,
    };
  }
}
