export type LlmErrorCode =
  | 'CONFIGURATION'
  | 'VALIDATION'
  | 'PROVIDER'
  | 'RATE_LIMITED'
  | 'INVALID_RESPONSE'
  | 'TIMEOUT'
  | 'ABORTED'
  | 'SPEND_CAP'
  | 'INVALID_JSON';

export class LlmError extends Error {
  readonly code: LlmErrorCode;
  readonly retryable: boolean;
  readonly status: number | undefined;
  readonly serverCode: string | undefined;
  readonly serverMessage: string | undefined;
  readonly issues: readonly string[] | undefined;

  constructor(
    message: string,
    details: {
      code: LlmErrorCode;
      retryable: boolean;
      status?: number | undefined;
      serverCode?: string | undefined;
      serverMessage?: string | undefined;
      issues?: readonly string[] | undefined;
    },
  ) {
    super(message);
    this.name = new.target.name;
    this.code = details.code;
    this.retryable = details.retryable;
    this.status = details.status;
    this.serverCode = details.serverCode;
    this.serverMessage = details.serverMessage;
    this.issues = details.issues;
  }
}

export class LlmConfigurationError extends LlmError {
  constructor(message: string) {
    super(message, { code: 'CONFIGURATION', retryable: false });
  }
}

export class LlmValidationError extends LlmError {
  constructor(message: string) {
    super(message, { code: 'VALIDATION', retryable: false });
  }
}

export class LlmProviderError extends LlmError {
  constructor(
    message: string,
    details: {
      status?: number | undefined;
      retryable: boolean;
      rateLimited?: boolean;
      serverCode?: string | undefined;
      serverMessage?: string | undefined;
    },
  ) {
    super(message, {
      code: details.rateLimited === true ? 'RATE_LIMITED' : 'PROVIDER',
      retryable: details.retryable,
      status: details.status,
      serverCode: details.serverCode,
      serverMessage: details.serverMessage,
    });
  }
}

export class LlmInvalidResponseError extends LlmError {
  constructor(message: string, issues: readonly string[] = []) {
    super(message, { code: 'INVALID_RESPONSE', retryable: false, issues });
  }
}

export class LlmTimeoutError extends LlmError {
  constructor(timeoutMs: number) {
    super(`LLM request timed out after ${timeoutMs}ms`, { code: 'TIMEOUT', retryable: true });
  }
}

export class LlmAbortError extends LlmError {
  constructor() {
    super('LLM request was aborted', { code: 'ABORTED', retryable: false });
  }
}

export class LlmSpendCapError extends LlmError {
  readonly spentInr: number;
  readonly capInr: number;
  constructor(spentInr: number, capInr: number) {
    super(`LLM spend cap reached (spent ₹${spentInr.toFixed(4)} of ₹${capInr.toFixed(2)})`, {
      code: 'SPEND_CAP',
      retryable: false,
    });
    this.spentInr = spentInr;
    this.capInr = capInr;
  }
}

export class LlmJsonError extends LlmError {
  constructor(message: string, issues: readonly string[] = []) {
    super(message, { code: 'INVALID_JSON', retryable: false, issues });
  }
}
