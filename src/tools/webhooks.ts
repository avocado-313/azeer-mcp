import { z } from "zod";
import { list, seg, single } from "../azeer/client.js";
import { AzeerToolError } from "../util/errors.js";
import { cursorArg, cursorList, defined, limitArg, pick, uuidId } from "./common.js";
import { type AnyToolSpec, defineTool } from "./registry.js";

/**
 * Webhooks v2 endpoints and deliveries.
 *
 * Secrets never pass through the model: the signing secret core returns once
 * on create is dropped (the person reveals a new one by rotating it in
 * Azeer), and custom header values (often auth tokens) are masked on every
 * read.
 */

const ENDPOINT_FIELDS = [
  "id",
  "name",
  "description",
  "url",
  "events",
  "status",
  "disabled_reason",
  "rate_limit_ps",
  "ordering",
  "health",
  "source",
  "secret_hint",
  "created_by_name",
  "created_at",
  "updated_at",
  "version",
];

function maskHeaders(h: unknown): Record<string, string> | undefined {
  if (!h || typeof h !== "object") return undefined;
  const out: Record<string, string> = {};
  for (const k of Object.keys(h as object)) out[k] = "••••";
  return out;
}

export function endpointOut(e: Record<string, unknown>): Record<string, unknown> {
  const out = pick(e, ENDPOINT_FIELDS);
  const headers = maskHeaders(e.headers);
  if (headers) out.headers = headers;
  return out;
}

const endpointId = uuidId("webhook endpoint");

const eventTypes = defineTool({
  name: "list_webhook_event_types",
  title: "List webhook event types",
  description: "Event types a webhook endpoint can subscribe to, with descriptions.",
  toolset: "webhooks",
  scopes: ["webhooks:read"],
  risk: "read",
  handler: async (_a, { signal }) => {
    const { items } = await list<Record<string, unknown>>("/v2/webhooks/events", { signal });
    return { items: items.map((e) => pick(e, ["name", "version", "subject_type", "description"])) };
  },
});

const listEndpoints = defineTool({
  name: "list_webhooks",
  title: "List webhook endpoints",
  description: "Webhook endpoints with their events, status and delivery health.",
  toolset: "webhooks",
  scopes: ["webhooks:read"],
  risk: "read",
  inputSchema: { status: z.enum(["active", "paused", "disabled"]).optional() },
  handler: async (a, { signal }) => {
    const { items } = await list<Record<string, unknown>>("/v2/webhooks/endpoints", { query: { status: a.status }, signal });
    return { items: items.map(endpointOut) };
  },
});

const getEndpoint = defineTool({
  name: "get_webhook",
  title: "Get a webhook endpoint",
  description: "One webhook endpoint, including its version (needed to update it).",
  toolset: "webhooks",
  scopes: ["webhooks:read"],
  risk: "read",
  inputSchema: { endpoint_id: endpointId },
  handler: async (a, { signal }) => endpointOut(await single(`/v2/webhooks/endpoints/${seg(a.endpoint_id)}`, { signal })),
});

const events = z.array(z.string().min(1).max(100)).min(1).max(100).describe("Event types (azeer_list_webhook_event_types).");

const createEndpoint = defineTool({
  name: "create_webhook",
  title: "Create a webhook endpoint",
  description:
    "Send Azeer events to an https URL. The signing secret is not returned here; the person reveals it by rotating the secret under Settings → Webhooks in Azeer.",
  toolset: "webhooks",
  scopes: ["webhooks:write"],
  risk: "write",
  inputSchema: {
    name: z.string().trim().min(1).max(80),
    url: z.string().url().max(2048).refine((u) => u.startsWith("https://"), "must be https"),
    events,
    description: z.string().max(500).optional(),
  },
  handler: async (a, { signal }) => {
    const e = await single<Record<string, unknown>>("/v2/webhooks/endpoints", {
      method: "POST",
      body: defined({ name: a.name, url: a.url, events: a.events, description: a.description }),
      signal,
    });
    return {
      endpoint: endpointOut(e),
      secret: "not shown: rotate it in Azeer (Settings → Webhooks) to reveal a new one, then verify X-Webhook-Signature with it",
    };
  },
});

const updateEndpoint = defineTool({
  name: "update_webhook",
  title: "Update a webhook endpoint",
  description: "Change a webhook endpoint's name, URL, events (list replaced) or description. Pass the version from azeer_get_webhook.",
  toolset: "webhooks",
  scopes: ["webhooks:write"],
  risk: "write",
  inputSchema: {
    endpoint_id: endpointId,
    version: z.number().int().positive(),
    name: z.string().trim().min(1).max(80).optional(),
    url: z.string().url().max(2048).refine((u) => u.startsWith("https://"), "must be https").optional(),
    events: events.optional(),
    description: z.string().max(500).optional(),
  },
  handler: async (a, { signal }) => {
    const changes = defined({ name: a.name, url: a.url, events: a.events, description: a.description });
    if (Object.keys(changes).length === 0) throw new AzeerToolError("invalid_input", "Nothing to change.");
    return endpointOut(
      await single(`/v2/webhooks/endpoints/${seg(a.endpoint_id)}`, {
        method: "PATCH",
        body: { base_version: a.version, ...changes },
        signal,
      }),
    );
  },
});

const pauseEndpoint = defineTool({
  name: "pause_webhook",
  title: "Pause a webhook endpoint",
  description: "Stop deliveries to an endpoint; events are kept and delivered on resume.",
  toolset: "webhooks",
  scopes: ["webhooks:write"],
  risk: "write",
  inputSchema: { endpoint_id: endpointId },
  handler: async (a, { signal }) =>
    endpointOut(await single(`/v2/webhooks/endpoints/${seg(a.endpoint_id)}/pause`, { method: "POST", signal })),
});

