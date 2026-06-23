import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { azeerRequest } from "../azeer/client.js";
import { clampLimit, normalizePageResponse, normalizeV1 } from "../azeer/pagination.js";
import { limitField, pageField } from "../schemas/common.js";
import { AzeerToolError } from "../util/errors.js";
import { registerTool } from "./registry.js";

const WA_TYPES = ["text", "image", "video", "audio", "document", "template"] as const;
const IG_TYPES = ["text", "image", "video", "audio"] as const;

const templateSchema = z
  .object({
    id: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("Azeer internal template id (from azeer_list_templates). Most reliable; resolves directly."),
    template_id: z
      .string()
      .min(1)
      .optional()
      .describe("Registered template name, e.g. 'utility_one'. Requires 'language'. (This is NOT a display label.)"),
    language: z
      .string()
      .min(2)
      .optional()
      .describe("Template language code, e.g. 'en', 'en_US', 'ar'. Required when using template_id."),
    components: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe("WhatsApp template components array (header/body/button parameters)."),
    argument: z
      .record(z.string(), z.unknown())
      .optional()
      .describe(
        "Variable values keyed by component, e.g. {\"HEADER\":[],\"BODY\":[\"test\"],\"FOOTER\":[],\"BUTTONS\":[]}. " +
          "BODY holds the ordered body variables (one array entry per {{n}} placeholder). Required for templates " +
          "that contain variables.",
      ),
  })
  .describe(
    "WhatsApp template payload (required when type='template'). Provide either 'id', or 'template_id' + 'language'. " +
      "Use azeer_list_templates to discover the id/name/language of approved templates.",
  );

function buildWhatsAppBody(args: SendArgs): Record<string, unknown> {
  const base: Record<string, unknown> = {
    to: args.to,
    type: args.type,
    recipient_type: "individual",
    ...(args.source ? { source: args.source } : {}),
  };
  switch (args.type) {
    case "text":
      if (!args.text) throw new AzeerToolError("invalid_input", "text is required when type='text'.");
      return { ...base, text: { body: args.text } };
    case "image":
      requireMedia(args);
      return { ...base, image: { link: args.media_url, caption: args.caption } };
    case "video":
      requireMedia(args);
      return { ...base, video: { link: args.media_url, caption: args.caption } };
    case "audio":
      requireMedia(args);
      return { ...base, audio: { link: args.media_url } };
    case "document":
      requireMedia(args);
      return { ...base, document: { link: args.media_url, caption: args.caption, filename: args.filename } };
    case "template": {
      const t = args.template;
      if (!t) throw new AzeerToolError("invalid_input", "template is required when type='template'.");
      if (t.id === undefined && !(t.template_id && t.language)) {
        throw new AzeerToolError(
          "invalid_input",
          "Provide template.id, or template.template_id + template.language. Use azeer_list_templates to look these up.",
        );
      }
      return { ...base, template: t };
    }
    default:
      throw new AzeerToolError("invalid_input", `Unsupported WhatsApp message type '${args.type}'.`);
  }
}

function requireMedia(args: SendArgs): void {
  if (!args.media_url) throw new AzeerToolError("invalid_input", `media_url is required when type='${args.type}'.`);
}

function buildInstagramBody(args: SendArgs): Record<string, unknown> {
  if (!args.channel_id) throw new AzeerToolError("invalid_input", "channel_id is required for Instagram messages.");
  if (!(IG_TYPES as readonly string[]).includes(args.type)) {
    throw new AzeerToolError("invalid_input", `Instagram does not support message type '${args.type}'.`);
  }
  if (args.type === "text" && !args.text) {
    throw new AzeerToolError("invalid_input", "text is required when type='text'.");
  }
  if (args.type !== "text") requireMedia(args);
  return {
    recipient: args.to,
    channel_id: args.channel_id,
    type: args.type,
    ...(args.text ? { text: args.text } : {}),
    ...(args.media_url ? { media_url: args.media_url } : {}),
    ...(args.source ? { source: args.source } : {}),
  };
}

interface SendArgs {
  channel: "whatsapp" | "instagram";
  to: string;
  type: (typeof WA_TYPES)[number];
  text?: string;
  media_url?: string;
  caption?: string;
  filename?: string;
  channel_id?: string;
  template?: z.infer<typeof templateSchema>;
  source?: string;
}

