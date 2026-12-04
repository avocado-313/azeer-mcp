import { createHash } from "node:crypto";
import { destination, pino } from "pino";
import { loadConfig } from "../config.js";

/**
 * Structured logger. Secrets must never reach the logs, so we both:
 *  - redact known sensitive paths, and
 *  - only ever log a salted *hash* of a credential (fingerprint), never the
 *    credential itself.
 *
 * Logs go to stderr: for stdio, stdout is the JSON-RPC stream.
 */
const config = loadConfig();

export const logger = pino(
  {
    level: config.logLevel,
    redact: {
      paths: [
        "token",
        "apiKey",
        "api_key",
        "secret",
        "authorization",
        "x-api-key",
        "headers.authorization",
        'headers["x-api-key"]',
        "*.authorization",
        '*["x-api-key"]',
        "req.headers.authorization",
        'req.headers["x-api-key"]',
        "password",
        "*.password",
        "subject_token",
        "client_secret",
      ],
      censor: "[REDACTED]",
    },
  },
  destination(2),
);

/**
 * A stable, non-reversible fingerprint of a credential, to correlate actions
 * to a caller without ever storing the credential.
 */
export function fingerprint(secret: string): string {
  return createHash("sha256").update(config.auditHashSalt).update(secret).digest("hex").slice(0, 16);
}
