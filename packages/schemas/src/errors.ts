export const ERROR_CODES = {
  ERR_INVALID_SIGNATURE: "ERR_INVALID_SIGNATURE",
  ERR_UNAUTHORIZED_PEER: "ERR_UNAUTHORIZED_PEER",
  ERR_SERVICE_NOT_FOUND: "ERR_SERVICE_NOT_FOUND",
  ERR_SERVICE_PAUSED: "ERR_SERVICE_PAUSED",
  ERR_SERVICE_RETIRED: "ERR_SERVICE_RETIRED",
  ERR_ISOLATION_TIER_INSUFFICIENT: "ERR_ISOLATION_TIER_INSUFFICIENT",
  ERR_SCHEMA_VALIDATION_FAILED: "ERR_SCHEMA_VALIDATION_FAILED",
  ERR_RATE_LIMITED: "ERR_RATE_LIMITED",
  ERR_BUDGET_EXCEEDED: "ERR_BUDGET_EXCEEDED",
  ERR_IDEMPOTENCY_CONFLICT: "ERR_IDEMPOTENCY_CONFLICT",
  ERR_DELEGATION_LOOP: "ERR_DELEGATION_LOOP",
  ERR_EXECUTION_TIMEOUT: "ERR_EXECUTION_TIMEOUT",
  ERR_NODE_RESTARTED: "ERR_NODE_RESTARTED",
  ERR_RUNTIME_UNAVAILABLE: "ERR_RUNTIME_UNAVAILABLE",
  ERR_EXECUTION_FAILED: "ERR_EXECUTION_FAILED",
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

export class ApidError extends Error {
  readonly code: ErrorCode;
  readonly httpStatus: number;
  readonly details?: Record<string, unknown>;

  constructor(
    code: ErrorCode,
    message: string,
    httpStatus = 400,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "ApidError";
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
  }

  toJSON(): Record<string, unknown> {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.details ? { details: this.details } : {}),
      },
    };
  }
}
