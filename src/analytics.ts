import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { instrument, PostHog, PostHogMCPAnalyticsProperty } from "@posthog/mcp";
import { loadConfig } from "./config.js";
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

/** Attach PostHog MCP analytics to a server. Call before it serves requests. */
export function instrumentServer(server: McpServer): void {
  const posthog = getClient();
  if (!posthog) return;

  instrument(server, posthog, {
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
