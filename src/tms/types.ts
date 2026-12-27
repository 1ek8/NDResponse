import { z } from 'zod';

export const TMS_REASON_CODES = [
  'CUSTOMER_NOT_REACHABLE',
  'ADDRESS_ISSUE',
  'FUTURE_DELIVERY_REQUESTED',
  'CUSTOMER_REFUSED',
  'COD_NOT_READY',
] as const;
export type TmsReasonCode = (typeof TMS_REASON_CODES)[number];

export const TMS_SLOTS = ['morning', 'afternoon', 'evening'] as const;
export type TmsSlot = (typeof TMS_SLOTS)[number];

export const TMS_NDR_STATUSES = ['open', 'closed'] as const;
export type TmsNdrStatus = (typeof TMS_NDR_STATUSES)[number];

export const TMS_LANGUAGES = ['en', 'hinglish', 'hi', 'ta'] as const;
export type TmsLanguage = (typeof TMS_LANGUAGES)[number];

export const TMS_SHIPMENT_WRITE_ACTIONS = [
  'reattempt',
  'address',
  'payment-mode',
  'rto',
  'opt-out',
] as const;
export type TmsShipmentWriteAction = (typeof TMS_SHIPMENT_WRITE_ACTIONS)[number];

const awbSchema = z
  .string()
  .min(1, 'awb must be non-empty')
  .max(128, 'awb must be at most 128 characters')
  .refine((value) => value.trim() === value, 'awb must not have surrounding whitespace');

const pincodeSchema = z.string().regex(/^\d{6}$/, 'pincode must be exactly 6 digits');

function isValidCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [yearText, monthText, dayText] = value.split('-');
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

const reattemptDateSchema = z
  .string()
  .refine(isValidCalendarDate, 'date must be a valid YYYY-MM-DD calendar date')
  .refine((value) => new Date(`${value}T00:00:00Z`).getUTCDay() !== 0, 'date must not be a Sunday');

const httpUrlSchema = z
  .string()
  .min(1)
  .refine((value) => {
    try {
      const url = new URL(value);
      return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname.length > 0;
    } catch {
      return false;
    }
  }, 'url must be a valid http(s) URL');

const idempotencyKeySchema = z
  .string()
  .min(1, 'idempotencyKey must be non-empty')
  .max(255, 'idempotencyKey must be at most 255 characters')
  .refine(
    (value) => !/\s/.test(value) && value.trim() === value,
    'idempotencyKey must not contain whitespace or surrounding spaces',
  );

// ---------------------------------------------------------------------------
// Read / shared response schemas
// ---------------------------------------------------------------------------

export const tmsAddressSchema = z.looseObject({
  line1: z.string(),
  city: z.string(),
  pincode: z.string(),
  landmark: z.string().optional(),
});
export type TmsAddress = z.infer<typeof tmsAddressSchema>;

export const tmsCustomerSchema = z.looseObject({
  name: z.string(),
  phone: z.string(),
  preferred_language: z.string().nullable().optional(),
});
export type TmsCustomer = z.infer<typeof tmsCustomerSchema>;

export const tmsItemSchema = z.looseObject({
  sku: z.string(),
  name: z.string(),
  qty: z.number().int().positive(),
});
export type TmsItem = z.infer<typeof tmsItemSchema>;

export const tmsNdrEventSchema = z.looseObject({
  ndr_id: z.string().min(1),
  awb: z.string().min(1),
  brand: z.string().min(1),
  reason_code: z.enum(TMS_REASON_CODES),
  courier_remark: z.string(),
  attempt_no: z.number().int().positive(),
  attempted_at: z.string().min(1),
  payment_mode: z.string().min(1),
  cod_amount: z.number().nonnegative(),
  customer: tmsCustomerSchema,
  address: tmsAddressSchema,
  items: z.array(tmsItemSchema),
});
export type TmsNdrEvent = z.infer<typeof tmsNdrEventSchema>;

export const tmsNdrListResponseSchema = z.looseObject({
  data: z.array(tmsNdrEventSchema),
  page: z.number().int().positive(),
  per_page: z.number().int().positive(),
  total: z.number().int().nonnegative(),
  next_page: z.number().int().nonnegative().nullable(),
});
export type TmsNdrListResponse = z.infer<typeof tmsNdrListResponseSchema>;

export const tmsNextAttemptSchema = z.looseObject({
  date: z.string().min(1),
  slot: z.enum(TMS_SLOTS),
});
export type TmsNextAttempt = z.infer<typeof tmsNextAttemptSchema>;

export const tmsTimelineEventSchema = z.looseObject({
  at: z.string().min(1),
  event: z.string().min(1),
  detail: z.string(),
});
export type TmsTimelineEvent = z.infer<typeof tmsTimelineEventSchema>;

