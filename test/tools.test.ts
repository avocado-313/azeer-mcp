import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { http, HttpResponse } from "msw";
import { beforeAll, describe, expect, it } from "vitest";
import { createServer } from "../src/server.js";
import { BASE, mockServer } from "./mocks.js";

let client: Client;

beforeAll(async () => {
  const server = createServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  client = new Client({ name: "test", version: "0" });
  await client.connect(clientTransport);
});

async function call(name: string, args: Record<string, unknown> = {}): Promise<CallToolResult> {
  return (await client.callTool({ name, arguments: args })) as CallToolResult;
}

function data(result: CallToolResult): unknown {
  const first = result.content[0];
  if (!first || first.type !== "text") throw new Error("no text content");
  return JSON.parse(first.text);
}

describe("tool surface", () => {
  it("exposes the expected tools and NO broadcast-send/destructive-bulk tools", async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toContain("azeer_list_contacts");
    expect(names).toContain("azeer_get_broadcast");
    // Hard guardrails: these must never exist.
    for (const forbidden of [
      "azeer_create_broadcast",
      "azeer_send_broadcast",
      "azeer_delete_broadcast",
      "azeer_schedule_broadcast",
      "azeer_create_user",
      "azeer_delete_contact",
    ]) {
      expect(names).not.toContain(forbidden);
    }
  });

  it("marks read tools readOnly and the delete tool destructive", async () => {
    const { tools } = await client.listTools();
    const get = tools.find((t) => t.name === "azeer_get_contact");
    const del = tools.find((t) => t.name === "azeer_delete_workspace_tag");
    expect(get?.annotations?.readOnlyHint).toBe(true);
    expect(del?.annotations?.destructiveHint).toBe(true);
    expect(del?.annotations?.readOnlyHint).toBe(false);
  });
});

describe("contacts", () => {
  it("list_contacts hits /v1/contact/ and normalizes", async () => {
    let url = "";
    mockServer.use(
      http.get(`${BASE}/v1/contact/`, ({ request }) => {
        url = request.url;
        return HttpResponse.json({ success: true, data: [{ id: 1 }], meta: { total: 1, page: 1, limit: 20, total_pages: 1 } });
      }),
    );
    const res = await call("azeer_list_contacts", { search: "ali", platform: ["whatsapp"] });
    const page = data(res) as { items: unknown[]; has_more: boolean };
    expect(page.items).toHaveLength(1);
    expect(page.has_more).toBe(false);
    expect(url).toContain("search=ali");
    expect(url).toContain("platform=whatsapp");
  });

  it("create_contact POSTs the body to /v1/contacts/", async () => {
    let body: any;
    mockServer.use(
      http.post(`${BASE}/v1/contacts/`, async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({ id: 7, ...(body as object) });
      }),
    );
    const res = await call("azeer_create_contact", {
      display_name: "Ali",
      platform_id: "15551234",
      platform: "whatsapp",
    });
    expect(res.isError).toBeFalsy();
    expect(body.display_name).toBe("Ali");
    expect(body.platform).toBe("whatsapp");
  });

  it("create_contact rejects missing required fields", async () => {
    const res = await call("azeer_create_contact", { display_name: "x" });
    expect(res.isError).toBe(true);
  });

  it("upsert updates when a contact matches platform_id", async () => {
    let patched = false;
    mockServer.use(
      http.get(`${BASE}/v1/contact/`, () =>
        HttpResponse.json({ data: [{ id: 42, platform_id: "15551234", platform: "whatsapp" }] }),
      ),
      http.patch(`${BASE}/v1/contacts/42`, async () => {
        patched = true;
        return HttpResponse.json({ id: 42 });
      }),
    );
    const res = await call("azeer_upsert_contact", {
      platform_id: "15551234",
      platform: "whatsapp",
      display_name: "Ali",
    });
    expect((data(res) as { action: string }).action).toBe("updated");
    expect(patched).toBe(true);
  });

  it("upsert creates when no contact matches", async () => {
    mockServer.use(
      http.get(`${BASE}/v1/contact/`, () => HttpResponse.json({ data: [] })),
      http.post(`${BASE}/v1/contacts/`, () => HttpResponse.json({ id: 99 })),
    );
    const res = await call("azeer_upsert_contact", {
      platform_id: "999",
      platform: "whatsapp",
      display_name: "New",
    });
    expect((data(res) as { action: string }).action).toBe("created");
  });
});

