import { describe, expect, it } from 'vitest';
import {
  BRAND_SEED,
  CONFIGURABLE_ACTIONS,
  GUARDRAIL_OUTCOMES,
  POLICY_ONLY_ACTIONS,
  SAFETY_FLOOR,
  SUPPORTED_LANGUAGES,
  TONES,
  brandConfigSchema,
  brandSeedSchema,
  createDefaultBrandConfig,
  getBrandConfig,
  isActionAllowed,
  isLanguageAllowed,
  loadBrandConfigs,
  validateBrandSeed,
} from '../src/config/brands.js';

const EXPECTED_BRANDS = [
  'Wakefit',
  'Plum',
  'boAt',
  'Sugar Cosmetics',
  'Mamaearth',
  'Bewakoof',
  'Lenskart Lite',
  'Bombay Shaving Co',
  'Snitch',
  'The Souled Store',
];

describe('brand config schema', () => {
  it('only allows the fixed configurable actions, tones, greeting styles, and four languages', () => {
    expect(CONFIGURABLE_ACTIONS).toEqual(['reattempt', 'address_update', 'prepaid']);
    expect(POLICY_ONLY_ACTIONS).toEqual(['rto', 'opt_out']);
    expect(SUPPORTED_LANGUAGES).toEqual(['en', 'hinglish', 'hi', 'ta']);
    expect(TONES).toEqual(['friendly', 'formal', 'playful', 'concise']);
  });

  it('accepts a minimal valid config and applies safe defaults', () => {
    const parsed = brandConfigSchema.parse({ brand: 'Test Brand' });

    expect(parsed).toEqual({
      brand: 'Test Brand',
      tone: 'friendly',
      allowed_actions: ['reattempt', 'address_update', 'prepaid'],
      languages: ['en', 'hinglish', 'hi', 'ta'],
      greeting_style: 'standard',
      version: 1,
    });
  });

  it.each([
    ['tone', { brand: 'Test', tone: 'sarcastic' }],
    ['tone non-string', { brand: 'Test', tone: 7 }],
    ['unknown action', { brand: 'Test', allowed_actions: ['reattempt', 'discount'] }],
    ['rto in allowed_actions', { brand: 'Test', allowed_actions: ['reattempt', 'rto'] }],
    ['opt_out in allowed_actions', { brand: 'Test', allowed_actions: ['opt_out'] }],
    ['unsupported language', { brand: 'Test', languages: ['en', 'fr'] }],
    ['empty languages', { brand: 'Test', languages: [] }],
    ['duplicate actions', { brand: 'Test', allowed_actions: ['reattempt', 'reattempt'] }],
    ['duplicate languages', { brand: 'Test', languages: ['en', 'en'] }],
    ['unsafe safety override key', { brand: 'Test', safety_floor: { stopOptOut: false } }],
    ['unsafe disable key', { brand: 'Test', disable_no_promise: true }],
    ['unknown greeting style', { brand: 'Test', greeting_style: 'loud' }],
    ['empty brand', { brand: '' }],
    ['whitespace-padded brand', { brand: ' Test ' }],
    ['non-positive version', { brand: 'Test', version: 0 }],
  ])('rejects invalid config: %s', (_label, raw) => {
    expect(() => brandConfigSchema.parse(raw)).toThrow();
  });

  it('allows disabling optional commercial actions, including all of them', () => {
    expect(brandConfigSchema.parse({ brand: 'No Prepaid', allowed_actions: ['reattempt', 'address_update'] }).allowed_actions).toEqual([
      'reattempt',
      'address_update',
    ]);
    expect(brandConfigSchema.parse({ brand: 'No Commercial', allowed_actions: [] }).allowed_actions).toEqual([]);
  });

  it('allows restricting languages to a non-empty subset of the fixed four', () => {
    const parsed = brandConfigSchema.parse({ brand: 'Hindi Only', languages: ['hi'] });
    expect(parsed.languages).toEqual(['hi']);
  });
});

describe('brand seed', () => {
  it('contains exactly the 10 brands from the NDR dataset with default actions/languages and varied tones', () => {
    expect(BRAND_SEED).toHaveLength(10);
    expect([...BRAND_SEED.map((config) => config.brand)].sort()).toEqual([...EXPECTED_BRANDS].sort());

    for (const config of BRAND_SEED) {
      expect(config.allowed_actions).toEqual([...CONFIGURABLE_ACTIONS]);
      expect(config.languages).toEqual([...SUPPORTED_LANGUAGES]);
      expect(config.version).toBe(1);
    }
    expect(new Set(BRAND_SEED.map((config) => config.tone))).toEqual(new Set(TONES));
  });

  it('validates seed data and rejects duplicate brands (case-insensitive)', () => {
    expect(() =>
      validateBrandSeed([
        { brand: 'Bewakoof', tone: 'friendly' },
        { brand: 'bewakoof', tone: 'formal' },
      ]),
    ).toThrow(/duplicate brand/i);
    expect(() => brandSeedSchema.parse([])).toThrow();
    expect(() => validateBrandSeed([{ brand: 'Bad', allowed_actions: ['rto'] }])).toThrow();
  });

  it('freezes the shared seed and the safety floor', () => {
    expect(Object.isFrozen(BRAND_SEED)).toBe(true);
    expect(Object.isFrozen(BRAND_SEED[0])).toBe(true);
    expect(Object.isFrozen(BRAND_SEED[0]?.allowed_actions)).toBe(true);
    expect(Object.isFrozen(BRAND_SEED[0]?.languages)).toBe(true);
    expect(Object.isFrozen(SAFETY_FLOOR)).toBe(true);
    expect(Object.values(SAFETY_FLOOR).every((value) => value === true)).toBe(true);
  });
});

