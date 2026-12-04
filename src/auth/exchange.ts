import { createHash } from "node:crypto";
import { loadConfig } from "../config.js";
import { AzeerToolError } from "../util/errors.js";
import { logger } from "../util/logger.js";

/**
 * RFC 8693 token exchange. An app's token is issued for this MCP server (its
 * audience is the MCP resource) and core refuses it at the API. The server
 * authenticates as itself and swaps it for an API token of the same
 * connection, which core caps to the subject token's remaining life. Pausing
 * or disconnecting the connection stops both.
 *
 * Exchanged tokens are cached in memory by a hash of the subject token until
 * shortly before they expire; concurrent calls for the same subject share one
 * exchange.
 */
interface Cached {
  token: string;
  expiresAt: number;
}

const SAFETY_MS = 30_000;
const MAX_ENTRIES = 20_000;
const cache = new Map<string, Cached>();
const inflight = new Map<string, Promise<string>>();

const TOKEN_EXCHANGE = "urn:ietf:params:oauth:grant-type:token-exchange";
const ACCESS_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:access_token";

/** Raised when the subject token is no longer valid: the app must re-auth. */
export class InvalidSubjectToken extends AzeerToolError {
  constructor(message: string) {
    super("unauthorized", message, { azeerCode: "OAUTH_TOKEN_INVALID", status: 401 });
  }
}

function keyOf(subject: string): string {
  return createHash("sha256").update(subject).digest("hex");
}

export async function exchangeForApiToken(subject: string, signal?: AbortSignal): Promise<string> {
  const key = keyOf(subject);
  const hit = cache.get(key);
  if (hit && hit.expiresAt - SAFETY_MS > Date.now()) return hit.token;
  const running = inflight.get(key);
  if (running) return running;
  const p = doExchange(subject, signal)
    .then((res) => {
      if (cache.size >= MAX_ENTRIES) evict();
      cache.set(key, res);
      return res.token;
    })
    .finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

/** Forget an exchanged token (core refused it: revoked or paused connection). */
export function forgetExchange(subject: string): void {
  cache.delete(keyOf(subject));
}

async function doExchange(subject: string, signal?: AbortSignal): Promise<Cached> {
  const c = loadConfig();
  if (!c.oauthClientId || !c.oauthClientSecret) {
    throw new AzeerToolError("unauthorized", "This server does not accept connected-app tokens.");
  }
  const body = new URLSearchParams({
    grant_type: TOKEN_EXCHANGE,
    subject_token: subject,
    subject_token_type: ACCESS_TOKEN_TYPE,
    requested_token_type: ACCESS_TOKEN_TYPE,
  });
  const basic = Buffer.from(
    `${encodeURIComponent(c.oauthClientId)}:${encodeURIComponent(c.oauthClientSecret)}`,
  ).toString("base64");
  const timeout = AbortSignal.timeout(c.requestTimeoutMs);
  let res: Response;
  try {
    res = await fetch(`${c.azeerBaseUrl}/v2/oauth/token`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${basic}`,
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch {
    throw new AzeerToolError("upstream_unreachable", "Could not reach Azeer to verify the connection.");
  }
  let payload: Record<string, unknown> = {};
  try {
    payload = (await res.json()) as Record<string, unknown>;
  } catch {
    payload = {};
  }
  if (res.ok && typeof payload.access_token === "string") {
    const ttl = typeof payload.expires_in === "number" ? payload.expires_in : 300;
    return { token: payload.access_token, expiresAt: Date.now() + ttl * 1000 };
  }
  const error = typeof payload.error === "string" ? payload.error : "";
  if (error === "invalid_grant") {
    throw new InvalidSubjectToken("The Azeer connection is no longer valid. Reconnect Azeer in the app.");
  }
  // invalid_client / unauthorized_client: this server's own credentials are
  // wrong — an operator problem, never the caller's.
  logger.error({ status: res.status, error }, "token exchange refused");
  throw new AzeerToolError("upstream_error", "Azeer could not verify the connection right now. Try again shortly.");
}

function evict(): void {
  const now = Date.now();
  for (const [k, v] of cache) if (v.expiresAt <= now) cache.delete(k);
  if (cache.size >= MAX_ENTRIES) cache.clear();
}

/** Test helper. */
export function resetExchangeCacheForTests(): void {
  cache.clear();
  inflight.clear();
}
