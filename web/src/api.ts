export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

interface RequestOptions {
  method?: string;
  body?: unknown;
  csrf?: string;
}

async function apiRequest<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const headers = new Headers({ accept: 'application/json' });
  if (options.body !== undefined) headers.set('content-type', 'application/json');
  if (options.csrf !== undefined) headers.set('x-csrf-token', options.csrf);
  let response: Response;
  try {
    response = await fetch(path, {
      method: options.method ?? 'GET',
      headers,
      credentials: 'same-origin',
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });
  } catch {
    throw new ApiError(0, 'Could not reach the server. Check your connection and try again.');
  }
  let data: unknown = null;
  const text = await response.text();
  if (text.length > 0) {
    try {
      data = JSON.parse(text) as unknown;
    } catch {
      data = null;
    }
  }
  if (!response.ok) {
    const message =
      data !== null && typeof data === 'object' && typeof (data as { error?: unknown }).error === 'string'
        ? (data as { error: string }).error
        : `Request failed (${response.status})`;
    throw new ApiError(response.status, message);
  }
  return data as T;
}

function withTenant(path: string, tenant: string | null): string {
  if (tenant === null) return path;
  const separator = path.includes('?') ? '&' : '?';
  return `${path}${separator}tenant=${encodeURIComponent(tenant)}`;
}

// ---------------------------------------------------------------------------
// Customer chat
// ---------------------------------------------------------------------------

export interface ChatConversation {
  id: string;
  brand: string;
  reason_code: string;
  language: string;
  mode: 'agent' | 'human';
  status: string;
  can_reply: boolean;
}

export interface ChatMessage {
  id: number;
  sender: 'customer' | 'agent' | 'human' | 'system';
  direction: 'in' | 'out';
  text: string;
  created_at: string;
}

export interface ChatResponse {
  conversation: ChatConversation;
  messages: ChatMessage[];
}

export async function fetchChat(token: string): Promise<ChatResponse> {
  return apiRequest<ChatResponse>(`/api/chat/${encodeURIComponent(token)}`);
}

export async function sendChatMessage(token: string, text: string): Promise<{ messages: Array<{ text: string }> }> {
  return apiRequest<{ messages: Array<{ text: string }> }>(`/api/chat/${encodeURIComponent(token)}/messages`, {
    method: 'POST',
    body: { text },
  });
}

// ---------------------------------------------------------------------------
// Ops console
// ---------------------------------------------------------------------------

export interface SessionInfo {
  authenticated: true;
  csrf_token: string;
  expires_at: string;
  demo_key_hash: string | null;
  demo_configured: boolean;
}

export interface LoginResponse {
  authenticated: true;
  csrf_token: string;
  expires_at: string;
}

export async function fetchSession(): Promise<SessionInfo | null> {
  try {
    return await apiRequest<SessionInfo>('/api/console/session');
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) return null;
    throw error;
  }
}

export async function login(password: string): Promise<LoginResponse> {
  return apiRequest<LoginResponse>('/api/console/login', { method: 'POST', body: { password } });
}

export async function logout(csrf: string): Promise<void> {
  await apiRequest<{ ok: boolean }>('/api/console/logout', { method: 'POST', csrf });
}

export interface TenantSummary {
  key_hash: string;
  key_hash_prefix: string;
  label: string | null;
  conversations: number;
  ndrs: number;
  last_activity_at: string | null;
}

export async function fetchTenants(): Promise<{ tenants: TenantSummary[]; demo_key_hash: string | null }> {
  return apiRequest<{ tenants: TenantSummary[]; demo_key_hash: string | null }>('/api/console/tenants');
}

export interface TtrMetrics {
  median_seconds: number | null;
  p90_seconds: number | null;
  sample_size: number;
  fallback_count: number;
}

export interface Metrics {
  key_hash_prefix: string;
  generated_at: string;
  total_ndrs: number;
  total_conversations: number;
  contacted: number;
  contact_rate_pct: number;
  contacted_within_30_min: number;
  contacted_within_30_min_pct: number;
  agent_resolved: number;
  agent_resolved_pct: number;
  handoffs: number;
  opt_outs: number;
  ttr: TtrMetrics | null;
  llm_cost_inr: number;
  llm_calls_count: number;
  cost_per_agent_resolved: {
    llm_only_inr: number | null;
    loaded_inr: number | null;
    infra_assumption_inr: number;
    infra_cost_per_conversation_inr: number;
    agent_resolved_count: number;
  };
  tms_write_failures: number;
  tms_retries: number;
  pincode_transient_failures: number;
  tenant: { key_hash: string; key_hash_prefix: string; source: string };
}

export async function fetchMetrics(tenant: string | null): Promise<Metrics> {
  return apiRequest<Metrics>(withTenant('/api/console/metrics', tenant));
}

export interface ConversationListItem {
  id: string;
  awb: string;
  brand: string;
  reason_code: string;
  language: string;
  mode: string;
  status: string;
  outcome_action: string | null;
  brand_config_version: number;
  started_via: string;
  reminder_count: number;
  first_contacted_at: string | null;
  invited_at: string | null;
  committed_at: string | null;
  closed_at: string | null;
  cost_inr: number;
  created_at: string;
  updated_at: string;
  needs_human: boolean;
}

export interface ConversationListFilters {
  reason?: string;
  status?: string;
  outcome?: string;
  language?: string;
  brand?: string;
  mode?: string;
  needs_human?: boolean;
  awb?: string;
  page?: number;
  page_size?: number;
  sort?: string;
}

