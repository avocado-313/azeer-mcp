import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { setProcessToken } from "../auth/context.js";
import { loadConfig } from "../config.js";
import { createServer } from "../server.js";
import { logger } from "../util/logger.js";

/**
 * Run the server as a local subprocess over STDIO. The single env-provided
 * token applies to every request, so we register it as the process token.
 * IMPORTANT: stdout is reserved for the JSON-RPC stream; all logs go to stderr.
 * Resolves to a function that closes the server.
 */
export async function startStdio(): Promise<() => Promise<void>> {
  const config = loadConfig();
  setProcessToken(config.apiKey as string); // presence validated by loadConfig()

  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  logger.info({ baseUrl: config.azeerBaseUrl }, "azeer-mcp started on stdio");
  return () => server.close();
}
