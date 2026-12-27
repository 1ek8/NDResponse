import { createHash } from 'node:crypto';
import type {
  TmsAddress,
  TmsFetchInit,
  TmsLanguage,
  TmsNdrEvent,
  TmsReasonCode,
  TmsSlot,
  TmsTimelineEvent,
} from '../tms/types.js';

export type FakeTmsReadBackExposure = 'full' | 'minimal';

export interface FakeTmsOptions {
  apiKey?: string;
  seedCount?: number;
  servedPincodes?: string[];
  now?: () => Date;
  readBackExposure?: FakeTmsReadBackExposure;
}

export interface FakeNdrInput {
  awb?: string;
  ndr_id?: string;
  brand?: string;
  reason_code?: TmsReasonCode;
  courier_remark?: string;
  attempt_no?: number;
  attempted_at?: string;
  payment_mode?: string;
  cod_amount?: number;
  customer_name?: string;
  phone?: string;
  preferred_language?: string | null;
  line1?: string;
  city?: string;
  pincode?: string;
}

interface FakeNdrState {
  ndr_id: string;
  awb: string;
  brand: string;
  reason_code: TmsReasonCode;
  courier_remark: string;
  attempt_no: number;
  attempted_at: string;
  payment_mode: string;
  cod_amount: number;
  customer_name: string;
  phone: string;
  preferred_language: string | null;
  line1: string;
  city: string;
  pincode: string;
  status: string;
  next_attempt: { date: string; slot: TmsSlot } | null;
  payment_link: string | null;
  opted_out: boolean;
  closed: boolean;
  timeline: TmsTimelineEvent[];
}

interface FakeIdempotencyRecord {
  awb: string;
  action: string;
  payloadHash: string;
  status: number;
  body: unknown;
}

interface FakeTenant {
  key: string;
  name: string;
  ndrs: Map<string, FakeNdrState>;
  order: string[];
  idempotency: Map<string, FakeIdempotencyRecord>;
}

type FakeFault =
  | { kind: 'http'; status: number; body: unknown; headers: Record<string, string> }
  | { kind: 'network' }
  | { kind: 'lost-response' };

export interface FakeTmsRequestRecord {
  method: string;
  path: string;
  search: string;
  body: unknown;
  hasAuthorization: boolean;
}

const REASONS: readonly TmsReasonCode[] = [
  'CUSTOMER_NOT_REACHABLE',
  'ADDRESS_ISSUE',
  'FUTURE_DELIVERY_REQUESTED',
  'CUSTOMER_REFUSED',
  'COD_NOT_READY',
];
const SLOTS: readonly TmsSlot[] = ['morning', 'afternoon', 'evening'];
const LANGUAGES: readonly TmsLanguage[] = ['en', 'hinglish', 'hi', 'ta'];

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hashPayload(body: unknown): string {
  return createHash('sha256').update(JSON.stringify(body ?? null)).digest('hex');
}

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function apiError(status: number, code: string, message: string): Response {
  return jsonResponse(status, { error: { code, message } });
}

