import { loadConfig, oauthEnabled } from "../config.js";
import { AzeerToolError } from "../util/errors.js";
import { fingerprint } from "../util/logger.js";
import { exchangeForApiToken } from "./exchange.js";

/**
 * What a caller authenticated with:
 *
 *  - api_key: an Azeer v2 API key (azr_live_…), sent to the MCP as X-API-Key
 *    (preferred) or as a Bearer token by clients that can only set that
 *    header. It acts for the workspace with the key's scopes and is always
 *    forwarded upstream as X-API-Key.
 *  - oauth: an access token an app (Claude, Codex) obtained for THIS server
 *    through "Connect Azeer". It acts as the member who connected, with their
 *    role, capped by the approved scopes. It is never forwarded: the server
 *    exchanges it for an API token of the same connection (RFC 8693).
 */
export type Credential =
  | { kind: "api_key"; secret: string; fingerprint: string }
  | { kind: "oauth"; token: string; fingerprint: string };

const API_KEY_PREFIX = "azr_";
const OAUTH_ACCESS_PREFIX = "azo_at_";

export type CredentialProblem = "missing" | "invalid";

/** Why an incoming request carries no usable credential. */
export class CredentialError extends Error {
  constructor(
    readonly problem: CredentialProblem,
    message: string,
  ) {
    super(message);
  }
}

function bearerOf(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const m = /^Bearer\s+(\S+)\s*$/i.exec(header.trim());
  return m?.[1];
}

/** Parse the credential of an incoming HTTP request. */
export function parseIncoming(headers: { apiKey?: string; authorization?: string }): Credential {
  const apiKey = headers.apiKey?.trim();
  const bearer = bearerOf(headers.authorization);
  if (apiKey && headers.authorization) {
    throw new CredentialError("invalid", "Send either X-API-Key or Authorization, not both.");
  }
  if (apiKey) return apiKeyCredential(apiKey);
  if (!headers.authorization) throw new CredentialError("missing", "Authentication is required.");
  if (!bearer) throw new CredentialError("invalid", "Authorization must be 'Bearer <token>'.");
  if (bearer.startsWith(API_KEY_PREFIX)) return apiKeyCredential(bearer);
  if (bearer.startsWith(OAUTH_ACCESS_PREFIX) && oauthEnabled()) {
    return { kind: "oauth", token: bearer, fingerprint: fingerprint(bearer) };
  }
  throw new CredentialError(
    "invalid",
    "Unrecognised credential. Connect Azeer from your app, or send an Azeer v2 API key (azr_live_…) as X-API-Key.",
  );
}

export function apiKeyCredential(secret: string): Credential {
  if (!secret.startsWith(API_KEY_PREFIX)) {
    throw new CredentialError(
      "invalid",
      "Only Azeer v2 API keys (azr_live_…) are accepted. Create one under Settings → API keys.",
    );
  }
  return { kind: "api_key", secret, fingerprint: fingerprint(secret) };
}

/** The headers that authenticate a call to the Azeer API for this credential. */
export async function upstreamAuthHeaders(cred: Credential, signal?: AbortSignal): Promise<Record<string, string>> {
  if (cred.kind === "api_key") return { "X-API-Key": cred.secret };
  const token = await exchangeForApiToken(cred.token, signal);
  return { Authorization: `Bearer ${token}` };
}

/** Throw a tool error for a credential the server cannot use (defensive). */
export function assertUsable(cred: Credential | undefined): asserts cred is Credential {
  if (!cred) throw new AzeerToolError("unauthorized", "No Azeer credential is present for this request.");
  if (cred.kind === "oauth" && !oauthEnabled(loadConfig())) {
    throw new AzeerToolError("unauthorized", "This server does not accept connected-app tokens.");
  }
}
