import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import express, { type NextFunction, type Request, type Response } from "express";
import { type AuthContext, runWithAuth } from "../auth/context.js";
import { CredentialError, parseIncoming } from "../auth/credential.js";
import { resolvePrincipal } from "../auth/principal.js";
import { MCP_SCOPES } from "../auth/scopes.js";
import { pingAzeer } from "../azeer/client.js";
import { loadConfig, oauthEnabled, parseToolsets, type Toolset } from "../config.js";
import { createServer } from "../server.js";
import { clientBlockedFor, recentlyRefused, recordRefusal } from "../util/authguard.js";
import { AzeerToolError } from "../util/errors.js";
import { logger } from "../util/logger.js";
import { VERSION } from "../version.js";

/**
 * Streamable HTTP, stateless: each POST builds a server for its caller and
 * tears it down, so tenants never share state.
 *
 * Authentication (OAuth 2.1 resource server, MCP authorization spec):
 *  - an app's access token for this server (Bearer azo_at_…), from "Connect
 *    Azeer" in Claude or Codex; it is exchanged, never forwarded;
 *  - or an Azeer v2 API key (X-API-Key, or Bearer for clients that can only
 *    set Authorization).
 * A request without a usable credential gets 401 with WWW-Authenticate
 * pointing at the protected-resource metadata (RFC 9728), from which the app
 * finds Azeer's authorization server and starts the connect flow.
 *
 * A connection can ask for fewer tools with `?toolsets=core` (or a list of
 * toolsets) on the endpoint URL. The OAuth resource stays the URL without the
 * query: clients take it from the protected-resource metadata, and its path
 * is what they match the endpoint against.
 */
