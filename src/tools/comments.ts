import { randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { azeerRequest } from "../azeer/client.js";
import { registerTool } from "./registry.js";

export function registerCommentTools(server: McpServer): void {
  registerTool(server, {
    name: "azeer_add_comment",
    title: "Add internal comment / mention",
    description:
      "Post an internal comment (note) on a contact's conversation, optionally @-mentioning a teammate by their " +
      "user id. Internal notes are not sent to the customer. An idempotency key (message_id) is auto-generated if " +
      "you don't supply one.",
    write: true,
    annotations: { idempotentHint: true },
    inputSchema: {
      contact_id: z.number().int().positive().describe("Internal contact id whose conversation to comment on."),
      content: z.string().min(1).max(4096).describe("The note text."),
      platform: z.enum(["whatsapp", "instagram"]).describe("Channel the conversation belongs to."),
      mentioned_agent_id: z.number().int().positive().optional().describe("User id to @-mention."),
      parent_message_id: z.number().int().nonnegative().optional().describe("Message id this note replies to."),
      message_id: z.string().optional().describe("Idempotency key; auto-generated UUID if omitted."),
    },
    handler: async ({ contact_id, content, platform, mentioned_agent_id, parent_message_id, message_id }) =>
      azeerRequest(`/v1/contact/${contact_id}/note`, {
        method: "POST",
        body: {
          message_id: message_id ?? randomUUID(),
          content,
          platform,
          mentioned_agent_id,
          parent_message_id,
        },
      }),
  });
}
