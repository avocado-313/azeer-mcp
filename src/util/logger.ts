import { createHash } from "node:crypto";
import { destination, pino } from "pino";
import { loadConfig } from "../config.js";

/**
 * Structured logger. Secrets must never reach the logs, so we both:
 *  - redact known sensitive paths, and
 *  - only ever log a salted *hash* of a token (via tokenFingerprint), never the token itself.
 *
 * For stdio transport we write logs to stderr; stdout is reserved exclusively
 * for the JSON-RPC stream and must not be polluted.
 */
const config = loadConfig();

export const logger = pino({
  level: config.logLevel,
  redact: {
    paths: [
      "token",
      "apiKey",
      "api_key",
      "authorization",
      "headers.authorization",
      "*.authorization",
      "req.headers.authorization",
      "password",
      "*.password",
    ],
    censor: "[REDACTED]",
  },
}, destination(2)); // fd 2 = stderr (stdout is reserved for the stdio JSON-RPC stream)

/**
 * Derive a stable, non-reversible fingerprint of a token for audit logs so we
 * can correlate actions to a tenant without ever storing the credential.
 */
export function tokenFingerprint(token: string): string {
  return createHash("sha256")
    .update(config.auditHashSalt)
    .update(token)
    .digest("hex")
    .slice(0, 16);
}
