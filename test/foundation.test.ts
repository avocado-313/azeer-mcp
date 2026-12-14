import { http, HttpResponse } from "msw";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { runWithAuth } from "../src/auth/context.js";
import { CredentialError, parseIncoming } from "../src/auth/credential.js";
import { azeerRequest } from "../src/azeer/client.js";
import { issueConfirmToken, verifyConfirmToken } from "../src/native/confirm.js";
import { toolResultProperties } from "../src/analytics.js";
import { parseToolsets, TOOLSETS } from "../src/config.js";
import { fitResult } from "../src/tools/budget.js";
import { advertisedInputSchema, compactSchema } from "../src/tools/schema.js";
import {
  decodeCursor,
  decodePosition,
  deliver,
  encodeCursor,
  PREVIEW_CHARS,
  pageLimit,
  pageOf,
  preview,
  type Resumption,
  trimForModel,
} from "../src/tools/shape.js";
import { messageLine, minute } from "../src/tools/transcript.js";
import { mapWithConcurrency } from "../src/util/concurrency.js";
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
    const at = (p: number, l: number) => ({ at: { p, l }, skip: 0 });
    expect(pageOf("k", [1, 2], { total: 5 }, at(1, 2)).has_more).toBe(true);
    expect(pageOf("k", [1], { total: 5 }, at(3, 2)).has_more).toBe(false);
    expect(pageOf("k", [1, 2], {}, at(1, 2)).has_more).toBe(true);
    expect(pageOf("k", [1, 2], { has_more: false }, at(1, 2)).next_cursor).toBeUndefined();
    // A full page is judged before skipping what a cut already delivered.
    expect(pageOf("k", [1, 2], {}, { at: { p: 1, l: 2 }, skip: 1 })).toMatchObject({ items: [2], has_more: true });
  });
});

describe("toolsets", () => {
  it("expands presets, keeps catalogue order and drops repeats", () => {
    expect(parseToolsets(["core"])).toEqual(["contacts", "inbox", "messaging", "directory"]);
    expect(parseToolsets(["broadcasts", "core", " Inbox "])).toEqual(["contacts", "inbox", "messaging", "directory", "broadcasts"]);
    expect(parseToolsets(["all"])).toEqual([...TOOLSETS]);
  });
  it("names what is valid when a toolset is unknown", () => {
    expect(() => parseToolsets(["core", "billing"])).toThrow(/Unknown toolsets: billing\..*inbox.*preset: all, core/);
  });
});

describe("pagination", () => {
  it("resumes inside a page from where a cut stopped, in either reading order", () => {
    const forward = deliver("k", { at: { p: 2, l: 5 }, skip: 1 }, ["a", "b", "c", "d"], "first_to_last");
    expect(forward.items).toEqual(["b", "c", "d"]);
    expect(decodePosition(forward.resume.after(2), "k")).toEqual({ at: { p: 2, l: 5 }, skip: 3 });

    const backward = deliver("k", { at: { b: "x", l: 4 }, skip: 1 }, ["m1", "m2", "m3", "m4"], "last_to_first");
    expect(backward.items).toEqual(["m1", "m2", "m3"]);
    expect(decodePosition(backward.resume.after(1), "k")?.skip).toBe(2);
  });
  it("keeps a cursor's page size, and refuses one out of range", () => {
    expect(pageLimit({ at: { l: 30 }, skip: 0 }, 99, 20)).toBe(30);
    expect(pageLimit({ at: { l: 1_000_000 }, skip: 0 }, 50, 20)).toBe(50);
    expect(pageLimit({ at: { l: "30" }, skip: 0 }, undefined, 20)).toBe(20);
    expect(decodePosition(encodeCursor({ k: "k", p: 1, s: -4 }), "k")?.skip).toBe(0);
  });
});

describe("result budget", () => {
  const resume = (order: Resumption["order"]): Resumption => ({ order, after: (kept) => `cursor-after-${kept}` });
  const page = (n: number) => ({ items: Array.from({ length: n }, (_, i) => ({ i, text: "x".repeat(90) })), has_more: false });

  it("leaves a result within budget untouched", () => {
    const data = page(3);
    expect(fitResult(data, resume("first_to_last"), 10_000)).toEqual({ data, chars: JSON.stringify(data).length });
  });
  it("cuts a list to what fits, keeps the items read first, and continues after them", () => {
    const fitted = fitResult(page(50), resume("first_to_last"), 2_000);
    const out = fitted.data as { items: { i: number }[]; has_more: boolean; next_cursor: string };
    expect(fitted.chars).toBeLessThanOrEqual(2_000);
    expect(out.items[0]!.i).toBe(0);
    expect(out.has_more).toBe(true);
    expect(out.next_cursor).toBe(`cursor-after-${out.items.length}`);
    expect((fitted.data as Record<string, unknown>).page_shortened).toBe(true);
    expect(fitted.cut).toEqual({ kept: out.items.length, of: 50 });
  });
  it("keeps the end of a page read from the end (newest messages)", () => {
    const out = fitResult(page(50), resume("last_to_first"), 2_000).data as { items: { i: number }[] };
    expect(out.items.at(-1)!.i).toBe(49);
  });
  it("says how many items a list without pages left out", () => {
    const out = fitResult(page(50), undefined, 2_000).data as Record<string, unknown>;
    expect(out.next_cursor).toBeUndefined();
    expect(out.omitted_items).toBe(50 - (out.items as unknown[]).length);
    expect(out.omitted_hint).toMatch(/Narrow/);
  });
  it("always moves forward: one item larger than the budget is still returned", () => {
    const data = { items: [{ text: "y".repeat(3_000) }, { text: "z" }], has_more: false };
    const fitted = fitResult(data, resume("first_to_last"), 2_000);
    expect(fitted.cut).toEqual({ kept: 1, of: 2 });
  });
  it("returns a result that is not a list whole, and flags it", () => {
    const fitted = fitResult({ text: "y".repeat(3_000) }, undefined, 2_000);
    expect(fitted.oversize).toBe(true);
    expect((fitted.data as { text: string }).text).toHaveLength(3_000);
  });
});

