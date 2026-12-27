import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CryptoError,
  ENVELOPE_VERSION,
  decodeMasterKey,
  decryptSecret,
  encryptSecret,
  generateKeyEncryptionSecret,
  isValidMasterKeySecret,
} from '../src/lib/crypto.js';
import { TEST_KEY_BASE64, TEST_KEY_HEX } from './helpers/env.js';

const RAW_TMS_KEY = 'ndr_sandbox_probe_raw_key_0123456789abcdef';
const OTHER_VALID_KEY = Buffer.from(
  Array.from({ length: 32 }, (_, index) => (index * 11 + 5) % 256),
).toString('base64');

function partsOf(envelope: string): [string, string, string, string] {
  const parts = envelope.split('.');
  if (parts.length !== 4) throw new Error('unexpected envelope');
  return parts as [string, string, string, string];
}

function flipFirstByte(base64url: string): string {
  const buffer = Buffer.from(base64url, 'base64url');
  buffer[0] = (buffer[0] ?? 0) ^ 0xff;
  return buffer.toString('base64url');
}

describe('TMS key encryption helper', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('generates strong random 32-byte master key secrets', () => {
    const first = generateKeyEncryptionSecret();
    const second = generateKeyEncryptionSecret();

    expect(first).not.toBe(second);
    expect(isValidMasterKeySecret(first)).toBe(true);
    expect(decodeMasterKey(first)).toHaveLength(32);
    expect(decodeMasterKey(first).toString('base64')).toBe(first);
    expect(Buffer.from(first, 'base64')).toHaveLength(32);
  });

  it('accepts equivalent base64 and hex forms of the same 32-byte master key', () => {
    const base64Key = decodeMasterKey(TEST_KEY_BASE64);
    const hexKey = decodeMasterKey(TEST_KEY_HEX);

    expect(base64Key).toEqual(hexKey);
    expect(base64Key).toHaveLength(32);

    const envelope = encryptSecret(RAW_TMS_KEY, TEST_KEY_BASE64);
    expect(decryptSecret(envelope, TEST_KEY_HEX)).toBe(RAW_TMS_KEY);
    const envelopeFromHex = encryptSecret(RAW_TMS_KEY, TEST_KEY_HEX);
    expect(decryptSecret(envelopeFromHex, TEST_KEY_BASE64)).toBe(RAW_TMS_KEY);
  });

  it.each([
    RAW_TMS_KEY,
    '',
    'short',
    'unicode: नमस्ते தமிழ் ₹',
    'line one\nline two\twith tabs',
    'x'.repeat(5000),
  ])('round-trips a secret so the raw key remains recoverable (%#)', (plaintext) => {
    const envelope = encryptSecret(plaintext, TEST_KEY_BASE64);

    expect(envelope.startsWith(`${ENVELOPE_VERSION}.`)).toBe(true);
    expect(partsOf(envelope)).toHaveLength(4);
    if (plaintext.length > 0) expect(envelope).not.toContain(plaintext);
    expect(envelope).not.toContain(TEST_KEY_BASE64);
    expect(envelope).not.toContain(TEST_KEY_HEX);
    expect(decryptSecret(envelope, TEST_KEY_BASE64)).toBe(plaintext);
  });

  it('uses a fresh random 12-byte IV for every encryption', () => {
    const first = encryptSecret(RAW_TMS_KEY, TEST_KEY_BASE64);
    const second = encryptSecret(RAW_TMS_KEY, TEST_KEY_BASE64);
    const [, firstIv, firstCiphertext] = partsOf(first);
    const [, secondIv, secondCiphertext] = partsOf(second);

    expect(first).not.toBe(second);
    expect(firstIv).not.toBe(secondIv);
    expect(Buffer.from(firstIv, 'base64url')).toHaveLength(12);
    expect(Buffer.from(secondIv, 'base64url')).toHaveLength(12);
    expect(firstCiphertext).not.toBe(secondCiphertext);
    expect(decryptSecret(first, TEST_KEY_BASE64)).toBe(RAW_TMS_KEY);
    expect(decryptSecret(second, TEST_KEY_BASE64)).toBe(RAW_TMS_KEY);
  });

  it('fails authentication with a wrong master key without leaking secrets', () => {
    const envelope = encryptSecret(RAW_TMS_KEY, TEST_KEY_BASE64);
    const ciphertext = partsOf(envelope)[2];
    let caught: unknown;
    try {
      decryptSecret(envelope, OTHER_VALID_KEY);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(CryptoError);
    const message = caught instanceof Error ? caught.message : '';
    expect(message).toMatch(/authentication failed/i);
    expect(message).not.toContain(RAW_TMS_KEY);
    expect(message).not.toContain(TEST_KEY_BASE64);
    expect(message).not.toContain(TEST_KEY_HEX);
    expect(message).not.toContain(OTHER_VALID_KEY);
    expect(message).not.toContain(ciphertext);
    expect(message).not.toContain(envelope);
  });

  it('detects tampering with the IV, ciphertext, auth tag, or version', () => {
    const envelope = encryptSecret(RAW_TMS_KEY, TEST_KEY_BASE64);
    const [version, iv, ciphertext, tag] = partsOf(envelope);

    const tamperedEnvelopes = [
      `${version}.${flipFirstByte(iv)}.${ciphertext}.${tag}`,
      `${version}.${iv}.${flipFirstByte(ciphertext)}.${tag}`,
      `${version}.${iv}.${ciphertext}.${flipFirstByte(tag)}`,
      `v2.${iv}.${ciphertext}.${tag}`,
      `${version}.${iv}.${ciphertext}`,
      `${version}.${iv}.${ciphertext}.${tag}.extra`,
      'not-an-envelope',
      '',
    ];

    for (const tampered of tamperedEnvelopes) {
      expect(() => decryptSecret(tampered, TEST_KEY_BASE64), tampered).toThrow(CryptoError);
    }
  });

  it('rejects malformed, non-canonical, or wrong-length envelope segments', () => {
    const [, iv, ciphertext, tag] = partsOf(encryptSecret(RAW_TMS_KEY, TEST_KEY_BASE64));
    const shortIv = Buffer.alloc(8, 1).toString('base64url');
    const shortTag = Buffer.alloc(8, 2).toString('base64url');

    const malformed = [
      `${ENVELOPE_VERSION}.${shortIv}.${ciphertext}.${tag}`,
      `${ENVELOPE_VERSION}.${iv}.${ciphertext}.${shortTag}`,
      `${ENVELOPE_VERSION}.!!!!.${ciphertext}.${tag}`,
      `${ENVELOPE_VERSION}.${iv}.${ciphertext}.${tag.replace(/^./, (c) => (c === 'A' ? 'B' : 'A'))}${'='}`,
      `${ENVELOPE_VERSION}.${iv}.${ciphertext}.`,
    ];

    for (const envelope of malformed) {
      expect(() => decryptSecret(envelope, TEST_KEY_BASE64), envelope).toThrow(CryptoError);
    }
  });

  it('supports optional additional authenticated data and rejects mismatches', () => {
    const envelope = encryptSecret(RAW_TMS_KEY, TEST_KEY_BASE64, { aad: 'tenant-key:abc123' });

    expect(decryptSecret(envelope, TEST_KEY_BASE64, { aad: 'tenant-key:abc123' })).toBe(RAW_TMS_KEY);
    expect(() => decryptSecret(envelope, TEST_KEY_BASE64, { aad: 'tenant-key:other' })).toThrow(
      /authentication failed/i,
    );
    expect(() => decryptSecret(envelope, TEST_KEY_BASE64)).toThrow(/authentication failed/i);
  });

  it('rejects weak, short, malformed, or whitespace-padded master keys without echoing them', () => {
    const shortBase64 = Buffer.alloc(31, 7).toString('base64');
    const longBase64 = Buffer.alloc(33, 7).toString('base64');
    const invalidKeys = [
      '',
      'short',
      'replace-me-with-32-byte-base64-or-hex-secret',
      shortBase64,
      longBase64,
      'a'.repeat(64),
      `${TEST_KEY_BASE64}\n`,
      ` ${TEST_KEY_HEX}`,
      'not-base64!!',
      'A'.repeat(44),
    ];

    for (const invalid of invalidKeys) {
      expect(isValidMasterKeySecret(invalid), invalid).toBe(false);
      let caught: unknown;
      try {
        encryptSecret(RAW_TMS_KEY, invalid);
      } catch (error) {
        caught = error;
      }
      expect(caught, invalid).toBeInstanceOf(CryptoError);
      const message = caught instanceof Error ? caught.message : '';
      if (invalid.length > 3) expect(message).not.toContain(invalid);
    }
  });

  it('does not log plaintext, ciphertext, or master keys during success or failure', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);

    const envelope = encryptSecret(RAW_TMS_KEY, TEST_KEY_BASE64);
    expect(decryptSecret(envelope, TEST_KEY_BASE64)).toBe(RAW_TMS_KEY);
    expect(() => decryptSecret(envelope, OTHER_VALID_KEY)).toThrow(CryptoError);

    expect(logSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
    expect(infoSpy).not.toHaveBeenCalled();
  });
});
