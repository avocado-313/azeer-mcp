import { z } from "zod";

/**
 * Centralized, validated configuration. Parsed once at startup so a
 * misconfigured deployment fails fast with a clear message instead of
 * surfacing obscure runtime errors later.
 */
const boolish = z
  .union([z.boolean(), z.string()])
  .transform((v) => (typeof v === "boolean" ? v : ["1", "true", "yes", "on"].includes(v.toLowerCase())));

const list = z
  .string()
  .default("")
  .transform((s) =>
    s
      .split(",")
      .map((o) => o.trim())
      .filter(Boolean),
  );

const url = z
  .string()
  .url()
  .transform((u) => u.replace(/\/+$/, ""));

export const TOOLSETS = [
  "contacts",
  "inbox",
  "messaging",
  "directory",
  "settings",
  "broadcasts",
  "automation",
  "insights",
  "webhooks",
  "work_items",
] as const;
export type Toolset = (typeof TOOLSETS)[number];

/**
 * Named sets of toolsets. `core` is the day-to-day support work (inbox,
 * messaging, contacts and the directory of people, teams and tags); a
 * connection that only needs it reads less than half of the tool catalogue
 * (a test holds that).
 */
export const TOOLSET_PRESETS: Readonly<Record<string, readonly Toolset[]>> = {
  all: TOOLSETS,
  core: ["inbox", "messaging", "contacts", "directory"],
};

/**
 * Toolsets named by toolset or preset (`core,broadcasts`), in catalogue order
 * and without repeats. Throws on a name that is neither, listing what is valid.
 */
export function parseToolsets(names: readonly string[]): Toolset[] {
  const wanted = new Set<Toolset>();
  const unknown: string[] = [];
  for (const raw of names) {
    const name = raw.trim().toLowerCase();
    if (!name) continue;
    const preset = TOOLSET_PRESETS[name];
    if (preset) preset.forEach((t) => wanted.add(t));
    else if ((TOOLSETS as readonly string[]).includes(name)) wanted.add(name as Toolset);
    else unknown.push(raw.trim());
  }
  if (unknown.length > 0) {
    throw new Error(
      `Unknown toolsets: ${unknown.join(", ")}. Use any of ${TOOLSETS.join(", ")}, or a preset: ${Object.keys(TOOLSET_PRESETS).join(", ")}.`,
    );
  }
  return TOOLSETS.filter((t) => wanted.has(t));
}

const ConfigSchema = z.object({
  transport: z.enum(["stdio", "http"]).default("stdio"),
  /** The Azeer API this server calls (may be an in-cluster address). */
  azeerBaseUrl: url.default("https://api.azeer.com"),
  /** Azeer's public OAuth issuer (core OAUTH_ISSUER); defaults to azeerBaseUrl. */
  authIssuer: url.optional(),
  /** stdio: the v2 API key (azr_live_…) the process acts with. */
  apiKey: z.string().min(1).optional(),
  port: z.coerce.number().int().positive().default(8080),
  /**
   * http: the public origin of this server (https://mcp.azeer.com). The MCP
   * endpoint is `${publicUrl}${mcpPath}`; it is the OAuth resource (RFC 8707)
   * tokens are issued for, so it must match core's OAUTH_MCP_RESOURCE.
   */
  publicUrl: url.optional(),
  mcpPath: z
    .string()
    .regex(/^\/[a-z0-9/_-]*$/i)
    .default("/v1/mcp"),
  /**
   * http: this server's own confidential OAuth client (core OAUTH_MCP_CLIENT_ID
   * / _SECRET), used only to exchange an app's token for an API token (RFC
   * 8693). Without it, OAuth is off and only API keys are accepted.
   */
  oauthClientId: z.string().min(1).optional(),
  oauthClientSecret: z.string().min(1).optional(),
  /** Hosts the http transport answers to (DNS-rebinding protection). */
  allowedHosts: list,
  corsAllowedOrigins: list,
  logLevel: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  requestTimeoutMs: z.coerce.number().int().positive().default(20_000),
  /** Local guard per credential; core's per-key limit is authoritative. */
  rateLimitRps: z.coerce.number().int().positive().default(10),
  readOnly: boolish.default(false),
  /** Comma-separated toolsets to offer (default: all); the key's scopes trim further. */
  toolsets: list,
  /** HMAC secret for confirm tokens. Required in http mode (shared by replicas). */
  confirmSecret: z.string().min(32).optional(),
  /** Message bodies and other long strings are cut to this many characters. */
  maxTextChars: z.coerce.number().int().min(200).default(4_000),
  /** A tool result is at most about this many characters; longer lists are cut and continue by cursor. */
  maxResultChars: z.coerce.number().int().min(2_000).default(40_000),
  auditHashSalt: z.string().default(""),
  /** PostHog MCP analytics. Disabled unless a project token is set. */
  posthogProjectToken: z.string().min(1).optional(),
  posthogHost: url.default("https://us.i.posthog.com"),
  /** Send raw tool arguments/results to PostHog. Off by default: they can carry contact PII. */
  posthogCapturePayloads: boolish.default(false),
});