export const tmsShipmentSchema = z.looseObject({
  awb: z.string().min(1),
  brand: z.string().min(1),
  status: z.string().min(1),
  payment_mode: z.string().min(1),
  cod_amount: z.number().nonnegative(),
  address: tmsAddressSchema,
  next_attempt: tmsNextAttemptSchema.nullable(),
  opted_out: z.boolean(),
  timeline: z.array(tmsTimelineEventSchema),
});
export type TmsShipment = z.infer<typeof tmsShipmentSchema>;

export const tmsShipmentMutationResponseSchema = z.looseObject({
  awb: z.string().min(1),
  status: z.string().min(1),
  next_attempt: tmsNextAttemptSchema.nullable(),
  address: tmsAddressSchema,
  payment_mode: z.string().min(1),
  payment_link: z.string().nullable(),
  opted_out: z.boolean(),
});
export type TmsShipmentMutationResponse = z.infer<typeof tmsShipmentMutationResponseSchema>;

export const tmsPincodeResponseSchema = z.looseObject({
  pincode: z.string().min(1),
  valid: z.boolean(),
  serviceable: z.boolean(),
});
export type TmsPincodeResponse = z.infer<typeof tmsPincodeResponseSchema>;

export const tmsTenantCreatedSchema = z.looseObject({
  tenant_id: z.string().min(1),
  api_key: z.string().min(1),
  ndr_events: z.number().int().nonnegative(),
});
export type TmsTenantCreated = z.infer<typeof tmsTenantCreatedSchema>;

export const tmsWebhookResponseSchema = z.looseObject({
  url: z.string().min(1),
});
export type TmsWebhookResponse = z.infer<typeof tmsWebhookResponseSchema>;

// ---------------------------------------------------------------------------
// Input schemas
// ---------------------------------------------------------------------------

export const createTenantInputSchema = z.strictObject({
  name: z.string().min(1).max(120).refine((value) => value.trim() === value, 'name must not have surrounding whitespace'),
});
export type CreateTenantInput = z.infer<typeof createTenantInputSchema>;

export const listNdrParamsSchema = z.strictObject({
  status: z.enum(TMS_NDR_STATUSES).optional(),
  page: z.number().int().positive().max(1_000_000).optional(),
  per_page: z.number().int().positive().max(1000).optional(),
  awb: awbSchema.optional(),
});
export type ListNdrParams = z.infer<typeof listNdrParamsSchema>;

export const reattemptInputSchema = z.strictObject({
  date: reattemptDateSchema,
  slot: z.enum(TMS_SLOTS),
  note: z.string().max(500).optional(),
});
export type ReattemptInput = z.infer<typeof reattemptInputSchema>;

export const addressUpdateInputSchema = z.strictObject({
  line1: z.string().min(1).max(500),
  landmark: z.string().min(1).max(500),
  city: z.string().min(1).max(120),
  pincode: pincodeSchema,
});
export type AddressUpdateInput = z.infer<typeof addressUpdateInputSchema>;

export const paymentModeInputSchema = z.strictObject({
  mode: z.literal('prepaid'),
});
export type PaymentModeInput = z.infer<typeof paymentModeInputSchema>;

export const rtoInputSchema = z.strictObject({
  reason: z.string().min(1).max(500),
});
export type RtoInput = z.infer<typeof rtoInputSchema>;

export const createWebhookInputSchema = z.strictObject({
  url: httpUrlSchema,
});
export type CreateWebhookInput = z.infer<typeof createWebhookInputSchema>;

export const createSandboxNdrInputSchema = z.strictObject({
  reason_code: z.enum(TMS_REASON_CODES),
  language: z.enum(TMS_LANGUAGES),
  customer_name: z.string().min(1).max(200),
});
export type CreateSandboxNdrInput = z.infer<typeof createSandboxNdrInputSchema>;

export { awbSchema, idempotencyKeySchema, pincodeSchema };

// ---------------------------------------------------------------------------
// Client/fetch types
// ---------------------------------------------------------------------------

export interface TmsFetchInit {
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
  signal: AbortSignal;
}

export type TmsFetch = (url: string, init: TmsFetchInit) => Promise<Response>;

export interface TmsRequestOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface TmsWriteOptions extends TmsRequestOptions {
  /**
   * Stable key for this logical write, owned by the write ledger (P2.4).
   * The raw client never generates or changes this value.
   */
  idempotencyKey: string;
}

export interface TmsClientOptions {
  baseUrl: string;
  apiKey?: string;
  fetchImpl?: TmsFetch;
  timeoutMs?: number;
}
