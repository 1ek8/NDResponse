import type { z } from 'zod';
import { scrubString } from '../lib/redact.js';
import {
  TmsAbortError,
  TmsAuthError,
  TmsAuthMissingError,
  TmsConfigurationError,
  TmsConflictError,
  TmsHttpError,
  TmsNetworkError,
  TmsNotFoundError,
  TmsParseError,
  TmsRateLimitError,
  TmsServerError,
  TmsTimeoutError,
  TmsValidationError,
} from './errors.js';
import {
  addressUpdateInputSchema,
  awbSchema,
  createSandboxNdrInputSchema,
  createTenantInputSchema,
  createWebhookInputSchema,
  idempotencyKeySchema,
  listNdrParamsSchema,
  paymentModeInputSchema,
  pincodeSchema,
  reattemptInputSchema,
  rtoInputSchema,
  tmsNdrEventSchema,
  tmsNdrListResponseSchema,
  tmsPincodeResponseSchema,
  tmsShipmentMutationResponseSchema,
  tmsShipmentSchema,
  tmsTenantCreatedSchema,
  tmsWebhookResponseSchema,
  type AddressUpdateInput,
  type CreateSandboxNdrInput,
  type CreateTenantInput,
  type CreateWebhookInput,
  type ListNdrParams,
  type PaymentModeInput,
  type ReattemptInput,
  type RtoInput,
  type TmsClientOptions,
  type TmsFetch,
  type TmsFetchInit,
  type TmsNdrEvent,
  type TmsNdrListResponse,
  type TmsPincodeResponse,
  type TmsRequestOptions,
  type TmsShipment,
  type TmsShipmentMutationResponse,
  type TmsTenantCreated,
  type TmsWebhookResponse,
  type TmsWriteOptions,
} from './types.js';

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 300_000;
const MAX_ERROR_MESSAGE_LENGTH = 200;

const defaultFetch: TmsFetch = (url, init) => globalThis.fetch(url, init);

type HeaderMap = Record<string, string>;

interface ParsedServerError {
  serverCode?: string | undefined;
  serverMessage?: string | undefined;
}

interface InternalRequestOptions {
  method: 'GET' | 'POST';
  path: string;
  auth: boolean;
  body?: unknown;
  idempotencyKey?: string | undefined;
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
  responseSchema: z.ZodType;
}

function describeIssues(issues: readonly { path: PropertyKey[]; code: string; message: string }[]): string[] {
  return issues.map((issue) => {
    const path = issue.path.map(String).join('.');
    return `${path.length > 0 ? path : 'value'}: ${issue.message}`;
  });
}

function parseWithSchema<T>(schema: z.ZodType<T>, value: unknown, label: string): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new TmsValidationError(
      `Invalid ${label}: ${describeIssues(result.error.issues).join('; ')}`,
      { issues: describeIssues(result.error.issues) },
    );
  }
  return result.data;
}

function parseRetryAfterMs(value: string | null): number | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const timestamp = Date.parse(trimmed);
  if (!Number.isNaN(timestamp)) return Math.max(0, timestamp - Date.now());
  return undefined;
}

function sanitizeServerMessage(message: string | undefined, apiKey: string | undefined): string | undefined {
  if (message === undefined) return undefined;
  let sanitized = scrubString(message);
  if (apiKey !== undefined && apiKey.length > 0) {
    sanitized = sanitized.replaceAll(apiKey, '[REDACTED]');
  }
  sanitized = sanitized.replace(/\s+/g, ' ').trim();
  if (sanitized.length === 0) return undefined;
  return sanitized.slice(0, MAX_ERROR_MESSAGE_LENGTH);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseServerError(rawText: string, apiKey: string | undefined): ParsedServerError {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText) as unknown;
  } catch {
    return {};
  }
  if (!isRecord(parsed) || !isRecord(parsed.error)) return {};
  const code = typeof parsed.error.code === 'string' ? parsed.error.code : undefined;
  const message = typeof parsed.error.message === 'string' ? parsed.error.message : undefined;
  return {
    ...(code !== undefined ? { serverCode: scrubString(code).slice(0, 80) } : {}),
    ...(message !== undefined ? { serverMessage: sanitizeServerMessage(message, apiKey) } : {}),
  };
}

