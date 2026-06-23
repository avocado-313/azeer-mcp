import { requireToken } from "../auth/context.js";
import { loadConfig } from "../config.js";
import { AzeerToolError, codeForStatus } from "../util/errors.js";
import { logger } from "../util/logger.js";

const config = loadConfig();

export type QueryValue = string | number | boolean | undefined | null;

export interface RequestOptions {
  method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  /** Query string parameters; undefined/null values are dropped. */
  query?: Record<string, QueryValue>;
  /** JSON request body. */
  body?: unknown;
  /** Per-call timeout override (ms). */
  timeoutMs?: number;
}

const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);
const MAX_RETRIES = 3;

function buildUrl(path: string, query?: Record<string, QueryValue>): string {
  const base = config.azeerBaseUrl;
  const url = new URL(path.startsWith("/") ? base + path : `${base}/${path}`);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null) continue;
      url.searchParams.set(key, String(value));
    }
  }
  return url.toString();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryAfter(res: Response): number | undefined {
  const header = res.headers.get("retry-after");
  if (!header) return undefined;
  const seconds = Number(header);
  return Number.isFinite(seconds) ? seconds : undefined;
}

/** Best-effort extraction of an upstream message without leaking internals. */
function safeMessage(payload: unknown, fallback: string): string {
  if (payload && typeof payload === "object") {
    const obj = payload as Record<string, unknown>;
    for (const key of ["message", "error", "msg", "detail"]) {
      const v = obj[key];
      if (typeof v === "string" && v.length > 0 && v.length < 500) return v;
    }
  }
  return fallback;
}

/**
 * Perform a request against the Azeer core REST API on behalf of the active
 * caller. The caller's token (from auth context) is forwarded as a Bearer
 * credential; this server holds no credentials of its own and never mutates
 * the tenant scope baked into that token.
 */
export async function azeerRequest<T = unknown>(path: string, options: RequestOptions = {}): Promise<T> {
  const token = requireToken();
  const url = buildUrl(path, options.query);
  const method = options.method ?? "GET";

  let attempt = 0;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? config.requestTimeoutMs);
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          ...(options.body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timeout);
      const aborted = err instanceof Error && err.name === "AbortError";
      if (!aborted && attempt < MAX_RETRIES) {
        await sleep(backoffMs(attempt++));
        continue;
      }
      throw new AzeerToolError(
        "upstream_unreachable",
        aborted ? "Azeer API request timed out." : "Could not reach the Azeer API.",
      );
    } finally {
      clearTimeout(timeout);
    }

    if (res.ok) {
      if (res.status === 204) return undefined as T;
      const text = await res.text();
      if (!text) return undefined as T;
      try {
        return JSON.parse(text) as T;
      } catch {
        throw new AzeerToolError("upstream_error", "Azeer API returned a malformed response.");
      }
    }

    // Retry transient failures.
    if (RETRYABLE_STATUSES.has(res.status) && attempt < MAX_RETRIES) {
      const retryAfter = parseRetryAfter(res);
      await sleep(retryAfter !== undefined ? retryAfter * 1000 : backoffMs(attempt));
      attempt++;
      continue;
    }

    const code = codeForStatus(res.status);
    let payload: unknown;
    try {
      payload = await res.json();
    } catch {
      payload = undefined;
    }
    logger.warn({ status: res.status, method, path, code }, "azeer api error");
    throw new AzeerToolError(code, safeMessage(payload, `Azeer API request failed (${res.status}).`), {
      retryAfterSeconds: code === "rate_limited" ? parseRetryAfter(res) : undefined,
    });
  }
}

/** Exponential backoff with jitter (no Math.random dependency on first attempt). */
function backoffMs(attempt: number): number {
  const base = 200 * 2 ** attempt;
  const jitter = Math.floor(Math.random() * 100);
  return Math.min(base + jitter, 3_000);
}

/** Liveness probe used by /health: HEAD the Azeer base URL with a short timeout. */
export async function pingAzeer(timeoutMs = 2_000): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(config.azeerBaseUrl, { method: "HEAD", signal: controller.signal });
    return res.status < 500;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
