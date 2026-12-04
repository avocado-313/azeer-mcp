import { z } from "zod";
import { list, rateStateFor, seg, single } from "../azeer/client.js";
import { requireAuth } from "../auth/context.js";
import { type AnyToolSpec, defineTool } from "./registry.js";
import { csv, cursorArg, limitArg, pagedList, pick, uuidId } from "./common.js";

/**
 * Who the connection is and the workspace's reference data: people, teams,
 * inboxes, channels, segments, tags, custom fields and close reasons. Most
 * other tools take ids that come from here.
 */

const whoami = defineTool({
  name: "whoami",
  title: "Who am I",
  description:
    "Who this connection acts as (an API key for the workspace, or a member with their role), the workspace, and the scopes it can use. Call it first when unsure what you may do.",
  toolset: "directory",
  scopes: [],
  risk: "read",
  handler: async (_args, { principal }) => {
    const rate = rateStateFor(requireAuth().credential.fingerprint);
    return {
      acting_as:
        principal.actorType === "delegated"
          ? { kind: "member", user: principal.user, note: "Acts with this member's role; their permissions apply." }
          : { kind: "api_key", name: principal.name, note: "Acts for the workspace with the key's scopes." },
      app: principal.app,
      workspace: { id: principal.businessId, name: principal.businessName },
      scopes: principal.effectiveScopes,
      rate_limit_per_second: principal.rateLimitPs,
      rate_remaining: rate?.remaining,
      expires_at: principal.expiresAt,
    };
  },
});

const USER_FIELDS = ["id", "name", "email", "role", "role_id", "status", "last_seen", "invitation"];

const listUsers = defineTool({
  name: "list_users",
  title: "List team members",
  description:
    "Members of the workspace (agents and admins), newest first. Use it to find a user id for assigning conversations or work items.",
  toolset: "directory",
  scopes: ["users:read"],
  risk: "read",
  inputSchema: {
    search: z.string().max(200).optional().describe("Part of a name or email."),
    status: z
      .array(z.enum(["active", "inactive", "restricted", "offline", "deleted"]))
      .optional()
      .describe("Filter by status. Removed members (deleted) are hidden unless asked for."),
    team_ids: z.array(z.number().int().positive()).max(50).optional().describe("Only members of these teams."),
    cursor: cursorArg,
    limit: limitArg(100, 20),
  },
  handler: async (a, { signal }) => {
    const page = await pagedList<Record<string, unknown>>(
      "users",
      "/v2/users",
      a,
      20,
      { search: a.search, status: csv(a.status), teams: csv(a.team_ids) },
      signal,
    );
    return { ...page, items: page.items.map((u) => pick(u, USER_FIELDS)) };
  },
});

const listTeams = defineTool({
  name: "list_teams",
  title: "List teams",
  description: "Teams in the workspace with their members.",
  toolset: "directory",
  scopes: ["teams:read"],
  risk: "read",
  inputSchema: {
    search: z.string().max(200).optional().describe("Part of a team name."),
    cursor: cursorArg,
    limit: limitArg(100, 20),
  },
  handler: async (a, { signal }) => {
    const page = await pagedList<Record<string, unknown>>("teams", "/v2/teams", a, 20, { search: a.search }, signal);
    return {
      ...page,
      items: page.items.map((t) => pick(t, ["id", "name", "description", "members_count", "members"])),
    };
  },
});

const listInboxes = defineTool({
  name: "list_inboxes",
  title: "List custom inboxes",
  description:
    "The custom inboxes this connection can see (saved conversation views with rules), with how many conversations each holds.",
  toolset: "directory",
  scopes: ["inboxes:read"],
  risk: "read",
  handler: async (_a, { signal }) => {
    const [inboxes, counts] = await Promise.all([
      single<Record<string, unknown>[]>("/v2/inboxes", { signal }),
      single<{ id: number; count: number | null }[]>("/v2/inboxes/counts", { signal }).catch(() => []),
    ]);
    const byId = new Map((counts ?? []).map((c) => [c.id, c.count]));
    return {
      items: (inboxes ?? []).map((i) => ({
        ...pick(i, ["id", "name", "description", "scope_type", "rules"]),
        count: byId.get(i.id as number),
      })),
    };
  },
});

const CHANNEL_FIELDS = ["id", "platform", "provider", "state", "state_reason", "is_primary", "display", "health", "connected_at"];

const listChannels = defineTool({
  name: "list_channels",
  title: "List channels",
  description:
    "Connected channels (WhatsApp numbers, Instagram, TikTok, web chat) with their state. Channel ids (ch_…) are used when sending and for health checks.",
  toolset: "directory",
  scopes: ["channels:read"],
  risk: "read",
  inputSchema: {
    state: z
      .array(z.enum(["connected", "pending", "action_required", "disabled", "disconnected"]))
      .optional()
      .describe("Only channels in these states."),
  },
  handler: async (a, { signal }) => {
    const inv = await single<Record<string, unknown>>("/v2/channels", { query: { state: csv(a.state) }, signal });
    const items: Record<string, unknown>[] = [];
    for (const platform of ["whatsapp", "instagram", "tiktok", "web"]) {
      const rows = (inv?.[platform] as Record<string, unknown>[] | undefined) ?? [];
      for (const ch of rows) items.push(pick(ch, CHANNEL_FIELDS));
    }
    return { items, limits: inv?.limits };
  },
});

