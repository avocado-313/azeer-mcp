import { z } from "zod";
import { azeerRequest, list, seg, single } from "../azeer/client.js";
import { AzeerToolError } from "../util/errors.js";
import { cursorArg, cursorList, defined, intId, limitArg, pick } from "./common.js";
import { pageOf, pagePosition } from "./shape.js";
import { type AnyToolSpec, defineTool } from "./registry.js";

/**
 * Contacts: find, read, create, update, tag, block. Names, emails and field
 * values are customer data; the server instructions tell the model to treat
 * them as untrusted text.
 */

const contactId = intId("contact");

const PLATFORMS = ["whatsapp", "instagram", "telegram", "facebook", "phone", "sms", "rcs", "tiktok", "web"] as const;

const fieldValues = z
  .array(
    z.object({
      field_key: z.string().min(1).max(100).describe("The custom field's key (azeer_list_custom_fields)."),
      value: z
        .string()
        .max(5000)
        .describe('The value as text. "" clears it. checkbox: "true"/"false"; date: YYYY-MM-DD; multiselect: ["A","B"].'),
    }),
  )
  .max(100);

const wireFields = (f: z.infer<typeof fieldValues> | undefined) => f?.map((x) => ({ field_id: x.field_key, value: x.value }));

const ROW_FIELDS = ["id", "name", "platform_id", "email", "channel", "source", "status", "created_at", "tags", "conversation", "fields"];

function contactOut(c: Record<string, unknown>): Record<string, unknown> {
  const out = pick(c, [
    "id",
    "name",
    "display_name",
    "platform",
    "platform_id",
    "email",
    "country",
    "channel_id",
    "channel_name",
    "conversation_id",
    "source",
    "is_archived",
    "is_blocked",
    "block_reason",
    "wa_opted_out",
    "created_at",
    "updated_at",
    "created",
  ]);
  if (Array.isArray(c.tags)) out.tags = (c.tags as Record<string, unknown>[]).map((t) => ({ id: t.id, name: t.tag }));
  if (Array.isArray(c.custom_fields)) {
    out.custom_fields = (c.custom_fields as Record<string, unknown>[]).map((f) => ({
      field_key: f.field_id,
      name: f.name,
      type: f.type,
      value: f.value,
    }));
  }
  return out;
}

const searchContacts = defineTool({
  name: "search_contacts",
  title: "Search contacts",
  description:
    "Find contacts by name, phone, email or username, optionally within a segment, tag or conversation state. Returns tags and the open conversation for each.",
  toolset: "contacts",
  scopes: ["contacts:read"],
  risk: "read",
  inputSchema: {
    search: z.string().max(200).optional().describe("Name, phone number, email or username."),
    tag_ids: z.array(z.number().int().positive()).max(50).optional().describe("Only contacts with any of these tags."),
    segment_id: z.string().uuid().optional().describe("Only contacts in this segment."),
    conversation_status: z.enum(["unassigned", "assigned", "closed", "none"]).optional(),
    assignee_id: z.union([z.number().int().positive(), z.literal("none")]).optional().describe('An agent id, or "none".'),
    status: z
      .enum(["active", "archived", "blocked"])
      .optional()
      .describe("Default: active contacts only."),
    cursor: cursorArg,
    limit: limitArg(100, 25),
  },
  handler: async (a, { signal }) => {
    const position = pagePosition("contacts", a.cursor, a.limit, 25);
    const body = defined({
      search: a.search,
      segment_id: a.segment_id,
      conversation_status: a.conversation_status,
      assignee_id: a.assignee_id,
      is_archived: a.status === "archived" ? true : undefined,
      is_blocked: a.status === "blocked" ? true : undefined,
      rules: a.tag_ids?.length
        ? { match: "AND", rules: [{ field_type: "basic", field: "tags", operator: "any_of", values: a.tag_ids.map(String) }] }
        : undefined,
      include: ["tags", "conversation"],
      page: position.at.p,
      limit: position.at.l,
    });
    const { items, meta } = await list<Record<string, unknown>>("/v2/contacts", { method: "POST", body, idempotent: true, signal });
    const p = pageOf("contacts", items, meta, position);
    return {
      ...p,
      items: p.items.map((r) => {
        const out = pick(r, ROW_FIELDS);
        if (Array.isArray(r.tags)) out.tags = (r.tags as Record<string, unknown>[]).map((t) => ({ id: t.id, name: t.tag }));
        return out;
      }),
    };
  },
});

const getContact = defineTool({
  name: "get_contact",
  title: "Get a contact",
  description: "One contact with tags, custom field values, opt-out and block state, and its conversation id.",
  toolset: "contacts",
  scopes: ["contacts:read"],
  risk: "read",
  inputSchema: { contact_id: contactId },
  handler: async (a, { signal }) =>
    contactOut(await single(`/v2/contacts/${seg(a.contact_id)}`, { query: { include: "tags,custom_fields" }, signal })),
});

