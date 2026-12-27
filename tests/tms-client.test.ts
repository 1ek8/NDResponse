import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TmsAbortError,
  TmsAuthError,
  TmsAuthMissingError,
  TmsClient,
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
  type TmsFetch,
  type TmsNdrEvent,
  type TmsShipment,
  type TmsShipmentMutationResponse,
  type TmsWriteOptions,
} from '../src/tms/index.js';

const BASE_URL = 'https://tms.unit.test';
const API_KEY = 'unit-test-tms-key-not-real';

const sampleNdr: TmsNdrEvent = {
  ndr_id: 'NDR-TEST-1',
  awb: 'TESTAWB001',
  brand: 'TestBrand',
  reason_code: 'CUSTOMER_NOT_REACHABLE',
  courier_remark: 'Test remark',
  attempt_no: 1,
  attempted_at: '2026-01-01T00:00:00.000Z',
  payment_mode: 'COD',
  cod_amount: 499,
  customer: { name: 'Test Customer', phone: '0000000000', preferred_language: 'en' },
  address: { line1: '1 Test Street', city: 'Testville', pincode: '110001' },
  items: [{ sku: 'SKU-TEST-1', name: 'Test Item', qty: 1 }],
};

const sampleShipment: TmsShipment = {
  awb: 'TESTAWB001',
  brand: 'TestBrand',
  status: 'NDR',
  payment_mode: 'COD',
  cod_amount: 499,
  address: { line1: '1 Test Street', city: 'Testville', pincode: '110001' },
  next_attempt: null,
  opted_out: false,
  timeline: [{ at: '2026-01-01T00:00:00.000Z', event: 'DELIVERY_FAILED', detail: 'CUSTOMER_NOT_REACHABLE' }],
};

const sampleMutation: TmsShipmentMutationResponse = {
  awb: 'TESTAWB001',
  status: 'REATTEMPT_SCHEDULED',
  next_attempt: { date: '2026-01-02', slot: 'morning' },
  address: { line1: '1 Test Street', city: 'Testville', pincode: '110001' },
  payment_mode: 'COD',
  payment_link: null,
  opted_out: false,
};

interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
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

function createFakeFetch(handler: (call: RecordedCall) => Response | Promise<Response>) {
  const calls: RecordedCall[] = [];
  const fetchImpl: TmsFetch = async (url, init) => {
    const call: RecordedCall = {
      url,
      method: init.method,
      headers: { ...init.headers },
      signal: init.signal,
      ...(init.body !== undefined ? { body: init.body } : {}),
    };
    calls.push(call);
    return handler(call);
  };
  return { fetchImpl, calls };
}

function makeClient(fetchImpl: TmsFetch, overrides: { apiKey?: string; timeoutMs?: number } = {}): TmsClient {
  return new TmsClient({
    baseUrl: BASE_URL,
    apiKey: overrides.apiKey ?? API_KEY,
    fetchImpl,
    ...(overrides.timeoutMs !== undefined ? { timeoutMs: overrides.timeoutMs } : {}),
  });
}

const writeOptions: TmsWriteOptions = { idempotencyKey: 'caller-owned-key-123' };

async function captureError(action: () => Promise<unknown>): Promise<unknown> {
  try {
    await action();
  } catch (error) {
    return error;
  }
  throw new Error('Expected action to throw');
}

