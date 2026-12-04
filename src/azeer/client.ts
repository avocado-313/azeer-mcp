import { randomBytes } from "node:crypto";
import { requireAuth } from "../auth/context.js";
import { upstreamAuthHeaders } from "../auth/credential.js";
import { forgetExchange } from "../auth/exchange.js";
import { loadConfig } from "../config.js";
import { AzeerToolError, codeForStatus } from "../util/errors.js";
import { logger } from "../util/logger.js";
import { VERSION } from "../version.js";

/**
 * The Azeer v2 API client. Every call:
 *  - authenticates as the active caller (X-API-Key, or the exchanged token of
 *    a connected app) — the server holds no credential of its own;
 *  - has a deadline and follows the MCP request's cancellation;
 *  - is retried only when that is safe: reads, and writes that carry an
 *    idempotency key (a send that timed out after core accepted it must not
 *    reach the customer twice);
 *  - parses the v2 envelope and maps errors to stable codes with core's code
 *    and the X-Azeer-Ref reference.
 */
const config = loadConfig();

export type QueryValue = string | number | boolean | undefined | null | readonly (string | number)[];
export type Method = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";

export interface RequestOptions {
  method?: Method;
  /** Query parameters; undefined/null dropped, arrays joined with commas. */
  query?: Record<string, QueryValue>;
  /** JSON body. */
  body?: unknown;
  /** Cancellation of the MCP request. */
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Sent as Idempotency-Key; makes a write safe to retry. */
  idempotencyKey?: string;
  /** Marks a write idempotent by its nature (PUT, DELETE, add/remove sets). */
  idempotent?: boolean;
  /** Extra request headers (If-Match). Never credentials: those come from the auth context. */
  headers?: Record<string, string>;
}

export interface V2Error {
  code?: string;
  message?: string;
  field?: string;
  details?: Record<string, unknown>;
}

const MAX_ATTEMPTS = 3;
const RETRY_STATUS_SAFE = new Set([429, 500, 502, 503, 504]);
const RETRY_STATUS_KEYED = new Set([429, 502, 503, 504]);
const MAX_RETRY_AFTER_S = 10;

function buildUrl(path: string, query?: Record<string, QueryValue>): string {
  const url = new URL(config.azeerBaseUrl + (path.startsWith("/") ? path : `/${path}`));
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null || value === "") continue;
      if (Array.isArray(value)) {
        if (value.length > 0) url.searchParams.set(key, value.join(","));
        continue;
      }
      url.searchParams.set(key, String(value));
    }
  }
  return url.toString();
}

/** Path segment encoder: ids from the model never change the path shape. */
export function seg(v: string | number): string {
  const s = String(v);
  if (!s || s === "." || s === "..") throw new AzeerToolError("invalid_input", "An id is empty or invalid.");
  return encodeURIComponent(s);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        reject(new AzeerToolError("upstream_error", "The request was cancelled."));
      },
      { once: true },
    );
  });
}