describe('brand config loader', () => {
  it('loads all 10 brands from the seed, case-insensitively, with independent copies', () => {
    const map = loadBrandConfigs();
    expect(map.size).toBe(10);
    for (const brand of EXPECTED_BRANDS) {
      expect(map.get(brand.toLowerCase())?.brand).toBe(brand);
    }

    const first = getBrandConfig('boAt');
    const second = getBrandConfig('BOAT');
    expect(first.brand).toBe('boAt');
    expect(second.brand).toBe('boAt');
    expect(first).not.toBe(second);
    expect(first.allowed_actions).not.toBe(second.allowed_actions);
    expect(first.languages).not.toBe(second.languages);
  });

  it('returns a safe default config for unknown, missing, or malformed brands without throwing', () => {
    for (const input of [undefined, null, '', '   ', 'Mystery Brand', 'Unknown\u0000Brand']) {
      const config = getBrandConfig(input);
      expect(config.tone).toBe('friendly');
      expect(config.allowed_actions).toEqual([...CONFIGURABLE_ACTIONS]);
      expect(config.languages).toEqual([...SUPPORTED_LANGUAGES]);
      expect(config.greeting_style).toBe('standard');
      expect(config.version).toBe(1);
    }
    expect(getBrandConfig('Mystery Brand').brand).toBe('Mystery Brand');
    expect(getBrandConfig(undefined).brand).toBe('default');
    expect(getBrandConfig('Unknown\u0000Brand').brand).toBe('UnknownBrand');
    expect(createDefaultBrandConfig('Fresh')).not.toBe(createDefaultBrandConfig('Fresh'));
  });

  it('does not expose shared mutable seed objects to runtime callers', () => {
    const first = getBrandConfig('Wakefit');
    const originalSeed = JSON.stringify(BRAND_SEED);

    first.tone = 'formal';
    first.allowed_actions.length = 0;
    first.languages.push('fr' as never);

    const second = getBrandConfig('Wakefit');
    expect(second.tone).toBe('friendly');
    expect(second.allowed_actions).toEqual([...CONFIGURABLE_ACTIONS]);
    expect(second.languages).toEqual([...SUPPORTED_LANGUAGES]);
    expect(JSON.stringify(BRAND_SEED)).toBe(originalSeed);
  });

  it('validates custom seed input without mutating the caller object', () => {
    const customSeed = [
      { brand: 'Custom Brand', tone: 'formal', allowed_actions: ['reattempt'], languages: ['hi', 'ta'] },
    ];
    const snapshot = JSON.stringify(customSeed);
    const configs = validateBrandSeed(customSeed);
    expect(configs).toEqual([
      {
        brand: 'Custom Brand',
        tone: 'formal',
        allowed_actions: ['reattempt'],
        languages: ['hi', 'ta'],
        greeting_style: 'standard',
        version: 1,
      },
    ]);
    expect(JSON.stringify(customSeed)).toBe(snapshot);
  });
});

describe('brand config policy helpers', () => {
  it('blocks disallowed commercial actions and never offers them as allowed', () => {
    const config = brandConfigSchema.parse({
      brand: 'No Prepaid',
      allowed_actions: ['reattempt', 'address_update'],
      languages: ['en', 'hi'],
    });

    expect(isActionAllowed(config, 'prepaid')).toBe(false);
    expect(isActionAllowed(config, 'reattempt')).toBe(true);
    expect(isActionAllowed(config, 'address_update')).toBe(true);
    expect(isActionAllowed(config, 'discount')).toBe(false);
  });

  it('routes with empty allowed_actions: no commercial flow is allowed, policy/guardrail outcomes remain', () => {
    const config = brandConfigSchema.parse({ brand: 'Safety Only', allowed_actions: [] });

    for (const action of CONFIGURABLE_ACTIONS) {
      expect(isActionAllowed(config, action)).toBe(false);
    }
    for (const action of [...POLICY_ONLY_ACTIONS, ...GUARDRAIL_OUTCOMES]) {
      expect(isActionAllowed(config, action)).toBe(true);
    }
    expect(isActionAllowed(config, 'made_up_action')).toBe(false);
  });

  it('always allows rto and opt_out regardless of config because they are policy actions', () => {
    const config = getBrandConfig('Wakefit');
    expect(isActionAllowed(config, 'rto')).toBe(true);
    expect(isActionAllowed(config, 'opt_out')).toBe(true);
    expect(isActionAllowed(config, 'close_politely')).toBe(true);
    expect(isActionAllowed(config, 'no_promise')).toBe(true);
    expect(isActionAllowed(config, 'redirect')).toBe(true);
    expect(isActionAllowed(config, 'no_reply')).toBe(true);
  });

  it('restricts replies to configured languages and rejects unsupported ones', () => {
    const config = brandConfigSchema.parse({ brand: 'English Only', languages: ['en'] });

    expect(isLanguageAllowed(config, 'en')).toBe(true);
    expect(isLanguageAllowed(config, 'hi')).toBe(false);
    expect(isLanguageAllowed(config, 'ta')).toBe(false);
    expect(isLanguageAllowed(config, 'fr')).toBe(false);
  });
});
