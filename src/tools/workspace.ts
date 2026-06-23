import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { azeerRequest } from "../azeer/client.js";
import { CUSTOM_FIELD_TYPES, CUSTOM_FIELD_VISIBILITY, USER_ROLES } from "../azeer/enums.js";
import { clampLimit, normalizeV1 } from "../azeer/pagination.js";
import { limitField, pageField } from "../schemas/common.js";
import { AzeerToolError } from "../util/errors.js";
import { registerTool } from "./registry.js";

const HEX_COLOUR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

interface ListEnvelope<T> {
  data?: T[];
  meta?: Record<string, number>;
}

/** Return a plain array from an Azeer list envelope or a bare array response. */
function unwrapList<T>(env: ListEnvelope<T> | T[] | undefined): T[] {
  if (!env) return [];
  if (Array.isArray(env)) return env;
  return env.data ?? [];
}

interface UserItem {
  id: number;
  [k: string]: unknown;
}

export function registerWorkspaceTools(server: McpServer): void {
  registerTool(server, {
    name: "azeer_list_users",
    title: "List workspace users",
    description: "List users (agents) in the workspace with optional filters, paginated.",
    inputSchema: {
      search: z.string().optional().describe("Search by name/email."),
      roles: z.array(z.enum(USER_ROLES)).optional().describe("Filter by roles."),
      status: z.array(z.string()).optional().describe("Filter by status (e.g. active, offline)."),
      teams: z.array(z.number().int().positive()).optional().describe("Filter by team ids."),
      page: pageField,
      limit: limitField,
    },
    handler: async ({ search, roles, status, teams, page, limit }) => {
      const lim = clampLimit(limit);
      const env = await azeerRequest<ListEnvelope<unknown>>("/v2/users", {
        query: { search, roles: roles?.join(","), status: status?.join(","), teams: teams?.join(","), page, limit: lim },
      });
      return normalizeV1(env, page, lim);
    },
  });

  registerTool(server, {
    name: "azeer_get_user",
    title: "Get workspace user",
    description:
      "Fetch a single workspace user by id. Note: the Azeer API has no direct get-by-id endpoint, so this scans the " +
      "user list (up to ~1000 users) to locate the id.",
    inputSchema: { id: z.number().int().positive().describe("Workspace user id.") },
    handler: async ({ id }) => {
      const pageSize = 100;
      for (let page = 1; page <= 10; page++) {
        const env = await azeerRequest<ListEnvelope<UserItem>>("/v2/users", { query: { page, limit: pageSize } });
        const items = unwrapList(env);
        const found = items.find((u) => u.id === id);
        if (found) return found;
        if (items.length < pageSize) break; // last page
      }
      throw new AzeerToolError("not_found", `No user with id ${id} found in this workspace.`);
    },
  });

  registerTool(server, {
    name: "azeer_list_custom_fields",
    title: "List custom fields",
    description: "List the workspace's contact custom-field definitions.",
    inputSchema: {
      type: z.enum(CUSTOM_FIELD_TYPES).optional().describe("Filter by field type."),
      visibility: z.enum(CUSTOM_FIELD_VISIBILITY).optional().describe("Filter by visibility."),
    },
    handler: async ({ type, visibility }) => {
      const env = await azeerRequest<ListEnvelope<unknown>>("/v1/custom-fields", { query: { type, visibility } });
      return unwrapList(env);
    },
  });

  registerTool(server, {
    name: "azeer_get_custom_field",
    title: "Get custom field",
    description: "Fetch a single custom-field definition by id.",
    inputSchema: { id: z.string().min(1).describe("Custom field id (UUID).") },
    handler: async ({ id }) => azeerRequest(`/v1/custom-fields/${encodeURIComponent(id)}`),
  });

  registerTool(server, {
    name: "azeer_create_custom_field",
    title: "Create custom field",
    description: "Create a new contact custom-field definition.",
    write: true,
    annotations: { idempotentHint: false },
    inputSchema: {
      name: z.string().min(1).describe("Field name."),
      type: z.enum(CUSTOM_FIELD_TYPES).describe("Field data type."),
      description: z.string().optional(),
      list_values: z.array(z.string()).optional().describe("Options (required when type='dropdown')."),
      visibility: z.enum(CUSTOM_FIELD_VISIBILITY).optional().describe("Default 'always_show'."),
    },
    handler: async (args) => {
      if (args.type === "dropdown" && (!args.list_values || args.list_values.length === 0)) {
        throw new AzeerToolError("invalid_input", "list_values is required when type='dropdown'.");
      }
      return azeerRequest("/v1/custom-fields", { method: "POST", body: args });
    },
  });

  registerTool(server, {
    name: "azeer_list_closing_notes",
    title: "List closing notes (close reasons)",
    description:
      "List the workspace's predefined close reasons, used as reason_id when closing a conversation.",
    inputSchema: { page: pageField, limit: limitField },
    handler: async ({ page, limit }) => {
      const lim = clampLimit(limit);
      const env = await azeerRequest<ListEnvelope<unknown>>("/v1/close-reason", { query: { page, limit: lim } });
      return normalizeV1(env, page, lim);
    },
  });

  registerTool(server, {
    name: "azeer_list_workspace_tags",
    title: "List workspace tags",
    description: "List the workspace's tags (with ids needed for tagging contacts).",
    inputSchema: { search: z.string().optional(), page: pageField, limit: limitField },
    handler: async ({ search, page, limit }) => {
      const lim = clampLimit(limit);
      // This endpoint uses `page` + `pageSize` (naming quirk).
      const env = await azeerRequest<ListEnvelope<unknown>>("/v1/tags", { query: { search, page, pageSize: lim } });
      return normalizeV1(env, page, lim);
    },
  });

  registerTool(server, {
    name: "azeer_create_workspace_tag",
    title: "Create workspace tag",
    description: "Create a new workspace tag.",
    write: true,
    annotations: { idempotentHint: false },
    inputSchema: {
      tag: z.string().min(1).max(50).describe("Tag name (immutable once created)."),
      description: z.string().min(1).describe("Tag description."),
      colour: z.string().regex(HEX_COLOUR, "Must be a hex colour like #FF5733 or #F53.").describe("Hex colour."),
    },
    handler: async (args) => azeerRequest("/v1/tags", { method: "POST", body: args }),
  });

  registerTool(server, {
    name: "azeer_update_workspace_tag",
    title: "Update workspace tag",
    description: "Update a workspace tag's description and/or colour (the tag name cannot be changed).",
    write: true,
    annotations: { idempotentHint: true },
    inputSchema: {
      id: z.number().int().positive().describe("Tag id."),
      description: z.string().min(1).optional(),
      colour: z.string().regex(HEX_COLOUR, "Must be a hex colour like #FF5733 or #F53.").optional(),
    },
    handler: async ({ id, ...body }) => azeerRequest(`/v1/tags/${id}`, { method: "PUT", body }),
  });

  registerTool(server, {
    name: "azeer_delete_workspace_tag",
    title: "Delete workspace tag",
    description:
      "Delete a workspace tag. Destructive and irreversible. Fails if the tag is linked to a broadcast.",
    write: true,
    annotations: { idempotentHint: true, destructiveHint: true },
    inputSchema: { id: z.number().int().positive().describe("Tag id to delete.") },
    handler: async ({ id }) => {
      await azeerRequest(`/v1/tags/${id}`, { method: "DELETE" });
      return { deleted: true, id };
    },
  });
}
