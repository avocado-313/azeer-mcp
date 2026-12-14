import { http, HttpResponse } from "msw";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { runWithAuth } from "../src/auth/context.js";
import { CredentialError, parseIncoming } from "../src/auth/credential.js";
import { azeerRequest } from "../src/azeer/client.js";
import { issueConfirmToken, verifyConfirmToken } from "../src/native/confirm.js";
import { advertisedInputSchema, compactSchema } from "../src/tools/schema.js";
import { decodeCursor, encodeCursor, PREVIEW_CHARS, pageOf, preview, trimForModel } from "../src/tools/shape.js";
import { AzeerToolError } from "../src/util/errors.js";
import { BASE, mockServer } from "./mocks.js";
import { TEST_KEY } from "./setup.js";

describe("credential", () => {
  it("accepts a v2 key in X-API-Key or as Bearer", () => {
    expect(parseIncoming({ apiKey: TEST_KEY }).kind).toBe("api_key");
    expect(parseIncoming({ authorization: `Bearer ${TEST_KEY}` }).kind).toBe("api_key");
  });
  it("refuses v1 tokens, both headers, and nothing", () => {
    expect(() => parseIncoming({ authorization: "Bearer eyJhbGciOi.v1.jwt" })).toThrow(CredentialError);
    expect(() => parseIncoming({ apiKey: TEST_KEY, authorization: "Bearer x" })).toThrow(/either/);
    try {
      parseIncoming({});
    } catch (e) {
      expect((e as CredentialError).problem).toBe("missing");
    }
  });
  it("refuses OAuth tokens when OAuth is off (stdio)", () => {
    expect(() => parseIncoming({ authorization: "Bearer azo_at_abcdef" })).toThrow(CredentialError);
  });
});

describe("client", () => {
  it("sends X-API-Key, never Authorization", async () => {
    let seen: Headers | undefined;
    mockServer.use(
      http.get(`${BASE}/v2/tags`, ({ request }) => {
        seen = request.headers;
        return HttpResponse.json({ success: true, data: [] });
      }),
    );
    await azeerRequest("/v2/tags");
    expect(seen?.get("x-api-key")).toBe(TEST_KEY);
    expect(seen?.get("authorization")).toBeNull();
    expect(seen?.get("traceparent")).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
  });

  it("does not retry an unkeyed POST on 503", async () => {
    let calls = 0;
    mockServer.use(
      http.post(`${BASE}/v2/x`, () => {
        calls++;
        return HttpResponse.json({ success: false, error: { code: "BUSY", message: "busy" } }, { status: 503 });
      }),
    );
    await expect(azeerRequest("/v2/x", { method: "POST", body: {} })).rejects.toBeInstanceOf(AzeerToolError);
    expect(calls).toBe(1);
  });

  it("retries a keyed POST on 503 with the same Idempotency-Key", async () => {
    const keys: (string | null)[] = [];
    mockServer.use(
      http.post(`${BASE}/v2/y`, ({ request }) => {
        keys.push(request.headers.get("idempotency-key"));
        if (keys.length < 2) return HttpResponse.json({}, { status: 503, headers: { "retry-after": "0" } });
        return HttpResponse.json({ success: true, data: { ok: true } });
      }),
    );
    await azeerRequest("/v2/y", { method: "POST", body: {}, idempotencyKey: "k-1" });
    expect(keys).toEqual(["k-1", "k-1"]);
  });

  it("maps the v2 error with core's code and ref", async () => {
    mockServer.use(
      http.get(`${BASE}/v2/z`, () =>
        HttpResponse.json(
          { success: false, error: { code: "SCOPE_DENIED", message: "nope", details: { required_scope: "tags:read" } } },
          { status: 403, headers: { "x-azeer-ref": "ref-123" } },
        ),
      ),
    );
    const err = (await azeerRequest("/v2/z").catch((e) => e)) as AzeerToolError;
    expect(err.code).toBe("forbidden");
    expect(err.azeerCode).toBe("SCOPE_DENIED");
    expect(err.ref).toBe("ref-123");
    expect(err.detail).toEqual({ required_scope: "tags:read" });
  });
});

describe("confirm token", () => {
  const fp = "fp-1";
  const args = { id: 7, name: "x" };
  it("round-trips and ignores key order", () => {
    const { token } = issueConfirmToken(fp, "azeer_delete_tag", args);
    expect(() => verifyConfirmToken(fp, "azeer_delete_tag", { name: "x", id: 7, confirm_token: token }, token)).not.toThrow();
  });
  it("refuses tampered, expired, other caller, other tool, changed args", () => {
    const now = Date.now();
    const { token } = issueConfirmToken(fp, "azeer_delete_tag", args, now);
    const bad = token.slice(0, -2) + (token.endsWith("aa") ? "bb" : "aa");
    expect(() => verifyConfirmToken(fp, "azeer_delete_tag", args, bad)).toThrow(/match/);
    expect(() => verifyConfirmToken(fp, "azeer_delete_tag", args, token, now + 6 * 60_000)).toThrow(/expired/);
    expect(() => verifyConfirmToken("fp-2", "azeer_delete_tag", args, token)).toThrow();
    expect(() => verifyConfirmToken(fp, "azeer_delete_custom_field", args, token)).toThrow();
    expect(() => verifyConfirmToken(fp, "azeer_delete_tag", { ...args, id: 8 }, token)).toThrow();
    expect(() => verifyConfirmToken(fp, "azeer_delete_tag", args, "garbage")).toThrow(/malformed/);
  });
});

