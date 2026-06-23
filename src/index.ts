#!/usr/bin/env node
import { loadConfig } from "./config.js";
import { startHttp } from "./transports/http.js";
import { startStdio } from "./transports/stdio.js";
import { logger } from "./util/logger.js";

async function main(): Promise<void> {
  const config = loadConfig();
  if (config.transport === "http") {
    await startHttp();
  } else {
    await startStdio();
  }
}

main().catch((err) => {
  logger.error({ err }, "fatal startup error");
  process.exit(1);
});
