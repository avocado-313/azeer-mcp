import { afterAll, afterEach, beforeAll } from "vitest";
import { setProcessAuth } from "../src/auth/context.js";
import { apiKeyCredential } from "../src/auth/credential.js";
import { resetPrincipalCacheForTests } from "../src/auth/principal.js";
import { resetRateLimiterForTests } from "../src/util/ratelimit.js";
import { mockServer } from "./mocks.js";

export const TEST_KEY = "azr_live_testkey0000000000000000";

beforeAll(() => {
  mockServer.listen({ onUnhandledRequest: "error" });
});

afterEach(() => {
  mockServer.resetHandlers();
  resetPrincipalCacheForTests();
  resetRateLimiterForTests();
  // stdio-style: one process credential applies to every call under test.
  setProcessAuth({ credential: apiKeyCredential(TEST_KEY) });
});

setProcessAuth({ credential: apiKeyCredential(TEST_KEY) });

afterAll(() => mockServer.close());
