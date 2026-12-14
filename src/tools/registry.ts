import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { type CallToolResult, ListToolsRequestSchema, type Tool, type ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z, type ZodRawShape } from "zod";
import { requireAuth } from "../auth/context.js";
import { type Principal, resolvePrincipal } from "../auth/principal.js";
import { loadConfig, type Toolset } from "../config.js";
import { issueConfirmToken, verifyConfirmToken } from "../native/confirm.js";
import { AzeerToolError, toErrorPayload } from "../util/errors.js";
import { logger } from "../util/logger.js";
import { checkRateLimit } from "../util/ratelimit.js";
import { fitResult, resumptionOf } from "./budget.js";
import { advertisedInputSchema } from "./schema.js";
import { trimForModel } from "./shape.js";

const config = loadConfig();

type Args<Shape extends ZodRawShape> = z.infer<z.ZodObject<Shape>>;

/**
 * read: no side effects. write: changes data, safe to repeat or narrow in
 * effect. destructive: removes data or reaches customers at scale; always
 * confirmed first.
 */
export type Risk = "read" | "write" | "destructive";

export interface ToolContext {
  signal: AbortSignal;
  principal: Principal;
}

export interface Preview {
  /** One or two sentences a person can approve or refuse. */
  summary: string;
  /** Facts behind it (audience size, cost, the thing deleted). */
  details?: Record<string, unknown>;
}

export interface ToolSpec<Shape extends ZodRawShape> {
  /** Without the azeer_ prefix. */
  name: string;
  title: string;
  description: string;
  toolset: Toolset;
  /** Every scope the tool needs (all of them). */
  scopes: readonly string[];
  risk: Risk;
  /** Repeating the call with the same arguments has no further effect. */
  idempotent?: boolean;
  inputSchema?: Shape;
  /** Ask before running: build what the person is approving. */
  confirm?: (args: Args<Shape>, ctx: ToolContext) => Promise<Preview> | Preview;
  /** Returns plain JSON-serialisable data; framing and errors happen here. */
  handler: (args: Args<Shape>, ctx: ToolContext) => Promise<unknown>;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyToolSpec = ToolSpec<any>;

/** Declare a tool with its arguments typed from inputSchema. */
export function defineTool<Shape extends ZodRawShape = {}>(spec: ToolSpec<Shape>): AnyToolSpec {
  return spec as AnyToolSpec;
}

export const TOOL_PREFIX = "azeer_";

/** id-like fields safe to record in audit logs (never content or PII). */
const AUDIT_ID_KEYS = [
  "id",
  "contact_id",
  "conversation_id",
  "message_id",
  "tag_id",
  "tag_ids",
  "add",
  "remove",
  "field_id",
  "user_id",
  "team_id",
  "broadcast_id",
  "workflow_id",
  "endpoint_id",
  "work_item_id",
  "template_id",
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

/** Whether a caller with these scopes is offered the tool. */
export function offered(spec: AnyToolSpec, principal: Principal | undefined): boolean {
  if (!config.enabledToolsets.includes(spec.toolset)) return false;
  if (config.readOnly && spec.risk !== "read") return false;
  if (!principal) return true;
  return spec.scopes.every((s) => principal.effectiveScopes.includes(s));
}

function annotationsFor(spec: AnyToolSpec): ToolAnnotations {
  return {
    title: spec.title,
    readOnlyHint: spec.risk === "read",
    destructiveHint: spec.risk === "destructive",
    idempotentHint: spec.risk === "read" || spec.idempotent === true,
    openWorldHint: true,
  };
}

/** Size facts about a tool result, for analytics; never its content. */
export interface ResultStats {
  chars: number;
  items?: number;
  /** The list was cut to fit the result budget. */
  cut: boolean;
}

/**
 * Size facts read from a result itself, so they hold for any copy of it (the
 * MCP SDK re-parses results before analytics sees them). Undefined for a
 * result that is not one JSON text block, such as an error.
 */
export function resultStats(result: unknown): ResultStats | undefined {
  const content = (result as CallToolResult | null)?.content;
  const block = Array.isArray(content) && content.length === 1 ? content[0] : undefined;
  if (!block || block.type !== "text" || (result as CallToolResult).isError) return undefined;
  let body: unknown;
  try {
    body = JSON.parse(block.text);
  } catch {
    return undefined;
  }
  const list = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
  return {
    chars: block.text.length,
    ...(Array.isArray(list.items) ? { items: list.items.length } : {}),
    cut: list.page_shortened === true || typeof list.omitted_items === "number",
  };
}

/**
 * A successful result: the shaped data, always a JSON object, within the
 * result budget (budget.ts), as one text block. There is no
 * structuredContent: no tool declares an outputSchema, so it would repeat the
 * same JSON, and clients that pass the whole result to the model would pay for
 * it twice.
 */
function okResult(tool: string, data: unknown): CallToolResult {
  // Read before shaping: the resumption travels under a symbol key, which shaping drops.
  const resume = resumptionOf(data);
  const shaped = trimForModel(data, config.maxTextChars);
  const body = shaped !== null && typeof shaped === "object" && !Array.isArray(shaped) ? shaped : { result: shaped ?? null };
  const fitted = fitResult(body, resume, config.maxResultChars);
  if (fitted.cut) {
    logger.info({ tool, chars: fitted.chars, kept: fitted.cut.kept, of: fitted.cut.of }, "result cut to fit the budget");
  } else if (fitted.oversize) {
    logger.warn({ tool, chars: fitted.chars, budget: config.maxResultChars }, "result over budget and cannot be cut");
  }
  return { content: [{ type: "text", text: JSON.stringify(fitted.data) }] };
}

function errorResult(err: unknown): CallToolResult {
  return { isError: true, content: [{ type: "text", text: JSON.stringify(toErrorPayload(err)) }] };
}

const confirmField = z
  .string()
  .optional()
  .describe("Omit at first: the call returns a preview and a confirm_token. Repeat the same call with it only after the person agreed.");

export interface RegisterOptions {
  /** The transport can ask the person mid-call (stdio). */
  canElicit: boolean;
}

/** The arguments a tool accepts: its own, plus confirm_token when it asks first. */
function inputShape(spec: AnyToolSpec): ZodRawShape {
  return spec.confirm ? { ...(spec.inputSchema ?? {}), confirm_token: confirmField } : { ...(spec.inputSchema ?? {}) };
}

const definitions = new WeakMap<AnyToolSpec, Tool>();

/**
 * How tools/list describes a tool, with the compact input schema (see
 * schema.ts). Specs never change, and the stateless HTTP transport builds a
 * server per request, so each definition is built once per process.
 */
function toolDefinition(spec: AnyToolSpec): Tool {
  let definition = definitions.get(spec);
  if (!definition) {
    definition = {
      name: TOOL_PREFIX + spec.name,
      title: spec.title,
      description: spec.description,
      inputSchema: advertisedInputSchema(inputShape(spec)) as Tool["inputSchema"],
      annotations: annotationsFor(spec),
      // What McpServer declares for a tool registered without task support.
      execution: { taskSupport: "forbidden" },
    };
    definitions.set(spec, definition);
  }
  return definition;
}

/**
 * Register the tools a connection may use and answer tools/list for them.
 *
 * McpServer would list each tool with its Zod shape converted verbatim; this
 * listing advertises the same tools with the compact schema instead, while
 * McpServer still validates every call against the full Zod shape. Install it
 * before anything that wraps request handlers (analytics), so they wrap this
 * one. Each listing gets its own copy, so nothing that handles the response
 * can change the cached definitions.
 */
export function registerTools(server: McpServer, specs: readonly AnyToolSpec[], opts: RegisterOptions): void {
  for (const spec of specs) registerTool(server, spec, opts);
  server.server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: specs.map((spec) => structuredClone(toolDefinition(spec))),
  }));
}