export function registerMessagingTools(server: McpServer): void {
  registerTool(server, {
    name: "azeer_send_message",
    title: "Send message",
    description:
      "Send an outbound message on a channel. WhatsApp supports text, media (image/video/audio/document via a public " +
      "URL), and approved templates. Instagram supports text and media. Note: sends are not de-duplicated, so avoid " +
      "retrying a successful call. SMS/Telegram outbound is not available.",
    write: true,
    annotations: { idempotentHint: false },
    inputSchema: {
      channel: z.enum(["whatsapp", "instagram"]).describe("Channel to send on."),
      to: z.string().min(1).describe("Recipient: WhatsApp phone number, or Instagram-scoped id (IGSID)."),
      type: z.enum(WA_TYPES).describe("Message type. 'document'/'template' are WhatsApp-only."),
      text: z.string().max(4096).optional().describe("Message text (type='text')."),
      media_url: z.string().url().optional().describe("Public URL of the media (image/video/audio/document)."),
      caption: z.string().max(1024).optional().describe("Caption for image/video/document."),
      filename: z.string().optional().describe("Filename for a document."),
      channel_id: z.string().optional().describe("Instagram channel id (required for Instagram)."),
      template: templateSchema.optional(),
      source: z.string().optional().describe("Optional source attribution tag."),
    },
    handler: async (args: SendArgs) => {
      if (args.channel === "whatsapp") {
        return azeerRequest("/v1/message/send", { method: "POST", body: buildWhatsAppBody(args) });
      }
      return azeerRequest("/v1/instagram/send", { method: "POST", body: buildInstagramBody(args) });
    },
  });

  registerTool(server, {
    name: "azeer_list_templates",
    title: "List WhatsApp templates",
    description:
      "List the workspace's WhatsApp message templates (with their id, template_id/name, language, status, and " +
      "category). Use this to resolve the exact id or template_id + language to pass to azeer_send_message.",
    inputSchema: {
      search: z.string().optional().describe("Search by name."),
      language: z.string().optional().describe("Filter by language code, e.g. 'en'."),
      status: z.string().optional().describe("Filter by status, e.g. 'approved', 'pending', 'rejected'."),
      category: z.enum(["AUTHENTICATION", "MARKETING", "UTILITY"]).optional().describe("Filter by category."),
      type: z.string().optional().describe("Filter by type, e.g. 'simple', 'rich', 'button'."),
      page: pageField,
      limit: limitField,
    },
    handler: async ({ search, language, status, category, type, page, limit }) => {
      const lim = clampLimit(limit);
      const env = await azeerRequest<{ data?: Record<string, unknown> }>("/v1/template/", {
        query: { search, lang: language, status, category, type, page, pageSize: lim },
      });
      return normalizePageResponse(env, page, lim);
    },
  });

  registerTool(server, {
    name: "azeer_get_message",
    title: "Get message",
    description: "Fetch a single message's details by its internal numeric id or its provider message_id.",
    inputSchema: { id: z.string().min(1).describe("Internal numeric id or provider message_id.") },
    handler: async ({ id }) => azeerRequest(`/v1/message/${encodeURIComponent(id)}`),
  });

  registerTool(server, {
    name: "azeer_get_message_status",
    title: "Get message status history",
    description: "Fetch the delivery status history (sent/delivered/read/failed) for a message by internal numeric id.",
    inputSchema: { id: z.number().int().positive().describe("Internal numeric message id.") },
    handler: async ({ id }) => azeerRequest(`/v1/message/${id}/statuses`),
  });

  registerTool(server, {
    name: "azeer_list_contact_messages",
    title: "List contact messages",
    description: "List a contact's message history (most recent first), paginated.",
    inputSchema: {
      contact_id: z.number().int().positive().describe("Internal contact id."),
      page: pageField,
      limit: limitField,
    },
    handler: async ({ contact_id, page, limit }) => {
      const lim = clampLimit(limit);
      // This endpoint uses `page` + `pageSize` (note the naming quirk).
      const env = await azeerRequest<{ data?: unknown[]; meta?: Record<string, number> }>(
        `/v1/contact/${contact_id}/messages`,
        { query: { page, pageSize: lim } },
      );
      return normalizeV1(env, page, lim);
    },
  });
}