export interface ConversationListResponse {
  conversations: ConversationListItem[];
  total: number;
  page: number;
  page_size: number;
  tenant: { key_hash: string; key_hash_prefix: string; source: string };
}

export async function fetchConversations(
  tenant: string | null,
  filters: ConversationListFilters,
): Promise<ConversationListResponse> {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value !== undefined && value !== '' && value !== false) params.set(key, String(value));
  }
  const query = params.toString();
  const path = `/api/console/conversations${query.length > 0 ? `?${query}` : ''}`;
  return apiRequest<ConversationListResponse>(withTenant(path, tenant));
}

export interface ConsoleConversation {
  id: string;
  publicToken: string;
  keyHash: string;
  awb: string;
  ndrId: string;
  brand: string;
  reasonCode: string;
  language: string;
  mode: 'agent' | 'human';
  status: string;
  outcomeAction: string | null;
  outcomePayload: Record<string, unknown> | null;
  startedVia: string;
  inviteChannel: string | null;
  inviteSentAt: string | null;
  firstContactedAt: string | null;
  reminderCount: number;
  awaitingSince: string | null;
  committedAt: string | null;
  closedAt: string | null;
  costInr: number;
  brandConfig: BrandConfig;
  brandConfigVersion: number;
  stateData: Record<string, unknown>;
  openingMessages: Array<{ text: string }>;
  createdAt: string;
  updatedAt: string;
}

export interface ConsoleTimelineEvent {
  id: number;
  type: string;
  actor: string;
  summary: string;
  payload: unknown;
  created_at: string;
}

export interface ConsoleDetail {
  conversation: ConsoleConversation;
  ndr: {
    ndr_id: string;
    awb: string;
    brand: string;
    reason_code: string;
    courier_remark: string;
    attempt_no: number;
    attempted_at: string;
    payment_mode: string;
    cod_amount: number;
    customer: { name: string; phone: string; preferred_language: string | null };
    address: { line1: string; city: string; pincode: string };
    items: Array<{ sku: string; name: string; qty: number }>;
  } | null;
  messages: Array<{
    id: number;
    direction: string;
    sender: string;
    text: string;
    text_redacted: string;
    created_at: string;
  }>;
  timeline: ConsoleTimelineEvent[];
  tms_writes: Array<{
    id: number;
    action: string;
    status: string;
    attempts: number;
    payload: unknown;
    payload_hash: string;
    idempotency_key: string;
    last_error: string | null;
    verified_at: string | null;
    created_at: string;
    updated_at: string;
  }>;
  llm_calls: Array<{
    id: number;
    purpose: string;
    provider: string;
    model: string;
    prompt_redacted: unknown;
    response_redacted: string;
    prompt_tokens: number;
    completion_tokens: number;
    cost_inr: number;
    latency_ms: number;
    guardrail_status: string;
    created_at: string;
  }>;
  tenant: { key_hash: string; key_hash_prefix: string; source: string };
}

export async function fetchConversationDetail(
  tenant: string | null,
  id: string,
): Promise<ConsoleDetail> {
  return apiRequest<ConsoleDetail>(
    withTenant(`/api/console/conversations/${encodeURIComponent(id)}`, tenant),
  );
}

export async function takeoverConversation(
  tenant: string | null,
  id: string,
  csrf: string,
): Promise<void> {
  await apiRequest(withTenant(`/api/console/conversations/${encodeURIComponent(id)}/takeover`, tenant), {
    method: 'POST',
    csrf,
    body: {},
  });
}

export async function resumeConversation(
  tenant: string | null,
  id: string,
  csrf: string,
): Promise<void> {
  await apiRequest(withTenant(`/api/console/conversations/${encodeURIComponent(id)}/resume`, tenant), {
    method: 'POST',
    csrf,
    body: {},
  });
}

export async function sendOperatorMessage(
  tenant: string | null,
  id: string,
  csrf: string,
  text: string,
): Promise<void> {
  await apiRequest(withTenant(`/api/console/conversations/${encodeURIComponent(id)}/messages`, tenant), {
    method: 'POST',
    csrf,
    body: { text },
  });
}

export interface BrandConfig {
  brand: string;
  tone: 'friendly' | 'formal' | 'playful' | 'concise';
  allowed_actions: Array<'reattempt' | 'address_update' | 'prepaid'>;
  languages: Array<'en' | 'hinglish' | 'hi' | 'ta'>;
  greeting_style: 'standard' | 'warm' | 'brief';
  version: number;
  updated_at?: string;
}

export interface BrandsResponse {
  brands: BrandConfig[];
  tones: string[];
  configurable_actions: string[];
  policy_only_actions: string[];
  languages: string[];
  greeting_styles: string[];
  safety_floor: Record<string, boolean>;
}

export async function fetchBrands(): Promise<BrandsResponse> {
  return apiRequest<BrandsResponse>('/api/console/brands');
}

export async function updateBrandConfig(
  brand: string,
  csrf: string,
  payload: {
    tone: string;
    allowed_actions: string[];
    languages: string[];
    greeting_style: string;
  },
): Promise<BrandConfig> {
  const response = await apiRequest<{ brand: BrandConfig }>(
    `/api/console/brands/${encodeURIComponent(brand)}`,
    { method: 'PUT', csrf, body: payload },
  );
  return response.brand;
}
