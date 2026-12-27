import { PiiVault, type PiiType } from './piiVault.js';

const PHONE_PATTERN = /(?<!\d)(?:\+?91[\s.-]?|0)?[6-9]\d{4}[\s.-]?\d{5}(?!\d)/g;
const PINCODE_PATTERN = /(?<![A-Za-z0-9])[1-9]\d{5}(?![A-Za-z0-9])/g;
const STRONG_ADDRESS_CUE =
  /\b(?:flat|apartment|apt|house|h\.?\s*no\.?|plot|sector|street|st\.?|road|rd\.?|lane|nagar|colony|enclave|vihar|marg|building|bldg|floor|block|phase|ghar|makaan|veedhi|theru)\b|(?:फ्लैट|मकान|घर|गली|सड़क|कॉलोनी|सेक्टर|प्लॉट|नगर)|(?:வீடு|தெரு|நகர்|காலனி|செக்டர்|பிளாட்|சாலை)/i;

export interface PiiIdentity {
  name?: string | undefined;
  phone?: string | undefined;
  addressLine1?: string | undefined;
  landmark?: string | undefined;
  pincode?: string | undefined;
}

function normalizePhoneDigits(value: string): string {
  const digits = value.replace(/\D/g, '');
  return digits.length > 10 ? digits.slice(-10) : digits;
}

function normalizePin(value: string): string {
  return value.replace(/\D/g, '');
}

/**
 * Regex safety-net masker. Used with a per-conversation PiiVault; the structural
 * address rule (never forwarding raw ADDRESS_ISSUE text to the LLM) is enforced in
 * the orchestrator, not by relying on this regex alone.
 */
export class PiiMasker {
  readonly vault: PiiVault;

  constructor(identity: PiiIdentity = {}, vault?: PiiVault) {
    this.vault = vault ?? new PiiVault();
    this.registerIdentity(identity);
  }

  registerIdentity(identity: PiiIdentity): void {
    if (identity.name !== undefined && identity.name.trim().length > 0) {
      this.vault.add('NAME', identity.name);
    }
    if (identity.phone !== undefined && normalizePhoneDigits(identity.phone).length >= 10) {
      this.vault.add('PHONE', identity.phone);
    }
    if (identity.addressLine1 !== undefined && identity.addressLine1.trim().length > 0) {
      this.vault.add('ADDR', identity.addressLine1);
    }
    if (identity.landmark !== undefined && identity.landmark.trim().length > 0) {
      this.vault.add('ADDR', identity.landmark);
    }
    if (identity.pincode !== undefined && /^\d{6}$/.test(identity.pincode)) {
      this.vault.add('PIN', identity.pincode);
    }
  }

  /** Mask raw PII in a string using typed placeholders, reusing vault placeholders when known. */
  mask(text: string): string {
    if (text.length === 0) return text;
    let output = this.vault.redactKnown(text);

    output = output.replace(PHONE_PATTERN, (match) => this.vault.add('PHONE', match));
    output = output.replace(PINCODE_PATTERN, (match) => this.vault.add('PIN', match));

    const addressMatch = STRONG_ADDRESS_CUE.exec(output);
    if (addressMatch !== null && addressMatch.index !== undefined) {
      const tail = output.slice(addressMatch.index);
      const hasStructure = /\d|,/.test(tail) || /\[(?:ADDR|PIN)_\d+\]/.test(output);
      if (hasStructure) {
        const existingAddress = this.vault.entries().find((entry) => entry.token.startsWith('[ADDR_'));
        const token =
          existingAddress?.token ??
          this.vault.add('ADDR', tail.replace(/\[(?:PHONE|PIN|NAME)_\d+\]/g, '').trim());
        output = `${output.slice(0, addressMatch.index)}${token}`;
      }
    }
    return output;
  }

  /** True if text contains raw known identity values or un-masked phone/pincode/address spans. */
  containsRawPii(text: string): boolean {
    if (this.vault.containsKnownRaw(text)) return true;
    if (new RegExp(PHONE_PATTERN.source).test(text)) return true;
    if (new RegExp(PINCODE_PATTERN.source).test(text)) return true;
    const addressMatch = new RegExp(STRONG_ADDRESS_CUE.source, 'i').exec(text);
    if (addressMatch !== null && addressMatch.index !== undefined) {
      const tail = text.slice(addressMatch.index);
      if (/\d|,/.test(tail)) return true;
    }
    return false;
  }

  detectPii(text: string): Array<{ type: PiiType; value: string }> {
    const found: Array<{ type: PiiType; value: string }> = [];
    for (const match of text.matchAll(new RegExp(PHONE_PATTERN.source, 'g'))) {
      if (match[0] !== undefined) found.push({ type: 'PHONE', value: match[0] });
    }
    for (const match of text.matchAll(new RegExp(PINCODE_PATTERN.source, 'g'))) {
      if (match[0] !== undefined) found.push({ type: 'PIN', value: match[0] });
    }
    return found;
  }
}

export function maskPiiText(text: string, identity?: PiiIdentity): string {
  const masker = new PiiMasker(identity);
  return masker.mask(text);
}

export { normalizePhoneDigits, normalizePin };
