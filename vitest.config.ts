import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    globals: false,
    setupFiles: ["./test/setup.ts"],
    // Applied before any app module loads, so loadConfig() sees a valid env.
    env: {
      MCP_TRANSPORT: "stdio",
      AZEER_API_BASE_URL: "http://azeer.test",
      AZEER_API_KEY: "azr_live_testkey0000000000000000",
      RATE_LIMIT_RPS: "100000",
      AUDIT_HASH_SALT: "test-salt",
      LOG_LEVEL: "silent",
    },
  },
});
