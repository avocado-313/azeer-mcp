import { z } from "zod";
import { list, seg, single } from "../azeer/client.js";
import { AzeerToolError } from "../util/errors.js";
import { csv, cursorArg, cursorList, defined, idempotencyKey, limitArg, pick, requestIdArg } from "./common.js";
import { type AnyToolSpec, defineTool } from "./registry.js";

/**
 * Work items: tickets (about a customer), tasks and incidents. Every write
 * carries the item's version, so two people (or a person and an assistant)
 * never overwrite each other silently.
 */

const CATEGORY = z.enum(["task", "ticket", "incident"]);
const PRIORITY = z.enum(["low", "normal", "high", "urgent"]);
const STAGE = z.enum(["submitted", "in_progress", "waiting_on_customer", "resolved"]);

const itemRef = z
  .string()
  .min(1)
  .max(64)
  .describe("The work item's id (UUID) or display id, e.g. TKT-12.");
const version = z.number().int().nonnegative().describe("The item's current version (from the last read); a stale one is refused.");

const ITEM_FIELDS = [
  "id",
  "display_id",
  "category",
  "type",
  "status",
  "stage",
  "title",
  "description",
  "priority",
  "team",
  "assignee",
  "contact",
  "due_at",
  "custom_fields",
  "outcome",
  "canceled",
  "cancel",
  "parent",
  "comment_count",
  "child_counts",
  "created_by",
  "created_at",
  "updated_at",
  "version",
];
const DETAIL_FIELDS = [...ITEM_FIELDS, "links", "links_total"];

const item = (w: Record<string, unknown>) => pick(w, ITEM_FIELDS);
const detail = (w: Record<string, unknown>) => pick(w, DETAIL_FIELDS);

const listTypes = defineTool({
  name: "list_work_item_types",
  title: "List work item types and statuses",
  description: "Work item types per category with their statuses and fields. Needed to create an item or change its status.",
  toolset: "work_items",
  scopes: ["work_items:read"],
  risk: "read",
  handler: async (_a, { signal }) => {
    const [types, statuses] = await Promise.all([
      list<Record<string, unknown>>("/v2/work-items/settings/types", { signal }),
      list<Record<string, unknown>>("/v2/work-items/settings/statuses", { signal }),
    ]);
    return {
      types: types.items,
      statuses: statuses.items.map((s) => pick(s, ["id", "name", "stage", "customer_label", "type_ids"])),
    };
  },
});

const listItems = defineTool({
  name: "list_work_items",
  title: "List work items",
  description: "Tickets, tasks and incidents, most recently updated first.",
  toolset: "work_items",
  scopes: ["work_items:read"],
  risk: "read",
  inputSchema: {
    category: z.array(CATEGORY).optional(),
    stage: z.array(STAGE).optional(),
    priority: z.array(PRIORITY).optional(),
    team_ids: z.array(z.number().int().positive()).max(50).optional(),
    assignee: z
      .array(z.union([z.number().int().positive(), z.literal("none"), z.literal("me")]))
      .max(50)
      .optional()
      .describe('User ids, "none" for unassigned, or "me" (members only).'),
    contact_id: z.number().int().positive().optional(),
    canceled: z.enum(["exclude", "include", "only"]).optional(),
    search: z.string().max(200).optional().describe("Title text or a display id."),
    sort: z.enum(["updated", "created"]).optional(),
    cursor: cursorArg,
    limit: limitArg(100, 25),
  },
  handler: async (a, { signal, principal }) => {
    if (a.assignee?.includes("me") && principal.actorType !== "delegated") {
      throw new AzeerToolError("invalid_input", '"me" only works for a member connection; pass a user id.');
    }
    const page = await cursorList<Record<string, unknown>>(
      "work-items",
      "/v2/work-items",
      a,
      25,
      {
        category: csv(a.category),
        stage: csv(a.stage),
        priority: csv(a.priority),
        team_id: csv(a.team_ids),
        assignee_id: csv(a.assignee),
        contact_id: a.contact_id,
        canceled: a.canceled,
        q: a.search,
        sort: a.sort,
      },
      signal,
    );
    return { ...page, items: page.items.map(item) };
  },
});

const getItem = defineTool({
  name: "get_work_item",
  title: "Get a work item",
  description: "One work item with its links and version.",
  toolset: "work_items",
  scopes: ["work_items:read"],
  risk: "read",
  inputSchema: { work_item_id: itemRef },
  handler: async (a, { signal }) => detail(await single(`/v2/work-items/${seg(a.work_item_id)}`, { signal })),
});

const link = z.object({
  record_type: z.enum(["contact", "conversation", "message", "broadcast", "voice_call"]),
  record_id: z.union([z.string().max(100), z.number().int()]),
  role: z.enum(["affected", "related"]).optional(),
});

