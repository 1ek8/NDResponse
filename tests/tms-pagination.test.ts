import { describe, expect, it } from 'vitest';
import {
  TmsAuthError,
  TmsPaginationError,
  TmsValidationError,
  collectNdrEvents,
  iterateNdrEvents,
  type ListNdrParams,
  type NdrPageSource,
  type TmsNdrEvent,
  type TmsNdrListResponse,
  type TmsRequestOptions,
} from '../src/tms/index.js';

function makeEvent(index: number, overrides: Partial<TmsNdrEvent> = {}): TmsNdrEvent {
  const suffix = String(index).padStart(5, '0');
  return {
    ndr_id: `NDR-${suffix}`,
    awb: `AWB${suffix}`,
    brand: 'TestBrand',
    reason_code: 'CUSTOMER_NOT_REACHABLE',
    courier_remark: 'Test remark',
    attempt_no: 1,
    attempted_at: '2026-01-01T00:00:00.000Z',
    payment_mode: 'COD',
    cod_amount: 100,
    customer: { name: 'Test Customer', phone: '0000000000', preferred_language: 'en' },
    address: { line1: '1 Test Street', city: 'Testville', pincode: '110001' },
    items: [{ sku: 'SKU', name: 'Item', qty: 1 }],
    ...overrides,
  };
}

interface RecordedPageCall {
  params: ListNdrParams;
  options: TmsRequestOptions;
}

function createFakeSource(
  handler: (params: ListNdrParams, options: TmsRequestOptions) => TmsNdrListResponse,
): { source: NdrPageSource; calls: RecordedPageCall[] } {
  const calls: RecordedPageCall[] = [];
  const source: NdrPageSource = {
    async listNdrEvents(params = {}, options = {}) {
      calls.push({ params: { ...params }, options: { ...options } });
      return handler(params, options);
    },
  };
  return { source, calls };
}

describe('TMS NDR pagination', () => {
  it('follows next_page to null across 2,000 events (40 pages of 50) and records pages', async () => {
    const all = Array.from({ length: 2000 }, (_, index) => makeEvent(index + 1));
    const { source, calls } = createFakeSource((params) => {
      const page = params.page ?? 1;
      const perPage = params.per_page ?? 50;
      const start = (page - 1) * perPage;
      const data = all.slice(start, start + perPage);
      const nextPage = start + perPage < all.length ? page + 1 : null;
      return { data, page, per_page: perPage, total: all.length, next_page: nextPage };
    });
    const pages: Array<{ page: number; received: number; total: number }> = [];

    const events = await collectNdrEvents(source, {
      status: 'open',
      perPage: 50,
      onPage: (info) => pages.push(info),
    });

    expect(events).toHaveLength(2000);
    expect(new Set(events.map((event) => event.ndr_id)).size).toBe(2000);
    expect(events[0]?.ndr_id).toBe('NDR-00001');
    expect(events[1999]?.ndr_id).toBe('NDR-02000');
    expect(calls).toHaveLength(40);
    expect(calls[0]?.params).toEqual({ page: 1, per_page: 50, status: 'open' });
    expect(calls[39]?.params).toEqual({ page: 40, per_page: 50, status: 'open' });
    expect(pages).toHaveLength(40);
    expect(pages[0]).toEqual({ page: 1, received: 50, total: 2000 });
    expect(pages[39]).toEqual({ page: 40, received: 50, total: 2000 });
  });

  it('dedupes events repeated across pages or within a page', async () => {
    const event1 = makeEvent(1);
    const event2 = makeEvent(2);
    const event3 = makeEvent(3);
    const pages: Record<number, TmsNdrEvent[]> = {
      1: [event1, event2, event1],
      2: [event2, event3],
    };
    const { source, calls } = createFakeSource((params) => {
      const page = params.page ?? 1;
      return {
        data: pages[page] ?? [],
        page,
        per_page: 2,
        total: 3,
        next_page: page === 1 ? 2 : null,
      };
    });

    const seen: string[] = [];
    for await (const event of iterateNdrEvents(source, { perPage: 2 })) {
      seen.push(event.ndr_id);
    }

    expect(seen).toEqual(['NDR-00001', 'NDR-00002', 'NDR-00003']);
    expect(calls).toHaveLength(2);
  });

  it('uses the single-AWB shortcut without pagination', async () => {
    const event = makeEvent(42, { awb: 'AWBTEST42' });
    const { source, calls } = createFakeSource(() => ({
      data: [event],
      page: 1,
      per_page: 50,
      total: 1,
      next_page: 99,
    }));

    const events = await collectNdrEvents(source, { awb: 'AWBTEST42', status: 'open', perPage: 10 });

    expect(events).toEqual([event]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.params).toEqual({ awb: 'AWBTEST42' });
    expect(calls[0]?.options).toEqual({});
  });

  it('passes closed status and request options through to every page request', async () => {
    const controller = new AbortController();
    const { source, calls } = createFakeSource((params) => ({
      data: params.page === 1 ? [makeEvent(1)] : [],
      page: params.page ?? 1,
      per_page: params.per_page ?? 50,
      total: 1,
      next_page: params.page === 1 ? 2 : null,
    }));

    await collectNdrEvents(source, {
      status: 'closed',
      requestOptions: { timeoutMs: 1234, signal: controller.signal },
    });

    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.params).toMatchObject({ status: 'closed', per_page: 50 });
      expect(call.options).toEqual({ timeoutMs: 1234, signal: controller.signal });
    }
  });

  it('returns an empty array for an empty feed and propagates source errors unchanged', async () => {
    const empty = createFakeSource(() => ({
      data: [],
      page: 1,
      per_page: 50,
      total: 0,
      next_page: null,
    }));
    await expect(collectNdrEvents(empty.source)).resolves.toEqual([]);

    const authError = new TmsAuthError(401, 'unauthorized');
    const failing = createFakeSource(() => {
      throw authError;
    });
    await expect(collectNdrEvents(failing.source)).rejects.toBe(authError);
  });

  it('rejects non-progressing next_page values and enforces maxPages', async () => {
    const stuck = createFakeSource((params) => ({
      data: [makeEvent(params.page ?? 1)],
      page: params.page ?? 1,
      per_page: 50,
      total: 100,
      next_page: params.page ?? 1,
    }));
    await expect(collectNdrEvents(stuck.source)).rejects.toBeInstanceOf(TmsPaginationError);

    let calls = 0;
    const endless = createFakeSource(() => {
      calls += 1;
      return {
        data: [makeEvent(calls)],
        page: calls,
        per_page: 50,
        total: 1000,
        next_page: calls + 1,
      };
    });
    await expect(collectNdrEvents(endless.source, { maxPages: 3 })).rejects.toBeInstanceOf(
      TmsPaginationError,
    );
    expect(calls).toBe(3);
  });

  it('validates pagination options before any request and stops on an aborted signal', async () => {
    const { source, calls } = createFakeSource(() => ({
      data: [],
      page: 1,
      per_page: 50,
      total: 0,
      next_page: null,
    }));

    for (const options of [
      { perPage: 0 },
      { perPage: 1.5 },
      { perPage: 1001 },
      { maxPages: 0 },
      { status: 'pending' as never },
      { awb: ' AWBTEST ' },
    ]) {
      await expect(collectNdrEvents(source, options)).rejects.toBeInstanceOf(TmsValidationError);
    }
    expect(calls).toHaveLength(0);

    const controller = new AbortController();
    controller.abort();
    await expect(collectNdrEvents(source, { signal: controller.signal })).rejects.toThrow(
      /aborted/i,
    );
    expect(calls).toHaveLength(0);
  });
});
