import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { calculateCostPerAgentResolved, calculateLlmCostInr } from '../src/lib/cost.js';
import {
  FakeLlmProvider,
  LlmAbortError,
  LlmConfigurationError,
  LlmGateway,
  LlmInvalidResponseError,
  LlmJsonError,
  LlmProviderError,
  LlmSpendCapError,
  LlmTimeoutError,
  LlmValidationError,
  OPENCODE_INFERENCE_BASE_URL,
  OpenAiCompatibleProvider,
  createLlmProviderFromConfig,
  type LlmCallTrace,
  type LlmCompletion,
  type LlmFetch,
} from '../src/llm/index.js';

const LLM_BASE = 'https://llm.unit.test/v1';
const LLM_KEY = 'unit-test-llm-key-not-real';
const MODEL = 'deepseek-v4.1-flash';

interface RecordedLlmCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
  signal: AbortSignal;
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function textResponse(body: string, status: number, headers: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/plain', ...headers },
  });
}

function createFakeLlmFetch(handler: (call: RecordedLlmCall) => Response | Promise<Response>) {
  const calls: RecordedLlmCall[] = [];
  const fetchImpl: LlmFetch = async (url, init) => {
    const call: RecordedLlmCall = {
      url,
      method: init.method,
      headers: { ...init.headers },
      body: JSON.parse(init.body) as unknown,
      signal: init.signal,
    };
    calls.push(call);
    return handler(call);
  };
  return { fetchImpl, calls };
}

function completion(text: string, overrides: Partial<LlmCompletion> = {}): LlmCompletion {
  return {
    text,
    usage: { promptTokens: 1000, completionTokens: 200 },
    provider: 'fake',
    model: MODEL,
    ...overrides,
  };
}

async function captureError(action: () => Promise<unknown>): Promise<unknown> {
  try {
    await action();
  } catch (error) {
    return error;
  }
  throw new Error('Expected action to throw');
}

describe('cost meter', () => {
  it('computes INR token costs from the model price table and a conservative fallback', () => {
    const cheap = calculateLlmCostInr(MODEL, { promptTokens: 1_000_000, completionTokens: 1_000_000 });
    expect(cheap).toBeCloseTo(10.2 + 40.8, 4);
    expect(calculateLlmCostInr('unknown-model', { promptTokens: 1_000_000, completionTokens: 1_000_000 })).toBeGreaterThan(cheap);
    expect(calculateLlmCostInr('fake', { promptTokens: 5000, completionTokens: 5000 })).toBe(0);
    expect(() => calculateLlmCostInr(MODEL, { promptTokens: -1, completionTokens: 0 })).toThrow(RangeError);
  });

  it('reports LLM-only and loaded cost per agent-resolved shipment separately', () => {
    const result = calculateCostPerAgentResolved({
      totalLlmCostInr: 30,
      conversationCount: 10,
      agentResolvedCount: 5,
      infraCostPerConversationInr: 2,
    });
    expect(result).toEqual({
      llmOnlyInr: 6,
      loadedInr: 10,
      infraAssumptionInr: 20,
      agentResolvedCount: 5,
    });
    expect(
      calculateCostPerAgentResolved({
        totalLlmCostInr: 10,
        conversationCount: 3,
        agentResolvedCount: 0,
        infraCostPerConversationInr: 1,
      }),
    ).toEqual({ llmOnlyInr: null, loadedInr: null, infraAssumptionInr: 3, agentResolvedCount: 0 });
    expect(() =>
      calculateCostPerAgentResolved({ totalLlmCostInr: -1, conversationCount: 1, agentResolvedCount: 1 }),
    ).toThrow(RangeError);
  });
});

