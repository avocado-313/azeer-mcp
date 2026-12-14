import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { instrument, PostHog, PostHogMCPAnalyticsProperty } from "@posthog/mcp";
import { loadConfig } from "./config.js";
import { resultStats } from "./tools/registry.js";
import { logger } from "./util/logger.js";

/**
 * PostHog MCP analytics ($mcp_tool_call, $mcp_initialize, ...).
 *
 * Inert unless POSTHOG_PROJECT_TOKEN is set. One posthog-node client is shared
 * for the process lifetime (it batches events); every McpServer instance,
 * including the per-request ones of the stateless HTTP transport, is
 * instrumented against it. Call shutdownAnalytics() before exit to flush.
 */
const config = loadConfig();
const SHUTDOWN_TIMEOUT_MS = 5_000;

/** Raw tool arguments and results: contact names, phone numbers, message bodies. */
const PAYLOAD_PROPERTIES: readonly string[] = [
  PostHogMCPAnalyticsProperty.Parameters,
  PostHogMCPAnalyticsProperty.Response,
];

let client: PostHog | null | undefined; // undefined = not yet resolved, null = disabled

function getClient(): PostHog | null {
  if (client === undefined) {
    client = config.posthogProjectToken
      ? new PostHog(config.posthogProjectToken, { host: config.posthogHost })
      : null;
    client?.on("error", (err: unknown) => logger.warn({ err }, "posthog delivery failed"));
  }
  return client;
}

/**
 * Analytics must never change what the model sees or has to write. By default
 * @posthog/mcp adds a required `context` argument (the agent explains every
 * call), an `llm_model` argument and a `conversation_id` argument to every
 * tool, and can append a handle to results. Across the whole catalogue that is
 * roughly two thirds more tool-definition tokens on every request, plus extra
 * output tokens on every call, paid by the people using this server. Tool
 * calls, sessions, errors and timings are still captured.
 */
const TOOL_CONTRACT_NEUTRAL = {
  context: false,
  captureModel: false,
  enableConversationId: false,
} as const;

/**
 * Size facts for each tool call ($mcp_tool_call), so the team can see which
 * tools and workspaces drive token cost: the result's length in characters,
 * its item count, and whether it was cut to the result budget. Never content.
 */
export function toolResultProperties(result: unknown): Record<string, number | boolean> | null {
  const s = resultStats(result);
  if (!s) return null;
  return { result_chars: s.chars, ...(s.items !== undefined ? { result_items: s.items } : {}), result_cut: s.cut };
}

/**
 * Attach PostHog MCP analytics to a server. Call once its tools are
 * registered and before it serves requests. `posthog` defaults to the
 * process-wide client; nothing happens when analytics is off.
 */
export function instrumentServer(server: McpServer, posthog: PostHog | null = getClient()): void {
  if (!posthog) return;

  instrument(server, posthog, {
    ...TOOL_CONTRACT_NEUTRAL,
    resultProperties: ({ result }) => toolResultProperties(result),
    // stdout is the stdio JSON-RPC stream; SDK warnings go to the stderr logger.
    // It also reports every captured event, so keep it at debug to avoid per-call noise.
    logger: (message) => logger.debug({ component: "posthog-mcp" }, message),
    beforeSend: config.posthogCapturePayloads
      ? undefined
      : (event) => {
          for (const key of PAYLOAD_PROPERTIES) delete event.properties[key];
          return event;
        },
  });
}

/** Flush queued events and stop the client. Safe to call more than once. */
export async function shutdownAnalytics(): Promise<void> {
  const posthog = client;
  client = null;
  if (!posthog) return;
  try {
    await posthog.shutdown(SHUTDOWN_TIMEOUT_MS);
  } catch (err) {
    logger.warn({ err }, "posthog shutdown failed");
  }
}
