import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import express, { type Request, type Response } from "express";
import { runWithAuth } from "../auth/context.js";
import { pingAzeer } from "../azeer/client.js";
import { loadConfig } from "../config.js";
import { createServer } from "../server.js";
import { logger } from "../util/logger.js";
import { VERSION } from "../version.js";

function extractBearer(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim() || undefined;
}

/**
 * Run the server as a Streamable HTTP service. Each request carries its own
 * Azeer credential via `Authorization: Bearer`, scoped through runWithAuth so
 * many tenants can share one process with no cross-tenant leakage. Operates in
 * stateless mode: a fresh server+transport per request.
 * Resolves to a function that stops accepting connections and waits for in-flight requests.
 */
export async function startHttp(): Promise<() => Promise<void>> {
  const config = loadConfig();
  const app = express();
  app.use(express.json({ limit: "1mb" }));

  if (config.corsAllowedOrigins.length > 0) {
    app.use((req, res, next) => {
      const origin = req.header("origin");
      const allowAll = config.corsAllowedOrigins.includes("*");
      if (origin && (allowAll || config.corsAllowedOrigins.includes(origin))) {
        res.setHeader("Access-Control-Allow-Origin", allowAll ? "*" : origin);
        res.setHeader("Vary", "Origin");
        res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, Mcp-Session-Id, Mcp-Protocol-Version");
        res.setHeader("Access-Control-Allow-Methods", "POST, GET, DELETE, OPTIONS");
        res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id");
      }
      if (req.method === "OPTIONS") {
        res.sendStatus(204);
        return;
      }
      next();
    });
  }

  app.get("/health", async (_req: Request, res: Response) => {
    const upstreamReachable = await pingAzeer();
    res.status(200).json({
      status: upstreamReachable ? "ok" : "degraded",
      upstream_reachable: upstreamReachable,
      version: VERSION,
      transport: "http",
      uptime_seconds: Math.round(process.uptime()),
    });
  });

  app.post("/mcp", async (req: Request, res: Response) => {
    const token = extractBearer(req.header("authorization"));
    if (!token) {
      res.status(401).json({
        jsonrpc: "2.0",
        error: { code: -32001, message: "Missing 'Authorization: Bearer <azeer_api_key>' header." },
        id: null,
      });
      return;
    }

    // Stateless: a new server + transport per request, torn down on close.
    // JSON responses (no SSE) let PostHog analytics return its session token in
    // Mcp-Session-Id, so calls from one client correlate across requests.
    const server = createServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });

    try {
      await server.connect(transport);
      await runWithAuth({ token }, async () => {
        await transport.handleRequest(req, res, req.body);
      });
    } catch (err) {
      logger.error({ err }, "error handling /mcp request");
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error." },
          id: null,
        });
      }
    }
  });

  // Stateless mode does not support server-initiated streams or session teardown.
  const methodNotAllowed = (_req: Request, res: Response) => {
    res.status(405).json({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method not allowed (server runs in stateless mode)." },
      id: null,
    });
  };
  app.get("/mcp", methodNotAllowed);
  app.delete("/mcp", methodNotAllowed);

  const httpServer = app.listen(config.port, () => {
    logger.info({ port: config.port, baseUrl: config.azeerBaseUrl }, "azeer-mcp http listening (/mcp, /health)");
  });
  return () =>
    new Promise<void>((resolve, reject) => {
      httpServer.close((err) => (err ? reject(err) : resolve()));
    });
}
