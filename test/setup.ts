import { afterAll, afterEach, beforeAll } from "vitest";
import { setProcessToken } from "../src/auth/context.js";
import { mockServer } from "./mocks.js";

beforeAll(() => {
  mockServer.listen({ onUnhandledRequest: "error" });
  // stdio-style: one process token applies to every tool call under test.
  setProcessToken("test-key");
});

afterEach(() => mockServer.resetHandlers());
afterAll(() => mockServer.close());
