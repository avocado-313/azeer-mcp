/**
 * Stable, client-facing error codes. These decouple the MCP surface from
 * Azeer's HTTP status codes and never leak upstream internals, tokens, or
 * stack traces.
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
  | "unsupported";

export class AzeerToolError extends Error {
  readonly code: ErrorCode;
  /** Optional retry hint in seconds (e.g. for rate_limited). */
  readonly retryAfterSeconds?: number;
  /** Safe, structured detail to surface to the model (never secrets). */
  readonly detail?: unknown;

  constructor(code: ErrorCode, message: string, opts?: { retryAfterSeconds?: number; detail?: unknown }) {
    super(message);
    this.name = "AzeerToolError";
    this.code = code;
    this.retryAfterSeconds = opts?.retryAfterSeconds;
    this.detail = opts?.detail;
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
      return status >= 500 ? "upstream_error" : "upstream_error";
  }
}

/**
 * Shape the error into the JSON body returned in an MCP tool result with
 * `isError: true`. Deliberately minimal and free of sensitive data.
 */
export function toErrorPayload(err: unknown): { code: ErrorCode; message: string; retry_after_seconds?: number; detail?: unknown } {
  if (err instanceof AzeerToolError) {
    return {
      code: err.code,
      message: err.message,
      ...(err.retryAfterSeconds !== undefined ? { retry_after_seconds: err.retryAfterSeconds } : {}),
      ...(err.detail !== undefined ? { detail: err.detail } : {}),
    };
  }
  return { code: "upstream_error", message: "Unexpected error while contacting Azeer." };
}