describe("concurrency", () => {
  it("keeps order and never runs more than the limit at once", async () => {
    let running = 0;
    let peak = 0;
    const out = await mapWithConcurrency([30, 10, 20, 5, 15], 2, async (ms, i) => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, ms));
      running--;
      return i;
    });
    expect(out).toEqual([0, 1, 2, 3, 4]);
    expect(peak).toBe(2);
  });
  it("rejects with the error and validates the limit", async () => {
    await expect(mapWithConcurrency([1], 1, async () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    await expect(mapWithConcurrency([1], 0, async (x) => x)).rejects.toThrow(RangeError);
    expect(await mapWithConcurrency([], 3, async (x) => x)).toEqual([]);
  });
});

describe("message lines", () => {
  const at = "2026-12-14T10:21:37.123+03:00";
  it("renders who said what, when, to the minute in UTC", () => {
    expect(minute(at)).toBe("2026-12-14 07:21Z");
    expect(minute("not a date")).toBe("not a date");
    expect(messageLine({ id: 1, direction: "in", type: "text", body: "Hi", created_at: at })).toBe("#1 2026-12-14 07:21Z Customer: Hi");
    expect(messageLine({ id: 2, direction: "out", type: "text", body: "Hello", agent: { name: "Sara" } })).toBe("#2 Sara: Hello");
    expect(messageLine({ id: 3, direction: "out", type: "text", body: "Auto", source: "ai_agent" })).toBe("#3 Business (ai_agent): Auto");
    expect(messageLine({ id: 4, type: "mentions", body: "VIP", agent: { name: "Omar" } })).toBe("#4 Note by Omar: VIP");
  });
  it("names the customer when known, and a group chat's sender", () => {
    expect(messageLine({ id: 1, direction: "in", body: "Hi" }, { customer: "Lina" })).toBe("#1 Lina: Hi");
    expect(messageLine({ id: 1, direction: "in", body: "Hi", sender: { name: "Ali" } }, { customer: "Team X" })).toBe("#1 Team X (Ali): Hi");
  });
  it("describes media, templates and structured messages without their payloads", () => {
    expect(messageLine({ id: 5, direction: "in", type: "image", file_name: "a.jpg", caption: "receipt", media_url: "https://signed" })).toBe(
      "#5 Customer: [image: a.jpg] receipt",
    );
    expect(messageLine({ id: 6, direction: "out", type: "template", template: { name: "order_update", rendered: "Your order shipped" } })).toBe(
      "#6 Business: [template order_update] Your order shipped",
    );
    expect(messageLine({ id: 7, direction: "in", type: "reaction", reaction: { emoji: "👍" } })).toBe("#7 Customer: [reaction 👍]");
    expect(messageLine({ id: 8, direction: "in", type: "location", location: { latitude: 1, longitude: 2 } })).toBe(
      '#8 Customer: [location] {"latitude":1,"longitude":2}',
    );
    expect(messageLine({ id: 9, direction: "in", type: "unsupported" })).toBe("#9 Customer: [unsupported]");
  });
  it("notes replies, failures and sensitive content", () => {
    const line = messageLine({
      id: 10,
      direction: "out",
      body: "Sorry",
      status: "failed",
      failure_reason: "window closed",
      is_sensitive: true,
      reply_to: { message_id: 9, body: `Where\nis ${"it ".repeat(40)}` },
    });
    expect(line).toMatch(/^#10 Business: Sorry \(reply to #9: "Where is it it .{60,}…"\) \(failed: window closed\) \(sensitive\)$/);
  });
});

describe("result telemetry", () => {
  it("reads sizes from the result itself, never its content", () => {
    const page = { items: [{ name: "secret" }, { name: "x" }], has_more: true, page_shortened: true };
    const text = JSON.stringify(page);
    expect(toolResultProperties({ content: [{ type: "text", text }] })).toEqual({ result_chars: text.length, result_items: 2, result_cut: true });
    expect(toolResultProperties({ content: [{ type: "text", text: '{"ok":true}' }] })).toEqual({ result_chars: 11, result_cut: false });
    expect(toolResultProperties({ isError: true, content: [{ type: "text", text: "{}" }] })).toBeNull();
    expect(toolResultProperties({ content: [] })).toBeNull();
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