const createItem = defineTool({
  name: "create_work_item",
  title: "Create a work item",
  description:
    "Open a ticket (needs contact_id), task or incident. type_id comes from azeer_list_work_item_types. Link the conversation it came from with links.",
  toolset: "work_items",
  scopes: ["work_items:write"],
  risk: "write",
  inputSchema: {
    category: CATEGORY,
    type_id: z.string().uuid(),
    title: z.string().trim().min(1).max(200),
    description: z.string().max(10_000).optional(),
    priority: PRIORITY.optional(),
    contact_id: z.number().int().positive().optional().describe("Required for tickets."),
    team_id: z.number().int().positive().optional(),
    assignee_id: z.number().int().positive().optional(),
    due_at: z.string().datetime({ offset: true }).optional(),
    custom_fields: z.record(z.string(), z.unknown()).optional().describe("Values for the type's fields, by field id or key."),
    parent_id: z.string().max(64).optional().describe("An incident this item belongs to."),
    links: z.array(link).max(20).optional(),
    external_ref: z
      .string()
      .max(255)
      .optional()
      .describe("Your own unique reference; a second create with the same one is refused, so retries never duplicate."),
  },
  handler: async (a, { signal }) => {
    if (a.category === "ticket" && !a.contact_id) {
      throw new AzeerToolError("invalid_input", "A ticket needs contact_id.");
    }
    return detail(
      await single("/v2/work-items", {
        method: "POST",
        body: defined({ ...a }),
        signal,
      }),
    );
  },
});

const updateItem = defineTool({
  name: "update_work_item",
  title: "Update a work item",
  description:
    "Change a work item's title, description, priority, assignee, team, due date or fields. Set a field to null to clear it. Use azeer_change_work_item_status for status.",
  toolset: "work_items",
  scopes: ["work_items:write"],
  risk: "write",
  inputSchema: {
    work_item_id: itemRef,
    version,
    title: z.string().trim().min(1).max(200).optional(),
    description: z.string().max(10_000).nullable().optional(),
    priority: PRIORITY.optional(),
    assignee_id: z.number().int().positive().nullable().optional(),
    team_id: z.number().int().positive().optional(),
    due_at: z.string().datetime({ offset: true }).nullable().optional(),
    custom_fields: z.record(z.string(), z.unknown()).optional(),
  },
  handler: async (a, { signal }) => {
    const { work_item_id, ...rest } = a;
    const body = defined(rest);
    if (Object.keys(body).length <= 1) throw new AzeerToolError("invalid_input", "Nothing to change.");
    return detail(await single(`/v2/work-items/${seg(work_item_id)}`, { method: "PATCH", body, signal }));
  },
});

const changeStatus = defineTool({
  name: "change_work_item_status",
  title: "Change a work item's status",
  description:
    "Move a work item to another status of its type. Resolving a ticket or incident needs resolution_reason (and could_not_resolve_reason when it is could_not_resolve).",
  toolset: "work_items",
  scopes: ["work_items:write"],
  risk: "write",
  inputSchema: {
    work_item_id: itemRef,
    version,
    status_id: z.string().uuid().describe("Target status (azeer_list_work_item_types)."),
    resolution_reason: z
      .enum(["resolved", "rebooked", "refunded", "exchanged", "no_action_needed", "could_not_resolve"])
      .optional(),
    could_not_resolve_reason: z.string().max(1000).optional(),
    value: z.union([z.number(), z.string().max(20)]).optional().describe("Amount involved (with currency)."),
    currency: z.string().length(3).optional(),
    resolve_children: z.boolean().optional().describe("Incidents: also resolve open child items."),
  },
  handler: async (a, { signal }) => {
    const { work_item_id, ...rest } = a;
    return detail(await single(`/v2/work-items/${seg(work_item_id)}/status`, { method: "POST", body: defined(rest), signal }));
  },
});

const cancelItem = defineTool({
  name: "cancel_work_item",
  title: "Cancel a work item",
  description: "Mark a work item canceled, with a reason. It can be reopened later.",
  toolset: "work_items",
  scopes: ["work_items:write"],
  risk: "write",
  inputSchema: { work_item_id: itemRef, version, reason: z.string().trim().min(1).max(1000) },
  handler: async (a, { signal }) =>
    detail(
      await single(`/v2/work-items/${seg(a.work_item_id)}/cancel`, {
        method: "POST",
        body: { version: a.version, cancel_reason: a.reason },
        signal,
      }),
    ),
});

const reopenItem = defineTool({
  name: "reopen_work_item",
  title: "Reopen a work item",
  description: "Reopen a resolved or canceled work item.",
  toolset: "work_items",
  scopes: ["work_items:write"],
  risk: "write",
  inputSchema: { work_item_id: itemRef, version, status_id: z.string().uuid().optional() },
  handler: async (a, { signal }) =>
    detail(
      await single(`/v2/work-items/${seg(a.work_item_id)}/reopen`, {
        method: "POST",
        body: defined({ version: a.version, status_id: a.status_id }),
        signal,
      }),
    ),
});

const commentItem = defineTool({
  name: "add_work_item_comment",
  title: "Comment on a work item",
  description: "Add an internal comment to a work item (not sent to the customer).",
  toolset: "work_items",
  scopes: ["work_items:write"],
  risk: "write",
  inputSchema: { work_item_id: itemRef, body: z.string().trim().min(1).max(10_000), request_id: requestIdArg },
  handler: async (a, { signal }) =>
    single(`/v2/work-items/${seg(a.work_item_id)}/comments`, {
      method: "POST",
      body: { body: a.body },
      idempotencyKey: idempotencyKey(a.request_id),
      signal,
    }),
});

export const WORK_ITEM_TOOLS: AnyToolSpec[] = [
  listTypes,
  listItems,
  getItem,
  createItem,
  updateItem,
  changeStatus,
  cancelItem,
  reopenItem,
  commentItem,
];
