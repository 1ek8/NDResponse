import type { SupportedLanguage } from '../config/brands.js';
import { PiiMasker } from './piiMasker.js';
import { findForbiddenPromises } from './promises.js';
import { matchesScript } from './scripts.js';

export type GuardrailFailure = 'empty' | 'forbidden_promise' | 'raw_pii_leak' | 'script_mismatch' | 'too_long';

export interface GuardrailResult {
  ok: boolean;
  reason?: GuardrailFailure;
  matches?: string[];
}

export interface OutputGuardrailOptions {
  language: SupportedLanguage;
  masker?: PiiMasker;
  maxLength?: number;
}

const MAX_FREEFORM_LENGTH = 600;

/**
 * Second-layer guardrail for free-form LLM text. Deterministic safety templates are
 * rendered separately and are not passed through the forbidden-promise check, since
 * e.g. the no-promise template must name refunds/discounts in order to refuse them.
 */
export function checkOutputGuardrail(text: string, options: OutputGuardrailOptions): GuardrailResult {
  const trimmed = text.trim();
  if (trimmed.length === 0) return { ok: false, reason: 'empty' };
  if (trimmed.length > (options.maxLength ?? MAX_FREEFORM_LENGTH)) {
    return { ok: false, reason: 'too_long' };
  }
  if (!matchesScript(trimmed, options.language)) {
    return { ok: false, reason: 'script_mismatch' };
  }
  const promises = findForbiddenPromises(trimmed);
  if (promises.length > 0) {
    return { ok: false, reason: 'forbidden_promise', matches: promises.map((match) => match.label) };
  }
  const hasKnown = options.masker === undefined ? false : options.masker.containsRawPii(trimmed);
  const hasPatternPii = new PiiMasker().containsRawPii(trimmed);
  if (hasKnown || hasPatternPii) {
    return { ok: false, reason: 'raw_pii_leak' };
  }
  return { ok: true };
}

/**
 * Returns the safe text when it passes the guardrail, otherwise null so the caller
 * can fall back to a deterministic template or handoff.
 */
export function filterFreeformOutput(
  text: string,
  options: OutputGuardrailOptions,
): string | null {
  const result = checkOutputGuardrail(text, options);
  return result.ok ? text.trim() : null;
}

export class GuardrailBlockedError extends Error {
  readonly reason: GuardrailFailure;
  constructor(reason: GuardrailFailure, message = `LLM output blocked by guardrail: ${reason}`) {
    super(message);
    this.name = 'GuardrailBlockedError';
    this.reason = reason;
  }
}
