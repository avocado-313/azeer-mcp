#!/usr/bin/env node
import { shutdownAnalytics } from "./analytics.js";
import { loadConfig } from "./config.js";
import { startHttp } from "./transports/http.js";
import { startStdio } from "./transports/stdio.js";
import { logger } from "./util/logger.js";

/**
 * Hard cap on graceful shutdown so a stuck close or flush cannot hang the
 * process. http drains in-flight tool calls (a retried call can take close to
 * a minute) inside the pod's 75 s termination grace; stdio has nothing to drain.
 */
const SHUTDOWN_DEADLINE_MS = { http: 60_000, stdio: 10_000 } as const;

let shuttingDown = false;

/** Stop the transport, flush analytics, then exit. Idempotent. */
async function shutdown(reason: string, closeTransport: () => Promise<void>, deadlineMs: number): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ reason }, "shutting down");
  setTimeout(() => process.exit(1), deadlineMs).unref();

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
  const deadline = SHUTDOWN_DEADLINE_MS[config.transport];

  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => void shutdown(signal, close, deadline));
  }
  // MCP stdio clients close stdin first and may never send SIGTERM.
  if (config.transport === "stdio") {
    process.stdin.once("end", () => void shutdown("stdin closed", close, deadline));
  }
}

main().catch(async (err) => {
  logger.error({ err }, "fatal startup error");
  await shutdownAnalytics();
  process.exit(1);
});
