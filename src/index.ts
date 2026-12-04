#!/usr/bin/env node
import { shutdownAnalytics } from "./analytics.js";
import { loadConfig } from "./config.js";
import { startHttp } from "./transports/http.js";
import { startStdio } from "./transports/stdio.js";
import { logger } from "./util/logger.js";

/** Hard cap on graceful shutdown so a stuck close or flush cannot hang the process. */
const SHUTDOWN_DEADLINE_MS = 10_000;

let shuttingDown = false;

/** Stop the transport, flush analytics, then exit. Idempotent. */
async function shutdown(reason: string, closeTransport: () => Promise<void>): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ reason }, "shutting down");
  setTimeout(() => process.exit(1), SHUTDOWN_DEADLINE_MS).unref();

  try {
    await closeTransport();
  } catch (err) {
    logger.warn({ err }, "error closing transport");
  }
  await shutdownAnalytics();
  process.exit(0);
}

async function main(): Promise<void> {
  const config = loadConfig();
  const close = config.transport === "http" ? await startHttp() : await startStdio();

  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => void shutdown(signal, close));
  }
  // MCP stdio clients close stdin first and may never send SIGTERM.
  if (config.transport === "stdio") {
    process.stdin.once("end", () => void shutdown("stdin closed", close));
  }
}

main().catch(async (err) => {
  logger.error({ err }, "fatal startup error");
  await shutdownAnalytics();
  process.exit(1);
});