const channelHealth = defineTool({
  name: "get_channel_health",
  title: "WhatsApp channel health",
  description:
    "Quality rating, messaging tier and daily limit, 24-hour usage and open issues of a WhatsApp channel. Check it before a large broadcast.",
  toolset: "directory",
  scopes: ["channels:read"],
  risk: "read",
  inputSchema: {
    channel_id: z.string().min(3).max(200).describe("The channel id (ch_…) from azeer_list_channels."),
  },
  handler: async (a, { signal }) => single(`/v2/channels/${seg(a.channel_id)}/health`, { signal }),
});

const listSegments = defineTool({
  name: "list_segments",
  title: "List segments",
  description: "Saved contact segments (rule-based audiences) with their cached contact counts. Segments can target broadcasts.",
  toolset: "directory",
  scopes: ["segments:read"],
  risk: "read",
  inputSchema: {
    search: z.string().max(200).optional().describe("Part of a segment name."),
    cursor: cursorArg,
    limit: limitArg(100, 25),
  },
  handler: async (a, { signal }) => {
    const page = await pagedList<Record<string, unknown>>("segments", "/v2/segments", a, 25, { search: a.search }, signal);
    return {
      ...page,
      items: page.items.map((s) => pick(s, ["id", "name", "description", "contact_count", "contact_count_at", "updated_at"])),
    };
  },
});

const getSegment = defineTool({
  name: "get_segment",
  title: "Get a segment",
  description: "One segment with its rules. Set refresh_count to recount its contacts now.",
  toolset: "directory",
  scopes: ["segments:read"],
  risk: "read",
  inputSchema: {
    segment_id: uuidId("segment"),
    refresh_count: z.boolean().optional().describe("Recount the contacts now instead of using the cached count."),
  },
  handler: async (a, { signal }) =>
    single(`/v2/segments/${seg(a.segment_id)}`, { query: { refresh_count: a.refresh_count || undefined }, signal }),
});

const listTags = defineTool({
  name: "list_tags",
  title: "List tags",
  description: "Contact tags with how many contacts carry each. Use the ids to tag contacts or target broadcasts.",
  toolset: "directory",
  scopes: ["tags:read"],
  risk: "read",
  inputSchema: {
    search: z.string().max(100).optional().describe("Part of a tag name."),
    cursor: cursorArg,
    limit: limitArg(100, 50),
  },
  handler: async (a, { signal }) => {
    const page = await pagedList<Record<string, unknown>>("tags", "/v2/tags", a, 50, { search: a.search }, signal);
    return {
      ...page,
      items: page.items.map((t) => ({ ...pick(t, ["id", "colour", "description", "usage_count"]), name: t.tag })),
    };
  },
});

const listCustomFields = defineTool({
  name: "list_custom_fields",
  title: "List custom fields",
  description:
    "Custom contact fields. Use field_key when reading or writing a contact's custom fields; dropdown and multiselect fields accept only their listed values.",
  toolset: "directory",
  scopes: ["custom_fields:read"],
  risk: "read",
  inputSchema: {
    type: z
      .enum(["text", "dropdown", "multiselect", "checkbox", "email", "number", "url", "date", "time"])
      .optional()
      .describe("Only fields of this type."),
  },
  handler: async (a, { signal }) => {
    const { items } = await list<Record<string, unknown>>("/v2/custom-fields", { query: { type: a.type }, signal });
    return {
      items: items.map((f) => ({
        id: f.id,
        name: f.name,
        field_key: f.fieldId,
        type: f.type,
        allowed_values: f.listValues,
        description: f.description,
        visibility: f.visibility,
      })),
    };
  },
});

const listCloseReasons = defineTool({
  name: "list_close_reasons",
  title: "List close reasons",
  description:
    "The workspace's reasons for closing a conversation, grouped by category, and whether a reason or comment is required when closing.",
  toolset: "directory",
  // Core exposes close reasons to connections that may close conversations.
  scopes: ["conversations:write"],
  risk: "read",
  inputSchema: {
    include_inactive: z.boolean().optional().describe("Also list reasons that are switched off."),
  },
  handler: async (a, { signal }) => {
    const [settings, categories] = await Promise.all([
      single<Record<string, unknown>>("/v2/close-reasons/settings", { signal }),
      list<Record<string, unknown>>("/v2/close-reasons/categories", {
        query: a.include_inactive ? { all: true } : { is_active: true },
        signal,
      }),
    ]);
    return {
      settings: pick(settings, ["enabled", "require_reason", "require_comment"]),
      categories: categories.items.map((c) => pick(c, ["category", "reasons"])),
    };
  },
});

export const DIRECTORY_TOOLS: AnyToolSpec[] = [
  whoami,
  listUsers,
  listTeams,
  listInboxes,
  listChannels,
  channelHealth,
  listSegments,
  getSegment,
  listTags,
  listCustomFields,
  listCloseReasons,
];
