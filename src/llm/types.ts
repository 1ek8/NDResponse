export type LlmRole = 'system' | 'user' | 'assistant';

export interface LlmChatMessage {
  role: LlmRole;
  content: string;
}

export interface LlmCompletionRequest {
  messages: LlmChatMessage[];
  temperature?: number;
  maxTokens?: number;
  responseFormat?: 'text' | 'json';
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Stable routing session for providers that require it (e.g. OpenCode Go). */
  sessionId?: string;
}

export interface LlmUsage {
  promptTokens: number;
  completionTokens: number;
}

export interface LlmCompletion {
  text: string;
  usage: LlmUsage;
  provider: string;
  model: string;
}

export interface LlmProvider {
  readonly name: string;
  readonly model: string;
  complete(request: LlmCompletionRequest): Promise<LlmCompletion>;
}

export interface LlmCallRequest extends LlmCompletionRequest {
  purpose?: string;
  conversationId?: string;
}

export interface LlmCallTrace {
  conversationId?: string;
  purpose: string;
  provider: string;
  model: string;
  promptRedacted: LlmChatMessage[];
  responseRedacted: string;
  promptTokens: number;
  completionTokens: number;
  costInr: number;
  latencyMs: number;
  guardrailStatus: string;
  createdAt: string;
}

export interface LlmFetchInit {
  method: 'POST';
  headers: Record<string, string>;
  body: string;
  signal: AbortSignal;
}

export type LlmFetch = (url: string, init: LlmFetchInit) => Promise<Response>;
