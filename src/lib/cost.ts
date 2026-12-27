export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
}

export interface ModelPrice {
  inputInrPerMillion: number;
  outputInrPerMillion: number;
}

/** Documented conservative conversion assumption for USD-listed OpenCode Console model prices. */
export const INR_PER_USD = 85;

/**
 * OpenCode Console list prices (USD per 1M tokens) converted at INR_PER_USD=85.
 * Source observed 27 Dec 2026 via GET https://opencode.ai/inference/v1/models.
 * Unknown models use a conservative fallback so cost estimates never read artificially low.
 */
export const MODEL_PRICES_INR_PER_MILLION: Record<string, ModelPrice> = {
  fake: { inputInrPerMillion: 0, outputInrPerMillion: 0 },
  'deepseek-v4.1-flash': { inputInrPerMillion: 0.12 * INR_PER_USD, outputInrPerMillion: 0.48 * INR_PER_USD },
  'deepseek-v4.1-flash-fast': { inputInrPerMillion: 0.6 * INR_PER_USD, outputInrPerMillion: 2.4 * INR_PER_USD },
  'glm-5.3-flash': { inputInrPerMillion: 0.15 * INR_PER_USD, outputInrPerMillion: 0.5 * INR_PER_USD },
  'glm-5.3': { inputInrPerMillion: 0.56 * INR_PER_USD, outputInrPerMillion: 1.76 * INR_PER_USD },
  'gpt-5.4-mini': { inputInrPerMillion: 0.75 * INR_PER_USD, outputInrPerMillion: 4.5 * INR_PER_USD },
  'claude-haiku-5-5': { inputInrPerMillion: 0.1 * INR_PER_USD, outputInrPerMillion: 0.5 * INR_PER_USD },
};

export const DEFAULT_MODEL_PRICE_INR_PER_MILLION: ModelPrice = {
  inputInrPerMillion: 0.75 * INR_PER_USD,
  outputInrPerMillion: 4.5 * INR_PER_USD,
};

function assertNonNegativeFinite(name: string, value: number): void {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative finite number`);
  }
}

export function calculateLlmCostInr(model: string, usage: TokenUsage): number {
  assertNonNegativeFinite('promptTokens', usage.promptTokens);
  assertNonNegativeFinite('completionTokens', usage.completionTokens);
  const price = MODEL_PRICES_INR_PER_MILLION[model] ?? DEFAULT_MODEL_PRICE_INR_PER_MILLION;
  const cost =
    (usage.promptTokens / 1_000_000) * price.inputInrPerMillion +
    (usage.completionTokens / 1_000_000) * price.outputInrPerMillion;
  return Number(cost.toFixed(6));
}

export interface CostPerAgentResolvedInput {
  totalLlmCostInr: number;
  conversationCount: number;
  agentResolvedCount: number;
  infraCostPerConversationInr?: number;
}

export interface CostPerAgentResolvedResult {
  llmOnlyInr: number | null;
  loadedInr: number | null;
  infraAssumptionInr: number;
  agentResolvedCount: number;
}

/**
 * Cost per agent-resolved shipment = all LLM call costs + optional infra cost assumption,
 * divided by agent-resolved outcomes (reattempt / address_update / prepaid). Returns null
 * ratios when there are zero agent-resolved shipments.
 */
export function calculateCostPerAgentResolved(
  input: CostPerAgentResolvedInput,
): CostPerAgentResolvedResult {
  assertNonNegativeFinite('totalLlmCostInr', input.totalLlmCostInr);
  assertNonNegativeFinite('infraCostPerConversationInr', input.infraCostPerConversationInr ?? 0);
  if (!Number.isInteger(input.conversationCount) || input.conversationCount < 0) {
    throw new RangeError('conversationCount must be a non-negative integer');
  }
  if (!Number.isInteger(input.agentResolvedCount) || input.agentResolvedCount < 0) {
    throw new RangeError('agentResolvedCount must be a non-negative integer');
  }
  const infraAssumptionInr = Number(
    ((input.infraCostPerConversationInr ?? 0) * input.conversationCount).toFixed(6),
  );
  if (input.agentResolvedCount === 0) {
    return { llmOnlyInr: null, loadedInr: null, infraAssumptionInr, agentResolvedCount: 0 };
  }
  const llmOnly = Number((input.totalLlmCostInr / input.agentResolvedCount).toFixed(4));
  const loaded = Number(
    ((input.totalLlmCostInr + infraAssumptionInr) / input.agentResolvedCount).toFixed(4),
  );
  return { llmOnlyInr: llmOnly, loadedInr: loaded, infraAssumptionInr, agentResolvedCount: input.agentResolvedCount };
}
