import { TmsAbortError, TmsPaginationError, TmsValidationError } from './errors.js';
import type {
  ListNdrParams,
  TmsNdrEvent,
  TmsNdrListResponse,
  TmsNdrStatus,
  TmsRequestOptions,
} from './types.js';

const DEFAULT_PER_PAGE = 50;
const DEFAULT_MAX_PAGES = 1000;

export interface NdrPageSource {
  listNdrEvents(
    params?: ListNdrParams,
    options?: TmsRequestOptions,
  ): Promise<TmsNdrListResponse>;
}

export interface IterateNdrOptions {
  status?: TmsNdrStatus;
  /** When provided, fetch the single-AWB result once (`?awb=` contract). */
  awb?: string;
  perPage?: number;
  maxPages?: number;
  signal?: AbortSignal;
  requestOptions?: TmsRequestOptions;
  onPage?: (info: { page: number; received: number; total: number }) => void;
}

function validateOptions(options: IterateNdrOptions): {
  perPage: number;
  maxPages: number;
} {
  const perPage = options.perPage ?? DEFAULT_PER_PAGE;
  const maxPages = options.maxPages ?? DEFAULT_MAX_PAGES;
  if (!Number.isInteger(perPage) || perPage < 1 || perPage > 1000) {
    throw new TmsValidationError('perPage must be an integer between 1 and 1000');
  }
  if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > 100_000) {
    throw new TmsValidationError('maxPages must be an integer between 1 and 100000');
  }
  if (options.status !== undefined && options.status !== 'open' && options.status !== 'closed') {
    throw new TmsValidationError('status must be open or closed');
  }
  if (options.awb !== undefined && (options.awb.trim().length === 0 || options.awb.trim() !== options.awb)) {
    throw new TmsValidationError('awb must be a non-empty trimmed string');
  }
  return { perPage, maxPages };
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function eventKey(event: TmsNdrEvent): string {
  return event.ndr_id.length > 0 ? `ndr:${event.ndr_id}` : `awb:${event.awb}`;
}

/**
 * Lazily walk `GET /v1/ndr` pages following `next_page` until null, deduping by
 * ndr_id (falling back to awb). With `awb` set it performs the single-AWB query once.
 */
export async function* iterateNdrEvents(
  source: NdrPageSource,
  options: IterateNdrOptions = {},
): AsyncGenerator<TmsNdrEvent> {
  const { perPage, maxPages } = validateOptions(options);
  const seen = new Set<string>();
  const requestOptions: TmsRequestOptions = {
    ...(options.requestOptions ?? {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  };

  if (isAborted(options.signal)) throw new TmsAbortError();

  if (options.awb !== undefined) {
    const response = await source.listNdrEvents({ awb: options.awb }, requestOptions);
    options.onPage?.({ page: 1, received: response.data.length, total: response.total });
    for (const event of response.data) {
      const key = eventKey(event);
      if (seen.has(key)) continue;
      seen.add(key);
      yield event;
    }
    return;
  }

  let page = 1;
  let pagesFetched = 0;

  while (true) {
    if (isAborted(options.signal)) throw new TmsAbortError();
    if (pagesFetched >= maxPages) {
      throw new TmsPaginationError(`TMS NDR pagination exceeded maxPages (${maxPages})`);
    }

    const params: ListNdrParams = {
      page,
      per_page: perPage,
      ...(options.status !== undefined ? { status: options.status } : {}),
    };
    const response = await source.listNdrEvents(params, requestOptions);
    pagesFetched += 1;
    options.onPage?.({ page, received: response.data.length, total: response.total });

    for (const event of response.data) {
      const key = eventKey(event);
      if (seen.has(key)) continue;
      seen.add(key);
      yield event;
    }

    if (response.next_page === null) return;
    if (!Number.isInteger(response.next_page) || response.next_page <= page) {
      throw new TmsPaginationError(
        `TMS pagination did not advance past page ${page} (next_page=${String(response.next_page)})`,
      );
    }
    if (pagesFetched >= maxPages) {
      throw new TmsPaginationError(`TMS NDR pagination exceeded maxPages (${maxPages})`);
    }
    page = response.next_page;
  }
}

/** Collect all pages into an array with the same dedupe/pagination rules as iterateNdrEvents. */
export async function collectNdrEvents(
  source: NdrPageSource,
  options: IterateNdrOptions = {},
): Promise<TmsNdrEvent[]> {
  const events: TmsNdrEvent[] = [];
  for await (const event of iterateNdrEvents(source, options)) {
    events.push(event);
  }
  return events;
}

export { DEFAULT_MAX_PAGES, DEFAULT_PER_PAGE };
