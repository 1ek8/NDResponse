import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export const ENVELOPE_VERSION = 'v1';

const ALGORITHM = 'aes-256-gcm';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const ENVELOPE_PARTS = 4;

export class CryptoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CryptoError';
  }
}

export interface SecretCryptoOptions {
  /** Optional additional authenticated data bound to the ciphertext; must match on decrypt. */
  aad?: string;
}

export function decodeMasterKey(secret: string): Buffer {
  if (typeof secret !== 'string' || secret.length === 0 || secret.trim() !== secret) {
    throw new CryptoError('Master key must be a non-empty base64 or hex string without whitespace');
  }
  let key: Buffer | null = null;
  if (/^[0-9a-fA-F]{64}$/.test(secret)) {
    key = Buffer.from(secret, 'hex');
  } else if (/^[A-Za-z0-9+/]{43}=?$/.test(secret)) {
    const normalized = secret.endsWith('=') ? secret : `${secret}=`;
    const decoded = Buffer.from(normalized, 'base64');
    if (decoded.length === KEY_BYTES && decoded.toString('base64') === normalized) {
      key = decoded;
    }
  }
  if (key === null) {
    throw new CryptoError('Master key must decode to exactly 32 bytes (base64 or 64-character hex)');
  }
  if (new Set(key).size < 8) {
    key.fill(0);
    throw new CryptoError('Master key is too weak; use 32 random bytes');
  }
  return key;
}

export function isValidMasterKeySecret(secret: string): boolean {
  try {
    const key = decodeMasterKey(secret);
    key.fill(0);
    return true;
  } catch {
    return false;
  }
}

export function generateKeyEncryptionSecret(): string {
  return randomBytes(KEY_BYTES).toString('base64');
}

function encodeSegment(buffer: Buffer): string {
  return buffer.toString('base64url');
}

function decodeSegment(segment: string, field: string): Buffer {
  if (!/^[A-Za-z0-9_-]*$/.test(segment)) {
    throw new CryptoError(`Invalid encrypted secret: malformed ${field}`);
  }
  const decoded = Buffer.from(segment, 'base64url');
  if (decoded.toString('base64url') !== segment) {
    throw new CryptoError(`Invalid encrypted secret: malformed ${field}`);
  }
  return decoded;
}

export function encryptSecret(
  plaintext: string,
  masterKeySecret: string,
  options: SecretCryptoOptions = {},
): string {
  if (typeof plaintext !== 'string') {
    throw new CryptoError('Secret to encrypt must be a string');
  }

  const key = decodeMasterKey(masterKeySecret);
  try {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
    if (options.aad !== undefined) {
      cipher.setAAD(Buffer.from(options.aad, 'utf8'), {
        plaintextLength: Buffer.byteLength(plaintext, 'utf8'),
      });
    }
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return `${ENVELOPE_VERSION}.${encodeSegment(iv)}.${encodeSegment(ciphertext)}.${encodeSegment(authTag)}`;
  } finally {
    key.fill(0);
  }
}

export function decryptSecret(
  envelope: string,
  masterKeySecret: string,
  options: SecretCryptoOptions = {},
): string {
  if (typeof envelope !== 'string') {
    throw new CryptoError('Encrypted secret must be a string');
  }
  const parts = envelope.split('.');
  if (parts.length !== ENVELOPE_PARTS || parts[0] !== ENVELOPE_VERSION) {
    throw new CryptoError('Unsupported encrypted secret envelope');
  }

  const iv = decodeSegment(parts[1] ?? '', 'iv');
  const ciphertext = decodeSegment(parts[2] ?? '', 'ciphertext');
  const authTag = decodeSegment(parts[3] ?? '', 'auth tag');
  if (iv.length !== IV_BYTES) {
    throw new CryptoError('Invalid encrypted secret: invalid iv length');
  }
  if (authTag.length !== TAG_BYTES) {
    throw new CryptoError('Invalid encrypted secret: invalid auth tag length');
  }

  const key = decodeMasterKey(masterKeySecret);
  try {
    const decipher = createDecipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
    if (options.aad !== undefined) {
      decipher.setAAD(Buffer.from(options.aad, 'utf8'));
    }
    decipher.setAuthTag(authTag);
    try {
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    } catch {
      throw new CryptoError('Failed to decrypt secret: authentication failed');
    }
  } finally {
    key.fill(0);
  }
}
