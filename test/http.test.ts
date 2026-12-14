import { http, HttpResponse, passthrough } from "msw";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { BASE, meHandler, mockServer } from "./mocks.js";

/**
 * The HTTP transport as Claude or Codex meet it: protected-resource metadata,
 * the 401 challenge that starts "Connect Azeer", and an app token exchanged
 * (never forwarded) for an API token on each call.
 */

const PORT = 18000 + Math.floor(Math.random() * 1000);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const MCP = `${ORIGIN}/v1/mcp`;

let stop: () => Promise<void>;
let resetGuard: () => void;

beforeAll(async () => {
  Object.assign(process.env, {
    MCP_TRANSPORT: "http",
    PORT: String(PORT),
    MCP_PUBLIC_URL: "https://mcp.azeer.test",
    AZEER_AUTH_ISSUER: "https://api.azeer.test",
    CONFIRM_SECRET: "x".repeat(40),
    OAUTH_CLIENT_ID: "azc_mcp",
    OAUTH_CLIENT_SECRET: "mcp-client-secret",
    ALLOWED_HOSTS: `127.0.0.1:${PORT}`,
  });
  vi.resetModules();
  const cfg = await import("../src/config.js");
  cfg.resetConfigForTests();
  const { startHttp } = await import("../src/transports/http.js");
  resetGuard = (await import("../src/util/authguard.js")).resetAuthGuardForTests;
  stop = await startHttp();
});

afterAll(async () => {
  await stop?.();
  for (const k of ["PORT", "MCP_PUBLIC_URL", "AZEER_AUTH_ISSUER", "CONFIRM_SECRET", "OAUTH_CLIENT_ID", "OAUTH_CLIENT_SECRET", "ALLOWED_HOSTS"]) {
    delete process.env[k];
  }
  process.env.MCP_TRANSPORT = "stdio";
});

const local = () => http.all(`${ORIGIN}/*`, () => passthrough());

const initialize = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } },
};

function post(headers: Record<string, string>, body: unknown = initialize, url = MCP) {
  return fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify(body),
  });
}

