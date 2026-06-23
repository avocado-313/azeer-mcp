import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { azeerRequest } from "../azeer/client.js";
import { clampLimit, normalizeV1 } from "../azeer/pagination.js";
import { limitField, pageField } from "../schemas/common.js";
import { AzeerToolError } from "../util/errors.js";
import { registerTool } from "./registry.js";

const WA_TYPES = ["text", "image", "video", "audio", "document", "template"] as const;
const IG_TYPES = ["text", "image", "video", "audio"] as const;

const templateSchema = z
  .object({
    name: z.string().min(1).describe("Approved WhatsApp template name."),
    language: z.string().min(2).describe("Template language code, e.g. 'en' or 'en_US'."),
    components: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe("WhatsApp template components array (header/body/button parameters)."),
    argument: z
      .record(z.string(), z.unknown())
      .optional()
      .describe("Named variable substitutions for the template, if your workspace uses them."),
  })
  .describe("WhatsApp template payload (required when type='template').");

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
    case "template":
      if (!args.template) throw new AzeerToolError("invalid_input", "template is required when type='template'.");
      return { ...base, template: args.template };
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