function istDateString(date: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const get = (type: string): string => parts.find((part) => part.type === type)?.value ?? '01';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function parseCalendarDate(value: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString().slice(0, 10) === value ? date : null;
}

function validateReattemptDate(value: unknown, now: Date): { ok: true; date: string } | { ok: false; message: string } {
  if (typeof value !== 'string') return { ok: false, message: 'date is required' };
  if (parseCalendarDate(value) === null) return { ok: false, message: 'date must be a valid YYYY-MM-DD' };
  const weekday = new Date(`${value}T00:00:00Z`).getUTCDay();
  if (weekday === 0) return { ok: false, message: 'Sunday is not allowed for reattempt' };
  const today = istDateString(now);
  const todayUtc = new Date(`${today}T00:00:00Z`).getTime();
  const targetUtc = new Date(`${value}T00:00:00Z`).getTime();
  const offsetDays = Math.round((targetUtc - todayUtc) / 86_400_000);
  if (offsetDays < 0 || offsetDays > 3) {
    return { ok: false, message: 'date must be today to 3 days ahead (IST)' };
  }
  return { ok: true, date: value };
}

/**
 * In-memory HTTP-like mock of the Dellivery TMS sandbox, implementing the same
 * `TmsFetch` contract as real HTTP so TmsClient/tests never touch real fetch.
 *
 * Fault injection is explicit and queued per request:
 * - enqueueHttpFault: return an HTTP status/body (e.g. 500, 429, 422)
 * - enqueueNetworkFault: throw before processing
 * - enqueueLostResponseFault: apply the write (and store idempotency response) then throw
 */
export class FakeTms {
  readonly defaultApiKey: string;
  readonly requests: FakeTmsRequestRecord[] = [];
  readonly fetchImpl: (url: string, init: TmsFetchInit) => Promise<Response>;

  private readonly now: () => Date;
  private readonly servedPincodes: Set<string>;
  private readonly faultQueue: FakeFault[] = [];
  private readonly tenants = new Map<string, FakeTenant>();
  private nextTenantNumber = 1;
  private nextNdrNumber = 1;
  private seedCount: number;
  private readBackExposure: FakeTmsReadBackExposure;

  constructor(options: FakeTmsOptions = {}) {
    this.defaultApiKey = options.apiKey ?? 'fake-tms-key-0001';
    this.now = options.now ?? (() => new Date());
    this.servedPincodes = new Set(options.servedPincodes ?? ['110001', '400001', '560038', '600020']);
    this.seedCount = options.seedCount ?? 0;
    this.readBackExposure = options.readBackExposure ?? 'full';

    const tenant = this.createTenantInternal('Default fake tenant', this.defaultApiKey);
    for (let index = 0; index < this.seedCount; index += 1) {
      this.addNdrInternal(tenant, {});
    }

    this.fetchImpl = (url, init) => this.handleRequest(url, init);
  }

  enqueueHttpFault(status: number, body: unknown, headers: Record<string, string> = {}): void {
    this.faultQueue.push({ kind: 'http', status, body, headers });
  }

  enqueueNetworkFault(): void {
    this.faultQueue.push({ kind: 'network' });
  }

  enqueueLostResponseFault(): void {
    this.faultQueue.push({ kind: 'lost-response' });
  }

  enqueueRateLimit(retryAfterSeconds = 1): void {
    this.faultQueue.push({
      kind: 'http',
      status: 429,
      body: { error: { code: 'RATE_LIMITED', message: 'Too many requests' } },
      headers: { 'retry-after': String(retryAfterSeconds) },
    });
  }

  setReadBackExposure(exposure: FakeTmsReadBackExposure): void {
    this.readBackExposure = exposure;
  }

  pendingFaults(): number {
    return this.faultQueue.length;
  }

  addNdr(input: FakeNdrInput = {}, apiKey = this.defaultApiKey): TmsNdrEvent {
    const tenant = this.tenants.get(apiKey);
    if (tenant === undefined) throw new Error('Unknown FakeTms tenant key');
    const state = this.addNdrInternal(tenant, input);
    return this.toNdrEvent(state);
  }

  getShipmentState(awb: string): {
    status: string;
    nextAttempt: { date: string; slot: TmsSlot } | null;
    paymentMode: string;
    optedOut: boolean;
    timeline: TmsTimelineEvent[];
    address: TmsAddress;
    closed: boolean;
  } | null {
    const state = this.findStateByAwb(awb);
    if (state === null) return null;
    return {
      status: state.status,
      nextAttempt: state.next_attempt === null ? null : { ...state.next_attempt },
      paymentMode: state.payment_mode,
      optedOut: state.opted_out,
      timeline: state.timeline.map((event) => ({ ...event })),
      address: { line1: state.line1, city: state.city, pincode: state.pincode },
      closed: state.closed,
    };
  }

  timelineEvents(awb: string, eventName?: string): TmsTimelineEvent[] {
    const state = this.findStateByAwb(awb);
    if (state === null) return [];
    return state.timeline
      .filter((event) => eventName === undefined || event.event === eventName)
      .map((event) => ({ ...event }));
  }

  private createTenantInternal(name: string, key?: string): FakeTenant {
    const tenantKey = key ?? `fake-tms-key-${String(this.nextTenantNumber).padStart(4, '0')}`;
    this.nextTenantNumber += 1;
    const tenant: FakeTenant = {
      key: tenantKey,
      name,
      ndrs: new Map(),
      order: [],
      idempotency: new Map(),
    };
    this.tenants.set(tenantKey, tenant);
    return tenant;
  }

  private nextIds(): { awb: string; ndrId: string } {
    const suffix = String(this.nextNdrNumber).padStart(6, '0');
    this.nextNdrNumber += 1;
    return { awb: `FAKEAWB${suffix}`, ndrId: `FAKE-NDR-${suffix}` };
  }

  private addNdrInternal(tenant: FakeTenant, input: FakeNdrInput): FakeNdrState {
    const ids = this.nextIds();
    const reason = input.reason_code ?? 'CUSTOMER_NOT_REACHABLE';
    if (!REASONS.includes(reason)) throw new Error('Unsupported fake NDR reason');
    const nowIso = this.now().toISOString();
    const state: FakeNdrState = {
      ndr_id: input.ndr_id ?? ids.ndrId,
      awb: input.awb ?? ids.awb,
      brand: input.brand ?? 'FakeBrand',
      reason_code: reason,
      courier_remark: input.courier_remark ?? 'Fake courier remark',
      attempt_no: input.attempt_no ?? 1,
      attempted_at: input.attempted_at ?? nowIso,
      payment_mode: input.payment_mode ?? 'COD',
      cod_amount: input.cod_amount ?? 499,
      customer_name: input.customer_name ?? 'Fake Customer',
      phone: input.phone ?? '9000000000',
      preferred_language: input.preferred_language ?? null,
      line1: input.line1 ?? '1 Fake Street',
      city: input.city ?? 'Bengaluru',
      pincode: input.pincode ?? '560038',
      status: 'NDR',
      next_attempt: null,
      payment_link: null,
      opted_out: false,
      closed: false,
      timeline: [{ at: nowIso, event: 'DELIVERY_FAILED', detail: reason }],
    };
    tenant.ndrs.set(state.awb, state);
    tenant.order.push(state.awb);
    return state;
  }

  private findStateByAwb(awb: string): FakeNdrState | null {
    for (const tenant of this.tenants.values()) {
      const state = tenant.ndrs.get(awb);
      if (state !== undefined) return state;
    }
    return null;
  }

  private toNdrEvent(state: FakeNdrState): TmsNdrEvent {
    return {
      ndr_id: state.ndr_id,
      awb: state.awb,
      brand: state.brand,
      reason_code: state.reason_code,
      courier_remark: state.courier_remark,
      attempt_no: state.attempt_no,
      attempted_at: state.attempted_at,
      payment_mode: state.payment_mode,
      cod_amount: state.cod_amount,
      customer: {
        name: state.customer_name,
        phone: state.phone,
        preferred_language: state.preferred_language,
      },
      address: { line1: state.line1, city: state.city, pincode: state.pincode },
      items: [{ sku: 'FAKE-SKU-1', name: 'Fake Item', qty: 1 }],
    };
  }

  private toShipment(state: FakeNdrState): Record<string, unknown> {
    if (this.readBackExposure === 'minimal') {
      return {
        awb: state.awb,
        brand: state.brand,
        status: state.status,
        cod_amount: state.cod_amount,
        timeline: clone(state.timeline),
      };
    }
    return {
      awb: state.awb,
      brand: state.brand,
      status: state.status,
      payment_mode: state.payment_mode,
      cod_amount: state.cod_amount,
      address: { line1: state.line1, city: state.city, pincode: state.pincode },
      next_attempt: state.next_attempt === null ? null : { ...state.next_attempt },
      opted_out: state.opted_out,
      timeline: clone(state.timeline),
    };
  }

  private toMutationResponse(state: FakeNdrState): Record<string, unknown> {
    return {
      awb: state.awb,
      status: state.status,
      next_attempt: state.next_attempt === null ? null : { ...state.next_attempt },
      address: { line1: state.line1, city: state.city, pincode: state.pincode },
      payment_mode: state.payment_mode,
      payment_link: state.payment_link,
      opted_out: state.opted_out,
    };
  }

  private async handleRequest(rawUrl: string, init: TmsFetchInit): Promise<Response> {
    const url = new URL(rawUrl);
    const method = init.method;
    const rawBody = init.body === undefined ? undefined : (JSON.parse(init.body) as unknown);
    const authHeader = init.headers.Authorization ?? init.headers.authorization ?? '';
    const idempotencyKey = init.headers['Idempotency-Key'] ?? init.headers['idempotency-key'];
    const hasAuthorization = authHeader.length > 0;
    this.requests.push({
      method,
      path: url.pathname,
      search: url.search,
      body: rawBody === undefined ? undefined : clone(rawBody),
      hasAuthorization,
    });

    const fault = this.faultQueue.shift();
    if (fault?.kind === 'network') {
      throw new TypeError('Simulated FakeTms network failure');
    }
    if (fault?.kind === 'http') {
      return jsonResponse(fault.status, fault.body, fault.headers);
    }

    const response = await this.route(url, method, rawBody, authHeader, idempotencyKey);
    if (fault?.kind === 'lost-response') {
      if (response.ok) {
        throw new TypeError('Simulated FakeTms lost response after successful write');
      }
      return response;
    }
    return response;
  }

  private async route(
    url: URL,
    method: string,
    body: unknown,
    authHeader: string,
    idempotencyKey: string | undefined,
  ): Promise<Response> {
    const path = url.pathname;

    if (method === 'POST' && path === '/v1/sandbox/tenants') {
      if (!isRecord(body) || typeof body.name !== 'string' || body.name.trim().length === 0) {
        return apiError(422, 'VALIDATION_ERROR', 'name is required');
      }
      const tenant = this.createTenantInternal(body.name.trim());
      for (let index = 0; index < this.seedCount; index += 1) this.addNdrInternal(tenant, {});
      return jsonResponse(201, {
        tenant_id: `fake-tenant-${this.nextTenantNumber}`,
        api_key: tenant.key,
        ndr_events: tenant.ndrs.size,
      });
    }

    if (!authHeader.startsWith('Bearer ')) {
      return apiError(401, 'INVALID_API_KEY', 'Missing or invalid API key');
    }
    const apiKey = authHeader.slice('Bearer '.length).trim();
    const tenant = this.tenants.get(apiKey);
    if (tenant === undefined) {
      return apiError(401, 'INVALID_API_KEY', 'Missing or invalid API key');
    }

    if (method === 'GET' && path === '/v1/ndr') {
      return this.handleListNdr(tenant, url);
    }

    const shipmentMatch = /^\/v1\/shipments\/([^/]+)$/.exec(path);
    if (method === 'GET' && shipmentMatch !== null) {
      const awb = decodeURIComponent(shipmentMatch[1] ?? '');
      const state = tenant.ndrs.get(awb);
      if (state === undefined) return apiError(404, 'NOT_FOUND', 'Shipment not found');
      return jsonResponse(200, this.toShipment(state));
    }

    const pincodeMatch = /^\/v1\/pincodes\/([^/]+)$/.exec(path);
    if (method === 'GET' && pincodeMatch !== null) {
      const pincode = decodeURIComponent(pincodeMatch[1] ?? '');
      if (!/^\d{6}$/.test(pincode)) return apiError(422, 'VALIDATION_ERROR', 'pincode must be 6 digits');
      return jsonResponse(200, {
        pincode,
        valid: true,
        serviceable: this.servedPincodes.has(pincode),
      });
    }

    if (method === 'POST' && path === '/v1/webhooks') {
      if (!isRecord(body) || typeof body.url !== 'string' || body.url.trim().length === 0) {
        return apiError(422, 'VALIDATION_ERROR', 'url is required');
      }
      return jsonResponse(200, { url: body.url });
    }

    if (method === 'POST' && path === '/v1/sandbox/ndr') {
      if (!isRecord(body)) return apiError(422, 'VALIDATION_ERROR', 'body is required');
      const reason = body.reason_code;
      const language = body.language;
      const customerName = body.customer_name;
      if (typeof reason !== 'string' || !REASONS.includes(reason as TmsReasonCode)) {
        return apiError(422, 'VALIDATION_ERROR', 'reason_code is invalid');
      }
      if (typeof language !== 'string' || !LANGUAGES.includes(language as TmsLanguage)) {
        return apiError(422, 'VALIDATION_ERROR', 'language is invalid');
      }
      if (typeof customerName !== 'string' || customerName.trim().length === 0) {
        return apiError(422, 'VALIDATION_ERROR', 'customer_name is required');
      }
      const state = this.addNdrInternal(tenant, {
        reason_code: reason as TmsReasonCode,
        preferred_language: language,
        customer_name: customerName,
      });
      return jsonResponse(201, this.toNdrEvent(state));
    }

    const writeMatch = /^\/v1\/shipments\/([^/]+)\/(reattempt|address|payment-mode|rto|opt-out)$/.exec(path);
    if (method === 'POST' && writeMatch !== null) {
      const awb = decodeURIComponent(writeMatch[1] ?? '');
      const action = writeMatch[2] ?? '';
      return this.handleWrite(tenant, awb, action, body, idempotencyKey);
    }

    return apiError(404, 'NOT_FOUND', 'Unknown endpoint');
  }

  private handleListNdr(tenant: FakeTenant, url: URL): Response {
    const statusFilter = url.searchParams.get('status');
    if (statusFilter !== null && statusFilter !== 'open' && statusFilter !== 'closed') {
      return apiError(422, 'VALIDATION_ERROR', 'status must be open or closed');
    }
    const awbFilter = url.searchParams.get('awb');
    const page = Number(url.searchParams.get('page') ?? '1');
    const perPage = Number(url.searchParams.get('per_page') ?? '50');
    if (!Number.isInteger(page) || page < 1) return apiError(422, 'VALIDATION_ERROR', 'page must be positive');
    if (!Number.isInteger(perPage) || perPage < 1) return apiError(422, 'VALIDATION_ERROR', 'per_page must be positive');

    let states = tenant.order
      .map((awb) => tenant.ndrs.get(awb))
      .filter((state): state is FakeNdrState => state !== undefined)
      .filter((state) => {
        if (awbFilter !== null) return state.awb === awbFilter;
        if (statusFilter === 'open') return !state.closed;
        if (statusFilter === 'closed') return state.closed;
        return true;
      });
    if (awbFilter !== null) states = states.slice(0, 1);
    const total = states.length;
    const start = (page - 1) * perPage;
    const pageStates = states.slice(start, start + perPage);
    const nextPage = start + perPage < total ? page + 1 : null;
    return jsonResponse(200, {
      data: pageStates.map((state) => this.toNdrEvent(state)),
      page,
      per_page: perPage,
      total,
      next_page: nextPage,
    });
  }

  private handleWrite(
    tenant: FakeTenant,
    awb: string,
    action: string,
    body: unknown,
    idempotencyKey: string | undefined,
  ): Response {
    const state = tenant.ndrs.get(awb);
    if (state === undefined) return apiError(404, 'NOT_FOUND', 'Shipment not found');
    if (!isRecord(body)) return apiError(422, 'VALIDATION_ERROR', 'JSON object body is required');

    const payloadHash = hashPayload(body);
    if (idempotencyKey !== undefined) {
      const existing = tenant.idempotency.get(idempotencyKey);
      if (existing !== undefined) {
        if (existing.awb !== awb || existing.action !== action || existing.payloadHash !== payloadHash) {
          return apiError(409, 'IDEMPOTENCY_CONFLICT', 'Idempotency-Key reused with a different request');
        }
        return jsonResponse(existing.status, clone(existing.body));
      }
    }

    const result = this.applyWrite(state, action, body);
    if (!result.ok) return apiError(result.status, result.code, result.message);

    const responseBody = this.toMutationResponse(state);
    if (idempotencyKey !== undefined) {
      tenant.idempotency.set(idempotencyKey, {
        awb,
        action,
        payloadHash,
        status: 200,
        body: clone(responseBody),
      });
    }
    return jsonResponse(200, responseBody);
  }

  private applyWrite(
    state: FakeNdrState,
    action: string,
    body: Record<string, unknown>,
  ): { ok: true } | { ok: false; status: number; code: string; message: string } {
    const nowIso = this.now().toISOString();
    if (action === 'reattempt') {
      const dateResult = validateReattemptDate(body.date, this.now());
      if (!dateResult.ok) return { ok: false, status: 422, code: 'VALIDATION_ERROR', message: dateResult.message };
      if (typeof body.slot !== 'string' || !SLOTS.includes(body.slot as TmsSlot)) {
        return { ok: false, status: 422, code: 'VALIDATION_ERROR', message: 'slot must be morning, afternoon, or evening' };
      }
      if (body.note !== undefined && typeof body.note !== 'string') {
        return { ok: false, status: 422, code: 'VALIDATION_ERROR', message: 'note must be a string' };
      }
      state.next_attempt = { date: dateResult.date, slot: body.slot as TmsSlot };
      state.status = 'REATTEMPT_SCHEDULED';
      const noteSuffix = typeof body.note === 'string' && body.note.trim().length > 0 ? `: ${body.note.trim()}` : '';
      state.timeline.push({
        at: nowIso,
        event: 'REATTEMPT_SCHEDULED',
        detail: `${dateResult.date} ${body.slot}${noteSuffix}`,
      });
      return { ok: true };
    }
    if (action === 'address') {
      const fields = ['line1', 'landmark', 'city', 'pincode'] as const;
      for (const field of fields) {
        if (typeof body[field] !== 'string' || (body[field] as string).trim().length === 0) {
          return { ok: false, status: 422, code: 'VALIDATION_ERROR', message: `${field} is required` };
        }
      }
      const pincode = body.pincode as string;
      if (!/^\d{6}$/.test(pincode)) return { ok: false, status: 422, code: 'VALIDATION_ERROR', message: 'pincode must be 6 digits' };
      if (!this.servedPincodes.has(pincode)) {
        return { ok: false, status: 422, code: 'UNSERVICEABLE_PINCODE', message: 'Pincode is not serviceable' };
      }
      state.line1 = body.line1 as string;
      state.city = body.city as string;
      state.pincode = pincode;
      state.status = 'ADDRESS_UPDATED';
      state.timeline.push({ at: nowIso, event: 'ADDRESS_UPDATED', detail: `Address updated (${state.city}, ${state.pincode})` });
      return { ok: true };
    }
    if (action === 'payment-mode') {
      if (body.mode !== 'prepaid') {
        return { ok: false, status: 422, code: 'VALIDATION_ERROR', message: 'mode must be prepaid' };
      }
      state.payment_mode = 'PREPAID';
      state.payment_link = `https://pay.fake.test/${encodeURIComponent(state.awb)}`;
      state.status = 'PREPAID_LINK_SENT';
      state.timeline.push({ at: nowIso, event: 'PAYMENT_MODE_CHANGED', detail: 'prepaid payment link sent' });
      return { ok: true };
    }
    if (action === 'rto') {
      if (typeof body.reason !== 'string' || body.reason.trim().length === 0) {
        return { ok: false, status: 422, code: 'VALIDATION_ERROR', message: 'reason is required' };
      }
      state.status = 'RTO_INITIATED';
      state.closed = true;
      state.timeline.push({ at: nowIso, event: 'RTO_REQUESTED', detail: body.reason.trim() });
      return { ok: true };
    }
    if (action === 'opt-out') {
      state.opted_out = true;
      state.status = 'OPTED_OUT';
      state.closed = true;
      state.timeline.push({ at: nowIso, event: 'OPTED_OUT', detail: 'Customer opted out' });
      return { ok: true };
    }
    return { ok: false, status: 404, code: 'NOT_FOUND', message: 'Unknown write action' };
  }
}


