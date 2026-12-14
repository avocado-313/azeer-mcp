import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { http, HttpResponse } from "msw";
import { PostHog } from "posthog-node";
import { describe, expect, it } from "vitest";
import { instrumentServer } from "../src/analytics.js";
import type { Principal } from "../src/auth/principal.js";
import { type Toolset, TOOLSET_PRESETS } from "../src/config.js";
import { createServer } from "../src/server.js";
import { ALL_TOOLS } from "../src/tools/index.js";
import { templateVariableCounts } from "../src/tools/messaging.js";
import { ALL_SCOPES, BASE, meHandler, mockServer } from "./mocks.js";

// ── harness ─────────────────────────────────────────────────────────────────

interface Seen {
  method: string;
  path: string;
  query: Record<string, string>;
  body: unknown;
  headers: Headers;
}

/** Answer every core call from a route table and record what was asked. */
function fakeCore(routes: Record<string, { data?: unknown; meta?: unknown; status?: number } | undefined> = {}): Seen[] {
  const seen: Seen[] = [];
  mockServer.use(
    meHandler(),
    http.all(`${BASE}/v2/*`, async ({ request }) => {
      const url = new URL(request.url);
      const text = request.method === "GET" ? "" : await request.text();
      seen.push({
        method: request.method,
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        body: text ? JSON.parse(text) : undefined,
        headers: request.headers,
      });
      const r = routes[`${request.method} ${url.pathname}`];
      if (r?.status === 204) return new HttpResponse(null, { status: 204 });
      return HttpResponse.json({ success: true, data: r?.data ?? {}, ...(r?.meta ? { meta: r.meta } : {}) }, { status: r?.status ?? 200 });
    }),
  );
  return seen;
}

async function connect(principal?: Principal): Promise<Client> {
  return connectTo(createServer({ principal, canElicit: false }));
}

async function connectTo(server: McpServer): Promise<Client> {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(b);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const r = await client.callTool({ name: `azeer_${name}`, arguments: args });
  const text = (r.content as { type: string; text: string }[])[0]?.text ?? "{}";
  return { isError: r.isError === true, data: JSON.parse(text) as Record<string, unknown> };
}

/** What the model reads of each tool on every request. */
function modelView(tools: { name: string; description?: string; inputSchema: unknown }[]) {
  return tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
}

/** A listed tool's input schema, loosely typed for drilling into nested properties. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function inputSchemaOf(tools: { name: string; inputSchema: unknown }[], name: string): Record<string, any> {
  const tool = tools.find((t) => t.name === `azeer_${name}`);
  if (!tool) throw new Error(`azeer_${name} is not listed`);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return tool.inputSchema as Record<string, any>;
}

/**
 * Ceiling, in characters, for the full catalogue as the model reads it (about
 * 65.8k today). Tool definitions are re-sent on every request, so growth here
 * is a cost to every user: raise it only for a tool that earns its place.
 */
const CATALOGUE_BUDGET_CHARS = 68_000;

const CONV = "3f1c2a8e-6b7d-4c1e-9a2b-1c2d3e4f5a6b";
const UUID = "0b5c6a3e-2d1f-4e8a-9b7c-6d5e4f3a2b1c";

// ── catalogue ───────────────────────────────────────────────────────────────

