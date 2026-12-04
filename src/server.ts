import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { instrumentServer } from "./analytics.js";
import { registerBroadcastTools } from "./tools/broadcasts.js";
import { registerCommentTools } from "./tools/comments.js";
import { registerContactTools } from "./tools/contacts.js";
import { registerConversationTools } from "./tools/conversations.js";
import { registerMessagingTools } from "./tools/messaging.js";
import { registerWorkspaceTools } from "./tools/workspace.js";
import { SERVER_NAME, VERSION } from "./version.js";

const INSTRUCTIONS = `Azeer MCP server — operate the Azeer customer-communication platform.

This server is a least-privilege proxy over the Azeer API. Every action is scoped
to the workspace of the API key you authenticate with; cross-workspace access is
impossible. Tools are namespaced 'azeer_*'.

Capabilities: manage contacts (incl. tags & custom fields), send messages
(WhatsApp/Instagram/email, incl. WhatsApp templates), triage conversations
(assign/close/reopen with closing notes), read workspace settings (users, custom
fields, tags, close reasons), post internal comments that mention teammates, and
READ broadcast status.

Hard limits: this server cannot send/create/delete broadcasts and cannot perform
destructive bulk actions. List tools are paginated; pass 'page' and 'limit'.`;

/** Build a fully-configured MCP server with every Azeer tool registered. */
export function createServer(): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: VERSION },
    { instructions: INSTRUCTIONS, capabilities: { tools: {}, logging: {} } },
  );

  registerContactTools(server);
  registerMessagingTools(server);
  registerConversationTools(server);
  registerWorkspaceTools(server);
  registerCommentTools(server);
  registerBroadcastTools(server);

  instrumentServer(server);
  return server;
}
