import { describe, expect, it } from 'vitest';
import { SUPPORTED_LANGUAGES, type SupportedLanguage } from '../src/config/brands.js';
import { PiiMasker, maskPiiText } from '../src/safety/piiMasker.js';
import { PiiVault } from '../src/safety/piiVault.js';
import { detectStop } from '../src/safety/stop.js';
import { containsForbiddenPromise, findForbiddenPromises } from '../src/safety/promises.js';
import { detectLanguageVariant, matchesScript } from '../src/safety/scripts.js';
import { checkOutputGuardrail, filterFreeformOutput } from '../src/safety/outputGuardrail.js';
import {
  buildAddressConfirmation,
  buildOpening,
  buildReattemptConfirmation,
  getTemplate,
  weekdayForDate,
} from '../src/safety/templates.js';
import { TMS_REASON_CODES } from '../src/tms/types.js';

describe('PII vault and masker', () => {
  it('reuses stable typed placeholders per raw value and separates distinct values', () => {
    const vault = new PiiVault();
    const first = vault.add('PHONE', '9876543210');
    expect(first).toBe('[PHONE_1]');
    expect(vault.add('PHONE', '98765 43210')).toBe('[PHONE_1]');
    expect(vault.add('PHONE', '9123456780')).toBe('[PHONE_2]');
    expect(vault.resolve(first)).toBe('9876543210');
    expect(vault.redactKnown('Call 9876543210 or 9123456780')).toBe('Call [PHONE_1] or [PHONE_2]');
    expect(vault.containsKnownRaw('call 9123456780')).toBe(true);
  });

  it('masks phone numbers, pincodes, address spans, and known identity values', () => {
    const masker = new PiiMasker({
      name: 'Asha Verma',
      phone: '+91 98765 43210',
      addressLine1: 'Flat 4B, Green Park',
      landmark: 'Near Metro Station',
      pincode: '110016',
    });

    const raw = 'Asha Verma, call +91 98765 43210, deliver to Flat 4B, Green Park, New Delhi 110016 near Metro Station';
    const masked = masker.mask(raw);

    expect(masked).not.toContain('Asha');
    expect(masked).not.toContain('98765');
    expect(masked).not.toContain('43210');
    expect(masked).not.toContain('110016');
    expect(masked).not.toContain('Flat 4B');
    expect(masked).not.toContain('Metro Station');
    expect(masked).toContain('[NAME_1]');
    expect(masked).toContain('[PHONE_1]');
    expect(masked).toContain('[PIN_1]');
    expect(masker.containsRawPii(raw)).toBe(true);
    expect(masker.containsRawPii(masked)).toBe(false);
  });

  it('masks representative address text in Hindi and Tamil as well as English/Hinglish', () => {
    const samples = [
      'मकान 12, गली 4, पिनकोड 110016',
      'வீடு 12, தெரு 4, பின்கோடு 600020',
      'Ghar 12, Sector 5, near park, 110016',
    ];
    for (const sample of samples) {
      const masked = maskPiiText(sample);
      expect(masked).not.toContain('110016');
      expect(masked).not.toContain('600020');
      expect(masked).not.toContain('Sector 5');
      expect(masked).not.toContain('गली 4');
      expect(masked).not.toContain('தெரு 4');
      expect(masked).toMatch(/\[ADDR_1\]|\[PIN_1\]/);
    }
    expect(maskPiiText('Call 9876543210')).toBe('Call [PHONE_1]');
    expect(maskPiiText('Deliver to pincode 560001')).toBe('Deliver to pincode [PIN_1]');
  });

  it('detects PII candidates without mutating the input', () => {
    const masker = new PiiMasker();
    expect(masker.detectPii('Call 9876543210 at 560001')).toEqual([
      { type: 'PHONE', value: '9876543210' },
      { type: 'PIN', value: '560001' },
    ]);
  });
});