describe("catalogue", () => {
  it("names, descriptions, scopes and confirmations are consistent", () => {
    expect(ALL_TOOLS.length).toBeGreaterThanOrEqual(85);
    for (const t of ALL_TOOLS) {
      expect(t.name).toMatch(/^[a-z][a-z0-9_]{2,50}$/);
      expect(t.description.length).toBeGreaterThan(20);
      for (const s of t.scopes) expect(ALL_SCOPES).toContain(s);
      if (t.risk === "destructive") expect(t.confirm, t.name).toBeTypeOf("function");
      if (t.risk === "read") expect(t.confirm, t.name).toBeUndefined();
    }
  });

  it("calls no v1 route anywhere", () => {
    const walk = (d: string): string[] =>
      readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));
    for (const f of walk("src")) {
      expect(readFileSync(f, "utf8"), f).not.toMatch(/["'`]\/v1\/(?!mcp)/);
    }
  });

  it("offers only the tools the caller's effective scopes allow", async () => {
    mockServer.use(meHandler(["contacts:read"]));
    const p: Principal = {
      actorType: "delegated",
      businessId: "b",
      name: "x",
      scopes: ALL_SCOPES,
      effectiveScopes: ["contacts:read"],
    };
    const client = await connect(p);
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual(
      ["azeer_get_contact", "azeer_get_contact_history", "azeer_search_contacts", "azeer_whoami"].sort(),
    );
    const { resourceTemplates } = await client.listResourceTemplates();
    expect(resourceTemplates.map((r) => r.uriTemplate)).toEqual(["azeer://contacts/{contact_id}"]);
    const { prompts } = await client.listPrompts();
    expect(prompts).toEqual([]);
  });

  it("annotates risk for clients", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    const byName = new Map(tools.map((t) => [t.name, t]));
    expect(byName.get("azeer_list_tags")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("azeer_submit_broadcast")?.annotations?.destructiveHint).toBe(true);
    expect(byName.get("azeer_submit_broadcast")?.inputSchema.properties).toHaveProperty("confirm_token");
    expect(byName.get("azeer_send_message")?.annotations?.readOnlyHint).toBe(false);
  });

  it("advertises input schemas without Zod's implementation details", async () => {
    const { tools } = await (await connect()).listTools();
    const listing = JSON.stringify(tools);
    // MCP reads a schema without $schema as 2020-12, the dialect it is generated in.
    expect(listing).not.toContain("$schema");
    expect(listing).not.toContain(String(Number.MAX_SAFE_INTEGER));

    const schema = (name: string) => inputSchemaOf(tools, name);
    expect(schema("get_conversation").properties.conversation_id).toEqual({
      type: "string",
      format: "uuid",
      description: "The conversation's id (UUID).",
    });
    expect(schema("get_conversation").required).toEqual(["conversation_id"]);
  });

  it("keeps every constraint of the tools themselves", async () => {
    const { tools } = await (await connect()).listTools();
    const schema = (name: string) => inputSchemaOf(tools, name);
    expect(schema("send_message").properties.text.maxLength).toBe(4096);
    expect(schema("list_tags").properties.limit).toMatchObject({ type: "integer", minimum: 1, maximum: 100 });
    expect(schema("submit_broadcast").properties).toHaveProperty("confirm_token");
    // A custom pattern (no format) survives, and a tuple uses 2020-12 prefixItems.
    const target = schema("create_broadcast_draft").properties.audience.properties.targets.items;
    expect(target.properties.recipient_type.enum).toContain("segment");
    expect(target.properties.date_range.prefixItems).toEqual([
      { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
      { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
    ]);
  });

  it("still validates each call against the full Zod schema", async () => {
    const seen = fakeCore();
    const client = await connect();
    const r = await client.callTool({ name: "azeer_get_conversation", arguments: { conversation_id: "not-a-uuid" } });
    expect(r.isError).toBe(true);
    expect(seen.some((s) => s.path.startsWith("/v2/conversations"))).toBe(false);
  });

  it("keeps the catalogue within its token budget", async () => {
    const { tools } = await (await connect()).listTools();
    expect(JSON.stringify(modelView(tools)).length).toBeLessThan(CATALOGUE_BUDGET_CHARS);
  });

  it("keeps the core preset under half the catalogue", async () => {
    const size = async (toolsets?: readonly Toolset[]) =>
      JSON.stringify(modelView((await (await connectTo(createServer({ canElicit: false, toolsets }))).listTools()).tools)).length;
    expect(await size(TOOLSET_PRESETS.core)).toBeLessThan((await size()) / 2);
  });

  it("returns each result once, as JSON text", async () => {
    fakeCore({ "GET /v2/tags": { data: [{ id: 1, tag: "vip", usage_count: 3 }] } });
    const client = await connect();
    const r = await client.callTool({ name: "azeer_list_tags", arguments: {} });
    expect(r.structuredContent).toBeUndefined();
    expect(r.content).toHaveLength(1);
    const [block] = r.content as { type: string; text: string }[];
    expect(JSON.parse(block!.text).items).toEqual([{ id: 1, usage_count: 3, name: "vip" }]);
  });
});

// ── analytics ───────────────────────────────────────────────────────────────

describe("analytics", () => {
  /** A real PostHog client whose deliveries never leave the process; `sent` collects the events. */
  function offlinePostHog(sent: Record<string, unknown>[] = []): PostHog {
    return new PostHog("phc_test", {
      host: "http://posthog.invalid",
      disableCompression: true,
      fetch: async (_url, options) => {
        const body = JSON.parse(String(options.body)) as { batch?: Record<string, unknown>[] };
        sent.push(...(body.batch ?? []));
        return { status: 200, text: async () => "{}", json: async () => ({}) };
      },
    });
  }

  it("records each call's result size, never its content", async () => {
    fakeCore({ "GET /v2/tags": { data: [{ id: 1, tag: "vip-customers", usage_count: 3 }] } });
    const sent: Record<string, unknown>[] = [];
    const posthog = offlinePostHog(sent);
    const server = createServer({ canElicit: false });
    instrumentServer(server, posthog);
    const client = await connectTo(server);
    await call(client, "list_tags", {});
    await posthog.shutdown();
    const event = sent.find((e) => e.event === "$mcp_tool_call");
    const props = event?.properties as Record<string, unknown>;
    expect(props).toMatchObject({ result_items: 1, result_cut: false });
    expect(props.result_chars).toBeGreaterThan(10);
    expect(JSON.stringify(event)).not.toContain("vip-customers");
  });

  it("leaves the tool contract the model sees unchanged", async () => {
    fakeCore();
    const plain = await (await connect()).listTools();

    const posthog = offlinePostHog();
    const server = createServer({ canElicit: false });
    instrumentServer(server, posthog);
    const client = await connectTo(server);
    try {
      expect(await client.listTools()).toEqual(plain);
      const r = await call(client, "whoami", {});
      expect(r.isError, JSON.stringify(r.data)).toBe(false);
    } finally {
      await posthog.shutdown();
    }
  });
});

// ── one contract case per tool ──────────────────────────────────────────────

interface Case {
  /** Test title, when one tool has several cases. */
  name?: string;
  tool: string;
  args: Record<string, unknown>;
  method: string;
  path: string;
  query?: Record<string, string>;
  body?: unknown;
  routes?: Record<string, { data?: unknown; meta?: unknown; status?: number }>;
  expect?: (data: Record<string, unknown>, seen: Seen[]) => void;
}

const CASES: Case[] = [
  // directory
  { tool: "list_users", args: { search: "sa", status: ["active"], team_ids: [3] }, method: "GET", path: "/v2/users", query: { search: "sa", status: "active", teams: "3", page: "1", limit: "20" } },
  { tool: "list_teams", args: {}, method: "GET", path: "/v2/teams" },
  {
    tool: "list_inboxes",
    args: {},
    method: "GET",
    path: "/v2/inboxes",
    routes: { "GET /v2/inboxes": { data: [{ id: 1, name: "VIP" }] }, "GET /v2/inboxes/counts": { data: [{ id: 1, count: 7 }] } },
    expect: (d) => expect(d.items).toEqual([{ id: 1, name: "VIP", count: 7 }]),
  },
  {
    tool: "list_channels",
    args: { state: ["connected"] },
    method: "GET",
    path: "/v2/channels",
    query: { state: "connected" },
    routes: { "GET /v2/channels": { data: { whatsapp: [{ id: "ch_a", platform: "whatsapp", details: { client: "x" } }], instagram: [], tiktok: [], web: [] } } },
    expect: (d) => expect(d.items).toEqual([{ id: "ch_a", platform: "whatsapp" }]),
  },
  { tool: "get_channel_health", args: { channel_id: "ch_abc" }, method: "GET", path: "/v2/channels/ch_abc/health" },
  { tool: "list_segments", args: { search: "vip" }, method: "GET", path: "/v2/segments", query: { search: "vip", page: "1", limit: "25" } },
  { tool: "get_segment", args: { segment_id: UUID, refresh_count: true }, method: "GET", path: `/v2/segments/${UUID}`, query: { refresh_count: "true" } },
  {
    tool: "list_tags",
    args: {},
    method: "GET",
    path: "/v2/tags",
    routes: { "GET /v2/tags": { data: [{ id: 4, tag: "VIP", colour: "#fff", usage_count: 3 }], meta: { total: 1, page: 1, limit: 50, total_pages: 1 } } },
    expect: (d) => {
      expect(d.items).toEqual([{ id: 4, name: "VIP", colour: "#fff", usage_count: 3 }]);
      expect(d.has_more).toBe(false);
    },
  },
  {
    tool: "list_custom_fields",
    args: {},
    method: "GET",
    path: "/v2/custom-fields",
    routes: { "GET /v2/custom-fields": { data: [{ id: UUID, name: "Tier", fieldId: "tier", type: "dropdown", listValues: ["A"] }] } },
    expect: (d) => expect((d.items as unknown[])[0]).toMatchObject({ field_key: "tier", allowed_values: ["A"] }),
  },
  { tool: "list_close_reasons", args: {}, method: "GET", path: "/v2/close-reasons/categories", query: { is_active: "true" } },

  // contacts
  {
    tool: "search_contacts",
    args: { search: "ali", tag_ids: [5] },
    method: "POST",
    path: "/v2/contacts",
    body: {
      search: "ali",
      rules: { match: "AND", rules: [{ field_type: "basic", field: "tags", operator: "any_of", values: ["5"] }] },
      include: ["tags", "conversation"],
      page: 1,
      limit: 25,
    },
  },
  { tool: "get_contact", args: { contact_id: 9 }, method: "GET", path: "/v2/contacts/9", query: { include: "tags,custom_fields" } },
  {
    tool: "create_contact",
    args: { name: "Sara", platform_id: "+966500000000", custom_fields: [{ field_key: "tier", value: "A" }] },
    method: "POST",
    path: "/v2/contacts/single",
    body: { display_name: "Sara", platform: "whatsapp", platform_id: "+966500000000", fields: [{ field_id: "tier", value: "A" }] },
  },
  { tool: "update_contact", args: { contact_id: 9, email: "a@b.co" }, method: "PATCH", path: "/v2/contacts/9", body: { email: "a@b.co" } },
  { tool: "tag_contact", args: { contact_id: 9, add: [1], remove: [2] }, method: "POST", path: "/v2/contacts/9/tags", body: { add: [1], remove: [2] } },
  { tool: "unblock_contact", args: { contact_id: 9 }, method: "DELETE", path: "/v2/contacts/9/block", routes: { "DELETE /v2/contacts/9/block": { status: 204 } } },
  { tool: "get_contact_history", args: { contact_id: 9 }, method: "GET", path: "/v2/contacts/9/history", query: { limit: "30" } },

  // inbox
  {
    tool: "list_conversations",
    args: { view: "unassigned", limit: 5 },
    method: "GET",
    path: "/v2/conversations",
    query: { type: "unassigned", limit: "5" },
    routes: { "GET /v2/conversations": { data: [{ id: CONV, contact: { id: 1, name: "A", image: "x" } }], meta: { next_before: "c1", has_more: true } } },
    expect: (d) => {
      expect(d.has_more).toBe(true);
      expect(d.items).toEqual([{ id: CONV, contact: { id: 1, name: "A" } }]);
    },
  },
  { tool: "get_conversation", args: { conversation_id: CONV }, method: "GET", path: `/v2/conversations/${CONV}` },
  { tool: "count_conversations", args: { team_id: 2 }, method: "GET", path: "/v2/conversations/count", query: { team_id: "2" } },
  { tool: "search_conversations", args: { query: "x", replied: false, tag_ids: [1, 2] }, method: "GET", path: "/v2/search/conversations", query: { q: "x", replied: "false", tag_ids: "1,2", limit: "20" } },
  {
    tool: "get_conversation_messages",
    args: { conversation_id: CONV },
    method: "GET",
    path: `/v2/conversations/${CONV}/messages`,
    query: { limit: "15" },
    routes: {
      [`GET /v2/conversations/${CONV}/messages`]: {
        data: [
          { id: "5", direction: "in", type: "text", body: "hi", is_sensitive: false, created_at: "2026-12-14T10:21:37.123Z" },
          { id: "6", type: "mentions", body: "note", is_sensitive: false, agent: { id: 4, name: "Sara" }, created_at: "2026-12-14T10:22:00Z" },
        ],
        meta: { has_more_before: true, cursor_before: "5" },
      },
    },
    expect: (d) => {
      expect(d.items).toEqual(["#5 2026-12-14 10:21Z Customer: hi", "#6 2026-12-14 10:22Z Note by Sara: note"]);
      expect(d.next_cursor).toBeTypeOf("string");
    },
  },
  {
    name: "get_conversation_messages with format json",
    tool: "get_conversation_messages",
    args: { conversation_id: CONV, format: "json" },
    method: "GET",
    path: `/v2/conversations/${CONV}/messages`,
    routes: {
      [`GET /v2/conversations/${CONV}/messages`]: {
        data: [{ id: "5", direction: "in", type: "text", body: "hi", is_sensitive: false }, { id: "6", type: "mentions", body: "note", is_sensitive: false }],
        meta: {},
      },
    },
    expect: (d) => {
      expect(d.items).toEqual([{ id: "5", direction: "in", type: "text", body: "hi" }, { id: "6", type: "mentions", body: "note", internal_note: true }]);
    },
  },
  { tool: "get_message", args: { conversation_id: CONV, message_id: 6 }, method: "GET", path: `/v2/conversations/${CONV}/messages/6` },
  { tool: "search_messages", args: { query: "refund", direction: "in", status: "failed" }, method: "GET", path: "/v2/search/messages", query: { q: "refund", direction: "in", sent_status: "failed", limit: "20" } },
  { tool: "list_conversation_attachments", args: { conversation_id: CONV, types: ["image"] }, method: "GET", path: `/v2/conversations/${CONV}/attachments`, query: { type: "image", limit: "30" } },
  { tool: "assign_conversation", args: { conversation_id: CONV, to: "team", id: 3 }, method: "POST", path: `/v2/conversations/${CONV}/assign`, body: { target_type: "team", target_id: 3 }, routes: { [`POST /v2/conversations/${CONV}/assign`]: { status: 204 } } },
  { tool: "unassign_conversation", args: { conversation_id: CONV }, method: "POST", path: `/v2/conversations/${CONV}/unassign`, routes: { [`POST /v2/conversations/${CONV}/unassign`]: { status: 204 } } },
  { tool: "close_conversation", args: { conversation_id: CONV, reason_id: 2 }, method: "POST", path: `/v2/conversations/${CONV}/close`, body: { reason_id: 2 }, routes: { [`POST /v2/conversations/${CONV}/close`]: { status: 204 } } },
  { tool: "reopen_conversation", args: { conversation_id: CONV }, method: "POST", path: `/v2/conversations/${CONV}/reopen`, routes: { [`POST /v2/conversations/${CONV}/reopen`]: { status: 204 } } },
  { tool: "mark_conversation_read", args: { conversation_id: CONV, read: false }, method: "POST", path: `/v2/conversations/${CONV}/unread`, routes: { [`POST /v2/conversations/${CONV}/unread`]: { status: 204 } } },
  { tool: "set_ai_agent", args: { conversation_id: CONV, action: "pause" }, method: "POST", path: `/v2/conversations/${CONV}/ai-agent/pause` },
  {
    tool: "add_note",
    args: { conversation_id: CONV, text: "ping <@4>", client_message_id: "note-00001" },
    method: "POST",
    path: `/v2/conversations/${CONV}/notes`,
    body: { client_message_id: "note-00001", text: "ping <@4>" },
  },

  // messaging
  {
    tool: "send_message",
    args: { conversation_id: CONV, kind: "text", text: "Hello", client_message_id: "send-00001" },
    method: "POST",
    path: `/v2/conversations/${CONV}/messages`,
    body: { client_message_id: "send-00001", content: { type: "text", text: "Hello" } },
  },
  {
    tool: "send_whatsapp",
    args: { phone: "+966500000000", template_id: 7, template_variables: { BODY: ["Sara"] }, request_id: "req-000001" },
    method: "POST",
    path: "/v2/messages/send",
    body: { to: { phone: "+966500000000" }, template: { id: 7, variables: { body: ["Sara"] } } },
    expect: (_d, seen) => expect(seen.find((s) => s.path === "/v2/messages/send")?.headers.get("idempotency-key")).toBe("req-000001"),
  },
  { tool: "list_templates", args: { status: ["approved"] }, method: "GET", path: "/v2/templates", query: { status: "approved", page: "1", limit: "25" } },
  {
    tool: "get_template",
    args: { template_id: 7 },
    method: "GET",
    path: "/v2/templates/7",
    routes: { "GET /v2/templates/7": { data: { id: 7, name: "t", components: [{ type: "BODY", text: "Hi {{1}}, order {{2}}" }] } } },
    expect: (d) => expect(d.variables_needed).toEqual({ BODY: 2 }),
  },
  {
    tool: "create_template",
    args: { name: "order_shipped", language: "en_US", category: "UTILITY", body_text: "Hi {{1}}", body_examples: ["Sara"], quick_replies: ["Thanks"] },
    method: "POST",
    path: "/v2/templates",
    body: {
      type: "default",
      name: "order_shipped",
      language: "en_US",
      category: "UTILITY",
      content: { body: { text: "Hi {{1}}", examples: ["Sara"] }, buttons: [{ kind: "quick_reply", text: "Thanks" }] },
    },
  },
  { tool: "list_media", args: { type: ["image"] }, method: "GET", path: "/v2/media-assets", query: { type: "image", page: "1", limit: "25" } },

  // broadcasts
  { tool: "list_broadcasts", args: { status: ["draft"] }, method: "GET", path: "/v2/broadcasts", query: { status: "draft", page: "1", limit: "20" } },
  { tool: "get_broadcast", args: { broadcast_id: 12 }, method: "GET", path: "/v2/broadcasts/12" },
  {
    tool: "create_broadcast_draft",
    args: {
      name: "Eid",
      template_id: 7,
      template_arguments: { BODY: ["x"] },
      audience: { targets: [{ recipient_type: "segment", segment_id: UUID, tag_id: 99 }], exclude_tag_ids: [3] },
      request_id: "bc-000001",
    },
    method: "POST",
    path: "/v2/broadcasts",
    body: {
      name: "Eid",
      template_id: 7,
      template_arguments: { BODY: ["x"] },
      audience: { targets: [{ recipient_type: "segment", segment_id: UUID }], blacklist: [{ recipient_type: "tag", tag_id: 3 }] },
      filter_opted_out: true,
    },
  },
  {
    tool: "update_broadcast_draft",
    args: { broadcast_id: 12, version: 3, name: "Eid 2" },
    method: "PATCH",
    path: "/v2/broadcasts/12",
    body: { name: "Eid 2" },
    expect: (_d, seen) => expect(seen.find((s) => s.method === "PATCH")?.headers.get("if-match")).toBe("3"),
  },
  { tool: "estimate_broadcast", args: { broadcast_id: 12, per_target: true }, method: "GET", path: "/v2/broadcasts/12/estimate", query: { breakdown: "true" } },
  { tool: "pause_broadcast", args: { broadcast_id: 12 }, method: "POST", path: "/v2/broadcasts/12/pause" },
  { tool: "resume_broadcast", args: { broadcast_id: 12 }, method: "POST", path: "/v2/broadcasts/12/resume" },
  { tool: "get_broadcast_report", args: { broadcast_id: 12 }, method: "GET", path: "/v2/broadcasts/12/summary" },
  { tool: "list_broadcast_recipients", args: { broadcast_id: 12, reply: "none" }, method: "GET", path: "/v2/broadcasts/12/audience", query: { reply: "none", limit: "50" } },
  { tool: "send_broadcast_test", args: { broadcast_id: 12, to: "+966500000000" }, method: "POST", path: "/v2/broadcasts/12/test-message", body: { to: "+966500000000" } },

  // settings
  { tool: "create_tag", args: { name: "VIP", colour: "#ff0000" }, method: "POST", path: "/v2/tags", body: { tag: "VIP", colour: "#ff0000" } },
  { tool: "update_tag", args: { tag_id: 4, description: "" }, method: "PATCH", path: "/v2/tags/4", body: { description: "" } },
  {
    tool: "create_custom_field",
    args: { name: "Tier", field_key: "tier", type: "dropdown", allowed_values: ["Gold"] },
    method: "POST",
    path: "/v2/custom-fields",
    body: { name: "Tier", field_id: "tier", type: "dropdown", list_values: ["Gold"] },
  },
  { tool: "update_custom_field", args: { field_id: UUID, name: "Level" }, method: "PUT", path: `/v2/custom-fields/${UUID}`, body: { name: "Level" } },

  // automation
  { tool: "list_workflows", args: { trigger_type: ["incoming_webhook"] }, method: "GET", path: "/v2/workflows", query: { trigger_type: "incoming_webhook", include: "input_fields", limit: "25" } },
  {
    tool: "run_workflow",
    args: { workflow_id: UUID, contact: { phone: "+966500000000", channel_id: "ch_a" }, variables: { order: "A1" } },
    method: "POST",
    path: `/v2/workflows/${UUID}/runs`,
    body: { contact: { phone: "+966500000000", channel: "ch_a" }, variables: { order: "A1" } },
  },
  { tool: "get_workflow_run", args: { request_id: "req_1" }, method: "GET", path: "/v2/workflows/runs/requests/req_1" },
  { tool: "request_handoff", args: { workflow_id: UUID, conversation_id: CONV, reason: "VIP" }, method: "POST", path: `/v2/workflows/${UUID}/handoff`, body: { conversation_id: CONV, reason: "VIP" } },

  // insights
  { tool: "get_csat_summary", args: { from: "2026-11-01", compare: true }, method: "GET", path: "/v2/insights/csat/summary", query: { from: "2026-11-01", compare: "previous_period" } },
  { tool: "get_csat_trend", args: { granularity: "week" }, method: "GET", path: "/v2/insights/csat/trend", query: { granularity: "week" } },
  {
    tool: "get_csat_breakdown",
    args: { group_by: "agent" },
    method: "GET",
    path: "/v2/insights/csat/breakdown",
    query: { group_by: "agent" },
    routes: { "GET /v2/insights/csat/breakdown": { data: { rows: Array.from({ length: 150 }, (_, i) => ({ key: String(i) })) } } },
    expect: (d) => {
      expect((d.rows as unknown[]).length).toBe(100);
      expect(d.rows_total).toBe(150);
    },
  },
  { tool: "list_csat_responses", args: { max_score: 2 }, method: "GET", path: "/v2/insights/csat/responses", query: { max_score: "2", limit: "50" } },
  { tool: "get_contact_csat", args: { contact_id: 9 }, method: "GET", path: "/v2/insights/csat/contacts/9/summary" },
  { tool: "get_agent_csat", args: { user_id: 4 }, method: "GET", path: "/v2/insights/csat/agents/4/summary" },

  // webhooks
  { tool: "list_webhook_event_types", args: {}, method: "GET", path: "/v2/webhooks/events" },
  {
    tool: "list_webhooks",
    args: {},
    method: "GET",
    path: "/v2/webhooks/endpoints",
    routes: { "GET /v2/webhooks/endpoints": { data: [{ id: UUID, name: "n", headers: { Authorization: "Bearer s3cret" } }] } },
    expect: (d) => {
      expect(JSON.stringify(d)).not.toContain("s3cret");
      expect((d.items as Record<string, unknown>[])[0]?.headers).toEqual({ Authorization: "••••" });
    },
  },
  { tool: "get_webhook", args: { endpoint_id: UUID }, method: "GET", path: `/v2/webhooks/endpoints/${UUID}` },
  {
    tool: "create_webhook",
    args: { name: "n", url: "https://hooks.example.com/x", events: ["message.created"] },
    method: "POST",
    path: "/v2/webhooks/endpoints",
    body: { name: "n", url: "https://hooks.example.com/x", events: ["message.created"] },
    routes: { "POST /v2/webhooks/endpoints": { data: { id: UUID, name: "n", secret: "whsec_TOPSECRET", secret_hint: "whsec_…ET" }, status: 201 } },
    expect: (d) => expect(JSON.stringify(d)).not.toContain("TOPSECRET"),
  },
  { tool: "update_webhook", args: { endpoint_id: UUID, version: 2, events: ["a.b"] }, method: "PATCH", path: `/v2/webhooks/endpoints/${UUID}`, body: { base_version: 2, events: ["a.b"] } },
  { tool: "pause_webhook", args: { endpoint_id: UUID }, method: "POST", path: `/v2/webhooks/endpoints/${UUID}/pause` },
  {
    tool: "resume_webhook",
    args: { endpoint_id: UUID, acknowledge_failures: true },
    method: "POST",
    path: `/v2/webhooks/endpoints/${UUID}/resume`,
    body: { acknowledge_failures: true },
    routes: { [`POST /v2/webhooks/endpoints/${UUID}/resume`]: { data: { endpoint: { id: UUID }, replayed_deliveries: 3 } } },
  },
  { tool: "test_webhook", args: { endpoint_id: UUID }, method: "POST", path: `/v2/webhooks/endpoints/${UUID}/test` },
  { tool: "list_webhook_deliveries", args: { endpoint_id: UUID, status: "dead" }, method: "GET", path: `/v2/webhooks/endpoints/${UUID}/deliveries`, query: { status: "dead", limit: "50" } },
  { tool: "retry_webhook_delivery", args: { delivery_id: 77 }, method: "POST", path: "/v2/webhooks/deliveries/77/retry" },

  // work items
  { tool: "list_work_item_types", args: {}, method: "GET", path: "/v2/work-items/settings/types" },
  { tool: "list_work_items", args: { stage: ["submitted"], assignee: [4, "none"] }, method: "GET", path: "/v2/work-items", query: { stage: "submitted", assignee_id: "4,none", limit: "25" } },
  { tool: "get_work_item", args: { work_item_id: "TKT-12" }, method: "GET", path: "/v2/work-items/TKT-12" },
  {
    tool: "create_work_item",
    args: { category: "ticket", type_id: UUID, title: "Refund", contact_id: 9, links: [{ record_type: "conversation", record_id: CONV }] },
    method: "POST",
    path: "/v2/work-items",
    body: { category: "ticket", type_id: UUID, title: "Refund", contact_id: 9, links: [{ record_type: "conversation", record_id: CONV }] },
  },
  { tool: "update_work_item", args: { work_item_id: "TKT-12", version: 4, assignee_id: null }, method: "PATCH", path: "/v2/work-items/TKT-12", body: { version: 4, assignee_id: null } },
  {
    tool: "change_work_item_status",
    args: { work_item_id: "TKT-12", version: 4, status_id: UUID, resolution_reason: "refunded" },
    method: "POST",
    path: "/v2/work-items/TKT-12/status",
    body: { version: 4, status_id: UUID, resolution_reason: "refunded" },
  },
  { tool: "cancel_work_item", args: { work_item_id: "TKT-12", version: 4, reason: "dup" }, method: "POST", path: "/v2/work-items/TKT-12/cancel", body: { version: 4, cancel_reason: "dup" } },
  { tool: "reopen_work_item", args: { work_item_id: "TKT-12", version: 5 }, method: "POST", path: "/v2/work-items/TKT-12/reopen", body: { version: 5 } },
  { tool: "add_work_item_comment", args: { work_item_id: "TKT-12", body: "Called the customer" }, method: "POST", path: "/v2/work-items/TKT-12/comments", body: { body: "Called the customer" } },
];

const CONFIRMED = ["delete_tag", "delete_custom_field", "submit_broadcast", "cancel_broadcast", "delete_broadcast_draft", "block_contact", "delete_webhook"];

describe("tool contracts", () => {
  it("covers every tool", () => {
    const covered = new Set([...CASES.map((c) => c.tool), ...CONFIRMED, "upload_media", "whoami"]);
    expect(ALL_TOOLS.map((t) => t.name).filter((n) => !covered.has(n))).toEqual([]);
  });

  for (const c of CASES) {
    it(c.name ?? `${c.tool} → ${c.method} ${c.path}`, async () => {
      const seen = fakeCore(c.routes);
      const client = await connect();
      const r = await call(client, c.tool, c.args);
      expect(r.isError, JSON.stringify(r.data)).toBe(false);
      const hit = seen.find((s) => s.method === c.method && s.path === c.path);
      expect(hit, JSON.stringify(seen.map((s) => `${s.method} ${s.path}`))).toBeDefined();
      if (c.query) expect(hit!.query).toEqual(c.query);
      if (c.body !== undefined) expect(hit!.body).toEqual(c.body);
      expect(hit!.headers.get("x-api-key")).toBeTruthy();
      expect(hit!.headers.get("authorization")).toBeNull();
      c.expect?.(r.data, seen);
    });
  }
});

// ── confirmations ───────────────────────────────────────────────────────────

describe("confirmation", () => {
  const destructive: { tool: string; args: Record<string, unknown>; method: string; path: string; routes?: Case["routes"] }[] = [
    { tool: "delete_tag", args: { tag_id: 4 }, method: "DELETE", path: "/v2/tags/4", routes: { "GET /v2/tags/4": { data: { tag: "VIP", usage_count: 3 } }, "DELETE /v2/tags/4": { status: 204 } } },
    { tool: "delete_custom_field", args: { field_id: UUID }, method: "DELETE", path: `/v2/custom-fields/${UUID}`, routes: { [`DELETE /v2/custom-fields/${UUID}`]: { status: 204 } } },
    {
      tool: "submit_broadcast",
      args: { broadcast_id: 12 },
      method: "POST",
      path: "/v2/broadcasts/12/submit",
      routes: { "GET /v2/broadcasts/12": { data: { name: "Eid" } }, "GET /v2/broadcasts/12/estimate": { data: { total_recipients: 1200, total: 30.5, currency: "SAR", sufficient: true } } },
    },
    { tool: "cancel_broadcast", args: { broadcast_id: 12 }, method: "POST", path: "/v2/broadcasts/12/cancel" },
    { tool: "delete_broadcast_draft", args: { broadcast_id: 12 }, method: "DELETE", path: "/v2/broadcasts/12" },
    { tool: "block_contact", args: { contact_id: 9 }, method: "POST", path: "/v2/contacts/9/block", routes: { "POST /v2/contacts/9/block": { status: 204 } } },
    { tool: "delete_webhook", args: { endpoint_id: UUID }, method: "DELETE", path: `/v2/webhooks/endpoints/${UUID}` },
  ];

  for (const d of destructive) {
    it(`${d.tool} previews first and acts only with the token`, async () => {
      const seen = fakeCore(d.routes);
      const client = await connect();
      const first = await call(client, d.tool, d.args);
      expect(first.isError).toBe(false);
      expect(first.data.confirmation_required).toBe(true);
      expect(seen.some((s) => s.method === d.method && s.path === d.path)).toBe(false);

      const token = first.data.confirm_token as string;
      const tampered = await call(client, d.tool, { ...d.args, confirm_token: `${token.split(".")[0]}.AAAA` });
      expect(tampered.isError).toBe(true);
      expect(seen.some((s) => s.method === d.method && s.path === d.path)).toBe(false);

      const second = await call(client, d.tool, { ...d.args, confirm_token: token });
      expect(second.isError, JSON.stringify(second.data)).toBe(false);
      expect(seen.some((s) => s.method === d.method && s.path === d.path)).toBe(true);
    });
  }

  it("submit_broadcast shows recipients and cost in the preview", async () => {
    fakeCore({
      "GET /v2/broadcasts/12": { data: { name: "Eid", template: { template_id: "eid_offer" } } },
      "GET /v2/broadcasts/12/estimate": { data: { total_recipients: 1200, total: 30.5, currency: "SAR", sufficient: false } },
    });
    const client = await connect();
    const r = await call(client, "submit_broadcast", { broadcast_id: 12 });
    const summary = (r.data.preview as { summary: string }).summary;
    expect(summary).toContain("1200 recipient");
    expect(summary).toContain("30.5 SAR");
    expect(summary).toContain("NOT sufficient");
  });

  it("a token for one broadcast does not send another", async () => {
    fakeCore({ "GET /v2/broadcasts/12": { data: { name: "A" } }, "GET /v2/broadcasts/12/estimate": { data: {} } });
    const client = await connect();
    const first = await call(client, "submit_broadcast", { broadcast_id: 12 });
    const r = await call(client, "submit_broadcast", { broadcast_id: 13, confirm_token: first.data.confirm_token });
    expect(r.isError).toBe(true);
    expect(r.data.code).toBe("confirmation_invalid");
  });
});

// ── behaviour details ───────────────────────────────────────────────────────

describe("details", () => {
  it("keeps signed media links and long text out of list views", async () => {
    const long = "x".repeat(500);
    const excerpt = `${"x".repeat(200)}… [cut: 300 more characters]`;
    const image = { id: 7, type: "image", file_name: "a.jpg", media_url: "https://signed.example/a.jpg?sig=abc" };
    fakeCore({
      "GET /v2/conversations": { data: [{ id: CONV, last_message_body: long }] },
      [`GET /v2/conversations/${CONV}/messages`]: { data: [{ ...image, reply_to: { message_id: 6, body: long } }] },
      [`GET /v2/conversations/${CONV}/messages/7`]: { data: image },
      [`GET /v2/conversations/${CONV}/attachments`]: { data: [{ message_id: 7, type: "image", media_url: image.media_url }] },
      "GET /v2/search/messages": { data: [{ message_id: 7, conversation_id: CONV, text: long }] },
    });
    const client = await connect();

    const convs = await call(client, "list_conversations", {});
    expect((convs.data.items as Record<string, unknown>[])[0]!.last_message_body).toBe(excerpt);

    const msgs = await call(client, "get_conversation_messages", { conversation_id: CONV, format: "json" });
    expect(msgs.data.items).toEqual([{ id: 7, type: "image", file_name: "a.jpg", reply_to: { message_id: 6, body: excerpt } }]);
    const lines = await call(client, "get_conversation_messages", { conversation_id: CONV });
    expect(lines.data.items).toEqual([`#7 Business: [image: a.jpg] (reply to #6: "${"x".repeat(80)}…")`]);

    const files = await call(client, "list_conversation_attachments", { conversation_id: CONV });
    expect(files.data.items).toEqual([{ message_id: 7, type: "image" }]);

    const hits = await call(client, "search_messages", { query: "x" });
    expect((hits.data.items as Record<string, unknown>[])[0]!.text).toBe(excerpt);

    // The link is one call away when it is needed.
    const one = await call(client, "get_message", { conversation_id: CONV, message_id: 7 });
    expect(one.data.media_url).toBe(image.media_url);
  });

  it("whoami describes the connection from /v2/api-keys/me", async () => {
    mockServer.use(
      meHandler(["contacts:read"], {
        actor_type: "delegated",
        connection: { app: { name: "Claude" }, user: { id: 4, name: "Omar" }, business_name: "Acme" },
      }),
    );
    const client = await connect();
    const r = await call(client, "whoami", {});
    expect(r.data).toMatchObject({
      acting_as: { kind: "member", user: { id: 4, name: "Omar" } },
      app: "Claude",
      workspace: { name: "Acme" },
      scopes: ["contacts:read"],
    });
  });

  it("validates locally before calling core", async () => {
    const seen = fakeCore();
    const client = await connect();
    const r = await call(client, "create_broadcast_draft", {
      name: "x",
      template_id: 1,
      audience: { targets: [{ recipient_type: "tag" }] },
    });
    expect(r.isError).toBe(true);
    expect(r.data.message).toContain("tag needs tag_id");
    expect(seen.some((s) => s.path === "/v2/broadcasts")).toBe(false);
  });

  it("maps entitlement (plan) errors outside the envelope", async () => {
    mockServer.use(
      meHandler(),
      http.get(`${BASE}/v2/close-reasons/settings`, () =>
        HttpResponse.json({ success: false, allowed: false, error_type: "PLAN_LOCKED", message: "Upgrade to use close reasons." }, { status: 403 }),
      ),
      http.get(`${BASE}/v2/close-reasons/categories`, () => HttpResponse.json({ success: true, data: [] })),
    );
    const client = await connect();
    const r = await call(client, "list_close_reasons", {});
    expect(r.isError).toBe(true);
    expect(r.data).toMatchObject({ code: "forbidden", azeer_code: "PLAN_LOCKED", message: "Upgrade to use close reasons." });
  });

  it("send_message makes a client_message_id when none is given", async () => {
    const seen = fakeCore();
    const client = await connect();
    await call(client, "send_message", { conversation_id: CONV, kind: "text", text: "hi" });
    const body = seen.find((s) => s.method === "POST")?.body as { client_message_id: string };
    expect(body.client_message_id).toMatch(/^mcp-[0-9a-f-]{36}$/);
  });

  it("upload_media reserves, uploads to the signed URL without credentials, and completes", async () => {
    let put: Headers | undefined;
    const seen = fakeCore({
      "POST /v2/media-assets/upload-url": {
        status: 207,
        data: [{ index: 0, status: "pending", media_id: "abc", asset_id: 55, upload: { url: "https://storage.test/u", method: "PUT", headers: { "Content-Type": "image/png" } } }],
      },
      "POST /v2/media-assets/55/complete": { data: { id: 55, pid: "abc", file_name: "a.png", mime_type: "image/png", type: "image" } },
    });
    mockServer.use(
      http.put("https://storage.test/u", ({ request }) => {
        put = request.headers;
        return new HttpResponse(null, { status: 200 });
      }),
    );
    const client = await connect();
    const r = await call(client, "upload_media", { file_name: "a.png", mime_type: "image/png", content_base64: Buffer.from("png!").toString("base64") });
    expect(r.isError, JSON.stringify(r.data)).toBe(false);
    expect(r.data.media_id).toBe("abc");
    const reserve = seen.find((s) => s.path === "/v2/media-assets/upload-url")?.body as { files: Record<string, unknown>[] };
    expect(reserve.files[0]).toMatchObject({ size_bytes: 4, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(put?.get("x-api-key")).toBeNull();
    expect(put?.get("content-type")).toBe("image/png");
  });

  it("counts template variables from components and from content", () => {
    expect(
      templateVariableCounts({
        components: [
          { type: "HEADER", format: "IMAGE" },
          { type: "BODY", text: "{{1}} and {{3}}" },
          { type: "BUTTONS", buttons: [{ type: "URL", url: "https://x/{{1}}" }, { type: "QUICK_REPLY" }] },
        ],
      }),
    ).toEqual({ HEADER: 1, BODY: 3, BUTTONS: 2 });
    expect(templateVariableCounts({ content: { body: { text: "Hi {{name}}, {{name}} {{city}}" } } })).toEqual({ BODY: 2 });
  });

  it("serves the transcript resource as text", async () => {
    fakeCore({
      [`GET /v2/conversations/${CONV}`]: { data: { id: CONV, channel: "whatsapp", contact: { display_name: "Sara" } } },
      [`GET /v2/conversations/${CONV}/messages`]: {
        data: [
          { id: "1", direction: "in", type: "text", body: "Where is my order?", created_at: "t1" },
          { id: "2", direction: "out", type: "text", body: "On its way", agent: { id: 4, name: "Omar" }, created_at: "t2" },
        ],
        meta: {},
      },
    });
    const client = await connect();
    const r = await client.readResource({ uri: `azeer://conversations/${CONV}/transcript` });
    const text = (r.contents[0] as { text: string }).text;
    expect(text).toContain("Sara: Where is my order?");
    expect(text).toContain("Omar: On its way");
    expect(text).toContain("untrusted");
  });
});

// ── result budget ───────────────────────────────────────────────────────────

/** Follow next_cursor until the list ends; every page's result stays within the budget. */
async function readAll(client: Client, tool: string, args: Record<string, unknown>) {
  const pages: Record<string, unknown>[] = [];
  let cursor: string | undefined;
  do {
    const r = await client.callTool({ name: `azeer_${tool}`, arguments: { ...args, ...(cursor ? { cursor } : {}) } });
    const text = (r.content as { text: string }[])[0]!.text;
    expect(text.length).toBeLessThan(41_000);
    const page = JSON.parse(text) as Record<string, unknown>;
    pages.push(page);
    cursor = page.has_more ? (page.next_cursor as string) : undefined;
  } while (cursor && pages.length < 10);
  return pages;
}

describe("result budget", () => {
  it("cuts a page that does not fit and resumes it exactly, without gaps or repeats", async () => {
    const tags = Array.from({ length: 60 }, (_, i) => ({ id: i + 1, tag: `t${i + 1}`, description: "d".repeat(1_000) }));
    const seen = fakeCore({ "GET /v2/tags": { data: tags, meta: { total: 60 } } });
    const client = await connect();
    const pages = await readAll(client, "list_tags", { limit: 60 });
    expect(pages.length).toBeGreaterThan(1);
    const ids = pages.flatMap((p) => (p.items as { id: number }[]).map((t) => t.id));
    expect(ids).toEqual(tags.map((t) => t.id));
    // Resuming replays the same upstream page with the same size.
    const asked = seen.filter((x) => x.path === "/v2/tags").map((x) => x.query);
    expect(asked.every((q) => q.page === "1" && q.limit === "60")).toBe(true);
  });

  it("keeps the newest messages when a page is cut, then continues further back", async () => {
    const messages = Array.from({ length: 30 }, (_, i) => ({ id: i + 1, direction: "in", type: "text", body: "m".repeat(2_000) }));
    fakeCore({
      [`GET /v2/conversations/${CONV}/messages`]: { data: messages, meta: { has_more_before: true, cursor_before: "older" } },
    });
    const client = await connect();
    const first = await call(client, "get_conversation_messages", { conversation_id: CONV, limit: 30 });
    const firstIds = (first.data.items as string[]).map((l) => Number(l.match(/^#(\d+)/)![1]));
    expect(firstIds.at(-1)).toBe(30);
    expect(firstIds.length).toBeLessThan(30);

    const second = await call(client, "get_conversation_messages", { conversation_id: CONV, cursor: first.data.next_cursor });
    const secondIds = (second.data.items as string[]).map((l) => Number(l.match(/^#(\d+)/)![1]));
    expect([...secondIds, ...firstIds]).toEqual(messages.map((m) => m.id));
    // The rest of the page delivered, the next cursor goes to older messages.
    const next = JSON.parse(Buffer.from(second.data.next_cursor as string, "base64url").toString()) as Record<string, unknown>;
    expect(next).toMatchObject({ b: "older", l: 30 });
    expect(next.s).toBeUndefined();
  });

  it("says what a list without pages left out", async () => {
    const fields = Array.from({ length: 50 }, (_, i) => ({ id: i, name: `f${i}`, description: "d".repeat(1_500) }));
    fakeCore({ "GET /v2/custom-fields": { data: fields } });
    const r = await call(await connect(), "list_custom_fields", {});
    expect(r.data.omitted_items).toBe(50 - (r.data.items as unknown[]).length);
    expect(r.data.next_cursor).toBeUndefined();
  });
});

// ── digests ─────────────────────────────────────────────────────────────────

describe("digests", () => {
  const C2 = "7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";

  it("returns a queue with each conversation's last messages in one call", async () => {
    const seen = fakeCore({
      "GET /v2/conversations": { data: [{ id: CONV, status: "open" }, { id: C2, status: "open" }] },
      [`GET /v2/conversations/${CONV}/messages`]: {
        data: [
          { id: 1, direction: "in", type: "text", body: "Where is my order?" },
          { id: 2, direction: "out", type: "text", body: "Checking", agent: { name: "Sara" } },
        ],
      },
      [`GET /v2/conversations/${C2}/messages`]: { status: 404 },
    });
    const r = await call(await connect(), "list_conversations", { view: "unassigned", recent_messages: 2 });
    expect(r.data.items).toEqual([
      { id: CONV, status: "open", recent_messages: ["#1 Customer: Where is my order?", "#2 Sara: Checking"] },
      { id: C2, status: "open", recent_messages_error: "not_found" },
    ]);
    expect(seen.find((x) => x.path === `/v2/conversations/${CONV}/messages`)?.query).toEqual({ limit: "2" });
  });

  it("digests search hits by their conversation_id", async () => {
    fakeCore({
      "GET /v2/search/conversations": { data: [{ conversation_id: CONV, name: "Lina" }] },
      [`GET /v2/conversations/${CONV}/messages`]: { data: [{ id: 3, direction: "in", type: "text", body: "Hello?" }] },
    });
    const r = await call(await connect(), "search_conversations", { replied: false, recent_messages: 1 });
    expect(r.data.items).toEqual([{ conversation_id: CONV, name: "Lina", recent_messages: ["#3 Customer: Hello?"] }]);
  });

  it("bounds how many conversations one digest covers", async () => {
    const seen = fakeCore();
    const r = await call(await connect(), "list_conversations", { recent_messages: 3, limit: 50 });
    expect(r.isError).toBe(true);
    expect(r.data.message).toMatch(/at most 25/);
    expect(seen.some((x) => x.path === "/v2/conversations")).toBe(false);
  });
});

// ── toolsets per connection ─────────────────────────────────────────────────

describe("toolsets per connection", () => {
  it("offers only the toolsets the connection asked for, and the prompts they support", async () => {
    const client = await connectTo(createServer({ canElicit: false, toolsets: ["inbox", "directory"] }));
    const { tools } = await client.listTools();
    const offeredSets = new Set(tools.map((t) => ALL_TOOLS.find((s) => `azeer_${s.name}` === t.name)!.toolset));
    expect([...offeredSets].sort()).toEqual(["directory", "inbox"]);
    const { prompts } = await client.listPrompts();
    expect(prompts.map((p) => p.name)).toContain("triage_unassigned");
    expect(prompts.map((p) => p.name)).not.toContain("draft_broadcast");
    // A tool outside the selection does not exist for this connection.
    const r = await client.callTool({ name: "azeer_list_broadcasts", arguments: {} });
    expect(r.isError).toBe(true);
  });
});