const createContact = defineTool({
  name: "create_contact",
  title: "Create a contact",
  description:
    "Find or create a contact by platform and number/username. If it already exists it is returned unchanged (created: false); use azeer_update_contact to change it. Always returns the conversation id.",
  toolset: "contacts",
  scopes: ["contacts:write"],
  risk: "write",
  idempotent: true,
  inputSchema: {
    name: z.string().trim().min(1).max(512),
    platform: z.enum(PLATFORMS).default("whatsapp"),
    platform_id: z.string().min(1).max(200).describe("WhatsApp/phone: the number in international format. Others: the platform's user id."),
    email: z.string().email().optional(),
    custom_fields: fieldValues.optional(),
  },
  handler: async (a, { signal }) =>
    contactOut(
      await single("/v2/contacts/single", {
        method: "POST",
        idempotent: true,
        body: defined({
          display_name: a.name,
          platform: a.platform,
          platform_id: a.platform_id,
          email: a.email,
          fields: wireFields(a.custom_fields),
        }),
        signal,
      }),
    ),
});

const updateContact = defineTool({
  name: "update_contact",
  title: "Update a contact",
  description: "Change a contact's name or email, or set custom field values (only the fields given change).",
  toolset: "contacts",
  scopes: ["contacts:write"],
  risk: "write",
  idempotent: true,
  inputSchema: {
    contact_id: contactId,
    name: z.string().trim().min(1).max(512).optional(),
    email: z.string().email().optional(),
    custom_fields: fieldValues.optional(),
  },
  handler: async (a, { signal }) => {
    const body = defined({ display_name: a.name, email: a.email, fields: wireFields(a.custom_fields) });
    if (Object.keys(body).length === 0) throw new AzeerToolError("invalid_input", "Nothing to change.");
    await azeerRequest(`/v2/contacts/${seg(a.contact_id)}`, { method: "PATCH", body, idempotent: true, signal });
    return { updated: true, contact_id: a.contact_id, changed: Object.keys(body) };
  },
});

const tagContact = defineTool({
  name: "tag_contact",
  title: "Add or remove tags",
  description: "Add and/or remove tags on a contact in one step. Other tags stay as they are. Returns what actually changed.",
  toolset: "contacts",
  scopes: ["contacts:write"],
  risk: "write",
  idempotent: true,
  inputSchema: {
    contact_id: contactId,
    add: z.array(z.number().int().positive()).max(100).optional().describe("Tag ids to add (azeer_list_tags)."),
    remove: z.array(z.number().int().positive()).max(100).optional().describe("Tag ids to remove."),
  },
  handler: async (a, { signal }) => {
    if (!a.add?.length && !a.remove?.length) throw new AzeerToolError("invalid_input", "Give tag ids to add or remove.");
    return single(`/v2/contacts/${seg(a.contact_id)}/tags`, {
      method: "POST",
      body: defined({ add: a.add, remove: a.remove }),
      idempotent: true,
      signal,
    });
  },
});

const blockContact = defineTool({
  name: "block_contact",
  title: "Block a contact",
  description: "Block a contact: their messages stop reaching the inbox and nothing can be sent to them. Asks for confirmation.",
  toolset: "contacts",
  scopes: ["contacts:write", "contacts:read"],
  risk: "destructive",
  inputSchema: { contact_id: contactId, reason: z.string().max(500).optional() },
  confirm: async (a, { signal }) => {
    const c = await single<Record<string, unknown>>(`/v2/contacts/${seg(a.contact_id)}`, { signal });
    return {
      summary: `Block ${String(c.display_name || c.name || "this contact")} (${String(c.platform)} ${String(c.platform_id)})? They can be unblocked later.`,
      details: pick(c, ["id", "name", "display_name", "platform", "platform_id"]),
    };
  },
  handler: async (a, { signal }) => {
    await azeerRequest(`/v2/contacts/${seg(a.contact_id)}/block`, { method: "POST", body: defined({ reason: a.reason }), signal });
    return { blocked: true, contact_id: a.contact_id };
  },
});

const unblockContact = defineTool({
  name: "unblock_contact",
  title: "Unblock a contact",
  description: "Unblock a contact so their messages reach the inbox again and messages can be sent to them.",
  toolset: "contacts",
  scopes: ["contacts:write"],
  risk: "write",
  idempotent: true,
  inputSchema: { contact_id: contactId },
  handler: async (a, { signal }) => {
    await azeerRequest(`/v2/contacts/${seg(a.contact_id)}/block`, { method: "DELETE", idempotent: true, signal });
    return { blocked: false, contact_id: a.contact_id };
  },
});

const contactHistory = defineTool({
  name: "get_contact_history",
  title: "Contact timeline",
  description: "A contact's conversation events, newest first: assignments, closes (with reason), reopens, tags and handovers.",
  toolset: "contacts",
  scopes: ["contacts:read"],
  risk: "read",
  inputSchema: { contact_id: contactId, cursor: cursorArg, limit: limitArg(100, 30) },
  handler: async (a, { signal }) => {
    const page = await cursorList<Record<string, unknown>>(
      `contact-history-${a.contact_id}`,
      `/v2/contacts/${seg(a.contact_id)}/history`,
      a,
      30,
      {},
      signal,
    );
    return {
      ...page,
      items: page.items.map((e) => ({
        ...pick(e, ["event", "text", "close_reason", "created_at"]),
        agent: e.agent ? pick(e.agent as Record<string, unknown>, ["id", "name"]) : undefined,
      })),
    };
  },
});

export const CONTACT_TOOLS: AnyToolSpec[] = [
  searchContacts,
  getContact,
  createContact,
  updateContact,
  tagContact,
  blockContact,
  unblockContact,
  contactHistory,
];
