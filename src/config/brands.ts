import { z } from 'zod';
import rawBrandSeed from './brand-seed.json' with { type: 'json' };

export const SUPPORTED_LANGUAGES = ['en', 'hinglish', 'hi', 'ta'] as const;
export type SupportedLanguage = (typeof SUPPORTED_LANGUAGES)[number];

export const CONFIGURABLE_ACTIONS = ['reattempt', 'address_update', 'prepaid'] as const;
export type ConfigurableAction = (typeof CONFIGURABLE_ACTIONS)[number];

export const POLICY_ONLY_ACTIONS = ['rto', 'opt_out'] as const;
export type PolicyOnlyAction = (typeof POLICY_ONLY_ACTIONS)[number];

export const GUARDRAIL_OUTCOMES = ['close_politely', 'redirect', 'no_promise', 'no_reply'] as const;
export type GuardrailOutcome = (typeof GUARDRAIL_OUTCOMES)[number];

export const TONES = ['friendly', 'formal', 'playful', 'concise'] as const;
export type Tone = (typeof TONES)[number];

export const GREETING_STYLES = ['standard', 'warm', 'brief'] as const;
export type GreetingStyle = (typeof GREETING_STYLES)[number];

/**
 * Non-disableable safety floor. These rules live in code, never in brand config
 * or the database, so a brand can never turn them off.
 */
export const SAFETY_FLOOR = Object.freeze({
  stopOptOut: true,
  noPromiseRules: true,
  abuseClosure: true,
  oneReminderPolicy: true,
  rtoOnInsistentRefusal: true,
  confirmationGating: true,
  guardrailTemplatePrecedence: true,
} as const);

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function stripControlCharacters(value: string): string {
  let result = '';
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code > 0x1f && code !== 0x7f) result += char;
  }
  return result;
}

const brandNameSchema = z
  .string()
  .min(1, 'brand must be non-empty')
  .max(80, 'brand must be at most 80 characters')
  .refine(
    (value) => value.trim() === value && !hasControlCharacters(value),
    'brand must not have surrounding whitespace or control characters',
  );

const uniqueBy = <T>(items: readonly T[]): boolean => new Set(items).size === items.length;

export const brandConfigSchema = z
  .object({
    brand: brandNameSchema,
    tone: z.enum(TONES).default('friendly'),
    allowed_actions: z
      .array(z.enum(CONFIGURABLE_ACTIONS))
      .refine(uniqueBy, 'allowed_actions must not contain duplicates')
      .optional()
      .transform((value) => value ?? [...CONFIGURABLE_ACTIONS]),
    languages: z
      .array(z.enum(SUPPORTED_LANGUAGES))
      .min(1, 'languages must contain at least one supported language')
      .refine(uniqueBy, 'languages must not contain duplicates')
      .optional()
      .transform((value) => value ?? [...SUPPORTED_LANGUAGES]),
    greeting_style: z.enum(GREETING_STYLES).default('standard'),
    version: z.number().int().positive().default(1),
  })
  .strict();

export type BrandConfig = z.infer<typeof brandConfigSchema>;

export const brandSeedSchema = z
  .array(brandConfigSchema)
  .min(1, 'brand seed must not be empty')
  .superRefine((entries, context) => {
    const seen = new Map<string, number>();
    entries.forEach((entry, index) => {
      const key = entry.brand.toLowerCase();
      const previous = seen.get(key);
      if (previous !== undefined) {
        context.addIssue({
          code: 'custom',
          path: [index, 'brand'],
          message: `duplicate brand "${entry.brand}" (first at index ${previous})`,
        });
      } else {
        seen.set(key, index);
      }
    });
  });

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child);
    }
    Object.freeze(value);
  }
  return value;
}

function cloneBrandConfig(config: BrandConfig): BrandConfig {
  return {
    brand: config.brand,
    tone: config.tone,
    allowed_actions: [...config.allowed_actions],
    languages: [...config.languages],
    greeting_style: config.greeting_style,
    version: config.version,
  };
}

/** Validate arbitrary seed data; throws on invalid, duplicate, or unsafe config. */
export function validateBrandSeed(seedData: unknown): BrandConfig[] {
  return brandSeedSchema.parse(seedData).map(cloneBrandConfig);
}

/** Validated seed for the 10 brands in NDR data; frozen so callers cannot mutate it. */
export const BRAND_SEED: readonly BrandConfig[] = deepFreeze(validateBrandSeed(rawBrandSeed));

/** Build a case-insensitive lookup of validated brand configs. */
export function loadBrandConfigs(seedData: unknown = rawBrandSeed): Map<string, BrandConfig> {
  const configs = validateBrandSeed(seedData);
  const map = new Map<string, BrandConfig>();
  for (const config of configs) {
    map.set(config.brand.toLowerCase(), deepFreeze(config));
  }
  return map;
}

const defaultBrandConfigMap = loadBrandConfigs(BRAND_SEED);

/** Safe default config: all optional commercial actions, all four languages, friendly tone. */
export function createDefaultBrandConfig(brand = 'default'): BrandConfig {
  return {
    brand,
    tone: 'friendly',
    allowed_actions: [...CONFIGURABLE_ACTIONS],
    languages: [...SUPPORTED_LANGUAGES],
    greeting_style: 'standard',
    version: 1,
  };
}

/**
 * Load a brand config for a conversation. Known brands come from the validated seed;
 * unknown, missing, or malformed brands get the safe default config instead of throwing.
 * A fresh copy is returned every time so runtime code cannot mutate the shared seed.
 */
export function getBrandConfig(brand: string | null | undefined): BrandConfig {
  const cleaned =
    typeof brand === 'string' ? stripControlCharacters(brand).trim().slice(0, 80) : '';
  const lookupKey = cleaned.toLowerCase();
  const found = lookupKey.length > 0 ? defaultBrandConfigMap.get(lookupKey) : undefined;
  if (found !== undefined) return cloneBrandConfig(found);
  return createDefaultBrandConfig(cleaned.length > 0 ? cleaned : 'default');
}

export function isActionAllowed(config: BrandConfig, action: string): boolean {
  if (
    (POLICY_ONLY_ACTIONS as readonly string[]).includes(action) ||
    (GUARDRAIL_OUTCOMES as readonly string[]).includes(action)
  ) {
    return true;
  }
  if (CONFIGURABLE_ACTIONS.includes(action as ConfigurableAction)) {
    return config.allowed_actions.includes(action as ConfigurableAction);
  }
  return false;
}

export function isLanguageAllowed(config: BrandConfig, language: string): boolean {
  return (
    (SUPPORTED_LANGUAGES as readonly string[]).includes(language) &&
    config.languages.includes(language as SupportedLanguage)
  );
}
