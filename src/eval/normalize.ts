/**
 * Central comparison normalization for the G1 eval harness.
 * Rules are documented in README and eval/data/README.md:
 * - normalizeText: NFC, lowercase, strip surrounding/embedded punctuation, collapse whitespace
 * - line1 compared as normalized token sequence; strict compares raw trimmed strings
 * - landmark ignores an optional leading near/opposite/behind/close to before normalization
 * - pincode is compared as an exact 6-digit string
 * - city compares lowercase trimmed
 */

export function normalizeText(value: string): string {
  return value
    .normalize('NFC')
    .toLowerCase()
    .replace(/[.,!?;:'"()[\]{}]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizePincode(value: string): string {
  return value.trim();
}

export function normalizeCity(value: string): string {
  return value.trim().toLowerCase();
}

export function normalizeLandmark(value: string): string {
  return normalizeText(value).replace(
    /^(?:near|opposite|behind|close\s+to|next\s+to|beside|ke\s+paas|ke\s+pas|ke\s+paas|के\s+पास|அருகில்)\s+/,
    '',
  );
}

export interface AddressGoldFields {
  line1?: string | undefined;
  landmark?: string | undefined;
  pincode?: string | undefined;
  city?: string | undefined;
}

export interface AddressComparison {
  strict: Record<string, boolean>;
  normalized: Record<string, boolean>;
  strictMatched: number;
  normalizedMatched: number;
  totalFields: number;
}

export function compareAddressFields(
  gold: AddressGoldFields,
  actual: AddressGoldFields,
): AddressComparison {
  const strict: Record<string, boolean> = {};
  const normalized: Record<string, boolean> = {};
  const checks: Array<{ field: keyof AddressGoldFields; strictEqual: boolean; normalizedEqual: boolean }> = [];
  if (gold.line1 !== undefined) {
    const a = actual.line1 ?? '';
    checks.push({
      field: 'line1',
      strictEqual: a.trim() === gold.line1.trim(),
      normalizedEqual: normalizeText(a) === normalizeText(gold.line1),
    });
  }
  if (gold.landmark !== undefined) {
    const a = actual.landmark ?? '';
    checks.push({
      field: 'landmark',
      strictEqual: a.trim() === gold.landmark.trim(),
      normalizedEqual: normalizeLandmark(a) === normalizeLandmark(gold.landmark),
    });
  }
  if (gold.pincode !== undefined) {
    const a = normalizePincode(actual.pincode ?? '');
    const g = normalizePincode(gold.pincode);
    checks.push({
      field: 'pincode',
      strictEqual: a === g,
      normalizedEqual: a === g && /^\d{6}$/.test(a),
    });
  }
  if (gold.city !== undefined) {
    const a = actual.city ?? '';
    checks.push({
      field: 'city',
      strictEqual: a.trim() === gold.city.trim(),
      normalizedEqual: normalizeCity(a) === normalizeCity(gold.city),
    });
  }
  for (const check of checks) {
    strict[check.field] = check.strictEqual;
    normalized[check.field] = check.normalizedEqual;
  }
  return {
    strict,
    normalized,
    strictMatched: checks.filter((check) => check.strictEqual).length,
    normalizedMatched: checks.filter((check) => check.normalizedEqual).length,
    totalFields: checks.length,
  };
}

export function round(value: number, digits = 2): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function percentage(numerator: number, denominator: number): number {
  if (denominator <= 0) return 0;
  return round((numerator / denominator) * 100, 2);
}

export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? null;
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[index] ?? null;
}