describe("shaping", () => {
  it("drops empties and cuts long text", () => {
    const out = trimForModel({ a: null, b: "", c: [], d: {}, e: "x".repeat(250), f: 0, g: false }, 200) as Record<string, unknown>;
    expect(Object.keys(out).sort()).toEqual(["e", "f", "g"]);
    expect(String(out.e)).toMatch(/cut: 50 more characters/);
  });
  it("previews cut list-view text and pass other values through", () => {
    expect(preview("short")).toBe("short");
    expect(preview("y".repeat(PREVIEW_CHARS + 5))).toBe(`${"y".repeat(PREVIEW_CHARS)}… [cut: 5 more characters]`);
    expect(preview(undefined)).toBeUndefined();
    expect(preview(42)).toBe(42);
  });
  it("cursor round trip and kind check", () => {
    const c = encodeCursor({ k: "contacts", p: 3 });
    expect(decodeCursor(c, "contacts")).toEqual({ k: "contacts", p: 3 });
    expect(() => decodeCursor(c, "tags")).toThrow(/cursor/);
    expect(() => decodeCursor("!!", "tags")).toThrow();
  });
  it("pageOf uses total, has_more or a full page", () => {
    expect(pageOf("k", [1, 2], { total: 5 }, 1, 2).has_more).toBe(true);
    expect(pageOf("k", [1], { total: 5 }, 3, 2).has_more).toBe(false);
    expect(pageOf("k", [1, 2], {}, 1, 2).has_more).toBe(true);
    expect(pageOf("k", [1, 2], { has_more: false }, 1, 2).next_cursor).toBeUndefined();
  });
});

describe("advertised input schema", () => {
  it("drops Zod's format regexes, integer range and dialect, and keeps the tool's constraints", () => {
    const schema = advertisedInputSchema({
      id: z.string().uuid().describe("An id."),
      at: z.string().datetime({ offset: true }),
      email: z.string().email().optional(),
      count: z.number().int().positive().max(100),
      code: z.string().regex(/^[A-Z]{2}$/).min(2).max(2),
      kind: z.enum(["a", "b"]).default("a"),
    });
    expect(schema).toEqual({
      type: "object",
      properties: {
        id: { type: "string", format: "uuid", description: "An id." },
        at: { type: "string", format: "date-time" },
        email: { type: "string", format: "email" },
        count: { type: "integer", exclusiveMinimum: 0, maximum: 100 },
        code: { type: "string", pattern: "^[A-Z]{2}$", minLength: 2, maxLength: 2 },
        kind: { type: "string", enum: ["a", "b"], default: "a" },
      },
      required: ["id", "at", "count", "code"],
    });
  });

  it("keeps a custom regex that Zod combines with a format", () => {
    const schema = advertisedInputSchema({ v: z.string().uuid().regex(/^0/) });
    expect(JSON.stringify(schema)).toContain('"pattern":"^0"');
  });

  it("recurses into subschemas only, never into data or property names", () => {
    const uuid = { type: "string", format: "uuid", pattern: "zod-uuid-regex" };
    const compacted = compactSchema({
      type: "object",
      properties: {
        pattern: { type: "integer", maximum: Number.MAX_SAFE_INTEGER },
        list: { type: "array", items: uuid, prefixItems: [uuid] },
        either: { anyOf: [uuid, { type: "null" }] },
        map: { type: "object", additionalProperties: uuid },
        fixed: { const: { format: "uuid", pattern: "kept" } },
      },
      additionalProperties: false,
    });
    const clean = { type: "string", format: "uuid" };
    expect(compacted).toEqual({
      type: "object",
      properties: {
        pattern: { type: "integer" },
        list: { type: "array", items: clean, prefixItems: [clean] },
        either: { anyOf: [clean, { type: "null" }] },
        map: { type: "object", additionalProperties: clean },
        fixed: { const: { format: "uuid", pattern: "kept" } },
      },
      additionalProperties: false,
    });
  });
});

describe("auth context", () => {
  it("scopes the credential per request", async () => {
    let seen = "";
    mockServer.use(
      http.get(`${BASE}/v2/tags`, ({ request }) => {
        seen = request.headers.get("x-api-key") ?? "";
        return HttpResponse.json({ success: true, data: [] });
      }),
    );
    const other = "azr_live_otherkey000000000000000";
    await runWithAuth({ credential: { kind: "api_key", secret: other, fingerprint: "o" } }, () => azeerRequest("/v2/tags"));
    expect(seen).toBe(other);
  });
});
