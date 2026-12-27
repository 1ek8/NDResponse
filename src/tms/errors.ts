export type TmsErrorCode =
  | 'CONFIGURATION'
  | 'AUTH_MISSING'
  | 'VALIDATION'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'RATE_LIMITED'
  | 'SERVER'
  | 'HTTP'
  | 'NETWORK'
  | 'TIMEOUT'
  | 'ABORTED'
  | 'INVALID_RESPONSE'
  | 'PAGINATION';

export interface TmsErrorDetails {
  code: TmsErrorCode;
  retryable: boolean;
  status?: number | undefined;
  serverCode?: string | undefined;
  serverMessage?: string | undefined;
  retryAfterMs?: number | undefined;
  timeoutMs?: number | undefined;
  issues?: readonly string[] | undefined;
}

export class TmsError extends Error {
  readonly code: TmsErrorCode;
  readonly retryable: boolean;
  readonly status: number | undefined;
  readonly serverCode: string | undefined;
  readonly serverMessage: string | undefined;
  readonly retryAfterMs: number | undefined;
  readonly timeoutMs: number | undefined;
  readonly issues: readonly string[] | undefined;

  constructor(message: string, details: TmsErrorDetails) {
    super(message);
    this.name = new.target.name;
    this.code = details.code;
    this.retryable = details.retryable;
    this.status = details.status;
    this.serverCode = details.serverCode;
    this.serverMessage = details.serverMessage;
    this.retryAfterMs = details.retryAfterMs;
    this.timeoutMs = details.timeoutMs;
    this.issues = details.issues;
  }
}

export class TmsConfigurationError extends TmsError {
  constructor(message: string) {
    super(message, { code: 'CONFIGURATION', retryable: false });
  }
}

export class TmsAuthMissingError extends TmsError {
  constructor(message = 'TMS API key is required for this endpoint') {
    super(message, { code: 'AUTH_MISSING', retryable: false });
  }
}

export class TmsValidationError extends TmsError {
  constructor(
    message: string,
    details: {
      issues?: readonly string[] | undefined;
      status?: number | undefined;
      serverCode?: string | undefined;
      serverMessage?: string | undefined;
    } = {},
  ) {
    super(message, {
      code: 'VALIDATION',
      retryable: false,
      issues: details.issues,
      status: details.status,
      serverCode: details.serverCode,
      serverMessage: details.serverMessage,
    });
  }
}

export class TmsAuthError extends TmsError {
  constructor(
    status: number,
    message: string,
    details: {
      serverCode?: string | undefined;
      serverMessage?: string | undefined;
    } = {},
  ) {
    super(message, {
      code: status === 403 ? 'FORBIDDEN' : 'UNAUTHORIZED',
      retryable: false,
      status,
      serverCode: details.serverCode,
      serverMessage: details.serverMessage,
    });
  }
}

export class TmsNotFoundError extends TmsError {
  constructor(
    message: string,
    details: {
      serverCode?: string | undefined;
      serverMessage?: string | undefined;
    } = {},
  ) {
    super(message, {
      code: 'NOT_FOUND',
      retryable: false,
      status: 404,
      serverCode: details.serverCode,
      serverMessage: details.serverMessage,
    });
  }
}

export class TmsConflictError extends TmsError {
  constructor(
    message: string,
    details: {
      serverCode?: string | undefined;
      serverMessage?: string | undefined;
    } = {},
  ) {
    super(message, {
      code: 'CONFLICT',
      retryable: false,
      status: 409,
      serverCode: details.serverCode,
      serverMessage: details.serverMessage,
    });
  }
}

export class TmsRateLimitError extends TmsError {
  constructor(
    message: string,
    details: {
      retryAfterMs?: number | undefined;
      serverCode?: string | undefined;
      serverMessage?: string | undefined;
    } = {},
  ) {
    super(message, {
      code: 'RATE_LIMITED',
      retryable: true,
      status: 429,
      retryAfterMs: details.retryAfterMs,
      serverCode: details.serverCode,
      serverMessage: details.serverMessage,
    });
  }
}

export class TmsServerError extends TmsError {
  constructor(
    status: number,
    message: string,
    details: {
      serverCode?: string | undefined;
      serverMessage?: string | undefined;
    } = {},
  ) {
    super(message, {
      code: 'SERVER',
      retryable: true,
      status,
      serverCode: details.serverCode,
      serverMessage: details.serverMessage,
    });
  }
}

export class TmsHttpError extends TmsError {
  constructor(
    status: number,
    message: string,
    details: {
      serverCode?: string | undefined;
      serverMessage?: string | undefined;
    } = {},
  ) {
    super(message, {
      code: 'HTTP',
      retryable: status === 408,
      status,
      serverCode: details.serverCode,
      serverMessage: details.serverMessage,
    });
  }
}

export class TmsNetworkError extends TmsError {
  constructor(message = 'TMS network request failed') {
    super(message, { code: 'NETWORK', retryable: true });
  }
}

export class TmsTimeoutError extends TmsError {
  constructor(
    timeoutMs: number,
    message = `TMS request timed out after ${timeoutMs}ms`,
  ) {
    super(message, { code: 'TIMEOUT', retryable: true, timeoutMs });
  }
}

export class TmsAbortError extends TmsError {
  constructor(message = 'TMS request was aborted') {
    super(message, { code: 'ABORTED', retryable: false });
  }
}

export class TmsPaginationError extends TmsError {
  constructor(message: string) {
    super(message, { code: 'PAGINATION', retryable: false });
  }
}

export class TmsParseError extends TmsError {
  constructor(
    status: number,
    message: string,
    issues: readonly string[] = [],
  ) {
    super(message, {
      code: 'INVALID_RESPONSE',
      retryable: false,
      status,
      issues,
    });
  }
}
