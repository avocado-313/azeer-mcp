import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { azeerRequest } from "../azeer/client.js";
import { BROADCAST_STATUSES } from "../azeer/enums.js";
import { clampLimit, normalizeV1 } from "../azeer/pagination.js";
import { limitField, pageField } from "../schemas/common.js";
import { registerTool } from "./registry.js";

/**
 * Broadcasts are READ-ONLY by design. No tool here can create, schedule,
 * delete, or send a broadcast — those endpoints are intentionally not wired.
 */
export function registerBroadcastTools(server: McpServer): void {
  registerTool(server, {
    name: "azeer_list_broadcasts",
    title: "List broadcasts",
    description: "List broadcasts in the workspace, optionally filtered by status. Read-only.",
    inputSchema: {
      status: z.enum(BROADCAST_STATUSES).optional().describe("Filter by broadcast status."),
      page: pageField,
      limit: limitField,
    },
    handler: async ({ status, page, limit }) => {
      const lim = clampLimit(limit);
      const env = await azeerRequest<{ data?: unknown[]; meta?: Record<string, number> }>("/v1/broadcast", {
        query: { status, page, limit: lim },
      });
      return normalizeV1(env, page, lim);
    },
  });

  registerTool(server, {
    name: "azeer_list_processing_broadcasts",
    title: "List processing broadcasts",
    description: "Convenience: list broadcasts currently in the 'processing' state. Read-only.",
    inputSchema: { page: pageField, limit: limitField },
    handler: async ({ page, limit }) => {
      const lim = clampLimit(limit);
      const env = await azeerRequest<{ data?: unknown[]; meta?: Record<string, number> }>("/v1/broadcast", {
        query: { status: "processing", page, limit: lim },
      });
      return normalizeV1(env, page, lim);
    },
  });

  registerTool(server, {
    name: "azeer_get_broadcast",
    title: "Get broadcast status",
    description: "Fetch a broadcast's full details and status by id. Read-only.",
    inputSchema: { id: z.number().int().positive().describe("Broadcast id.") },
    handler: async ({ id }) => azeerRequest(`/v1/broadcast/${id}`),
  });

  registerTool(server, {
    name: "azeer_get_broadcast_report",
    title: "Get broadcast report",
    description: "Fetch delivery statistics (sent/delivered/failed) for a broadcast. Read-only.",
    inputSchema: { id: z.number().int().positive().describe("Broadcast id.") },
    handler: async ({ id }) => azeerRequest(`/v1/broadcast/${id}/report`),
  });
}