export type Config = Omit<z.infer<typeof ConfigSchema>, "authIssuer"> & {
  /** The public OAuth issuer advertised to apps. */
  authIssuer: string;
  /** `${publicUrl}${mcpPath}` in http mode. */
  resourceUrl?: string;
  /** The toolsets actually offered. */
  enabledToolsets: readonly Toolset[];
};

let cached: Config | undefined;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  if (cached) return cached;
  const parsed = ConfigSchema.safeParse({
    transport: env.MCP_TRANSPORT,
    azeerBaseUrl: env.AZEER_API_BASE_URL || undefined,
    authIssuer: env.AZEER_AUTH_ISSUER || undefined,
    apiKey: env.AZEER_API_KEY || undefined,
    port: env.PORT,
    publicUrl: env.MCP_PUBLIC_URL || undefined,
    mcpPath: env.MCP_PATH || undefined,
    oauthClientId: env.OAUTH_CLIENT_ID || undefined,
    oauthClientSecret: env.OAUTH_CLIENT_SECRET || undefined,
    allowedHosts: env.ALLOWED_HOSTS,
    corsAllowedOrigins: env.CORS_ALLOWED_ORIGINS,
    logLevel: env.LOG_LEVEL,
    requestTimeoutMs: env.REQUEST_TIMEOUT_MS,
    rateLimitRps: env.RATE_LIMIT_RPS,
    readOnly: env.AZEER_READ_ONLY,
    toolsets: env.AZEER_TOOLSETS,
    confirmSecret: env.CONFIRM_SECRET || undefined,
    maxTextChars: env.MAX_TEXT_CHARS,
    maxResultChars: env.MAX_RESULT_CHARS,
    auditHashSalt: env.AUDIT_HASH_SALT,
    posthogProjectToken: env.POSTHOG_PROJECT_TOKEN || undefined,
    posthogHost: env.POSTHOG_HOST || undefined,
    posthogCapturePayloads: env.POSTHOG_CAPTURE_PAYLOADS,
  });

  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join(".") || "(root)"}: ${i.message}`).join("\n");
    throw new Error(`Invalid configuration:\n${issues}`);
  }
  const c = parsed.data;

  let enabledToolsets: readonly Toolset[] = TOOLSETS;
  if (c.toolsets.length > 0) {
    try {
      enabledToolsets = parseToolsets(c.toolsets);
    } catch (err) {
      throw new Error(`AZEER_TOOLSETS: ${(err as Error).message}`);
    }
  }
  if (c.maxResultChars < 2 * c.maxTextChars) {
    throw new Error("MAX_RESULT_CHARS must be at least twice MAX_TEXT_CHARS, so a result holds at least one long text in full");
  }

  if (c.transport === "stdio") {
    if (!c.apiKey) throw new Error("AZEER_API_KEY is required when MCP_TRANSPORT=stdio");
    if (!c.apiKey.startsWith("azr_")) {
      throw new Error("AZEER_API_KEY must be an Azeer v2 API key (azr_live_…). Create one under Settings → API keys.");
    }
  } else {
    if (!c.publicUrl) throw new Error("MCP_PUBLIC_URL is required when MCP_TRANSPORT=http (e.g. https://mcp.azeer.com)");
    if (!c.confirmSecret) throw new Error("CONFIRM_SECRET (32+ characters) is required when MCP_TRANSPORT=http");
    if (Boolean(c.oauthClientId) !== Boolean(c.oauthClientSecret)) {
      throw new Error("OAUTH_CLIENT_ID and OAUTH_CLIENT_SECRET must be set together");
    }
  }

  cached = {
    ...c,
    authIssuer: c.authIssuer ?? c.azeerBaseUrl,
    enabledToolsets,
    resourceUrl: c.publicUrl ? c.publicUrl + c.mcpPath : undefined,
  };
  return cached;
}

/** True when the http transport accepts OAuth tokens from apps (Claude, Codex). */
export function oauthEnabled(c: Config = loadConfig()): boolean {
  return c.transport === "http" && Boolean(c.oauthClientId && c.oauthClientSecret && c.resourceUrl);
}

/** Test helper: clear the memoized config. */
export function resetConfigForTests(): void {
  cached = undefined;
}
