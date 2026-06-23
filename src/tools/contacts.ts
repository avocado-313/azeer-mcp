import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { azeerRequest } from "../azeer/client.js";
import { PLATFORMS } from "../azeer/enums.js";
import { clampLimit, normalizeV1 } from "../azeer/pagination.js";
import { customFieldValue, limitField, pageField } from "../schemas/common.js";
import { AzeerToolError } from "../util/errors.js";
import { registerTool } from "./registry.js";

interface ListContactItem {
  id: number;
  platform_id?: string;
  platform?: string;
  [k: string]: unknown;
}

/** Look up a single contact by external platform id + channel (for upsert). */
async function findContactByPlatformId(platformId: string, platform: string): Promise<ListContactItem | undefined> {
  const env = await azeerRequest<{ data?: ListContactItem[] }>("/v1/contact/", {
    query: { search: platformId, platform, page: 1, limit: 50 },
  });
  return (env.data ?? []).find((c) => c.platform_id === platformId && (!c.platform || c.platform === platform));
}

export function registerContactTools(server: McpServer): void {
  registerTool(server, {
    name: "azeer_get_contact",
    title: "Get contact",
    description: "Fetch a single contact by its internal numeric id, including profile, tags, and custom fields.",
    inputSchema: { id: z.number().int().positive().describe("Internal contact id.") },
    handler: async ({ id }) => azeerRequest(`/v1/contacts/${id}`),
  });

  registerTool(server, {
    name: "azeer_list_contacts",
    title: "List contacts",
    description:
      "List/search contacts in the workspace with filters and pagination. Returns a normalized page envelope.",
    inputSchema: {
      search: z.string().optional().describe("Free-text search over name/identifier."),
      platform: z
        .array(z.enum(PLATFORMS))
        .optional()
        .describe("Filter by one or more channels (default whatsapp)."),
      tags: z.array(z.string()).optional().describe("Filter by tag names (matches any)."),
      archived: z.boolean().optional().describe("Include archived contacts."),
      start_date: z.string().datetime().optional().describe("RFC3339 lower bound on created_at."),
      end_date: z.string().datetime().optional().describe("RFC3339 upper bound on created_at."),
      page: pageField,
      limit: limitField,
    },
    handler: async ({ search, platform, tags, archived, start_date, end_date, page, limit }) => {
      const lim = clampLimit(limit);
      const env = await azeerRequest<{ data?: unknown[]; meta?: Record<string, number> }>("/v1/contact/", {
        query: {
          search,
          platform: platform?.join(","),
          tags: tags?.join(","),
          archived,
          start_date,
          end_date,
          page,
          limit: lim,
        },
      });
      return normalizeV1(env, page, lim);
    },
  });

  registerTool(server, {
    name: "azeer_create_contact",
    title: "Create contact",
    description: "Create a new contact on a channel. Use azeer_upsert_contact if it may already exist.",
    write: true,
    annotations: { idempotentHint: false },
    inputSchema: {
      display_name: z.string().min(1).max(512).describe("Display name."),
      platform_id: z.string().min(1).describe("External channel identifier (e.g. WhatsApp phone number)."),
      platform: z.enum(PLATFORMS).describe("Channel the platform_id belongs to."),
      email: z.string().email().optional(),
      image: z.string().url().optional().describe("Avatar image URL."),
      fields: z.array(customFieldValue).optional().describe("Initial custom field values."),
    },
    handler: async (args) => azeerRequest("/v1/contacts/", { method: "POST", body: args }),
  });

  registerTool(server, {
    name: "azeer_update_contact",
    title: "Update contact",
    description: "Update an existing contact's profile fields by internal id. Only provided fields change.",
    write: true,
    annotations: { idempotentHint: true },
    inputSchema: {
      id: z.number().int().positive().describe("Internal contact id."),
      display_name: z.string().min(1).max(512).optional(),
      email: z.string().email().optional(),
      image: z.string().url().optional(),
      fields: z.array(customFieldValue).optional(),
    },
    handler: async ({ id, ...body }) => azeerRequest(`/v1/contacts/${id}`, { method: "PATCH", body }),
  });

  registerTool(server, {
    name: "azeer_upsert_contact",
    title: "Upsert contact",
    description:
      "Idempotently create-or-update a contact, matched by platform_id + platform. Updates the existing contact if " +
      "found, otherwise creates it. Safe to call repeatedly.",
    write: true,
    annotations: { idempotentHint: true },
    inputSchema: {
      platform_id: z.string().min(1).describe("External channel identifier used as the match key."),
      platform: z.enum(PLATFORMS).describe("Channel the platform_id belongs to (match key)."),
      display_name: z.string().min(1).max(512).describe("Display name (required for create, updates if changed)."),
      email: z.string().email().optional(),
      image: z.string().url().optional(),
      fields: z.array(customFieldValue).optional(),
    },
    handler: async ({ platform_id, platform, display_name, email, image, fields }) => {
      const existing = await findContactByPlatformId(platform_id, platform);
      if (existing) {
        const updated = await azeerRequest(`/v1/contacts/${existing.id}`, {
          method: "PATCH",
          body: { display_name, email, image, fields },
        });
        return { action: "updated", id: existing.id, contact: updated };
      }
      const created = await azeerRequest("/v1/contacts/", {
        method: "POST",
        body: { display_name, platform_id, platform, email, image, fields },
      });
      return { action: "created", contact: created };
    },
  });

  const tagTargetSchema = {
    contact_id: z.number().int().positive().optional().describe("Internal contact id (provide this or platform_id)."),
    platform_id: z.string().optional().describe("External channel identifier (provide this or contact_id)."),
    tag_ids: z.array(z.number().int().positive()).min(1).max(50).describe("Workspace tag ids (see azeer_list_workspace_tags)."),
  };

  const requireTagTarget = (contactId?: number, platformId?: string) => {
    if (contactId === undefined && !platformId) {
      throw new AzeerToolError("invalid_input", "Provide either contact_id or platform_id to identify the contact.");
    }
  };

  registerTool(server, {
    name: "azeer_add_contact_tags",
    title: "Add contact tags",
    description: "Attach one or more workspace tags to a contact.",
    write: true,
    annotations: { idempotentHint: true },
    inputSchema: tagTargetSchema,
    handler: async ({ contact_id, platform_id, tag_ids }) => {
      requireTagTarget(contact_id, platform_id);
      return azeerRequest("/v1/contact/tags", { method: "POST", body: { contact_id, platform_id, tag_ids } });
    },
  });

  registerTool(server, {
    name: "azeer_remove_contact_tags",
    title: "Remove contact tags",
    description: "Detach one or more workspace tags from a contact.",
    write: true,
    annotations: { idempotentHint: true },
    inputSchema: tagTargetSchema,
    handler: async ({ contact_id, platform_id, tag_ids }) => {
      requireTagTarget(contact_id, platform_id);
      return azeerRequest("/v1/contact/tags", { method: "DELETE", body: { contact_id, platform_id, tag_ids } });
    },
  });

  registerTool(server, {
    name: "azeer_set_contact_custom_fields",
    title: "Set contact custom fields",
    description: "Upsert custom field values on a contact. Only the provided fields change.",
    write: true,
    annotations: { idempotentHint: true },
    inputSchema: {
      id: z.number().int().positive().describe("Internal contact id."),
      fields: z.array(customFieldValue).min(1).describe("Custom field values to set."),
    },
    handler: async ({ id, fields }) =>
      azeerRequest(`/v1/contacts/${id}/custom-fields`, { method: "PATCH", body: { fields } }),
  });
}