function httpErrorMessage(status: number, serverCode: string | undefined, serverMessage: string | undefined): string {
  const detail = [serverCode, serverMessage].filter((part): part is string => part !== undefined).join(': ');
  return detail.length > 0
    ? `TMS request failed with status ${status}: ${detail}`
    : `TMS request failed with status ${status}`;
}

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export class TmsClient {
  private readonly baseUrl: string;
  private readonly apiKey: string | undefined;
  private readonly fetchImpl: TmsFetch;
  private readonly timeoutMs: number;

  constructor(options: TmsClientOptions) {
    if (typeof options.baseUrl !== 'string' || options.baseUrl.trim() === '') {
      throw new TmsConfigurationError('TMS baseUrl must be a non-empty http(s) URL');
    }
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(options.baseUrl);
    } catch {
      throw new TmsConfigurationError('TMS baseUrl must be a valid http(s) URL');
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new TmsConfigurationError('TMS baseUrl must use http or https');
    }
    if (parsedUrl.username.length > 0 || parsedUrl.password.length > 0) {
      throw new TmsConfigurationError('TMS baseUrl must not contain credentials');
    }
    if (parsedUrl.search.length > 0 || parsedUrl.hash.length > 0) {
      throw new TmsConfigurationError('TMS baseUrl must not contain a query string or hash');
    }
    this.baseUrl = parsedUrl.toString().replace(/\/+$/, '');

    if (options.apiKey !== undefined) {
      if (
        typeof options.apiKey !== 'string' ||
        options.apiKey.trim().length === 0 ||
        options.apiKey.trim() !== options.apiKey ||
        /\s/.test(options.apiKey) ||
        hasControlCharacters(options.apiKey)
      ) {
        throw new TmsConfigurationError(
          'TMS apiKey must be a non-empty string without whitespace or control characters',
        );
      }
      this.apiKey = options.apiKey;
    } else {
      this.apiKey = undefined;
    }

    const configuredTimeout = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (
      typeof configuredTimeout !== 'number' ||
      !Number.isInteger(configuredTimeout) ||
      configuredTimeout < 1 ||
      configuredTimeout > MAX_TIMEOUT_MS
    ) {
      throw new TmsConfigurationError(
        `TMS timeoutMs must be an integer between 1 and ${MAX_TIMEOUT_MS}`,
      );
    }
    this.timeoutMs = configuredTimeout;
    this.fetchImpl = options.fetchImpl ?? defaultFetch;
  }

  // 1. POST /v1/sandbox/tenants — public sandbox tenant creation (no auth required)
  async createTenant(input: CreateTenantInput): Promise<TmsTenantCreated> {
    const body = parseWithSchema(createTenantInputSchema, input, 'createTenant input');
    return this.request({
      method: 'POST',
      path: '/v1/sandbox/tenants',
      auth: false,
      body,
      responseSchema: tmsTenantCreatedSchema,
    });
  }

  // 2. GET /v1/ndr?status=&page=&per_page=&awb=
  async listNdrEvents(
    params: ListNdrParams = {},
    options: TmsRequestOptions = {},
  ): Promise<TmsNdrListResponse> {
    const validated = parseWithSchema(listNdrParamsSchema, params, 'listNdrEvents params');
    const query = new URLSearchParams();
    if (validated.status !== undefined) query.set('status', validated.status);
    if (validated.page !== undefined) query.set('page', String(validated.page));
    if (validated.per_page !== undefined) query.set('per_page', String(validated.per_page));
    if (validated.awb !== undefined) query.set('awb', validated.awb);
    const queryString = query.toString();
    return this.request({
      method: 'GET',
      path: `/v1/ndr${queryString.length > 0 ? `?${queryString}` : ''}`,
      auth: true,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      responseSchema: tmsNdrListResponseSchema,
    });
  }

  // 3. GET /v1/shipments/{awb}
  async getShipment(awb: string, options: TmsRequestOptions = {}): Promise<TmsShipment> {
    const validAwb = parseWithSchema(awbSchema, awb, 'awb');
    return this.request({
      method: 'GET',
      path: `/v1/shipments/${encodeURIComponent(validAwb)}`,
      auth: true,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      responseSchema: tmsShipmentSchema,
    });
  }

  // 4. POST /v1/shipments/{awb}/reattempt
  async scheduleReattempt(
    awb: string,
    input: ReattemptInput,
    options: TmsWriteOptions,
  ): Promise<TmsShipmentMutationResponse> {
    const validAwb = parseWithSchema(awbSchema, awb, 'awb');
    const body = parseWithSchema(reattemptInputSchema, input, 'reattempt input');
    const write = this.validateWriteOptions(options);
    return this.request({
      method: 'POST',
      path: `/v1/shipments/${encodeURIComponent(validAwb)}/reattempt`,
      auth: true,
      body,
      idempotencyKey: write.idempotencyKey,
      timeoutMs: write.timeoutMs,
      signal: write.signal,
      responseSchema: tmsShipmentMutationResponseSchema,
    });
  }

  // 5. POST /v1/shipments/{awb}/address
  async updateAddress(
    awb: string,
    input: AddressUpdateInput,
    options: TmsWriteOptions,
  ): Promise<TmsShipmentMutationResponse> {
    const validAwb = parseWithSchema(awbSchema, awb, 'awb');
    const body = parseWithSchema(addressUpdateInputSchema, input, 'address update input');
    const write = this.validateWriteOptions(options);
    return this.request({
      method: 'POST',
      path: `/v1/shipments/${encodeURIComponent(validAwb)}/address`,
      auth: true,
      body,
      idempotencyKey: write.idempotencyKey,
      timeoutMs: write.timeoutMs,
      signal: write.signal,
      responseSchema: tmsShipmentMutationResponseSchema,
    });
  }

  // 6. POST /v1/shipments/{awb}/payment-mode
  async updatePaymentMode(
    awb: string,
    input: PaymentModeInput,
    options: TmsWriteOptions,
  ): Promise<TmsShipmentMutationResponse> {
    const validAwb = parseWithSchema(awbSchema, awb, 'awb');
    const body = parseWithSchema(paymentModeInputSchema, input, 'payment mode input');
    const write = this.validateWriteOptions(options);
    return this.request({
      method: 'POST',
      path: `/v1/shipments/${encodeURIComponent(validAwb)}/payment-mode`,
      auth: true,
      body,
      idempotencyKey: write.idempotencyKey,
      timeoutMs: write.timeoutMs,
      signal: write.signal,
      responseSchema: tmsShipmentMutationResponseSchema,
    });
  }

  // 7. POST /v1/shipments/{awb}/rto
  async markRto(
    awb: string,
    input: RtoInput,
    options: TmsWriteOptions,
  ): Promise<TmsShipmentMutationResponse> {
    const validAwb = parseWithSchema(awbSchema, awb, 'awb');
    const body = parseWithSchema(rtoInputSchema, input, 'rto input');
    const write = this.validateWriteOptions(options);
    return this.request({
      method: 'POST',
      path: `/v1/shipments/${encodeURIComponent(validAwb)}/rto`,
      auth: true,
      body,
      idempotencyKey: write.idempotencyKey,
      timeoutMs: write.timeoutMs,
      signal: write.signal,
      responseSchema: tmsShipmentMutationResponseSchema,
    });
  }

  // 8. POST /v1/shipments/{awb}/opt-out
  async optOut(awb: string, options: TmsWriteOptions): Promise<TmsShipmentMutationResponse> {
    const validAwb = parseWithSchema(awbSchema, awb, 'awb');
    const write = this.validateWriteOptions(options);
    return this.request({
      method: 'POST',
      path: `/v1/shipments/${encodeURIComponent(validAwb)}/opt-out`,
      auth: true,
      body: {},
      idempotencyKey: write.idempotencyKey,
      timeoutMs: write.timeoutMs,
      signal: write.signal,
      responseSchema: tmsShipmentMutationResponseSchema,
    });
  }

  // 9. GET /v1/pincodes/{pincode}
  async checkPincode(pincode: string, options: TmsRequestOptions = {}): Promise<TmsPincodeResponse> {
    const validPincode = parseWithSchema(pincodeSchema, pincode, 'pincode');
    return this.request({
      method: 'GET',
      path: `/v1/pincodes/${validPincode}`,
      auth: true,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      responseSchema: tmsPincodeResponseSchema,
    });
  }

  // 10. POST /v1/webhooks
  async createWebhook(
    input: CreateWebhookInput,
    options: TmsRequestOptions = {},
  ): Promise<TmsWebhookResponse> {
    const body = parseWithSchema(createWebhookInputSchema, input, 'webhook input');
    return this.request({
      method: 'POST',
      path: '/v1/webhooks',
      auth: true,
      body,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      responseSchema: tmsWebhookResponseSchema,
    });
  }

  // 11. POST /v1/sandbox/ndr
  async createSandboxNdr(
    input: CreateSandboxNdrInput,
    options: TmsRequestOptions = {},
  ): Promise<TmsNdrEvent> {
    const body = parseWithSchema(createSandboxNdrInputSchema, input, 'sandbox NDR input');
    return this.request({
      method: 'POST',
      path: '/v1/sandbox/ndr',
      auth: true,
      body,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      responseSchema: tmsNdrEventSchema,
    });
  }

  private validateWriteOptions(options: TmsWriteOptions): TmsWriteOptions {
    if (!isRecord(options)) {
      throw new TmsValidationError('write options with a stable idempotencyKey are required');
    }
    const idempotencyKey = parseWithSchema(idempotencyKeySchema, options.idempotencyKey, 'idempotencyKey');
    if (options.timeoutMs !== undefined && !this.isValidTimeout(options.timeoutMs)) {
      throw new TmsValidationError(`timeoutMs must be an integer between 1 and ${MAX_TIMEOUT_MS}`);
    }
    return {
      idempotencyKey,
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    };
  }

  private isValidTimeout(value: unknown): value is number {
    return (
      typeof value === 'number' &&
      Number.isInteger(value) &&
      value >= 1 &&
      value <= MAX_TIMEOUT_MS
    );
  }

  private async request<T>(options: InternalRequestOptions & { responseSchema: z.ZodType<T> }): Promise<T> {
    if (options.auth && this.apiKey === undefined) {
      throw new TmsAuthMissingError();
    }

    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    if (!this.isValidTimeout(timeoutMs)) {
      throw new TmsValidationError(`timeoutMs must be an integer between 1 and ${MAX_TIMEOUT_MS}`);
    }

    if (options.signal?.aborted === true) {
      throw new TmsAbortError();
    }

    const headers: HeaderMap = { Accept: 'application/json' };
    if (options.auth && this.apiKey !== undefined) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }
    if (options.idempotencyKey !== undefined) {
      headers['Idempotency-Key'] = options.idempotencyKey;
    }

    let body: string | undefined;
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.body);
    }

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
    const externalSignal = options.signal;
    const onExternalAbort = (): void => {
      controller.abort();
      rejectExternalAbort(new TmsAbortError());
    };
    if (externalSignal !== undefined) {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
      rejectTimeout(new TmsTimeoutError(timeoutMs));
    }, timeoutMs);
    const raceWithAbort = async <T>(operation: Promise<T>): Promise<T> =>
      Promise.race([operation, timeoutPromise, abortPromise]);

    let response: Response;
    let rawText: string;
    try {
      const init: TmsFetchInit = {
        method: options.method,
        headers,
        signal: controller.signal,
        ...(body !== undefined ? { body } : {}),
      };
      response = await raceWithAbort(this.fetchImpl(`${this.baseUrl}${options.path}`, init));
      rawText = await raceWithAbort(response.text());
    } catch (error) {
      if (error instanceof TmsTimeoutError || timedOut) throw new TmsTimeoutError(timeoutMs);
      if (error instanceof TmsAbortError || externalSignal?.aborted === true) throw new TmsAbortError();
      throw new TmsNetworkError();
    } finally {
      clearTimeout(timeout);
      if (externalSignal !== undefined) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    }

    if (!response.ok) {
      const server = parseServerError(rawText, this.apiKey);
      const message = httpErrorMessage(response.status, server.serverCode, server.serverMessage);
      if (response.status === 401 || response.status === 403) {
        throw new TmsAuthError(response.status, message, server);
      }
      if (response.status === 404) {
        throw new TmsNotFoundError(message, server);
      }
      if (response.status === 400 || response.status === 422) {
        throw new TmsValidationError(message, { ...server, status: response.status });
      }
      if (response.status === 409) {
        throw new TmsConflictError(message, server);
      }
      if (response.status === 429) {
        const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
        throw new TmsRateLimitError(message, {
          ...server,
          retryAfterMs,
        });
      }
      if (response.status >= 500) {
        throw new TmsServerError(response.status, message, server);
      }
      throw new TmsHttpError(response.status, message, server);
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText) as unknown;
    } catch {
      throw new TmsParseError(response.status, 'TMS response was not valid JSON');
    }
    const parsed = options.responseSchema.safeParse(parsedJson);
    if (!parsed.success) {
      throw new TmsParseError(
        response.status,
        'TMS response did not match the expected schema',
        describeIssues(parsed.error.issues),
      );
    }
    return parsed.data;
  }
}