describe("messaging", () => {
  it("sends a WhatsApp text with the {text:{body}} shape to /v1/message/send", async () => {
    let body: any;
    mockServer.use(
      http.post(`${BASE}/v1/message/send`, async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({ success: true, data: { id: 1 } });
      }),
    );
    const res = await call("azeer_send_message", { channel: "whatsapp", to: "15551234", type: "text", text: "hi" });
    expect(res.isError).toBeFalsy();
    expect(body.type).toBe("text");
    expect(body.text.body).toBe("hi");
    expect(body.recipient_type).toBe("individual");
  });

  it("sends WhatsApp media using a link", async () => {
    let body: any;
    mockServer.use(
      http.post(`${BASE}/v1/message/send`, async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({ success: true });
      }),
    );
    await call("azeer_send_message", {
      channel: "whatsapp",
      to: "15551234",
      type: "image",
      media_url: "https://cdn.example.com/a.jpg",
      caption: "look",
    });
    expect(body.image.link).toBe("https://cdn.example.com/a.jpg");
    expect(body.image.caption).toBe("look");
  });

  it("rejects Instagram send without channel_id", async () => {
    const res = await call("azeer_send_message", { channel: "instagram", to: "IGSID", type: "text", text: "hi" });
    expect(res.isError).toBe(true);
    expect((data(res) as { code: string }).code).toBe("invalid_input");
  });

  it("rejects a WhatsApp template send without a template", async () => {
    const res = await call("azeer_send_message", { channel: "whatsapp", to: "15551234", type: "template" });
    expect(res.isError).toBe(true);
  });

  it("sends a template by numeric id", async () => {
    let body: any;
    mockServer.use(
      http.post(`${BASE}/v1/message/send`, async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({ success: true });
      }),
    );
    const res = await call("azeer_send_message", {
      channel: "whatsapp",
      to: "201115955248",
      type: "template",
      source: "agent",
      template: { id: 6402, argument: { HEADER: [], BODY: ["test"], FOOTER: [], BUTTONS: [] } },
    });
    expect(res.isError).toBeFalsy();
    // Must match the known-working core payload (agent_id/preview_url are server-side).
    expect(body).toEqual({
      to: "201115955248",
      type: "template",
      recipient_type: "individual",
      source: "agent",
      template: { id: 6402, argument: { HEADER: [], BODY: ["test"], FOOTER: [], BUTTONS: [] } },
    });
  });

  it("sends a template by template_id + language", async () => {
    let body: any;
    mockServer.use(
      http.post(`${BASE}/v1/message/send`, async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({ success: true });
      }),
    );
    await call("azeer_send_message", {
      channel: "whatsapp",
      to: "15551234",
      type: "template",
      template: { template_id: "utility_one", language: "en" },
    });
    expect(body.template.template_id).toBe("utility_one");
    expect(body.template.language).toBe("en");
  });

  it("rejects a template with neither id nor template_id+language", async () => {
    const res = await call("azeer_send_message", {
      channel: "whatsapp",
      to: "15551234",
      type: "template",
      template: { template_id: "utility_one" }, // missing language
    });
    expect(res.isError).toBe(true);
    expect((data(res) as { code: string }).code).toBe("invalid_input");
  });

  it("list_templates normalizes the nested page response", async () => {
    let url = "";
    mockServer.use(
      http.get(`${BASE}/v1/template/`, ({ request }) => {
        url = request.url;
        return HttpResponse.json({
          success: true,
          data: { items: [{ id: 6402, template_id: "utility_one", language: "en" }], page: 1, pageSize: 20, totalItems: 1, totalPages: 1 },
        });
      }),
    );
    const res = await call("azeer_list_templates", { search: "utility" });
    const pageEnv = data(res) as { items: unknown[]; has_more: boolean; total?: number };
    expect(pageEnv.items).toHaveLength(1);
    expect(pageEnv.total).toBe(1);
    expect(pageEnv.has_more).toBe(false);
    expect(url).toContain("search=utility");
  });
});

describe("conversations", () => {
  it("requires target_id when assigning to an agent", async () => {
    const res = await call("azeer_assign_conversation", {
      id: "11111111-1111-4111-a111-111111111111",
      target_type: "agent",
    });
    expect(res.isError).toBe(true);
    expect((data(res) as { code: string }).code).toBe("invalid_input");
  });

  it("closes a conversation with a closing note", async () => {
    let body: any;
    mockServer.use(
      http.post(`${BASE}/v2/conversations/11111111-1111-4111-a111-111111111111/close`, async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({ success: true });
      }),
    );
    const res = await call("azeer_close_conversation", {
      id: "11111111-1111-4111-a111-111111111111",
      comment: "resolved",
    });
    expect(res.isError).toBeFalsy();
    expect(body.comment).toBe("resolved");
  });
});

describe("workspace", () => {
  it("delete_workspace_tag DELETEs and reports deleted", async () => {
    mockServer.use(http.delete(`${BASE}/v1/tags/5`, () => new HttpResponse(null, { status: 204 })));
    const res = await call("azeer_delete_workspace_tag", { id: 5 });
    expect(data(res)).toEqual({ deleted: true, id: 5 });
  });

  it("rejects a bad hex colour on tag create", async () => {
    const res = await call("azeer_create_workspace_tag", { tag: "vip", description: "d", colour: "red" });
    expect(res.isError).toBe(true);
  });

  it("get_user scans the list and 404s when absent", async () => {
    mockServer.use(http.get(`${BASE}/v2/users`, () => HttpResponse.json({ data: [{ id: 1 }, { id: 2 }] })));
    const res = await call("azeer_get_user", { id: 999 });
    expect(res.isError).toBe(true);
    expect((data(res) as { code: string }).code).toBe("not_found");
  });
});