describe("http transport", () => {
  it("serves protected-resource metadata naming Azeer's authorization server", async () => {
    mockServer.use(local());
    const r = await fetch(`${ORIGIN}/.well-known/oauth-protected-resource/v1/mcp`);
    expect(r.status).toBe(200);
    expect(r.headers.get("access-control-allow-origin")).toBe("*");
    const body = (await r.json()) as Record<string, unknown>;
    expect(body.resource).toBe("https://mcp.azeer.test/v1/mcp");
    expect(body.authorization_servers).toEqual(["https://api.azeer.test"]);
    expect(body.scopes_supported).toContain("contacts:read");
  });

  it("answers a call without credentials with 401 and the metadata pointer", async () => {
    mockServer.use(local());
    const r = await post({});
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toBe(
      'Bearer resource_metadata="https://mcp.azeer.test/.well-known/oauth-protected-resource/v1/mcp"',
    );
  });

  it("exchanges an app token and never forwards it", async () => {
    let exchangeBody = "";
    let exchangeAuth = "";
    let meAuth = "";
    mockServer.use(
      local(),
      http.post(`${BASE}/v2/oauth/token`, async ({ request }) => {
        exchangeBody = await request.text();
        exchangeAuth = request.headers.get("authorization") ?? "";
        return HttpResponse.json({ access_token: "azo_at_exchanged", token_type: "Bearer", expires_in: 600 });
      }),
      http.get(`${BASE}/v2/api-keys/me`, ({ request }) => {
        meAuth = request.headers.get("authorization") ?? "";
        return HttpResponse.json({
          success: true,
          data: {
            id: "k",
            business_id: "b",
            name: "Claude connection",
            status: "active",
            scopes: ["contacts:read"],
            effective_scopes: ["contacts:read"],
            actor_type: "delegated",
            connection: { app: { name: "Claude" }, user: { id: 4, name: "Omar" }, business_name: "Acme" },
          },
        });
      }),
    );
    const r = await post({ Authorization: "Bearer azo_at_app_token_for_mcp" });
    expect(r.status).toBe(200);
    const params = new URLSearchParams(exchangeBody);
    expect(params.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:token-exchange");
    expect(params.get("subject_token")).toBe("azo_at_app_token_for_mcp");
    expect(exchangeAuth).toBe(`Basic ${Buffer.from("azc_mcp:mcp-client-secret").toString("base64")}`);
    expect(meAuth).toBe("Bearer azo_at_exchanged");
    const init = (await r.json()) as { result: { instructions: string } };
    expect(init.result.instructions).toContain("You act as Omar");
  });

  it("asks the app to reconnect when the connection is gone", async () => {
    mockServer.use(
      local(),
      http.post(`${BASE}/v2/oauth/token`, () => HttpResponse.json({ error: "invalid_grant" }, { status: 400 })),
    );
    const r = await post({ Authorization: "Bearer azo_at_revoked_token_value" });
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toContain('error="invalid_token"');
  });

  it("accepts an API key on the same URL", async () => {
    mockServer.use(local(), meHandler());
    const r = await post({ "X-API-Key": "azr_live_testkey0000000000000000" });
    expect(r.status).toBe(200);
  });

  it("refuses a revoked API key with 401", async () => {
    mockServer.use(
      local(),
      http.get(`${BASE}/v2/api-keys/me`, () =>
        HttpResponse.json({ success: false, error: { code: "API_KEY_REVOKED", message: "revoked" } }, { status: 401 }),
      ),
    );
    const r = await post({ "X-API-Key": "azr_live_revokedkey000000000000" });
    expect(r.status).toBe(401);
  });

  it("is stateless: GET is 405", async () => {
    mockServer.use(local());
    const r = await fetch(MCP, { method: "GET" });
    expect(r.status).toBe(405);
  });

  it("answers a refused credential from memory, without asking core again", async () => {
    resetGuard();
    let meCalls = 0;
    mockServer.use(
      local(),
      http.get(`${BASE}/v2/api-keys/me`, () => {
        meCalls++;
        return HttpResponse.json({ success: false, error: { code: "API_KEY_INVALID", message: "invalid" } }, { status: 401 });
      }),
    );
    const key = "azr_live_unknownkey0000000000000";
    expect((await post({ "X-API-Key": key, "CF-Connecting-IP": "198.51.100.7" })).status).toBe(401);
    expect((await post({ "X-API-Key": key, "CF-Connecting-IP": "198.51.100.7" })).status).toBe(401);
    expect(meCalls).toBe(1);
  });

  it("turns away a client spraying credentials before it reaches core", async () => {
    resetGuard();
    let meCalls = 0;
    mockServer.use(
      local(),
      http.get(`${BASE}/v2/api-keys/me`, () => {
        meCalls++;
        return HttpResponse.json({ success: false, error: { code: "API_KEY_INVALID", message: "invalid" } }, { status: 401 });
      }),
    );
    for (let i = 0; i < 20; i++) {
      const r = await post({ "X-API-Key": `azr_live_spray${String(i).padStart(18, "0")}`, "CF-Connecting-IP": "203.0.113.9" });
      expect(r.status).toBe(401);
    }
    const blocked = await post({ "X-API-Key": "azr_live_spray999999999999999999", "CF-Connecting-IP": "203.0.113.9" });
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(meCalls).toBe(20);
    // Another client is unaffected.
    mockServer.use(meHandler());
    expect((await post({ "X-API-Key": "azr_live_testkey0000000000000000", "CF-Connecting-IP": "192.0.2.1" })).status).toBe(200);
  });

  it("offers only the toolsets a connection's URL asks for", async () => {
    mockServer.use(
      local(),
      http.post(`${BASE}/v2/oauth/token`, () => HttpResponse.json({ access_token: "azo_at_core", token_type: "Bearer", expires_in: 600 })),
      http.get(`${BASE}/v2/api-keys/me`, () =>
        HttpResponse.json({
          success: true,
          data: {
            id: "k",
            business_id: "b",
            name: "Claude connection",
            status: "active",
            scopes: ["conversations:read", "messages:read", "broadcasts:read"],
            effective_scopes: ["conversations:read", "messages:read", "broadcasts:read"],
            actor_type: "delegated",
            connection: { app: { name: "Claude" }, user: { id: 4, name: "Omar" }, business_name: "Acme" },
          },
        }),
      ),
    );
    const list = { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} };
    const names = async (url: string) => {
      const r = await post({ Authorization: "Bearer azo_at_app_token_for_core" }, list, url);
      expect(r.status).toBe(200);
      return ((await r.json()) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);
    };
    const all = await names(MCP);
    const core = await names(`${MCP}?toolsets=core`);
    expect(all).toContain("azeer_list_broadcasts");
    expect(core).toContain("azeer_list_conversations");
    expect(core).not.toContain("azeer_list_broadcasts");
    expect(await names(`${MCP}?toolsets=inbox&toolsets=broadcasts`)).toContain("azeer_list_broadcasts");
  });

  it("refuses an unknown toolset before anything else, naming the valid ones", async () => {
    mockServer.use(local());
    const r = await post({}, initialize, `${MCP}?toolsets=core,billing`);
    expect(r.status).toBe(400);
    const body = (await r.json()) as { error: { code: number; message: string } };
    expect(body.error.code).toBe(-32602);
    expect(body.error.message).toMatch(/billing.*inbox/);
  });

  it("keeps the OAuth resource the same whatever toolsets are asked for", async () => {
    mockServer.use(local());
    const r = await post({}, initialize, `${MCP}?toolsets=core`);
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toBe(
      'Bearer resource_metadata="https://mcp.azeer.test/.well-known/oauth-protected-resource/v1/mcp"',
    );
  });
});
