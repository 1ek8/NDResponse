import type { z } from 'zod';
import { calculateLlmCostInr } from '../lib/cost.js';
import { scrubString } from '../lib/redact.js';
import {
  LlmConfigurationError,
  LlmJsonError,
  LlmSpendCapError,
  LlmValidationError,
} from './errors.js';
import type {
  LlmCallRequest,
  LlmCallTrace,
  LlmChatMessage,
  LlmCompletion,
  LlmCompletionRequest,
  LlmProvider,
} from './types.js';

export interface LlmGatewayOptions {
  provider: LlmProvider;
  spendCapInr: number;
  onTrace?: (trace: LlmCallTrace) => void | Promise<void>;
  now?: () => Date;
}

export interface LlmCompletionResult extends LlmCompletion {
  costInr: number;
  latencyMs: number;
}

function validateMessages(messages: unknown): asserts messages is LlmChatMessage[] {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new LlmValidationError('LLM request requires at least one message');
  }
  for (const message of messages) {
    if (
      message === null ||
      typeof message !== 'object' ||
      !['system', 'user', 'assistant'].includes((message as { role?: string }).role ?? '') ||
      typeof (message as { content?: unknown }).content !== 'string'
    ) {
      throw new LlmValidationError('LLM messages must have a valid role and string content');
    }
  }
}

function redactMessages(messages: LlmChatMessage[]): LlmChatMessage[] {
  return messages.map((message) => ({ role: message.role, content: scrubString(message.content) }));
}

function parseJsonText(text: string): unknown {
  const trimmed = text.trim();
  const withoutFences = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  try {
    return JSON.parse(withoutFences) as unknown;
  } catch {
    throw new LlmJsonError('LLM response was not valid JSON');
  }
}

/**
 * LLM gateway: enforces the global spend cap before every provider call, scrubs prompts
 * and traces, computes INR cost, and records redacted traces. Raw PII must already be
 * masked by callers; the scrubString pass is a second safety layer, not the primary rule.
 */
export class LlmGateway {
  private readonly provider: LlmProvider;
  private readonly spendCapInr: number;
  private readonly onTrace: ((trace: LlmCallTrace) => void | Promise<void>) | undefined;
  private readonly now: () => Date;
  private readonly traces: LlmCallTrace[] = [];
  private spentInr = 0;

  constructor(options: LlmGatewayOptions) {
    if (typeof options.spendCapInr !== 'number' || !Number.isFinite(options.spendCapInr) || options.spendCapInr < 0) {
      throw new LlmConfigurationError('LLM spend cap must be a non-negative finite number');
    }
    this.provider = options.provider;
    this.spendCapInr = options.spendCapInr;
    this.onTrace = options.onTrace;
    this.now = options.now ?? (() => new Date());
  }

  getSpentInr(): number {
    return this.spentInr;
  }

  getSpendCapInr(): number {
    return this.spendCapInr;
  }

  isSpendCapReached(): boolean {
    return this.spentInr >= this.spendCapInr;
  }

  getTraces(): readonly LlmCallTrace[] {
    return this.traces;
  }

  async complete(request: LlmCallRequest): Promise<LlmCompletionResult> {
    if (this.spentInr >= this.spendCapInr) {
      throw new LlmSpendCapError(this.spentInr, this.spendCapInr);
    }
    validateMessages(request.messages);
    const redactedMessages = redactMessages(request.messages);
    const providerRequest: LlmCompletionRequest = {
      messages: redactedMessages,
      ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
      ...(request.maxTokens !== undefined ? { maxTokens: request.maxTokens } : {}),
      ...(request.responseFormat !== undefined ? { responseFormat: request.responseFormat } : {}),
      ...(request.sessionId !== undefined
        ? { sessionId: request.sessionId }
        : request.conversationId !== undefined
          ? { sessionId: request.conversationId }
          : {}),
      ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
      ...(request.signal !== undefined ? { signal: request.signal } : {}),
    };

    const started = Date.now();
    const completion = await this.provider.complete(providerRequest);
    const latencyMs = Math.max(0, Date.now() - started);
    const model = completion.model.length > 0 ? completion.model : this.provider.model;
    const safeText = scrubString(completion.text);
    const costInr = calculateLlmCostInr(model, completion.usage);
    this.spentInr = Number((this.spentInr + costInr).toFixed(6));

    const trace: LlmCallTrace = {
      ...(request.conversationId !== undefined ? { conversationId: request.conversationId } : {}),
      purpose: request.purpose ?? 'unspecified',
      provider: completion.provider,
      model,
      promptRedacted: redactedMessages,
      responseRedacted: safeText,
      promptTokens: completion.usage.promptTokens,
      completionTokens: completion.usage.completionTokens,
      costInr,
      latencyMs,
      guardrailStatus: 'not_checked',
      createdAt: this.now().toISOString(),
    };
    this.traces.push(trace);
    if (this.onTrace !== undefined) await this.onTrace(trace);

    return {
      ...completion,
      text: safeText,
      model,
      costInr,
      latencyMs,
    };
  }

  async completeJson<T>(
    schema: z.ZodType<T>,
    request: LlmCallRequest,
  ): Promise<{ data: T; completion: LlmCompletionResult; trace: LlmCallTrace }> {
    const completion = await this.complete({ ...request, responseFormat: 'json' });
    const parsed = parseJsonText(completion.text);
    const validated = schema.safeParse(parsed);
    if (!validated.success) {
      const issues = validated.error.issues.map((issue) => {
        const path = issue.path.map(String).join('.');
        return `${path.length > 0 ? path : 'value'}: ${issue.message}`;
      });
      throw new LlmJsonError('LLM JSON did not match the expected schema', issues);
    }
    const trace = this.traces[this.traces.length - 1];
    if (trace === undefined) throw new LlmJsonError('LLM trace missing');
    return { data: validated.data, completion, trace };
  }
}
