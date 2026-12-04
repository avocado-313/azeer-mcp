import { z } from "zod";
import { azeerRequest, seg, single } from "../azeer/client.js";
import { AzeerToolError } from "../util/errors.js";
import { defined, intId, uuidId } from "./common.js";
import { type AnyToolSpec, defineTool } from "./registry.js";

/** Workspace settings an assistant may reasonably manage: tags and custom contact fields. */

const colour = z
  .string()
  .regex(/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/, "use #RGB or #RRGGBB")
  .describe("Colour as #RGB or #RRGGBB, e.g. #2F80ED.");

const tagOut = (t: Record<string, unknown>) => ({
  id: t.id,
  name: t.tag,
  colour: t.colour,
  description: t.description,
  usage_count: t.usage_count,
});

const createTag = defineTool({
  name: "create_tag",
  title: "Create a tag",
  description: "Create a contact tag. Names are unique and cannot be renamed later; check azeer_list_tags first.",
  toolset: "settings",
  scopes: ["tags:write"],
  risk: "write",
  inputSchema: {
    name: z.string().trim().min(1).max(40).describe("Tag name (1-40 characters)."),
    colour,
    description: z.string().max(200).optional(),
  },
  handler: async (a, { signal }) =>
    tagOut(
      await single("/v2/tags", {
        method: "POST",
        body: defined({ tag: a.name, colour: a.colour, description: a.description }),
        signal,
      }),
    ),
});

const updateTag = defineTool({
  name: "update_tag",
  title: "Update a tag",
  description: "Change a tag's colour or description. The name cannot change.",
  toolset: "settings",
  scopes: ["tags:write"],
  risk: "write",
  idempotent: true,
  inputSchema: {
    tag_id: intId("tag"),
    colour: colour.optional(),
    description: z.string().max(200).optional().describe('New description; "" clears it.'),
  },
  handler: async (a, { signal }) => {
    if (a.colour === undefined && a.description === undefined) {
      throw new AzeerToolError("invalid_input", "Give a colour or a description to change.");
    }
    return tagOut(
      await single(`/v2/tags/${seg(a.tag_id)}`, {
        method: "PATCH",
        body: defined({ colour: a.colour, description: a.description }),
        idempotent: true,
        signal,
      }),
    );
  },
});

const deleteTag = defineTool({
  name: "delete_tag",
  title: "Delete a tag",
  description: "Delete a tag and remove it from every contact. Refused while a broadcast audience uses it. Asks for confirmation.",
  toolset: "settings",
  scopes: ["tags:write"],
  risk: "destructive",
  inputSchema: { tag_id: intId("tag") },
  confirm: async (a, { signal }) => {
    const t = await single<Record<string, unknown>>(`/v2/tags/${seg(a.tag_id)}`, { signal });
    return {
      summary: `Delete the tag "${String(t.tag)}"? It is removed from ${Number(t.usage_count ?? 0)} contact(s). This cannot be undone.`,
      details: tagOut(t),
    };
  },
  handler: async (a, { signal }) => {
    await azeerRequest(`/v2/tags/${seg(a.tag_id)}`, { method: "DELETE", signal });
    return { deleted: true, tag_id: a.tag_id };
  },
});

const FIELD_TYPES = ["text", "dropdown", "multiselect", "checkbox", "email", "number", "url", "date", "time"] as const;
const visibility = z.enum(["always_show", "hide_when_empty", "always_hide"]).optional().describe("How the field shows on a contact.");

const fieldOut = (f: Record<string, unknown>) => ({
  id: f.id,
  name: f.name,
  field_key: f.fieldId,
  type: f.type,
  allowed_values: f.listValues,
  description: f.description,
  visibility: f.visibility,
});

const createField = defineTool({
  name: "create_custom_field",
  title: "Create a custom field",
  description:
    "Add a custom contact field. field_key is permanent (letters, digits, underscore). Dropdown and multiselect need allowed_values and may need a higher plan.",
  toolset: "settings",
  scopes: ["custom_fields:write"],
  risk: "write",
  inputSchema: {
    name: z.string().trim().min(1).max(255).describe("Label people see."),
    field_key: z
      .string()
      .regex(/^[A-Za-z0-9_]{1,100}$/)
      .describe("Permanent key used in contact data, e.g. loyalty_tier."),
    type: z.enum(FIELD_TYPES),
    allowed_values: z.array(z.string().trim().min(1).max(255)).max(500).optional().describe("Options for dropdown/multiselect."),
    description: z.string().max(1000).optional(),
    visibility,
  },
  handler: async (a, { signal }) => {
    const listy = a.type === "dropdown" || a.type === "multiselect";
    if (listy && !a.allowed_values?.length) {
      throw new AzeerToolError("invalid_input", "Dropdown and multiselect fields need allowed_values.");
    }
    if (!listy && a.allowed_values?.length) {
      throw new AzeerToolError("invalid_input", "allowed_values only applies to dropdown and multiselect fields.");
    }
    return fieldOut(
      await single("/v2/custom-fields", {
        method: "POST",
        body: defined({
          name: a.name,
          field_id: a.field_key,
          type: a.type,
          list_values: a.allowed_values,
          description: a.description,
          visibility: a.visibility,
        }),
        signal,
      }),
    );
  },
});

const updateField = defineTool({
  name: "update_custom_field",
  title: "Update a custom field",
  description: "Rename a custom field or change its description, options or visibility. The key and type cannot change.",
  toolset: "settings",
  scopes: ["custom_fields:write"],
  risk: "write",
  idempotent: true,
  inputSchema: {
    field_id: uuidId("custom field"),
    name: z.string().trim().min(1).max(255).optional(),
    description: z.string().max(1000).optional(),
    allowed_values: z
      .array(z.string().trim().min(1).max(255))
      .max(500)
      .optional()
      .describe("Full new list of options (dropdown/multiselect only)."),
    visibility,
  },
  handler: async (a, { signal }) => {
    const body = defined({ name: a.name, description: a.description, list_values: a.allowed_values, visibility: a.visibility });
    if (Object.keys(body).length === 0) throw new AzeerToolError("invalid_input", "Nothing to change.");
    return fieldOut(
      await single(`/v2/custom-fields/${seg(a.field_id)}`, { method: "PUT", body, idempotent: true, signal }),
    );
  },
});

const deleteField = defineTool({
  name: "delete_custom_field",
  title: "Delete a custom field",
  description: "Delete a custom field and its value on every contact. Asks for confirmation.",
  toolset: "settings",
  scopes: ["custom_fields:write"],
  risk: "destructive",
  inputSchema: { field_id: uuidId("custom field") },
  confirm: async (a, { signal }) => {
    const f = await single<Record<string, unknown>>(`/v2/custom-fields/${seg(a.field_id)}`, { signal });
    return {
      summary: `Delete the custom field "${String(f.name)}" (${String(f.fieldId)})? Its value is lost on every contact. This cannot be undone.`,
      details: fieldOut(f),
    };
  },
  handler: async (a, { signal }) => {
    await azeerRequest(`/v2/custom-fields/${seg(a.field_id)}`, { method: "DELETE", signal });
    return { deleted: true, field_id: a.field_id };
  },
});

export const SETTINGS_TOOLS: AnyToolSpec[] = [createTag, updateTag, deleteTag, createField, updateField, deleteField];
