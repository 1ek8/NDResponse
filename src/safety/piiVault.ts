export type PiiType = 'PHONE' | 'NAME' | 'ADDR' | 'PIN';

const TYPE_PREFIX: Record<PiiType, string> = {
  PHONE: 'PHONE',
  NAME: 'NAME',
  ADDR: 'ADDR',
  PIN: 'PIN',
};

/**
 * Per-conversation mapping between typed placeholders and raw PII values.
 * Raw values are kept only in memory/access-controlled storage, never forwarded to the LLM.
 */
export class PiiVault {
  private readonly rawToToken = new Map<string, string>();
  private readonly tokenToRaw = new Map<string, string>();
  private readonly counters: Record<PiiType, number> = { PHONE: 0, NAME: 0, ADDR: 0, PIN: 0 };

  add(type: PiiType, rawValue: string): string {
    const normalized = rawValue.trim();
    if (normalized.length === 0) {
      throw new Error('Cannot store an empty PII value');
    }
    const mapKey = this.mapKey(type, normalized);
    const existing = this.rawToToken.get(mapKey);
    if (existing !== undefined) return existing;
    this.counters[type] += 1;
    const token = `[${TYPE_PREFIX[type]}_${this.counters[type]}]`;
    this.rawToToken.set(mapKey, token);
    this.tokenToRaw.set(token, normalized);
    return token;
  }

  resolve(token: string): string | undefined {
    return this.tokenToRaw.get(token);
  }

  /** Replace any known raw values in the text with their placeholders (longest values first). */
  redactKnown(text: string): string {
    const entries = [...this.tokenToRaw.entries()].sort((a, b) => b[1].length - a[1].length);
    let output = text;
    for (const [token, raw] of entries) {
      output = output.split(raw).join(token);
      const escaped = raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (escaped.length > 0) {
        output = output.replace(new RegExp(escaped, 'gi'), token);
      }
    }
    return output;
  }

  /** Check whether text contains any known raw PII value. */
  containsKnownRaw(text: string): boolean {
    for (const raw of this.tokenToRaw.values()) {
      if (raw.length > 0 && text.includes(raw)) return true;
      if (raw.length > 0 && text.toLowerCase().includes(raw.toLowerCase())) return true;
    }
    return false;
  }

  entries(): Array<{ token: string; raw: string }> {
    return [...this.tokenToRaw.entries()].map(([token, raw]) => ({ token, raw }));
  }

  clear(): void {
    this.rawToToken.clear();
    this.tokenToRaw.clear();
    this.counters.PHONE = 0;
    this.counters.NAME = 0;
    this.counters.ADDR = 0;
    this.counters.PIN = 0;
  }

  private mapKey(type: PiiType, value: string): string {
    return `${type}:${type === 'NAME' ? value.toLowerCase() : value.replace(/\D/g, '') || value}`;
  }
}
