import { z } from "zod";

/**
 * Centralized, validated configuration. Parsed once at startup so a
 * misconfigured deployment fails fast with a clear message instead of
 * surfacing obscure runtime errors later.
 */
const boolish = z
  .union([z.boolean(), z.string()])
  .transform((v) => (typeof v === "boolean" ? v : ["1", "true", "yes", "on"].includes(v.toLowerCase())));

const ConfigSchema = z.object({
  transport: z.enum(["stdio", "http"]).default("stdio"),
  azeerBaseUrl: z
    .string()
    .url()
    .transform((u) => u.replace(/\/+$/, "")) // strip trailing slashes
    .default("https://api.mottasl.ai"),
  /** Token used for stdio transport. Undefined for http (per-request tokens). */
  apiKey: z.string().min(1).optional(),
  port: z.coerce.number().int().positive().default(8080),
  corsAllowedOrigins: z
    .string()
    .default("")
    .transform((s) =>
      s
        .split(",")
        .map((o) => o.trim())
        .filter(Boolean),
    ),
  logLevel: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  requestTimeoutMs: z.coerce.number().int().positive().default(15_000),
  rateLimitRps: z.coerce.number().int().positive().default(10),
  readOnly: boolish.default(false),
  auditHashSalt: z.string().default(""),
  /** PostHog MCP analytics. Disabled unless a project token is set. */
  posthogProjectToken: z.string().min(1).optional(),
  posthogHost: z
    .string()
    .url()
    .transform((u) => u.replace(/\/+$/, ""))
    .default("https://us.i.posthog.com"),
  /** Send raw tool arguments/results to PostHog. Off by default: they can carry contact PII. */
  posthogCapturePayloads: boolish.default(false),
});

export type Config = z.infer<typeof ConfigSchema>;

let cached: Config | undefined;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  if (cached) return cached;
  const parsed = ConfigSchema.safeParse({
    transport: env.MCP_TRANSPORT,
    azeerBaseUrl: env.AZEER_API_BASE_URL,
    apiKey: env.AZEER_API_KEY || undefined,
    port: env.PORT,
    corsAllowedOrigins: env.CORS_ALLOWED_ORIGINS,
    logLevel: env.LOG_LEVEL,
    requestTimeoutMs: env.REQUEST_TIMEOUT_MS,
    rateLimitRps: env.RATE_LIMIT_RPS,
    readOnly: env.AZEER_READ_ONLY,
    auditHashSalt: env.AUDIT_HASH_SALT,
    posthogProjectToken: env.POSTHOG_PROJECT_TOKEN || undefined,
    posthogHost: env.POSTHOG_HOST || undefined,
    posthogCapturePayloads: env.POSTHOG_CAPTURE_PAYLOADS,
  });

  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join(".") || "(root)"}: ${i.message}`).join("\n");
    throw new Error(`Invalid configuration:\n${issues}`);
  }

  // stdio transport requires a token up front; http reads it per request.
  if (parsed.data.transport === "stdio" && !parsed.data.apiKey) {
    throw new Error("AZEER_API_KEY is required when MCP_TRANSPORT=stdio");
  }

  cached = parsed.data;
  return cached;
}

/** Test helper: clear the memoized config. */
export function resetConfigForTests(): void {
  cached = undefined;
}