describe('STOP detection', () => {
  it.each([
    'STOP',
    'stop',
    'Stop please',
    'Please stop messaging me',
    'unsubscribe me',
    'opt out',
    'opt-out',
    'do not message me again',
    "don't text me",
    'remove me from your list',
    'mujhe message mat bhejo',
    'message mat karo',
    'band karo',
    'mujhe aur message nahi chahiye',
    'स्टॉप',
    'मुझे मत भेजो',
    'संदेश मत भेजो',
    'बंद करो',
    'நிறுத்து',
    'செய்தி அனுப்பாதீர்கள்',
    'நிறுத்துங்கள்',
  ])('detects opt-out phrase: %s', (message) => {
    expect(detectStop(message)).toBe(true);
  });

  it.each([
    'There is a bus stop near my house',
    "Please don't stop the delivery",
    'Will the courier stop at my gate?',
    'रुको, मैं अभी आता हूँ',
    'Stop the bus?',
    'hello',
    '',
  ])('does not treat benign text as opt-out: %s', (message) => {
    expect(detectStop(message)).toBe(false);
  });
});

describe('forbidden promise detection', () => {
  it.each([
    'I can offer you a 10% discount',
    'We will give you a full refund',
    'This will be free delivery for you',
    'Guaranteed delivery tomorrow',
    'You will get cashback for this',
    'Aapko पैसे वापस मिल जाएंगे',
    'मैं आपको छूट दे सकता हूँ',
    'உங்களுக்கு தள்ளுபடி தருகிறேன்',
    'இலவச டெலிவரி செய்து தருகிறேன்',
    'உத்தரவாதம் அளிக்கிறேன்',
  ])('flags forbidden promise: %s', (text) => {
    expect(containsForbiddenPromise(text)).toBe(true);
    expect(findForbiddenPromises(text).length).toBeGreaterThan(0);
  });

  it('allows neutral delivery text', () => {
    expect(containsForbiddenPromise('I can help you schedule a new delivery attempt for tomorrow.')).toBe(false);
    expect(containsForbiddenPromise('Aap kal shaam delivery schedule kar sakte hain.')).toBe(false);
  });
});

describe('language variant and script checks', () => {
  it('detects only the fixed four variants from script and Hinglish hints', () => {
    expect(detectLanguageVariant('कृपया मेरा पता बदलें')).toBe('hi');
    expect(detectLanguageVariant('என் முகவரியை மாற்றுங்கள்')).toBe('ta');
    expect(detectLanguageVariant('Mera address galat hai, please change karo')).toBe('hinglish');
    expect(detectLanguageVariant('Please change my delivery address', 'en')).toBe('en');
    expect(detectLanguageVariant('Yes correct', 'hi')).toBe('hinglish');
    expect(detectLanguageVariant('Yes correct')).toBe('en');
  });

  it('checks native script expectations for all four variants', () => {
    expect(matchesScript('नमस्ते, आपका पार्सल कल आएगा।', 'hi')).toBe(true);
    expect(matchesScript('Hello, your parcel is scheduled.', 'hi')).toBe(false);
    expect(matchesScript('வணக்கம், உங்கள் பார்சல் நாளை வரும்.', 'ta')).toBe(true);
    expect(matchesScript('Hello, your parcel arrives tomorrow.', 'ta')).toBe(false);
    expect(matchesScript('Aapka parcel kal aayega.', 'hinglish')).toBe(true);
    expect(matchesScript('आपका पार्सल कल आएगा।', 'hinglish')).toBe(false);
    expect(matchesScript('Your parcel arrives tomorrow.', 'en')).toBe(true);
    expect(matchesScript('', 'en')).toBe(false);
  });
});

