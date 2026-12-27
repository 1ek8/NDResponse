import type { LlmCompletion, LlmCompletionRequest, LlmProvider } from './types.js';

export type FakeLlmHandler = (
  request: LlmCompletionRequest,
  callIndex: number,
) => LlmCompletion | Promise<LlmCompletion>;

export interface FakeLlmProviderOptions {
  model?: string;
  handler?: FakeLlmHandler;
  defaultText?: string;
  defaultPromptTokens?: number;
  defaultCompletionTokens?: number;
}

function cloneRequest(request: LlmCompletionRequest): LlmCompletionRequest {
  return {
    messages: request.messages.map((message) => ({ role: message.role, content: message.content })),
    ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
    ...(request.maxTokens !== undefined ? { maxTokens: request.maxTokens } : {}),
    ...(request.responseFormat !== undefined ? { responseFormat: request.responseFormat } : {}),
    ...(request.sessionId !== undefined ? { sessionId: request.sessionId } : {}),
  };
}

/** Deterministic fake LLM used by unit/integration/offline-eval tests; never calls the network. */
export class FakeLlmProvider implements LlmProvider {
  readonly name = 'fake';
  readonly model: string;
  readonly requests: LlmCompletionRequest[] = [];
  private readonly handler: FakeLlmHandler | undefined;
  private readonly defaultText: string;
  private readonly defaultPromptTokens: number;
  private readonly defaultCompletionTokens: number;

  constructor(options: FakeLlmProviderOptions = {}) {
    this.model = options.model ?? 'fake';
    this.handler = options.handler;
    this.defaultText = options.defaultText ?? 'Okay.';
    this.defaultPromptTokens = options.defaultPromptTokens ?? 10;
    this.defaultCompletionTokens = options.defaultCompletionTokens ?? 5;
  }

  async complete(request: LlmCompletionRequest): Promise<LlmCompletion> {
    const copied = cloneRequest(request);
    const index = this.requests.length;
    this.requests.push(copied);
    if (this.handler !== undefined) {
      return this.handler(copied, index);
    }
    return {
      text: this.defaultText,
      usage: { promptTokens: this.defaultPromptTokens, completionTokens: this.defaultCompletionTokens },
      provider: this.name,
      model: this.model,
    };
  }
}
