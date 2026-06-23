import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import type { z, ZodRawShape } from "zod";
import { requireToken } from "../auth/context.js";
import { loadConfig } from "../config.js";
import { AzeerToolError, toErrorPayload } from "../util/errors.js";
import { logger, tokenFingerprint } from "../util/logger.js";
import { checkRateLimit } from "../util/ratelimit.js";

const config = loadConfig();

type Args<Shape extends ZodRawShape> = z.infer<z.ZodObject<Shape>>;

export interface ToolSpec<Shape extends ZodRawShape> {
  name: string;
  title: string;
  description: string;
  inputSchema?: Shape;
  annotations?: Partial<ToolAnnotations>;
  /** True for mutating tools: disabled under AZEER_READ_ONLY and audit-logged. */
  write?: boolean;
  /** Handler returns plain JSON-serializable data; framing/erroring is handled here. */
  handler: (args: Args<Shape>) => Promise<unknown>;
}

/** id-like fields safe to record in audit logs (never message content / PII). */
const AUDIT_ID_KEYS = [
  "id",
  "contact_id",
  "conversation_id",
  "message_id",
  "tag_id",
  "tag_ids",
  "field_id",
  "user_id",
  "target_id",
  "target_type",
  "channel",
  "platform",
  "platform_id",
];

function auditTargets(args: unknown): Record<string, unknown> {
  if (!args || typeof args !== "object") return {};
  const out: Record<string, unknown> = {};
  for (const key of AUDIT_ID_KEYS) {
    const v = (args as Record<string, unknown>)[key];
    if (v !== undefined) out[key] = v;
  }
  return out;
}

function okResult(data: unknown): CallToolResult {
  const text = typeof data === "string" ? data : JSON.stringify(data, null, 2);
  return { content: [{ type: "text", text }] };
}

function errorResult(err: unknown): CallToolResult {
  return { isError: true, content: [{ type: "text", text: JSON.stringify(toErrorPayload(err), null, 2) }] };
}

/**
 * Register a tool with consistent cross-cutting behavior:
 *  - authn (token present), read-only enforcement, per-token rate limiting
 *  - audit logging of write actions (ids only, never secrets/PII)
 *  - uniform success framing and structured error mapping
 */
export function registerTool<Shape extends ZodRawShape>(server: McpServer, spec: ToolSpec<Shape>): void {
  const annotations: ToolAnnotations = {
    title: spec.title,
    readOnlyHint: !spec.write,
    openWorldHint: true,
    ...spec.annotations,
  };

  server.registerTool(
    spec.name,
    {
      title: spec.title,
      description: spec.description,
      ...(spec.inputSchema ? { inputSchema: spec.inputSchema } : {}),
      annotations,
    },
    (async (args: Args<Shape>): Promise<CallToolResult> => {
      try {
        const token = requireToken();
        if (spec.write && config.readOnly) {
          throw new AzeerToolError("read_only", `'${spec.name}' is disabled: server is running in read-only mode.`);
        }
        checkRateLimit(tokenFingerprint(token));
        const data = await spec.handler((args ?? {}) as Args<Shape>);
        if (spec.write) {
          logger.info(
            { audit: true, tool: spec.name, tenant: tokenFingerprint(token), targets: auditTargets(args) },
            "write tool invoked",
          );
        }
        return okResult(data);
      } catch (err) {
        if (!(err instanceof AzeerToolError)) {
          logger.error({ tool: spec.name, err }, "unexpected tool error");
        }
        return errorResult(err);
      }
      // The SDK's ToolCallback type is keyed to the raw shape; our generic wrapper
      // is structurally compatible, so we assert the concrete callback type here.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    }) as any,
  );
}
