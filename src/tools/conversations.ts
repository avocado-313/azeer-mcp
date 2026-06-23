import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { azeerRequest } from "../azeer/client.js";
import { ASSIGN_TARGET_TYPES, CONVERSATION_STATUSES } from "../azeer/enums.js";
import { clampLimit, normalizeV2, pageToOffset } from "../azeer/pagination.js";
import { limitField, pageField } from "../schemas/common.js";
import { AzeerToolError } from "../util/errors.js";
import { registerTool } from "./registry.js";

const conversationId = z.string().uuid().describe("Conversation id (UUID).");

export function registerConversationTools(server: McpServer): void {
  registerTool(server, {
    name: "azeer_list_conversations",
    title: "List conversations",
    description: "List conversations in the workspace with optional status/search filters, paginated.",
    inputSchema: {
      status: z.enum(CONVERSATION_STATUSES).optional().describe("Filter by conversation status."),
      search: z.string().optional().describe("Free-text search."),
      page: pageField,
      limit: limitField,
    },
    handler: async ({ status, search, page, limit }) => {
      const lim = clampLimit(limit);
      const env = await azeerRequest<{ data?: unknown[]; meta?: Record<string, number> }>("/v2/conversations/", {
        query: { status, search, limit: lim, offset: pageToOffset(page, lim) },
      });
      return normalizeV2(env, page, lim);
    },
  });

  registerTool(server, {
    name: "azeer_get_conversation",
    title: "Get conversation",
    description: "Fetch a single conversation by id, including status, assignment, and last-message info.",
    inputSchema: { id: conversationId },
    handler: async ({ id }) => azeerRequest(`/v2/conversations/${id}`),
  });

  registerTool(server, {
    name: "azeer_list_conversation_messages",
    title: "List conversation messages",
    description: "List messages within a conversation, paginated.",
    inputSchema: { id: conversationId, page: pageField, limit: limitField },
    handler: async ({ id, page, limit }) => {
      const lim = clampLimit(limit);
      const env = await azeerRequest<{ data?: unknown[]; meta?: Record<string, number> }>(
        `/v2/conversations/${id}/messages`,
        { query: { limit: lim, offset: pageToOffset(page, lim) } },
      );
      return normalizeV2(env, page, lim);
    },
  });

  registerTool(server, {
    name: "azeer_assign_conversation",
    title: "Assign conversation",
    description: "Assign a conversation to an agent, team, or bot.",
    write: true,
    annotations: { idempotentHint: true },
    inputSchema: {
      id: conversationId,
      target_type: z.enum(ASSIGN_TARGET_TYPES).describe("Assign to an agent, team, or bot."),
      target_id: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Id of the agent/team/bot. Required for agent and team."),
    },
    handler: async ({ id, target_type, target_id }) => {
      if ((target_type === "agent" || target_type === "team") && target_id === undefined) {
        throw new AzeerToolError("invalid_input", `target_id is required when target_type='${target_type}'.`);
      }
      return azeerRequest(`/v2/conversations/${id}/assign`, { method: "POST", body: { target_type, target_id } });
    },
  });

  registerTool(server, {
    name: "azeer_unassign_conversation",
    title: "Unassign conversation",
    description:
      "Remove a conversation's assignment (clears owner and returns it to the unassigned queue). " +
      "Implemented via reopen, which also opens a closed conversation.",
    write: true,
    annotations: { idempotentHint: true },
    inputSchema: { id: conversationId },
    handler: async ({ id }) => azeerRequest(`/v2/conversations/${id}/reopen`, { method: "POST" }),
  });

  registerTool(server, {
    name: "azeer_open_conversation",
    title: "Open (reopen) conversation",
    description: "Reopen a closed conversation, returning it to the unassigned queue.",
    write: true,
    annotations: { idempotentHint: true },
    inputSchema: { id: conversationId },
    handler: async ({ id }) => azeerRequest(`/v2/conversations/${id}/reopen`, { method: "POST" }),
  });

  registerTool(server, {
    name: "azeer_close_conversation",
    title: "Close conversation",
    description:
      "Close a conversation, optionally attaching a closing reason and a written closing note/summary. " +
      "Use azeer_list_closing_notes to find valid reason ids.",
    write: true,
    annotations: { idempotentHint: true },
    inputSchema: {
      id: conversationId,
      reason_id: z.string().uuid().optional().describe("Close-reason id (from azeer_list_closing_notes)."),
      comment: z.string().max(4096).optional().describe("Closing note / summary text."),
    },
    handler: async ({ id, reason_id, comment }) =>
      azeerRequest(`/v2/conversations/${id}/close`, { method: "POST", body: { reason_id, comment } }),
  });
}