export async function startHttp(): Promise<() => Promise<void>> {
  const config = loadConfig();
  const resourceUrl = config.resourceUrl as string;
  const resource = new URL(resourceUrl);
  const metadataPath = `/.well-known/oauth-protected-resource${config.mcpPath}`;
  const metadataUrl = `${config.publicUrl}${metadataPath}`;
  const allowedHosts = config.allowedHosts.length > 0 ? config.allowedHosts : [resource.host];

  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", true);

  // Public metadata: any origin may read it (browser-based MCP clients).
  const publicCors = (_req: Request, res: Response, next: NextFunction) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Mcp-Protocol-Version");
    next();
  };

  const protectedResource = {
    resource: resourceUrl,
    authorization_servers: oauthEnabled() ? [config.authIssuer] : [],
    scopes_supported: MCP_SCOPES,
    bearer_methods_supported: ["header"],
    resource_name: "Azeer",
  };
  for (const path of [metadataPath, "/.well-known/oauth-protected-resource"]) {
    app.options(path, publicCors, (_req, res) => void res.sendStatus(204));
    app.get(path, publicCors, (_req, res) => {
      res.setHeader("Cache-Control", "public, max-age=300");
      res.json(protectedResource);
    });
  }

  // Older clients look for the authorization server's metadata on the MCP
  // origin; serve Azeer's (the issuer stays the API host).
  let asCache: { at: number; body: unknown } | undefined;
  app.options("/.well-known/oauth-authorization-server", publicCors, (_req, res) => void res.sendStatus(204));
  app.get("/.well-known/oauth-authorization-server", publicCors, async (_req, res) => {
    if (!oauthEnabled()) return void res.sendStatus(404);
    try {
      if (!asCache || Date.now() - asCache.at > 300_000) {
        const r = await fetch(`${config.azeerBaseUrl}/.well-known/oauth-authorization-server`, {
          signal: AbortSignal.timeout(5_000),
        });
        if (!r.ok) throw new Error(`status ${r.status}`);
        asCache = { at: Date.now(), body: await r.json() };
      }
      res.setHeader("Cache-Control", "public, max-age=300");
      res.json(asCache.body);
    } catch (err) {
      logger.warn({ err }, "could not read the authorization server metadata");
      res.sendStatus(503);
    }
  });

  // Probes hit /health often: check the API at most every 15 s and never
  // fail the probe on it (a core outage must not restart this server).
  let upstream: { at: number; ok: boolean } | undefined;
  app.get("/health", async (_req: Request, res: Response) => {
    if (!upstream || Date.now() - upstream.at > 15_000) upstream = { at: Date.now(), ok: await pingAzeer() };
    const upstreamReachable = upstream.ok;
    res.status(200).json({
      status: upstreamReachable ? "ok" : "degraded",
      upstream_reachable: upstreamReachable,
      version: VERSION,
      transport: "http",
      uptime_seconds: Math.round(process.uptime()),
    });
  });

  // CORS for the MCP endpoint (browser clients), from CORS_ALLOWED_ORIGINS.
  const mcpCors = (req: Request, res: Response, next: NextFunction) => {
    const origin = req.header("origin");
    const allowAll = config.corsAllowedOrigins.includes("*");
    if (origin && (allowAll || config.corsAllowedOrigins.includes(origin))) {
      res.setHeader("Access-Control-Allow-Origin", allowAll ? "*" : origin);
      res.setHeader("Vary", "Origin");
      res.setHeader(
        "Access-Control-Allow-Headers",
        "Authorization, X-API-Key, Content-Type, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID",
      );
      res.setHeader("Access-Control-Allow-Methods", "POST, GET, DELETE, OPTIONS");
      res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id, WWW-Authenticate");
    }
    if (req.method === "OPTIONS") return void res.sendStatus(204);
    next();
  };

  const challenge = (res: Response, problem: "missing" | "invalid", message: string) => {
    if (oauthEnabled()) {
      const err = problem === "invalid" ? `, error="invalid_token", error_description="${message.replace(/"/g, "'")}"` : "";
      res.setHeader("WWW-Authenticate", `Bearer resource_metadata="${metadataUrl}"${err}`);
    }
    res.status(401).json({ jsonrpc: "2.0", error: { code: -32001, message }, id: null });
  };

  /** The toolsets the endpoint URL asks for (`?toolsets=a,b`, repeatable); undefined: all. */
  const requestedToolsets = (req: Request): readonly Toolset[] | undefined => {
    const values = new URL(req.originalUrl, "http://localhost").searchParams.getAll("toolsets");
    return values.length > 0 ? parseToolsets(values.flatMap((v) => v.split(","))) : undefined;
  };

  const handle = async (req: Request, res: Response) => {
    let toolsets: readonly Toolset[] | undefined;
    try {
      toolsets = requestedToolsets(req);
    } catch (err) {
      res.status(400).json({ jsonrpc: "2.0", error: { code: -32602, message: (err as Error).message }, id: null });
      return;
    }
    // Cloudflare sets CF-Connecting-IP on every request it proxies (overwriting any
    // client value); without it, the peer as seen through the trusted proxies.
    const client = req.header("cf-connecting-ip") || req.ip || "unknown";
    const wait = clientBlockedFor(client);
    if (wait > 0) {
      res.setHeader("Retry-After", String(wait));
      res.status(429).json({ jsonrpc: "2.0", error: { code: -32029, message: "Too many failed sign-ins; try again shortly." }, id: null });
      return;
    }
    let ctx: AuthContext;
    try {
      ctx = {
        credential: parseIncoming({ apiKey: req.header("x-api-key"), authorization: req.header("authorization") }),
      };
    } catch (err) {
      if (err instanceof CredentialError) {
        if (err.problem === "invalid") recordRefusal(client, undefined);
        return challenge(res, err.problem, err.message);
      }
      throw err;
    }
    if (recentlyRefused(ctx.credential.fingerprint)) {
      recordRefusal(client, ctx.credential.fingerprint);
      return challenge(res, "invalid", "This credential was refused by Azeer. Reconnect or use a valid API key.");
    }

    await runWithAuth(ctx, async () => {
      // Who is calling decides which tools exist; a revoked connection or
      // key is answered with 401 so the app reconnects.
      const ac = new AbortController();
      res.on("close", () => ac.abort());
      let principal;
      try {
        principal = await resolvePrincipal(ac.signal);
      } catch (err) {
        if (err instanceof AzeerToolError && (err.code === "unauthorized" || err.status === 401)) {
          recordRefusal(client, ctx.credential.fingerprint);
          return challenge(res, "invalid", err.message);
        }
        if (err instanceof AzeerToolError && err.code === "forbidden") {
          res.status(403).json({ jsonrpc: "2.0", error: { code: -32003, message: err.message }, id: null });
          return;
        }
        logger.warn({ err }, "could not resolve the caller");
        res.status(503).json({ jsonrpc: "2.0", error: { code: -32603, message: "Azeer is unreachable; try again shortly." }, id: null });
        return;
      }

      const server = createServer({ principal, canElicit: false, toolsets });
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
        enableDnsRebindingProtection: true,
        allowedHosts,
      });
      res.on("close", () => {
        void transport.close();
        void server.close();
      });
      try {
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
      } catch (err) {
        logger.error({ err }, "error handling an MCP request");
        if (!res.headersSent) {
          res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error." }, id: null });
        }
      }
    });
  };

  const methodNotAllowed = (_req: Request, res: Response) => {
    res.status(405).setHeader("Allow", "POST").json({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method not allowed: this server is stateless (POST only)." },
      id: null,
    });
  };

  // /mcp stays as an alias of the versioned path for existing configurations.
  for (const path of [...new Set([config.mcpPath, "/mcp"])]) {
    app.options(path, mcpCors);
    app.post(path, mcpCors, express.json({ limit: "16mb" }), (req, res) => {
      handle(req, res).catch((err: unknown) => {
        logger.error({ err }, "unhandled MCP request error");
        if (!res.headersSent) res.status(500).end();
      });
    });
    app.get(path, mcpCors, methodNotAllowed);
    app.delete(path, mcpCors, methodNotAllowed);
  }

  const httpServer = app.listen(config.port, () => {
    logger.info(
      { port: config.port, resource: resourceUrl, oauth: oauthEnabled(), baseUrl: config.azeerBaseUrl },
      "azeer-mcp http listening",
    );
  });
  // Longer than the load balancer's idle timeout, so the proxy closes first.
  httpServer.keepAliveTimeout = 65_000;
  httpServer.headersTimeout = 66_000;
  // Stop accepting, let in-flight calls finish, and drop idle keep-alive
  // sockets so close() does not wait on them.
  return () =>
    new Promise<void>((resolve, reject) => {
      httpServer.close((err) => (err ? reject(err) : resolve()));
      httpServer.closeIdleConnections();
    });
}