/**
 * Register a tool with consistent cross-cutting behaviour: authentication,
 * read-only mode, per-credential rate limiting, confirmation of high-impact
 * actions, audit logging of writes (ids only), trimmed JSON output and stable
 * error mapping.
 */
function registerTool(server: McpServer, spec: AnyToolSpec, opts: RegisterOptions): void {
  const name = TOOL_PREFIX + spec.name;
  server.registerTool(
    name,
    {
      title: spec.title,
      description: spec.description,
      inputSchema: inputShape(spec),
      annotations: annotationsFor(spec),
    },
    (async (rawArgs: Record<string, unknown>, extra: { signal: AbortSignal }): Promise<CallToolResult> => {
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      try {
        const auth = requireAuth();
        if (spec.risk !== "read" && config.readOnly) {
          throw new AzeerToolError("read_only", `'${name}' is disabled: the server runs in read-only mode.`);
        }
        const principal = await resolvePrincipal(extra.signal);
        if (!offered(spec, principal)) {
          throw new AzeerToolError("forbidden", `'${name}' is not available to this connection.`, {
            detail: { required_scopes: spec.scopes },
          });
        }
        checkRateLimit(auth.credential.fingerprint, principal.rateLimitPs);
        const ctx: ToolContext = { signal: extra.signal, principal };

        if (spec.confirm) {
          const token = typeof args.confirm_token === "string" ? args.confirm_token : "";
          if (token) {
            verifyConfirmToken(auth.credential.fingerprint, name, args, token);
          } else {
            const preview = await spec.confirm(args, ctx);
            if (opts.canElicit && server.server.getClientCapabilities()?.elicitation) {
              const answer = await server.server.elicitInput(
                {
                  message: preview.summary,
                  requestedSchema: {
                    type: "object",
                    properties: { confirm: { type: "boolean", title: "Go ahead", description: preview.summary } },
                    required: ["confirm"],
                  },
                },
                { signal: extra.signal },
              );
              if (answer.action !== "accept" || answer.content?.confirm !== true) {
                return okResult(name, { cancelled: true, message: "The person did not confirm; nothing was done." });
              }
            } else {
              const issued = issueConfirmToken(auth.credential.fingerprint, name, args);
              return okResult(name, {
                confirmation_required: true,
                preview,
                confirm_token: issued.token,
                expires_at: issued.expiresAt,
                next_step:
                  "Nothing was done yet. Show this preview to the person; only if they agree, call the same tool again with the same arguments and this confirm_token.",
              });
            }
          }
        }

        const { confirm_token: _t, ...handlerArgs } = args;
        const data = await spec.handler(handlerArgs, ctx);
        if (spec.risk !== "read") {
          logger.info(
            {
              audit: true,
              tool: name,
              caller: auth.credential.fingerprint,
              actor: principal.actorType,
              business: principal.businessId,
              targets: auditTargets(handlerArgs),
            },
            "write tool invoked",
          );
        }
        return okResult(name, data);
      } catch (err) {
        if (!(err instanceof AzeerToolError)) logger.error({ tool: name, err }, "unexpected tool error");
        return errorResult(err);
      }
      // The SDK's callback type is keyed to the raw shape; this wrapper is
      // structurally compatible.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    }) as any,
  );
}
