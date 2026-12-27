import { z } from 'zod';

const PLACEHOLDER_PATTERN =
  /(replace[-_ ]?me|change[-_ ]?me|changeme|placeholder|your[-_ ]|example|todo|secret[-_ ]?here|not[-_ ]?a[-_ ]?secret)/i;

const WEAK_PASSWORDS = new Set([
  'password1234',
  'password12345',
  '123456789012',
  'qwertyuiop12',
  'adminadmin12',
  'letmein12345',
  'welcome12345',
]);

function looksLikePlaceholder(value: string): boolean {
  return PLACEHOLDER_PATTERN.test(value);
}

function hasLowVariety(value: string): boolean {
  return new Set(value).size < 5;
}

function isStrongPassword(value: string): boolean {
  return (
    value.trim() === value &&
    value.length >= 12 &&
    !looksLikePlaceholder(value) &&
    !hasLowVariety(value) &&
    !WEAK_PASSWORDS.has(value.toLowerCase())
  );
}

function isStrongSessionSecret(value: string): boolean {
  return (
    value.trim() === value &&
    value.length >= 32 &&
    !looksLikePlaceholder(value) &&
    !hasLowVariety(value)
  );
}

function isKeyEncryptionSecret(value: string): boolean {
  if (value.trim() !== value) return false;
  if (/^[0-9a-fA-F]{64}$/.test(value)) return true;
  if (/^[A-Za-z0-9+/]{43}=?$/.test(value)) {
    const normalized = value.endsWith('=') ? value : `${value}=`;
    const decoded = Buffer.from(normalized, 'base64');
    return decoded.length === 32 && decoded.toString('base64') === normalized;
  }
  return false;
}

function isDatabaseUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'postgres:' || url.protocol === 'postgresql:';
  } catch {
    return false;
  }
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function booleanFromEnv(defaultValue: boolean) {
  return z.preprocess(
    (value) => (value === undefined || value === '' ? String(defaultValue) : value),
    z.enum(['true', 'false']).transform((value) => value === 'true'),
  );
}

function intFromEnv(min: number, max: number, defaultValue: number) {
  return z.preprocess(
    (value) => (value === undefined || value === '' ? defaultValue : value),
    z.coerce.number().int().min(min).max(max),
  );
}

function numberFromEnv(min: number, defaultValue: number) {
  return z.preprocess(
    (value) => (value === undefined || value === '' ? defaultValue : value),
    z.coerce.number().finite().min(min),
  );
}

const optionalString = z.preprocess(
  (value) => (value === undefined || value === '' ? undefined : value),
  z.string().min(1).optional(),
);

export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: intFromEnv(1, 65_535, 3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  DATABASE_URL: z
    .string()
    .min(1)
    .refine(isDatabaseUrl, 'must be a valid postgres:// or postgresql:// URL'),
  TMS_BASE_URL: z
    .string()
    .refine(isHttpUrl, 'must be a valid http(s) URL')
    .default('https://d2fx6o52qv8n2b.cloudfront.net'),
  APP_BASE_URL: z.string().refine(isHttpUrl, 'must be a valid http(s) URL').default('http://localhost:3000'),
  WORKER_ENABLED: booleanFromEnv(false),
  REPLICA_COUNT: intFromEnv(0, 1000, 1).refine(
    (value) => value === 1,
    'must be 1; the in-memory rate limiter and worker assume a single replica',
  ),

  KEY_ENCRYPTION_SECRET: z
    .string()
    .refine(isKeyEncryptionSecret, 'must be a 32-byte key encoded as base64 or 64-character hex'),
  OPS_SESSION_SECRET: z
    .string()
    .refine(isStrongSessionSecret, 'must be at least 32 characters and not a placeholder or weak value'),
  OPS_PASSWORD: z
    .string()
    .refine(isStrongPassword, 'must be at least 12 characters and not a default, placeholder, or weak password'),
  LLM_API_KEY: optionalString,
  TMS_DEMO_KEY: optionalString,

  LLM_PROVIDER: z.enum(['openai', 'anthropic', 'gemini', 'fake', 'neon']).default('fake'),
  LLM_MODEL: z.string().min(1).default('fake'),
  LLM_SPEND_CAP_INR: numberFromEnv(0, 500),
  INFRA_COST_PER_CONVERSATION_INR: numberFromEnv(0, 0),

  EVAL_HOOKS_ENABLED: booleanFromEnv(false),
  HOOK_RATE_LIMIT_PER_MIN: intFromEnv(1, 10_000, 30),
  HOOK_MAX_BODY_KB: intFromEnv(1, 1024, 16),
  MAX_ACTIVE_CONVERSATIONS_PER_KEY: intFromEnv(1, 10_000, 25),

  AUTO_START_NDRS: booleanFromEnv(false),
  INVITE_CHANNEL: z.string().min(1).default('mock'),
  POLL_INTERVAL_SECONDS: intFromEnv(1, 86_400, 60),
  POLL_BUDGET_RPM: intFromEnv(1, 30, 12),
  REMINDER_DELAY_SECONDS: intFromEnv(1, 86_400, 900),
  NO_REPLY_HANDOFF_SECONDS: intFromEnv(1, 86_400, 1800),

  EVAL_GOLD_PATH: optionalString,
  EVAL_SPLIT_PATH: z.string().min(1).default('eval/data/split.json'),
});

export type AppConfig = z.infer<typeof envSchema>;

export class ConfigValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigValidationError';
  }
}

export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const result = envSchema.safeParse(env);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('; ');
    throw new ConfigValidationError(`Invalid environment configuration: ${details}`);
  }
  return result.data;
}
