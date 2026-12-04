/**
 * Stable, client-facing error codes. These decouple the MCP surface from
 * Azeer's HTTP status codes and never leak upstream internals, tokens, or
 * stack traces. `azeer_code` carries core's own code (e.g. SCOPE_DENIED) and
 * `ref` the X-Azeer-Ref a customer quotes to support.
 */
export type ErrorCode =
  | "invalid_input"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "validation"
  | "rate_limited"
  | "upstream_error"
  | "upstream_unreachable"
  | "read_only"
  | "confirmation_invalid"
  | "unsupported";

export interface ErrorOptions {
  retryAfterSeconds?: number;
  detail?: unknown;
  azeerCode?: string;
  ref?: string;
  status?: number;
}

export class AzeerToolError extends Error {
  readonly code: ErrorCode;
  readonly retryAfterSeconds?: number;
  readonly detail?: unknown;
  readonly azeerCode?: string;
  readonly ref?: string;
  readonly status?: number;

  constructor(code: ErrorCode, message: string, opts: ErrorOptions = {}) {
    super(message);
    this.name = "AzeerToolError";
    this.code = code;
    this.retryAfterSeconds = opts.retryAfterSeconds;
    this.detail = opts.detail;
    this.azeerCode = opts.azeerCode;
    this.ref = opts.ref;
    this.status = opts.status;
  }
}

/** Map an Azeer HTTP status to a stable MCP error code. */
export function codeForStatus(status: number): ErrorCode {
  switch (status) {
    case 400:
      return "invalid_input";
    case 401:
      return "unauthorized";
    case 403:
      return "forbidden";
    case 404:
      return "not_found";
    case 409:
      return "conflict";
    case 422:
      return "validation";
    case 429:
      return "rate_limited";
    default:
      return "upstream_error";
  }
}

/** A hint the model can pass on for core codes that need a person to act. */
const HINTS: Record<string, string> = {
  SCOPE_DENIED: "This connection or API key lacks the scope this needs. A workspace admin can grant it.",
  CONNECTION_PAUSED: "The connection is paused in Azeer (Settings → Connected apps).",
  CONNECTION_SUPERSEDED: "A security change on the Azeer account ended this connection. Reconnect Azeer in the app.",
  PLAN_LOCKED: "The workspace plan does not include this.",
  NOT_A_MEMBER: "The person who connected Azeer is no longer an active member of the workspace.",
  TWO_FA_ENROLLMENT_REQUIRED: "The workspace requires two-factor authentication; enable it in Azeer first.",
  API_KEY_NOT_ALLOWED: "Only a signed-in person can do this in the Azeer app.",
};

export interface ErrorPayload {
  code: ErrorCode;
  message: string;
  azeer_code?: string;
  hint?: string;
  ref?: string;
  retry_after_seconds?: number;
  detail?: unknown;
}

/**
 * Shape the error into the JSON body returned in an MCP tool result with
 * `isError: true`. Deliberately minimal and free of sensitive data.
 */
export function toErrorPayload(err: unknown): ErrorPayload {
  if (err instanceof AzeerToolError) {
    const hint = err.azeerCode ? HINTS[err.azeerCode] : undefined;
    return {
      code: err.code,
      message: err.message,
      ...(err.azeerCode ? { azeer_code: err.azeerCode } : {}),
      ...(hint ? { hint } : {}),
      ...(err.ref ? { ref: err.ref } : {}),
      ...(err.retryAfterSeconds !== undefined ? { retry_after_seconds: err.retryAfterSeconds } : {}),
      ...(err.detail !== undefined ? { detail: err.detail } : {}),
    };
  }
  return { code: "upstream_error", message: "Unexpected error while contacting Azeer." };
}