describe('output guardrail', () => {
  const masker = new PiiMasker({ name: 'Asha Verma', phone: '9876543210', pincode: '110016' });

  it('accepts safe free-form text in the expected script', () => {
    expect(checkOutputGuardrail('Would you like a morning or evening delivery?', { language: 'en' })).toEqual({ ok: true });
    expect(checkOutputGuardrail('Aap kal shaam delivery chahte hain?', { language: 'hinglish' })).toEqual({ ok: true });
    expect(checkOutputGuardrail('क्या आप कल शाम डिलीवरी चाहते हैं?', { language: 'hi' })).toEqual({ ok: true });
    expect(checkOutputGuardrail('நாளை மாலை டெலிவரி வேண்டுமா?', { language: 'ta' })).toEqual({ ok: true });
  });

  it('blocks forbidden promises, raw PII leaks, script mismatches, empty, and oversized text', () => {
    expect(checkOutputGuardrail('I can give you a 20% discount', { language: 'en' })).toMatchObject({
      ok: false,
      reason: 'forbidden_promise',
    });
    expect(checkOutputGuardrail('Call me on 9876543210', { language: 'en', masker })).toMatchObject({
      ok: false,
      reason: 'raw_pii_leak',
    });
    expect(checkOutputGuardrail('Asha Verma will get the parcel', { language: 'en', masker })).toMatchObject({
      ok: false,
      reason: 'raw_pii_leak',
    });
    expect(checkOutputGuardrail('Hello there', { language: 'hi' })).toMatchObject({
      ok: false,
      reason: 'script_mismatch',
    });
    expect(checkOutputGuardrail('Hello there', { language: 'ta' })).toMatchObject({
      ok: false,
      reason: 'script_mismatch',
    });
    expect(checkOutputGuardrail('   ', { language: 'en' })).toMatchObject({ ok: false, reason: 'empty' });
    expect(checkOutputGuardrail('a'.repeat(700), { language: 'en' })).toMatchObject({
      ok: false,
      reason: 'too_long',
    });
    expect(filterFreeformOutput('I can offer a refund', { language: 'en' })).toBeNull();
    expect(filterFreeformOutput('Would you like a morning delivery?', { language: 'en' })).toBe(
      'Would you like a morning delivery?',
    );
  });

  it('blocks known raw PII even when a generic masker is supplied', () => {
    const masked = masker.mask('Asha Verma, 9876543210, 110016');
    expect(checkOutputGuardrail(masked, { language: 'en', masker }).ok).toBe(true);
  });
});

describe('deterministic templates', () => {
  it('has all safety templates and openings for all four languages in the correct script', () => {
    const keys = [
      'stop_confirm',
      'no_promise',
      'abuse_closure',
      'handoff',
      'write_failed_handoff',
      'redirect',
      'reminder',
      'ask_pincode',
      'pincode_unserved',
      'pincode_transient',
      'invalid_date',
      'ambiguous_date',
      'invalid_slot',
      'already_opted_out',
      'need_confirm',
      'thanks',
    ] as const;
    for (const language of SUPPORTED_LANGUAGES) {
      for (const key of keys) {
        const text = getTemplate(language, key);
        expect(text.length, `${language}:${key}`).toBeGreaterThan(0);
        expect(matchesScript(text, language), `${language}:${key}`).toBe(true);
      }
      for (const reason of TMS_REASON_CODES) {
        const opening = buildOpening(reason, language);
        expect(matchesScript(opening, language), `${language}:${reason}`).toBe(true);
      }
    }
  });

  it('builds confirmations containing weekday, explicit date, slot/address details', () => {
    expect(weekdayForDate('2026-01-05', 'en')).toBe('Monday');
    expect(weekdayForDate('2026-01-05', 'hi')).toBe('सोमवार');
    expect(weekdayForDate('2026-01-05', 'ta')).toBe('திங்கள்');
    for (const language of SUPPORTED_LANGUAGES) {
      const text = buildReattemptConfirmation(language, { date: '2026-01-05', slot: 'morning' });
      expect(text).toContain('2026-01-05');
      expect(text).toContain(weekdayForDate('2026-01-05', language));
      expect(matchesScript(text, language)).toBe(true);

      const address = buildAddressConfirmation(language, {
        line1: 'Flat 4B',
        landmark: 'Near Park',
        city: 'Pune',
        pincode: '411001',
      });
      expect(address).toContain('Flat 4B');
      expect(address).toContain('411001');
      expect(matchesScript(address, language)).toBe(true);
    }
  });

  it('deterministic guardrail templates keep native script for native languages', () => {
    for (const language of ['hi', 'ta'] as SupportedLanguage[]) {
      expect(getTemplate(language, 'no_promise')).toMatch(language === 'hi' ? /[\u0900-\u097F]/ : /[\u0B80-\u0BFF]/);
      expect(getTemplate(language, 'stop_confirm')).toMatch(language === 'hi' ? /[\u0900-\u097F]/ : /[\u0B80-\u0BFF]/);
    }
  });
});
