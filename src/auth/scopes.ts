/**
 * The scopes an app may ask for when it connects through this server. Keep
 * in step with core's oauth.MCPScopes (services/oauth/oauth.go): core caps
 * every request at that list, this one is advertised in the
 * protected-resource metadata.
 */
export const MCP_SCOPES: readonly string[] = [
  "analytics:read",
  "broadcasts:read",
  "broadcasts:write",
  "channels:read",
  "contacts:read",
  "contacts:write",
  "conversations:read",
  "conversations:write",
  "csat:read",
  "custom_fields:read",
  "custom_fields:write",
  "inboxes:read",
  "media:read",
  "media:write",
  "messages:read",
  "messages:send",
  "segments:read",
  "tags:read",
  "tags:write",
  "teams:read",
  "templates:read",
  "templates:write",
  "users:read",
  "webhooks:read",
  "webhooks:write",
  "workflows:handoff",
  "workflows:read",
  "workflows:run",
  "work_items:read",
  "work_items:write",
];