describe('OpenAiCompatibleProvider', () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('Real fetch must not be called in LLM unit tests');
    });
  });

  afterEach(() => {
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
    vi.restoreAllMocks();
  });

  it('sends a typed chat-completions request and parses content/model/usage', async () => {
    const { fetchImpl, calls } = createFakeLlmFetch(() =>
      jsonResponse({
        model: MODEL,
        choices: [{ message: { content: 'Hello from the model' } }],
        usage: { prompt_tokens: 1200, completion_tokens: 180 },
      }),
    );
    const provider = new OpenAiCompatibleProvider({
      providerName: 'opencode',
      baseUrl: `${LLM_BASE}/`,
      apiKey: LLM_KEY,
      model: MODEL,
      fetchImpl,
    });

    const result = await provider.complete({
      messages: [{ role: 'user', content: 'Say hello' }],
      temperature: 0.2,
      maxTokens: 64,
      responseFormat: 'json',
    });

    expect(result).toEqual({
      text: 'Hello from the model',
      usage: { promptTokens: 1200, completionTokens: 180 },
      provider: 'opencode',
      model: MODEL,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://llm.unit.test/v1/chat/completions');
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.headers.Authorization).toBe(`Bearer ${LLM_KEY}`);
    expect(calls[0]?.headers['Content-Type']).toBe('application/json');
    expect(calls[0]?.headers.Accept).toBe('application/json');
    expect(calls[0]?.body).toEqual({
      model: MODEL,
      messages: [{ role: 'user', content: 'Say hello' }],
      temperature: 0.2,
      max_tokens: 64,
      response_format: { type: 'json_object' },
    });
  });

  it('defaults opencode to the Go endpoint and sends stable session routing headers', async () => {
    const { fetchImpl, calls } = createFakeLlmFetch(() =>
      jsonResponse({
        model: MODEL,
        choices: [{ message: { content: '{"intent":"other"}' } }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }),
    );
    const provider = createLlmProviderFromConfig(
      {
        LLM_PROVIDER: 'opencode',
        LLM_MODEL: 'deepseek-v4.1-flash',
        LLM_API_KEY: LLM_KEY,
        LLM_BASE_URL: undefined,
      },
      { fetchImpl },
    );
    await provider.complete({
      sessionId: 'conv-session-123',
      messages: [{ role: 'user', content: 'hello' }],
      responseFormat: 'json',
    });
    await provider.complete({ messages: [{ role: 'user', content: 'hello again' }] });
    expect(calls[0]?.url).toBe('https://opencode.ai/inference/go/openai/v1/chat/completions');
    expect(calls[0]?.headers['x-opencode-session']).toBe('conv-session-123');
    expect(calls[0]?.headers['User-Agent']).toMatch(/^NDResponse\//);
    expect(calls[1]?.headers['x-opencode-session']).toEqual(expect.any(String));
    expect(calls[1]?.headers['x-opencode-session']?.length).toBeGreaterThan(8);
    expect(OPENCODE_INFERENCE_BASE_URL).toBe('https://opencode.ai/inference/openai/v1');
  });

  it('maps HTTP errors to typed provider errors without leaking keys or bodies', async () => {
    const cases: Array<{
      status: number;
      body: string;
      expectedCode: string;
      retryable: boolean;
    }> = [
      {
        status: 401,
        body: JSON.stringify({ error: { code: 'INVALID_KEY', message: `bad key ${LLM_KEY}` } }),
        expectedCode: 'PROVIDER',
        retryable: false,
      },
      {
        status: 429,
        body: JSON.stringify({ error: { code: 'RATE_LIMITED', message: 'Too many requests' } }),
        expectedCode: 'RATE_LIMITED',
        retryable: true,
      },
      {
        status: 503,
        body: JSON.stringify({ error: { code: 'UNAVAILABLE', message: 'Try later' } }),
        expectedCode: 'PROVIDER',
        retryable: true,
      },
    ];
    for (const testCase of cases) {
      const provider = new OpenAiCompatibleProvider({
        baseUrl: LLM_BASE,
        apiKey: LLM_KEY,
        model: MODEL,
        fetchImpl: createFakeLlmFetch(() => textResponse(testCase.body, testCase.status)).fetchImpl,
      });
      const error = (await captureError(() =>
        provider.complete({ messages: [{ role: 'user', content: 'Hi' }] }),
      )) as LlmProviderError;
      expect(error).toBeInstanceOf(LlmProviderError);
      expect(error.status).toBe(testCase.status);
      expect(error.code).toBe(testCase.expectedCode);
      expect(error.retryable).toBe(testCase.retryable);
      expect(error.message).not.toContain(LLM_KEY);
      expect(error.serverMessage ?? '').not.toContain(LLM_KEY);
    }

    const nonJsonProvider = new OpenAiCompatibleProvider({
      baseUrl: LLM_BASE,
      apiKey: LLM_KEY,
      model: MODEL,
      fetchImpl: createFakeLlmFetch(() => textResponse('<html>raw-secret-body</html>', 502)).fetchImpl,
    });
    const error = (await captureError(() =>
      nonJsonProvider.complete({ messages: [{ role: 'user', content: 'Hi' }] }),
    )) as LlmProviderError;
    expect(error).toBeInstanceOf(LlmProviderError);
    expect(error.message).not.toContain('raw-secret-body');
  });

  it('maps timeout, abort, network, and invalid response failures', async () => {
    const hangingProvider = new OpenAiCompatibleProvider({
      baseUrl: LLM_BASE,
      apiKey: LLM_KEY,
      model: MODEL,
      timeoutMs: 20,
      fetchImpl: () => new Promise<Response>(() => undefined),
    });
    const timeout = await captureError(() =>
      hangingProvider.complete({ messages: [{ role: 'user', content: 'Hi' }] }),
    );
    expect(timeout).toBeInstanceOf(LlmTimeoutError);
    expect((timeout as LlmTimeoutError).retryable).toBe(true);

    const controller = new AbortController();
    controller.abort();
    const fetchImpl = createFakeLlmFetch(() => jsonResponse({}));
    const provider = new OpenAiCompatibleProvider({
      baseUrl: LLM_BASE,
      apiKey: LLM_KEY,
      model: MODEL,
      fetchImpl: fetchImpl.fetchImpl,
    });
    const aborted = await captureError(() =>
      provider.complete({ messages: [{ role: 'user', content: 'Hi' }], signal: controller.signal }),
    );
    expect(aborted).toBeInstanceOf(LlmAbortError);
    expect(fetchImpl.calls).toHaveLength(0);

    const networkProvider = new OpenAiCompatibleProvider({
      baseUrl: LLM_BASE,
      apiKey: LLM_KEY,
      model: MODEL,
      fetchImpl: createFakeLlmFetch(() => {
        throw new TypeError(`network failed with ${LLM_KEY}`);
      }).fetchImpl,
    });
    const network = (await captureError(() =>
      networkProvider.complete({ messages: [{ role: 'user', content: 'Hi' }] }),
    )) as LlmProviderError;
    expect(network).toBeInstanceOf(LlmProviderError);
    expect(network.retryable).toBe(true);
    expect(network.message).not.toContain(LLM_KEY);

    const invalidJsonProvider = new OpenAiCompatibleProvider({
      baseUrl: LLM_BASE,
      apiKey: LLM_KEY,
      model: MODEL,
      fetchImpl: createFakeLlmFetch(() => textResponse('not-json-secret', 200)).fetchImpl,
    });
    const invalidJson = (await captureError(() =>
      invalidJsonProvider.complete({ messages: [{ role: 'user', content: 'Hi' }] }),
    )) as LlmInvalidResponseError;
    expect(invalidJson).toBeInstanceOf(LlmInvalidResponseError);
    expect(invalidJson.message).not.toContain('not-json-secret');

    const wrongShapeProvider = new OpenAiCompatibleProvider({
      baseUrl: LLM_BASE,
      apiKey: LLM_KEY,
      model: MODEL,
      fetchImpl: createFakeLlmFetch(() => jsonResponse({ choices: [], secret: 'raw-secret' })).fetchImpl,
    });
    const invalidShape = (await captureError(() =>
      wrongShapeProvider.complete({ messages: [{ role: 'user', content: 'Hi' }] }),
    )) as LlmInvalidResponseError;
    expect(invalidShape).toBeInstanceOf(LlmInvalidResponseError);
    expect(invalidShape.message).not.toContain('raw-secret');
  });

  it('validates configuration', () => {
    const fetchImpl: LlmFetch = async () => jsonResponse({});
    const badConfigs = [
      { baseUrl: '', apiKey: LLM_KEY, model: MODEL },
      { baseUrl: 'not-a-url', apiKey: LLM_KEY, model: MODEL },
      { baseUrl: 'ftp://llm.unit.test', apiKey: LLM_KEY, model: MODEL },
      { baseUrl: 'https://user:pass@llm.unit.test', apiKey: LLM_KEY, model: MODEL },
      { baseUrl: LLM_BASE, apiKey: '', model: MODEL },
      { baseUrl: LLM_BASE, apiKey: ' bad key ', model: MODEL },
      { baseUrl: LLM_BASE, apiKey: LLM_KEY, model: '' },
      { baseUrl: LLM_BASE, apiKey: LLM_KEY, model: MODEL, timeoutMs: 0 },
      { baseUrl: LLM_BASE, apiKey: LLM_KEY, model: MODEL, timeoutMs: 200_000 },
    ];
    for (const config of badConfigs) {
      expect(() => new OpenAiCompatibleProvider({ ...config, fetchImpl }), JSON.stringify(config)).toThrow(
        LlmConfigurationError,
      );
    }
  });
});

describe('LLM provider factory', () => {
  it('builds fake/opencode providers from config and reports unsupported providers', () => {
    const fake = createLlmProviderFromConfig({
      LLM_PROVIDER: 'fake',
      LLM_MODEL: 'fake',
      LLM_API_KEY: undefined,
      LLM_BASE_URL: undefined,
    });
    expect(fake).toBeInstanceOf(FakeLlmProvider);

    expect(() =>
      createLlmProviderFromConfig({
        LLM_PROVIDER: 'opencode',
        LLM_MODEL: 'fake',
        LLM_API_KEY: undefined,
        LLM_BASE_URL: undefined,
      }),
    ).toThrow(LlmConfigurationError);

    const opencode = createLlmProviderFromConfig(
      {
        LLM_PROVIDER: 'opencode',
        LLM_MODEL: 'fake',
        LLM_API_KEY: LLM_KEY,
        LLM_BASE_URL: LLM_BASE,
      },
      { fetchImpl: async () => jsonResponse({}) },
    );
    expect(opencode).toBeInstanceOf(OpenAiCompatibleProvider);
    expect(opencode.name).toBe('opencode');
    expect(opencode.model).toBe(MODEL);
    expect(OPENCODE_INFERENCE_BASE_URL).toBe('https://opencode.ai/inference/openai/v1');

    expect(() =>
      createLlmProviderFromConfig({
        LLM_PROVIDER: 'anthropic',
        LLM_MODEL: 'claude',
        LLM_API_KEY: LLM_KEY,
        LLM_BASE_URL: undefined,
      }),
    ).toThrow(LlmConfigurationError);
  });
});

describe('LlmGateway', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('scrubs prompts and traces, computes cost, and calls onTrace', async () => {
    const fake = new FakeLlmProvider({
      model: MODEL,
      handler: () =>
        completion('Response for 9876543210 at Flat 4B, Green Park, New Delhi 110016', {
          usage: { promptTokens: 1000, completionTokens: 500 },
        }),
    });
    const traces: LlmCallTrace[] = [];
    const traceSink = vi.fn(async (trace: LlmCallTrace) => {
      traces.push(trace);
    });
    const gateway = new LlmGateway({
      provider: fake,
      spendCapInr: 100,
      onTrace: traceSink,
      now: () => new Date('2026-01-01T00:00:00.000Z'),
    });

    const result = await gateway.complete({
      conversationId: 'conv-1',
      purpose: 'reply',
      messages: [
        { role: 'system', content: 'You are a delivery assistant.' },
        { role: 'user', content: 'Call 98765 43210 at Flat 4B, Green Park, New Delhi 110016' },
      ],
    });

    expect(result.text).toContain('[PHONE_1]');
    const promptText = fake.requests[0]?.messages.map((message) => message.content).join('\n') ?? '';
    expect(promptText).not.toMatch(/9876543210|98765|43210|110016|Flat 4B|Green Park/);
    expect(promptText).toContain('[PHONE_1]');
    expect(promptText).toContain('[ADDR_1]');
    expect(result.costInr).toBe(calculateLlmCostInr(MODEL, { promptTokens: 1000, completionTokens: 500 }));
    expect(gateway.getSpentInr()).toBe(result.costInr);
    expect(traces).toHaveLength(1);
    expect(traceSink).toHaveBeenCalledTimes(1);
    const trace = traces[0];
    expect(trace).toMatchObject({
      conversationId: 'conv-1',
      purpose: 'reply',
      provider: 'fake',
      model: MODEL,
      promptTokens: 1000,
      completionTokens: 500,
      costInr: result.costInr,
      guardrailStatus: 'not_checked',
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    expect(trace?.responseRedacted).not.toMatch(/9876543210|Flat 4B/);
    expect(trace?.promptRedacted.map((message) => message.content).join('\n')).not.toMatch(/9876543210|Flat 4B/);
  });

  it('enforces the global spend cap before every provider call', async () => {
    const fake = new FakeLlmProvider({
      model: MODEL,
      handler: () =>
        completion('ok', { usage: { promptTokens: 100_000, completionTokens: 100_000 } }),
    });
    const traces: LlmCallTrace[] = [];
    const gateway = new LlmGateway({
      provider: fake,
      spendCapInr: 1,
      onTrace: (trace) => {
        traces.push(trace);
      },
    });

    await gateway.complete({ messages: [{ role: 'user', content: 'first' }] });
    expect(gateway.getSpentInr()).toBeGreaterThan(1);

    const blocked = (await captureError(() =>
      gateway.complete({ messages: [{ role: 'user', content: 'second' }] }),
    )) as LlmSpendCapError;
    expect(blocked).toBeInstanceOf(LlmSpendCapError);
    expect(blocked.spentInr).toBe(gateway.getSpentInr());
    expect(blocked.capInr).toBe(1);
    expect(fake.requests).toHaveLength(1);
    expect(traces).toHaveLength(1);

    const zeroCapFake = new FakeLlmProvider({ model: 'fake' });
    const zeroCapGateway = new LlmGateway({ provider: zeroCapFake, spendCapInr: 0 });
    await expect(
      zeroCapGateway.complete({ messages: [{ role: 'user', content: 'blocked' }] }),
    ).rejects.toBeInstanceOf(LlmSpendCapError);
    expect(zeroCapFake.requests).toHaveLength(0);
  });

  it('parses and validates strict JSON responses with completeJson', async () => {
    const schema = z.object({ intent: z.enum(['confirm', 'change', 'unclear']) });
    const responses = ['```json\n{"intent":"confirm"}\n```', '{"intent":"maybe"}', 'not json'];
    let index = 0;
    const fake = new FakeLlmProvider({
      model: MODEL,
      handler: () => completion(responses[index++] ?? '{}'),
    });
    const gateway = new LlmGateway({ provider: fake, spendCapInr: 100 });

    const ok = await gateway.completeJson(schema, {
      purpose: 'intent',
      messages: [{ role: 'user', content: 'classify' }],
    });
    expect(ok.data).toEqual({ intent: 'confirm' });
    expect(fake.requests[0]?.responseFormat).toBe('json');

    const mismatch = await captureError(() =>
      gateway.completeJson(schema, { messages: [{ role: 'user', content: 'classify' }] }),
    );
    expect(mismatch).toBeInstanceOf(LlmJsonError);
    expect((mismatch as LlmJsonError).issues?.some((issue) => issue.startsWith('intent'))).toBe(true);

    const invalid = await captureError(() =>
      gateway.completeJson(schema, { messages: [{ role: 'user', content: 'classify' }] }),
    );
    expect(invalid).toBeInstanceOf(LlmJsonError);
  });

  it('validates requests and spend-cap configuration before calling the provider', async () => {
    const fake = new FakeLlmProvider();
    expect(() => new LlmGateway({ provider: fake, spendCapInr: -1 })).toThrow(LlmConfigurationError);
    const gateway = new LlmGateway({ provider: fake, spendCapInr: 10 });

    await expect(gateway.complete({ messages: [] })).rejects.toBeInstanceOf(LlmValidationError);
    await expect(
      gateway.complete({
        messages: [{ role: 'tool' as never, content: 'x' }],
      }),
    ).rejects.toBeInstanceOf(LlmValidationError);
    expect(fake.requests).toHaveLength(0);

    const logs = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await gateway.complete({ messages: [{ role: 'user', content: 'normal prompt' }] });
    expect(logs).not.toHaveBeenCalled();
    expect(errors).not.toHaveBeenCalled();
  });

  it('logs nothing containing the API key during provider failures', async () => {
    const logs = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const provider = new OpenAiCompatibleProvider({
      baseUrl: LLM_BASE,
      apiKey: LLM_KEY,
      model: MODEL,
      fetchImpl: createFakeLlmFetch(() =>
        jsonResponse({ error: { message: `bad key ${LLM_KEY}` } }, 401),
      ).fetchImpl,
    });
    const gateway = new LlmGateway({ provider, spendCapInr: 10 });
    await expect(
      gateway.complete({ messages: [{ role: 'user', content: 'hi' }] }),
    ).rejects.toBeInstanceOf(LlmProviderError);
    expect(logs).not.toHaveBeenCalled();
    expect(errors).not.toHaveBeenCalled();
  });
});