const resumeEndpoint = defineTool({
  name: "resume_webhook",
  title: "Resume a webhook endpoint",
  description:
    "Resume a paused endpoint, or one Azeer disabled after repeated failures (set acknowledge_failures once the receiver is fixed). Held deliveries are sent.",
  toolset: "webhooks",
  scopes: ["webhooks:write"],
  risk: "write",
  inputSchema: {
    endpoint_id: endpointId,
    acknowledge_failures: z.boolean().optional().describe("Required to resume an endpoint that was disabled for failing."),
  },
  handler: async (a, { signal }) => {
    const r = await single<{ endpoint: Record<string, unknown>; replayed_deliveries: number }>(
      `/v2/webhooks/endpoints/${seg(a.endpoint_id)}/resume`,
      { method: "POST", body: a.acknowledge_failures ? { acknowledge_failures: true } : {}, signal },
    );
    return { endpoint: endpointOut(r.endpoint ?? {}), replayed_deliveries: r.replayed_deliveries };
  },
});

const deleteEndpoint = defineTool({
  name: "delete_webhook",
  title: "Delete a webhook endpoint",
  description: "Delete a webhook endpoint and cancel its pending deliveries. Asks for confirmation.",
  toolset: "webhooks",
  scopes: ["webhooks:write", "webhooks:read"],
  risk: "destructive",
  inputSchema: { endpoint_id: endpointId },
  confirm: async (a, { signal }) => {
    const e = await single<Record<string, unknown>>(`/v2/webhooks/endpoints/${seg(a.endpoint_id)}`, { signal });
    return {
      summary: `Delete the webhook "${String(e.name)}" (${String(e.url_host ?? e.url)})? Its pending deliveries are cancelled. This cannot be undone.`,
      details: pick(e, ["id", "name", "url", "events", "status"]),
    };
  },
  handler: async (a, { signal }) => single(`/v2/webhooks/endpoints/${seg(a.endpoint_id)}`, { method: "DELETE", signal }),
});

const testEndpoint = defineTool({
  name: "test_webhook",
  title: "Send a test event",
  description: "Send a sample event to an endpoint now and report the receiver's answer (status code, time, error).",
  toolset: "webhooks",
  scopes: ["webhooks:write"],
  risk: "write",
  inputSchema: {
    endpoint_id: endpointId,
    event_type: z.string().max(100).optional().describe("Which sample to send (default: one the endpoint subscribes to)."),
  },
  handler: async (a, { signal }) => {
    const r = await single<Record<string, unknown>>(`/v2/webhooks/endpoints/${seg(a.endpoint_id)}/test`, {
      method: "POST",
      body: defined({ event_type: a.event_type }),
      signal,
    });
    return pick(r, ["delivery_id", "status", "status_code", "error_class", "error", "duration_ms", "response_excerpt", "event_type"]);
  },
});

const DELIVERY_FIELDS = [
  "id",
  "event_id",
  "endpoint_id",
  "event_type",
  "status",
  "attempt_count",
  "attempt_limit",
  "next_attempt_at",
  "last_status_code",
  "last_error_class",
  "last_error",
  "last_duration_ms",
  "created_at",
];

const listDeliveries = defineTool({
  name: "list_webhook_deliveries",
  title: "List webhook deliveries",
  description: "Recent deliveries, for one endpoint or all, with status and the last error. Use it to see why a receiver is failing.",
  toolset: "webhooks",
  scopes: ["webhooks:read"],
  risk: "read",
  inputSchema: {
    endpoint_id: endpointId.optional(),
    status: z.enum(["pending", "queued", "in_flight", "succeeded", "failed", "dead", "skipped", "cancelled"]).optional(),
    event_type: z.string().max(100).optional(),
    from: z.string().datetime({ offset: true }).optional(),
    to: z.string().datetime({ offset: true }).optional(),
    cursor: cursorArg,
    limit: limitArg(200, 50),
  },
  handler: async (a, { signal }) => {
    const path = a.endpoint_id ? `/v2/webhooks/endpoints/${seg(a.endpoint_id)}/deliveries` : "/v2/webhooks/deliveries";
    const page = await cursorList<Record<string, unknown>>(
      `wh-del-${a.endpoint_id ?? "all"}`,
      path,
      a,
      50,
      { status: a.status, event_type: a.event_type, from: a.from, to: a.to },
      signal,
    );
    return { ...page, items: page.items.map((d) => pick(d, DELIVERY_FIELDS)) };
  },
});

const retryDelivery = defineTool({
  name: "retry_webhook_delivery",
  title: "Retry a webhook delivery",
  description: "Queue a failed, dead or cancelled delivery again.",
  toolset: "webhooks",
  scopes: ["webhooks:write"],
  risk: "write",
  inputSchema: { delivery_id: z.number().int().positive() },
  handler: async (a, { signal }) =>
    pick(await single(`/v2/webhooks/deliveries/${seg(a.delivery_id)}/retry`, { method: "POST", signal }), DELIVERY_FIELDS),
});

export const WEBHOOK_TOOLS: AnyToolSpec[] = [
  eventTypes,
  listEndpoints,
  getEndpoint,
  createEndpoint,
  updateEndpoint,
  pauseEndpoint,
  resumeEndpoint,
  deleteEndpoint,
  testEndpoint,
  listDeliveries,
  retryDelivery,
];
