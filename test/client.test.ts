import { http, HttpResponse } from "msw";
import { describe, expect, it } from "vitest";
import { azeerRequest } from "../src/azeer/client.js";
import { AzeerToolError } from "../src/util/errors.js";
import { BASE, mockServer } from "./mocks.js";

describe("azeerRequest", () => {
  it("forwards the bearer token and parses JSON", async () => {
    let seenAuth: string | null = null;
    mockServer.use(
      http.get(`${BASE}/v1/ping`, ({ request }) => {
        seenAuth = request.headers.get("authorization");
        return HttpResponse.json({ ok: true });
      }),
    );
    const res = await azeerRequest<{ ok: boolean }>("/v1/ping");
    expect(res.ok).toBe(true);
    expect(seenAuth).toBe("Bearer test-key");
  });

  it("drops undefined/null query params", async () => {
    let url = "";
    mockServer.use(
      http.get(`${BASE}/v1/q`, ({ request }) => {
        url = request.url;
        return HttpResponse.json([]);
      }),
    );
    await azeerRequest("/v1/q", { query: { a: "x", b: undefined, c: null, d: 2 } });
    expect(url).toContain("a=x");
    expect(url).toContain("d=2");
    expect(url).not.toContain("b=");
    expect(url).not.toContain("c=");
  });

  it("maps 404 to not_found without retrying", async () => {
    let calls = 0;
    mockServer.use(
      http.get(`${BASE}/v1/missing`, () => {
        calls++;
        return HttpResponse.json({ message: "nope" }, { status: 404 });
      }),
    );
    await expect(azeerRequest("/v1/missing")).rejects.toMatchObject({ code: "not_found", message: "nope" });
    expect(calls).toBe(1);
  });

  it("maps 401 to unauthorized", async () => {
    mockServer.use(http.get(`${BASE}/v1/secure`, () => new HttpResponse(null, { status: 401 })));
    await expect(azeerRequest("/v1/secure")).rejects.toBeInstanceOf(AzeerToolError);
    await expect(azeerRequest("/v1/secure")).rejects.toMatchObject({ code: "unauthorized" });
  });

  it("retries transient 503 then succeeds", async () => {
    let calls = 0;
    mockServer.use(
      http.get(`${BASE}/v1/flaky`, () => {
        calls++;
        if (calls === 1) return new HttpResponse(null, { status: 503 });
        return HttpResponse.json({ recovered: true });
      }),
    );
    const res = await azeerRequest<{ recovered: boolean }>("/v1/flaky");
    expect(res.recovered).toBe(true);
    expect(calls).toBe(2);
  });

  it("returns undefined for 204 No Content", async () => {
    mockServer.use(http.delete(`${BASE}/v1/thing/1`, () => new HttpResponse(null, { status: 204 })));
    const res = await azeerRequest("/v1/thing/1", { method: "DELETE" });
    expect(res).toBeUndefined();
  });
});
