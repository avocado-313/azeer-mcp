import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";

/** Shared MSW server; tests register per-case handlers via mockServer.use(). */
export const mockServer = setupServer();

export const BASE = "http://azeer.test";

/** Every scope, as a workspace API key. */
export const ALL_SCOPES = [
  "contacts:read", "contacts:write", "conversations:read", "conversations:write", "messages:read",
  "messages:send", "templates:read", "templates:write", "broadcasts:read", "broadcasts:write",
  "tags:read", "tags:write", "custom_fields:read", "custom_fields:write", "segments:read",
  "media:read", "media:write", "webhooks:read", "webhooks:write", "teams:read", "users:read",
  "inboxes:read", "channels:read", "csat:read", "workflows:read", "workflows:run",
  "workflows:handoff", "work_items:read", "work_items:write", "analytics:read",
];

/** Mock GET /v2/api-keys/me for a key with these scopes. */
export function meHandler(scopes: string[] = ALL_SCOPES, extra: Record<string, unknown> = {}) {
  return http.get(`${BASE}/v2/api-keys/me`, () =>
    HttpResponse.json({
      success: true,
      data: {
        id: "11111111-1111-1111-1111-111111111111",
        business_id: "22222222-2222-2222-2222-222222222222",
        name: "Test key",
        status: "active",
        scopes,
        effective_scopes: scopes,
        actor_type: "api_key",
        rate_limit_ps: 1000,
        expires_at: null,
        connection: null,
        ...extra,
      },
    }),
  );
}