function retryAfterSeconds(res: Response): number | undefined {
  const h = res.headers.get("retry-after");
  if (!h) return undefined;
  const n = Number(h);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

function backoffMs(attempt: number): number {
  return Math.min(250 * 2 ** attempt + Math.floor(Math.random() * 150), 3_000);
}

/** A W3C traceparent so one trace runs from the MCP into core. */
function traceparent(): string {
  return `00-${randomBytes(16).toString("hex")}-${randomBytes(8).toString("hex")}-01`;
}

/** Last seen per-credential rate-limit state (sizes the local guard). */
export interface RateState {
  limit?: number;
  remaining?: number;
}
const rateStates = new Map<string, RateState>();
export function rateStateFor(fp: string): RateState | undefined {
  return rateStates.get(fp);
}

/**
 * Perform a request and return the parsed JSON body (the v2 envelope), or
 * undefined for an empty body.
 */
export async function azeerRequest<T = unknown>(path: string, options: RequestOptions = {}): Promise<T> {
  const auth = requireAuth();
  const method = options.method ?? "GET";
  const safe = method === "GET";
  const retryable = safe || Boolean(options.idempotencyKey) || options.idempotent === true;
  const url = buildUrl(path, options.query);
  let reauthed = false;

  for (let attempt = 0; ; attempt++) {
    const timeout = AbortSignal.timeout(options.timeoutMs ?? config.requestTimeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const headers: Record<string, string> = {
      ...(options.headers ?? {}),
      ...(await upstreamAuthHeaders(auth.credential, options.signal)),
      Accept: "application/json",
      "User-Agent": `azeer-mcp/${VERSION}`,
      traceparent: traceparent(),
    };
    if (options.body !== undefined) headers["Content-Type"] = "application/json";
    if (options.idempotencyKey) headers["Idempotency-Key"] = options.idempotencyKey;

    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers,
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        signal,
      });
    } catch (err) {
      if (options.signal?.aborted) throw new AzeerToolError("upstream_error", "The request was cancelled.");
      const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
      // A write that timed out may have been applied: never resend it
      // unless it is idempotent.
      if (retryable && attempt + 1 < MAX_ATTEMPTS) {
        await sleep(backoffMs(attempt), options.signal);
        continue;
      }
      throw new AzeerToolError(
        "upstream_unreachable",
        timedOut
          ? retryable
            ? "Azeer did not answer in time."
            : "Azeer did not answer in time. The action may still have been applied; check before retrying."
          : "Could not reach the Azeer API.",
      );
    }

    const limit = Number(res.headers.get("x-ratelimit-limit"));
    const remaining = Number(res.headers.get("x-ratelimit-remaining"));
    if (Number.isFinite(limit) && limit > 0) {
      rateStates.set(auth.credential.fingerprint, { limit, remaining: Number.isFinite(remaining) ? remaining : undefined });
    }
    const ref = res.headers.get("x-azeer-ref") ?? undefined;

    if (res.ok) {
      if (res.status === 204) return undefined as T;
      const text = await res.text();
      if (!text) return undefined as T;
      try {
        return JSON.parse(text) as T;
      } catch {
        throw new AzeerToolError("upstream_error", "Azeer returned a malformed response.", { ref });
      }
    }

    let payload: { error?: V2Error; ref?: string; error_type?: string; message?: string } | undefined;
    try {
      payload = (await res.json()) as typeof payload;
    } catch {
      payload = undefined;
    }
    // Plan and entitlement gates answer outside the v2 envelope:
    // {success:false, allowed:false, error_type, message}.
    const err: V2Error =
      payload?.error ??
      (typeof payload?.error_type === "string"
        ? { code: payload.error_type, message: typeof payload.message === "string" ? payload.message : undefined }
        : {});
    const azeerCode = typeof err.code === "string" ? err.code : undefined;

    // A connected app's exchanged token expired or was revoked between the
    // exchange and this call: exchange once more before giving up.
    if (
      res.status === 401 &&
      auth.credential.kind === "oauth" &&
      !reauthed &&
      (azeerCode === "OAUTH_TOKEN_EXPIRED" || azeerCode === "OAUTH_TOKEN_INVALID")
    ) {
      forgetExchange(auth.credential.token);
      reauthed = true;
      attempt--;
      continue;
    }

    const retrySet = safe ? RETRY_STATUS_SAFE : RETRY_STATUS_KEYED;
    if (retryable && retrySet.has(res.status) && attempt + 1 < MAX_ATTEMPTS) {
      const ra = retryAfterSeconds(res);
      if (ra === undefined || ra <= MAX_RETRY_AFTER_S) {
        await sleep(ra !== undefined ? ra * 1000 : backoffMs(attempt), options.signal);
        continue;
      }
    }

    const code = codeForStatus(res.status);
    logger.warn({ status: res.status, method, path: routeTemplate(path), azeerCode, ref }, "azeer api error");
    const message =
      typeof err.message === "string" && err.message.length > 0 && err.message.length < 600
        ? err.message
        : `Azeer API request failed (${res.status}).`;
    throw new AzeerToolError(code, message, {
      azeerCode,
      ref: ref ?? payload?.ref,
      status: res.status,
      retryAfterSeconds: res.status === 429 ? retryAfterSeconds(res) : undefined,
      detail: err.field || err.details ? { ...(err.field ? { field: err.field } : {}), ...(err.details ?? {}) } : undefined,
    });
  }
}

/** Ids replaced so logs carry a route shape, never ids. */
function routeTemplate(path: string): string {
  return path
    .split("?")[0]!
    .replace(/\/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, "/:uuid")
    .replace(/\/\d+(?=\/|$)/g, "/:id");
}

// ── v2 envelopes ────────────────────────────────────────────────────────────

export interface V2Single<T> {
  success: boolean;
  data: T;
}

export interface V2List<T> {
  success: boolean;
  data: T[] | null;
  meta?: Record<string, unknown>;
}

/** GET/POST… returning a v2 single envelope's data. */
export async function single<T = Record<string, unknown>>(path: string, options: RequestOptions = {}): Promise<T> {
  const env = await azeerRequest<V2Single<T> | undefined>(path, options);
  if (env === undefined) return undefined as T;
  if (typeof env !== "object" || env === null || !("data" in env)) {
    throw new AzeerToolError("upstream_error", "Azeer returned an unexpected response shape.");
  }
  return env.data;
}

/** A v2 list envelope: its items and meta. */
export async function list<T = Record<string, unknown>>(
  path: string,
  options: RequestOptions = {},
): Promise<{ items: T[]; meta: Record<string, unknown> }> {
  const env = await azeerRequest<V2List<T> | undefined>(path, options);
  if (!env || typeof env !== "object") return { items: [], meta: {} };
  const items = Array.isArray(env.data) ? env.data : [];
  return { items, meta: env.meta ?? {} };
}

/** Liveness probe used by /health. */
export async function pingAzeer(timeoutMs = 2_000): Promise<boolean> {
  try {
    const res = await fetch(`${config.azeerBaseUrl}/`, { method: "GET", signal: AbortSignal.timeout(timeoutMs) });
    return res.status < 500;
  } catch {
    return false;
  }
}