describe('TmsClient', () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('Real fetch must not be called in TMS client unit tests');
    });
  });

  afterEach(() => {
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
    vi.restoreAllMocks();
  });

  it('creates a sandbox tenant without auth and parses the typed response', async () => {
    const { fetchImpl, calls } = createFakeFetch(() =>
      jsonResponse({ tenant_id: 'tenant-test-1', api_key: 'issued-test-key', ndr_events: 2000 }, 201),
    );
    const client = new TmsClient({ baseUrl: BASE_URL, fetchImpl });

    const result = await client.createTenant({ name: 'Test Tenant' });

    expect(result).toEqual({ tenant_id: 'tenant-test-1', api_key: 'issued-test-key', ndr_events: 2000 });
    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call?.method).toBe('POST');
    expect(call?.url).toBe('https://tms.unit.test/v1/sandbox/tenants');
    expect(call?.headers.Authorization).toBeUndefined();
    expect(call?.headers['Idempotency-Key']).toBeUndefined();
    expect(call?.headers['Content-Type']).toBe('application/json');
    expect(call?.headers.Accept).toBe('application/json');
    expect(JSON.parse(call?.body ?? '')).toEqual({ name: 'Test Tenant' });
  });

  it('lists NDR events with typed filters, query encoding, and pagination fields', async () => {
    const { fetchImpl, calls } = createFakeFetch(() =>
      jsonResponse({ data: [sampleNdr], page: 1, per_page: 50, total: 2000, next_page: 2 }),
    );
    const client = makeClient(fetchImpl);

    const page = await client.listNdrEvents({ status: 'open', page: 1, per_page: 50 });

    expect(page.data).toHaveLength(1);
    expect(page.data[0]?.awb).toBe('TESTAWB001');
    expect(page.next_page).toBe(2);
    expect(calls[0]?.method).toBe('GET');
    expect(calls[0]?.url).toBe('https://tms.unit.test/v1/ndr?status=open&page=1&per_page=50');
    expect(calls[0]?.headers.Authorization).toBe(`Bearer ${API_KEY}`);
    expect(calls[0]?.headers['Content-Type']).toBeUndefined();
    expect(calls[0]?.body).toBeUndefined();

    await client.listNdrEvents({ awb: 'AWB 1/2' });
    const awbUrl = new URL(calls[1]?.url ?? '');
    expect(awbUrl.pathname).toBe('/v1/ndr');
    expect(awbUrl.searchParams.get('awb')).toBe('AWB 1/2');

    await client.listNdrEvents();
    expect(calls[2]?.url).toBe('https://tms.unit.test/v1/ndr');
  });

  it('gets a shipment and returns typed read-back fields, encoding the AWB path segment', async () => {
    const { fetchImpl, calls } = createFakeFetch(() => jsonResponse(sampleShipment));
    const client = makeClient(fetchImpl);

    const shipment = await client.getShipment('AWB/with space');

    expect(shipment).toEqual(sampleShipment);
    expect(calls[0]?.method).toBe('GET');
    expect(calls[0]?.url).toBe('https://tms.unit.test/v1/shipments/AWB%2Fwith%20space');
    expect(calls[0]?.headers.Authorization).toBe(`Bearer ${API_KEY}`);
  });

  const writeCases: Array<{
    name: string;
    endpoint: string;
    expectedBody: unknown;
    call: (client: TmsClient, options: TmsWriteOptions) => Promise<TmsShipmentMutationResponse>;
  }> = [
    {
      name: 'reattempt',
      endpoint: '/reattempt',
      expectedBody: { date: '2026-01-02', slot: 'morning', note: 'Caller note' },
      call: (client, options) =>
        client.scheduleReattempt(
          'TESTAWB001',
          { date: '2026-01-02', slot: 'morning', note: 'Caller note' },
          options,
        ),
    },
    {
      name: 'address',
      endpoint: '/address',
      expectedBody: {
        line1: '2 New Street',
        landmark: 'Near Test Park',
        city: 'Testville',
        pincode: '560038',
      },
      call: (client, options) =>
        client.updateAddress(
          'TESTAWB001',
          { line1: '2 New Street', landmark: 'Near Test Park', city: 'Testville', pincode: '560038' },
          options,
        ),
    },
    {
      name: 'payment-mode',
      endpoint: '/payment-mode',
      expectedBody: { mode: 'prepaid' },
      call: (client, options) => client.updatePaymentMode('TESTAWB001', { mode: 'prepaid' }, options),
    },
    {
      name: 'rto',
      endpoint: '/rto',
      expectedBody: { reason: 'Customer refused delivery' },
      call: (client, options) =>
        client.markRto('TESTAWB001', { reason: 'Customer refused delivery' }, options),
    },
    {
      name: 'opt-out',
      endpoint: '/opt-out',
      expectedBody: {},
      call: (client, options) => client.optOut('TESTAWB001', options),
    },
  ];

  it.each(writeCases)(
    'sends caller-owned Idempotency-Key and typed payload for $name write',
    async ({ endpoint, expectedBody, call }) => {
      const { fetchImpl, calls } = createFakeFetch(() => jsonResponse(sampleMutation));
      const client = makeClient(fetchImpl);

      const result = await call(client, writeOptions);

      expect(result).toEqual(sampleMutation);
      expect(calls).toHaveLength(1);
      const callRecord = calls[0];
      expect(callRecord?.method).toBe('POST');
      expect(callRecord?.url).toBe(`https://tms.unit.test/v1/shipments/TESTAWB001${endpoint}`);
      expect(callRecord?.headers.Authorization).toBe(`Bearer ${API_KEY}`);
      expect(callRecord?.headers['Idempotency-Key']).toBe(writeOptions.idempotencyKey);
      expect(callRecord?.headers['Content-Type']).toBe('application/json');
      expect(JSON.parse(callRecord?.body ?? '')).toEqual(expectedBody);
    },
  );

  it('requires a stable caller-supplied idempotency key and never generates one inside the client', async () => {
    const { fetchImpl, calls } = createFakeFetch(() => jsonResponse(sampleMutation));
    const client = makeClient(fetchImpl);
    const validInput = { date: '2026-01-02', slot: 'morning' as const };

    const missing = await captureError(() =>
      client.scheduleReattempt('TESTAWB001', validInput, {} as TmsWriteOptions),
    );
    expect(missing).toBeInstanceOf(TmsValidationError);
    expect((missing as Error).message).toMatch(/idempotencyKey/i);

    const whitespace = await captureError(() =>
      client.scheduleReattempt('TESTAWB001', validInput, { idempotencyKey: 'bad key' }),
    );
    expect(whitespace).toBeInstanceOf(TmsValidationError);
    expect(calls).toHaveLength(0);

    const stableKey = 'stable-key-for-logical-write';
    await client.scheduleReattempt('TESTAWB001', validInput, { idempotencyKey: stableKey });
    await client.scheduleReattempt('TESTAWB001', validInput, { idempotencyKey: stableKey });
    expect(calls).toHaveLength(2);
    expect(calls[0]?.headers['Idempotency-Key']).toBe(stableKey);
    expect(calls[1]?.headers['Idempotency-Key']).toBe(stableKey);
  });

  it('treats pincode serviceable:false as a successful typed response, not an error', async () => {
    const { fetchImpl, calls } = createFakeFetch((call) => {
      const pincode = call.url.endsWith('/560038') ? '560038' : '999999';
      return jsonResponse({
        pincode,
        valid: true,
        serviceable: pincode === '560038',
      });
    });
    const client = makeClient(fetchImpl);

    const served = await client.checkPincode('560038');
    expect(served).toEqual({ pincode: '560038', valid: true, serviceable: true });

    const unserved = await client.checkPincode('999999');
    expect(unserved).toEqual({ pincode: '999999', valid: true, serviceable: false });
    expect(calls.map((call) => call.url)).toEqual([
      'https://tms.unit.test/v1/pincodes/560038',
      'https://tms.unit.test/v1/pincodes/999999',
    ]);
    expect(calls[0]?.headers.Authorization).toBe(`Bearer ${API_KEY}`);
  });

  it('wraps webhook creation and sandbox NDR creation with typed responses', async () => {
    const { fetchImpl, calls } = createFakeFetch((call) => {
      if (call.url.endsWith('/v1/webhooks')) {
        return jsonResponse({ url: 'https://hooks.unit.test/new-ndr' });
      }
      return jsonResponse(sampleNdr, 201);
    });
    const client = makeClient(fetchImpl);

    const webhook = await client.createWebhook({ url: 'https://hooks.unit.test/new-ndr' });
    expect(webhook).toEqual({ url: 'https://hooks.unit.test/new-ndr' });

    const ndr = await client.createSandboxNdr({
      reason_code: 'ADDRESS_ISSUE',
      language: 'hi',
      customer_name: 'Test Customer',
    });
    expect(ndr).toEqual(sampleNdr);

    expect(calls[0]?.url).toBe('https://tms.unit.test/v1/webhooks');
    expect(JSON.parse(calls[0]?.body ?? '')).toEqual({ url: 'https://hooks.unit.test/new-ndr' });
    expect(calls[0]?.headers.Authorization).toBe(`Bearer ${API_KEY}`);
    expect(calls[1]?.url).toBe('https://tms.unit.test/v1/sandbox/ndr');
    expect(JSON.parse(calls[1]?.body ?? '')).toEqual({
      reason_code: 'ADDRESS_ISSUE',
      language: 'hi',
      customer_name: 'Test Customer',
    });
  });

  it('rejects invalid inputs locally with TmsValidationError before calling fetch', async () => {
    const { fetchImpl, calls } = createFakeFetch(() => jsonResponse(sampleMutation));
    const client = makeClient(fetchImpl);

    const invalidCalls: Array<() => Promise<unknown>> = [
      () => client.getShipment(''),
      () => client.getShipment(' AWBAWB '),
      () => client.listNdrEvents({ status: 'pending' as never }),
      () => client.listNdrEvents({ page: 0 }),
      () => client.listNdrEvents({ per_page: -1 }),
      () => client.checkPincode('12345'),
      () => client.checkPincode('abcdef'),
      () =>
        client.scheduleReattempt(
          'TESTAWB001',
          { date: '2026-02-30', slot: 'morning' },
          writeOptions,
        ),
      () =>
        client.scheduleReattempt(
          'TESTAWB001',
          { date: '02/01/2026', slot: 'morning' },
          writeOptions,
        ),
      () =>
        client.scheduleReattempt(
          'TESTAWB001',
          { date: '2026-01-02', slot: 'night' as never },
          writeOptions,
        ),
      () =>
        client.scheduleReattempt(
          'TESTAWB001',
          { date: '2026-01-04', slot: 'morning' },
          writeOptions,
        ),
      () =>
        client.updateAddress(
          'TESTAWB001',
          { line1: '1', landmark: '2', city: '3', pincode: '123' },
          writeOptions,
        ),
      () => client.updatePaymentMode('TESTAWB001', { mode: 'cod' as never }, writeOptions),
      () => client.markRto('TESTAWB001', { reason: '' }, writeOptions),
      () => client.createWebhook({ url: 'ftp://hooks.unit.test/new-ndr' }),
      () =>
        client.createSandboxNdr({
          reason_code: 'UNKNOWN_REASON' as never,
          language: 'en',
          customer_name: 'Test',
        }),
      () =>
        client.createSandboxNdr({
          reason_code: 'ADDRESS_ISSUE',
          language: 'fr' as never,
          customer_name: 'Test',
        }),
      () => client.createTenant({ name: ' Bad ' }),
    ];

    for (const invalidCall of invalidCalls) {
      const error = await captureError(invalidCall);
      expect(error).toBeInstanceOf(TmsValidationError);
    }
    expect(calls).toHaveLength(0);
  });

  it('maps distinct HTTP error classes with server details and Retry-After', async () => {
    const cases: Array<{
      status: number;
      body: string;
      headers?: Record<string, string>;
      errorClass: new (...args: never[]) => unknown;
      code: string;
      retryable: boolean;
      statusCode?: number;
      retryAfterMs?: number;
    }> = [
      {
        status: 401,
        body: JSON.stringify({ error: { code: 'INVALID_KEY', message: 'Invalid API key' } }),
        errorClass: TmsAuthError,
        code: 'UNAUTHORIZED',
        retryable: false,
        statusCode: 401,
      },
      {
        status: 403,
        body: JSON.stringify({ error: { code: 'FORBIDDEN', message: 'Key not allowed' } }),
        errorClass: TmsAuthError,
        code: 'FORBIDDEN',
        retryable: false,
        statusCode: 403,
      },
      {
        status: 404,
        body: JSON.stringify({ error: { code: 'NOT_FOUND', message: 'Unknown AWB' } }),
        errorClass: TmsNotFoundError,
        code: 'NOT_FOUND',
        retryable: false,
        statusCode: 404,
      },
      {
        status: 400,
        body: JSON.stringify({ error: { code: 'VALIDATION_ERROR', message: 'Bad date' } }),
        errorClass: TmsValidationError,
        code: 'VALIDATION',
        retryable: false,
        statusCode: 400,
      },
      {
        status: 422,
        body: JSON.stringify({ error: { code: 'UNPROCESSABLE', message: 'Missing field' } }),
        errorClass: TmsValidationError,
        code: 'VALIDATION',
        retryable: false,
        statusCode: 422,
      },
      {
        status: 409,
        body: JSON.stringify({ error: { code: 'CONFLICT', message: 'Duplicate' } }),
        errorClass: TmsConflictError,
        code: 'CONFLICT',
        retryable: false,
        statusCode: 409,
      },
      {
        status: 429,
        body: JSON.stringify({ error: { code: 'RATE_LIMITED', message: 'Too many requests' } }),
        headers: { 'retry-after': '2' },
        errorClass: TmsRateLimitError,
        code: 'RATE_LIMITED',
        retryable: true,
        statusCode: 429,
        retryAfterMs: 2000,
      },
      {
        status: 500,
        body: JSON.stringify({ error: { code: 'INTERNAL', message: 'Upstream timeout' } }),
        errorClass: TmsServerError,
        code: 'SERVER',
        retryable: true,
        statusCode: 500,
      },
      {
        status: 503,
        body: JSON.stringify({ error: { code: 'UNAVAILABLE', message: 'Try later' } }),
        errorClass: TmsServerError,
        code: 'SERVER',
        retryable: true,
        statusCode: 503,
      },
      {
        status: 418,
        body: 'teapot',
        errorClass: TmsHttpError,
        code: 'HTTP',
        retryable: false,
        statusCode: 418,
      },
      {
        status: 408,
        body: 'request timeout',
        errorClass: TmsHttpError,
        code: 'HTTP',
        retryable: true,
        statusCode: 408,
      },
    ];

    for (const testCase of cases) {
      const { fetchImpl } = createFakeFetch(() =>
        textResponse(testCase.body, testCase.status, testCase.headers ?? {}),
      );
      const client = makeClient(fetchImpl);
      const error = await captureError(() => client.getShipment('TESTAWB001'));
      expect(error).toBeInstanceOf(testCase.errorClass);
      const typed = error as {
        code: string;
        retryable: boolean;
        status: number | undefined;
        retryAfterMs: number | undefined;
        serverCode: string | undefined;
        serverMessage: string | undefined;
      };
      expect(typed.code).toBe(testCase.code);
      expect(typed.retryable).toBe(testCase.retryable);
      expect(typed.status).toBe(testCase.statusCode);
      if (testCase.retryAfterMs !== undefined) {
        expect(typed.retryAfterMs).toBe(testCase.retryAfterMs);
      }
      expect(typed.serverCode ?? '').not.toContain(API_KEY);
      expect(typed.serverMessage ?? '').not.toContain(API_KEY);
    }
  });

  it('parses Retry-After HTTP dates and handles missing/invalid Retry-After', async () => {
    const pastDate = 'Wed, 21 Oct 2015 07:28:00 GMT';
    const dated = makeClient(
      createFakeFetch(() =>
        jsonResponse(
          { error: { code: 'RATE_LIMITED', message: 'Too many requests' } },
          429,
          { 'retry-after': pastDate },
        ),
      ).fetchImpl,
    );
    const datedError = (await captureError(() => dated.getShipment('TESTAWB001'))) as TmsRateLimitError;
    expect(datedError).toBeInstanceOf(TmsRateLimitError);
    expect(datedError.retryAfterMs).toBe(0);

    const noHeader = makeClient(
      createFakeFetch(() =>
        jsonResponse({ error: { code: 'RATE_LIMITED', message: 'Too many requests' } }, 429),
      ).fetchImpl,
    );
    const noHeaderError = (await captureError(() =>
      noHeader.getShipment('TESTAWB001'),
    )) as TmsRateLimitError;
    expect(noHeaderError.retryAfterMs).toBeUndefined();

    const invalidHeader = makeClient(
      createFakeFetch(() =>
        jsonResponse(
          { error: { code: 'RATE_LIMITED', message: 'Too many requests' } },
          429,
          { 'retry-after': 'later' },
        ),
      ).fetchImpl,
    );
    const invalidHeaderError = (await captureError(() =>
      invalidHeader.getShipment('TESTAWB001'),
    )) as TmsRateLimitError;
    expect(invalidHeaderError.retryAfterMs).toBeUndefined();
  });

  it('sanitizes server error details and never includes keys, auth headers, or bodies in errors', async () => {
    const { fetchImpl } = createFakeFetch(() =>
      jsonResponse(
        {
          error: {
            code: 'INTERNAL',
            message: `Key ${API_KEY} failed for 9876543210 at Flat 4B, Green Park, New Delhi 110016`,
          },
        },
        500,
      ),
    );
    const client = makeClient(fetchImpl);

    const error = (await captureError(() =>
      client.createSandboxNdr(
        {
          reason_code: 'CUSTOMER_NOT_REACHABLE',
          language: 'en',
          customer_name: 'Test Customer',
        },
        { timeoutMs: 1000 },
      ),
    )) as TmsServerError;

    expect(error).toBeInstanceOf(TmsServerError);
    expect(error.message).not.toContain(API_KEY);
    expect(error.message).not.toContain('9876543210');
    expect(error.message).not.toContain('Flat 4B');
    expect(error.message).not.toContain('Test Customer');
    expect(error.serverMessage ?? '').not.toContain(API_KEY);
    expect(error.serverMessage ?? '').not.toContain('9876543210');
    expect(JSON.stringify(error)).not.toContain(API_KEY);

    const nonJson = makeClient(
      createFakeFetch(() => textResponse('<html>secret-body-should-not-leak</html>', 502)).fetchImpl,
    );
    const nonJsonError = await captureError(() => nonJson.getShipment('TESTAWB001'));
    expect(nonJsonError).toBeInstanceOf(TmsServerError);
    expect((nonJsonError as Error).message).not.toContain('secret-body-should-not-leak');
    expect((nonJsonError as TmsServerError).serverCode).toBeUndefined();
    expect((nonJsonError as TmsServerError).serverMessage).toBeUndefined();
  });

  it('maps network rejection to TmsNetworkError without echoing fetch error text', async () => {
    const { fetchImpl } = createFakeFetch(() => {
      throw new TypeError(`connect ECONNREFUSED with ${API_KEY}`);
    });
    const client = makeClient(fetchImpl);

    const error = await captureError(() => client.getShipment('TESTAWB001'));
    expect(error).toBeInstanceOf(TmsNetworkError);
    expect((error as TmsNetworkError).code).toBe('NETWORK');
    expect((error as TmsNetworkError).retryable).toBe(true);
    expect((error as Error).message).not.toContain(API_KEY);
  });

  it('times out via AbortSignal even when fetch ignores the abort signal', async () => {
    const hangingFetch: TmsFetch = () => new Promise<Response>(() => undefined);
    const client = makeClient(hangingFetch, { timeoutMs: 25 });

    const started = Date.now();
    const error = await captureError(() => client.getShipment('TESTAWB001'));
    const elapsed = Date.now() - started;

    expect(error).toBeInstanceOf(TmsTimeoutError);
    expect((error as TmsTimeoutError).code).toBe('TIMEOUT');
    expect((error as TmsTimeoutError).retryable).toBe(true);
    expect((error as TmsTimeoutError).timeoutMs).toBe(25);
    expect(elapsed).toBeLessThan(1000);
  });

  it('honours per-request timeout and external abort signals', async () => {
    const { fetchImpl, calls } = createFakeFetch(() => new Promise<Response>(() => undefined));
    const client = makeClient(fetchImpl, { timeoutMs: 5000 });

    const timedOut = await captureError(() =>
      client.getShipment('TESTAWB001', { timeoutMs: 15 }),
    );
    expect(timedOut).toBeInstanceOf(TmsTimeoutError);
    expect((timedOut as TmsTimeoutError).timeoutMs).toBe(15);

    const preAborted = new AbortController();
    preAborted.abort();
    const beforeFetchCount = calls.length;
    const abortedBefore = await captureError(() =>
      client.getShipment('TESTAWB001', { signal: preAborted.signal }),
    );
    expect(abortedBefore).toBeInstanceOf(TmsAbortError);
    expect(calls).toHaveLength(beforeFetchCount);

    const controller = new AbortController();
    const inFlight = captureError(() =>
      client.getShipment('TESTAWB001', { signal: controller.signal }),
    );
    setTimeout(() => controller.abort(), 10);
    const abortedDuring = await inFlight;
    expect(abortedDuring).toBeInstanceOf(TmsAbortError);
    expect((abortedDuring as TmsAbortError).retryable).toBe(false);
  });

  it('maps malformed, empty, and schema-mismatched responses to TmsParseError', async () => {
    const responses: Array<{ body: Response; label: string }> = [
      { body: textResponse('not json at all', 200), label: 'non-json' },
      { body: new Response('', { status: 200 }), label: 'empty' },
      {
        body: jsonResponse({ unexpected: 'secret-response-value' }),
        label: 'schema-mismatch',
      },
    ];

    for (const { body } of responses) {
      const { fetchImpl } = createFakeFetch(() => body);
      const client = makeClient(fetchImpl);
      const error = await captureError(() => client.getShipment('TESTAWB001'));
      expect(error).toBeInstanceOf(TmsParseError);
      expect((error as TmsParseError).code).toBe('INVALID_RESPONSE');
      expect((error as TmsParseError).retryable).toBe(false);
      expect((error as Error).message).not.toContain('secret-response-value');
      expect((error as Error).message).not.toContain('not json at all');
    }

    const mismatchClient = makeClient(
      createFakeFetch(() => jsonResponse({ unexpected: 'secret-response-value' })).fetchImpl,
    );
    const mismatch = (await captureError(() =>
      mismatchClient.getShipment('TESTAWB001'),
    )) as TmsParseError;
    expect(mismatch.issues?.some((issue) => issue.startsWith('awb:'))).toBe(true);
    expect(JSON.stringify(mismatch.issues)).not.toContain('secret-response-value');
  });

  it('validates client configuration and auth presence with distinct errors', async () => {
    const { fetchImpl, calls } = createFakeFetch(() => jsonResponse(sampleShipment));

    const badBaseUrls = [
      '',
      '   ',
      'not-a-url',
      'ftp://tms.unit.test',
      'https://user:pass@tms.unit.test',
      'https://tms.unit.test/?x=1',
      'https://tms.unit.test/#frag',
    ];
    for (const baseUrl of badBaseUrls) {
      expect(() => new TmsClient({ baseUrl, apiKey: API_KEY, fetchImpl }), baseUrl).toThrow(
        TmsConfigurationError,
      );
    }

    for (const timeoutMs of [0, -1, 1.5, Number.NaN, 300_001]) {
      expect(
        () => new TmsClient({ baseUrl: BASE_URL, apiKey: API_KEY, fetchImpl, timeoutMs }),
        String(timeoutMs),
      ).toThrow(TmsConfigurationError);
    }

    for (const apiKey of ['', '   ', ' padded ', 'has space', 'has\nnewline', 'has\u0000null']) {
      expect(
        () => new TmsClient({ baseUrl: BASE_URL, apiKey, fetchImpl }),
        JSON.stringify(apiKey),
      ).toThrow(TmsConfigurationError);
    }

    const noKeyClient = new TmsClient({ baseUrl: BASE_URL, fetchImpl });
    const authMissing = await captureError(() => noKeyClient.getShipment('TESTAWB001'));
    expect(authMissing).toBeInstanceOf(TmsAuthMissingError);
    expect((authMissing as TmsAuthMissingError).code).toBe('AUTH_MISSING');
    expect(calls).toHaveLength(0);
  });

  it('cleans base URL trailing slashes and never logs requests, headers, bodies, or errors', async () => {
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const consoleInfo = vi.spyOn(console, 'info').mockImplementation(() => undefined);

    const { fetchImpl, calls } = createFakeFetch((call) => {
      if (call.url.endsWith('/v1/shipments/TESTAWB001')) return jsonResponse(sampleShipment);
      return jsonResponse({ error: { code: 'INTERNAL', message: 'failed' } }, 500);
    });
    const client = new TmsClient({
      baseUrl: 'https://tms.unit.test/base///',
      apiKey: API_KEY,
      fetchImpl,
    });

    await client.getShipment('TESTAWB001');
    expect(calls[0]?.url).toBe('https://tms.unit.test/base/v1/shipments/TESTAWB001');

    const error = await captureError(() => client.createTenant({ name: 'Test' }));
    expect(error).toBeInstanceOf(TmsServerError);

    expect(consoleLog).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
    expect(consoleInfo).not.toHaveBeenCalled();
  });
});
