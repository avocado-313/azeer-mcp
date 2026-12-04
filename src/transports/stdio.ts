import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { setProcessAuth } from "../auth/context.js";
import { apiKeyCredential } from "../auth/credential.js";
import { resolvePrincipal } from "../auth/principal.js";
import { loadConfig } from "../config.js";
import { createServer } from "../server.js";
import { logger } from "../util/logger.js";

/**
 * Run the server as a local subprocess over stdio with one API key
 * (AZEER_API_KEY). The key is introspected once so only the tools its scopes
 * allow are listed; if Azeer cannot be reached, every tool is listed and core
 * refuses what the key cannot do. stdout is the JSON-RPC stream: logs go to
 * stderr.
 */
export async function startStdio(): Promise<() => Promise<void>> {
  const config = loadConfig();
  const ctx = { credential: apiKeyCredential(config.apiKey as string) };
  setProcessAuth(ctx);

  let principal;
  try {
    principal = await resolvePrincipal(AbortSignal.timeout(5_000));
    if (principal.expiresAt && Date.parse(principal.expiresAt) - Date.now() < 7 * 86_400_000) {
      logger.warn({ expiresAt: principal.expiresAt }, "the Azeer API key expires within 7 days");
    }
  } catch (err) {
    logger.warn({ err }, "could not read the API key's scopes; listing every tool");
  }

  const server = createServer({ principal, canElicit: true });
  await server.connect(new StdioServerTransport());
  logger.info({ baseUrl: config.azeerBaseUrl, scopes: principal?.effectiveScopes.length }, "azeer-mcp started on stdio");
  return () => server.close();
}
