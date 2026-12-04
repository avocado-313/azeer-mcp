import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { seg, single } from "../azeer/client.js";
import { AzeerToolError } from "../util/errors.js";
import { csv, cursorArg, defined, idempotencyKey, limitArg, pagedList, pick, requestIdArg } from "./common.js";
import { type AnyToolSpec, defineTool } from "./registry.js";

/**
 * Sending to customers, WhatsApp templates and media. Every send carries a
 * client_message_id (the model's, or one made here), which core uses to
 * deduplicate, so a retried send never reaches the customer twice.
 */

const clientMessageId = z
  .string()
  .min(8)
  .max(56)
  .regex(/^[A-Za-z0-9._:-]+$/)
  .optional()
  .describe("Your id for this send (8-56 characters). Reuse it when retrying the same send; it is never delivered twice.");

const templateVars = z
  .object({
    HEADER: z.array(z.string().max(2000)).max(10).optional(),
    BODY: z.array(z.string().max(2000)).max(50).optional(),
    BUTTONS: z.array(z.string().max(2000)).max(10).optional(),
  })
  .describe("Variable values per component, in order. azeer_get_template says how many each component needs.");

const button = z.object({ id: z.string().min(1).max(256), title: z.string().min(1).max(20) });
const row = z.object({ id: z.string().min(1).max(200), title: z.string().min(1).max(24), description: z.string().max(72).optional() });

const sendMessage = defineTool({
  name: "send_message",
  title: "Send a message",
  description: [
    "Send a message to the customer in a conversation, on the conversation's own channel.",
    "kind=text: free text (WhatsApp only within 24 hours of the customer's last message; otherwise use kind=template).",
    "kind=media: a file uploaded with azeer_upload_media (media_id), with an optional caption.",
    "kind=template: an approved WhatsApp template (any time).",
    "kind=buttons / kind=list: WhatsApp interactive reply buttons (≤3) or a list (≤10 rows), within 24 hours.",
    "It reaches the customer: send exactly what the person asked for.",
  ].join(" "),
  toolset: "messaging",
  scopes: ["messages:send"],
  risk: "write",
  inputSchema: {
    conversation_id: z.string().uuid(),
    kind: z.enum(["text", "media", "template", "buttons", "list"]),
    text: z.string().max(4096).optional().describe("text: the message. media: the caption. buttons/list: the body."),
    media_id: z.string().min(8).max(200).optional().describe("media: media_id from azeer_upload_media or azeer_list_media."),
    media_type: z.enum(["image", "video", "audio", "document"]).optional().describe("media: what the file is."),
    file_name: z.string().max(255).optional().describe("media (documents): the name the customer sees."),
    template_id: z.number().int().positive().optional().describe("template: the template's id."),
    template_variables: templateVars.optional(),
    buttons: z.array(button).min(1).max(3).optional().describe("buttons: reply buttons (title ≤20 characters)."),
    list_button: z.string().min(1).max(20).optional().describe("list: label of the button that opens the list."),
    list_rows: z.array(row).min(1).max(10).optional().describe("list: the rows."),
    reply_to_message_id: z.number().int().positive().optional().describe("Quote this message (WhatsApp, TikTok)."),
    client_message_id: clientMessageId,
  },
  handler: async (a, { signal }) => {
    let content: Record<string, unknown>;
    switch (a.kind) {
      case "text":
        if (!a.text?.trim()) throw new AzeerToolError("invalid_input", "text is required.");
        content = { type: "text", text: a.text };
        break;
      case "media":
        if (!a.media_id || !a.media_type) throw new AzeerToolError("invalid_input", "media needs media_id and media_type.");
        content = defined({ type: a.media_type, media_id: a.media_id, text: a.text, file_name: a.file_name });
        break;
      case "template":
        if (!a.template_id) throw new AzeerToolError("invalid_input", "template needs template_id.");
        content = { type: "template", template: defined({ id: a.template_id, argument: a.template_variables }) };
        break;
      case "buttons":
        if (!a.text || !a.buttons?.length) throw new AzeerToolError("invalid_input", "buttons needs text and buttons.");
        content = {
          type: "interactive",
          interactive: {
            type: "button",
            body: { text: a.text },
            action: { buttons: a.buttons.map((b: { id: string; title: string }) => ({ type: "reply", reply: b })) },
          },
        };
        break;
      case "list":
        if (!a.text || !a.list_button || !a.list_rows?.length) {
          throw new AzeerToolError("invalid_input", "list needs text, list_button and list_rows.");
        }
        content = {
          type: "interactive",
          interactive: { type: "list", body: { text: a.text }, action: { button: a.list_button, sections: [{ rows: a.list_rows }] } },
        };
        break;
      default:
        throw new AzeerToolError("invalid_input", "Unknown kind.");
    }
    if (a.reply_to_message_id) content.reply_to = a.reply_to_message_id;
    const m = await single<Record<string, unknown>>(`/v2/conversations/${seg(a.conversation_id)}/messages`, {
      method: "POST",
      // core deduplicates on client_message_id, so retrying is safe.
      body: { client_message_id: a.client_message_id ?? `mcp-${randomUUID()}`, content },
      idempotent: true,
      signal,
    });
    return pick(m, ["id", "conversation_id", "contact_id", "channel", "type", "status", "client_message_id", "created_at"]);
  },
});

const sendWhatsApp = defineTool({
  name: "send_whatsapp",
  title: "Send a WhatsApp message to a number",
  description:
    "Start or continue a WhatsApp chat by phone number or contact id, without looking up the conversation: a template (works any time) or text (only within 24 hours of the customer's last message). Creates the contact if the number is new.",
  toolset: "messaging",
  scopes: ["messages:send"],
  risk: "write",
  inputSchema: {
    phone: z
      .string()
      .regex(/^\+[1-9][0-9]{6,14}$/, "use E.164, e.g. +966551234567")
      .optional(),
    contact_id: z.number().int().positive().optional(),
    name: z.string().max(200).optional().describe("Name for a new contact."),
    channel_id: z.string().max(200).optional().describe("WhatsApp channel (ch_…); default: the primary number."),
    template_id: z.number().int().positive().optional(),
    template_name: z.string().max(512).optional().describe("Or the template's name (with template_language)."),
    template_language: z.string().max(20).optional(),
    template_variables: templateVars.optional(),
    text: z.string().max(4096).optional(),
    request_id: requestIdArg,
  },
  handler: async (a, { signal }) => {
    if (!a.phone === !a.contact_id) throw new AzeerToolError("invalid_input", "Give either phone or contact_id.");
    const hasTemplate = Boolean(a.template_id || a.template_name);
    if (hasTemplate === Boolean(a.text)) throw new AzeerToolError("invalid_input", "Give either a template or text.");
    const vars = a.template_variables
      ? defined({ header: a.template_variables.HEADER, body: a.template_variables.BODY, buttons: a.template_variables.BUTTONS })
      : undefined;
    return single("/v2/messages/send", {
      method: "POST",
      idempotencyKey: idempotencyKey(a.request_id),
      body: defined({
        channel_id: a.channel_id,
        to: defined({ phone: a.phone, contact_id: a.contact_id, name: a.name }),
        template: hasTemplate
          ? defined({ id: a.template_id, name: a.template_name, language: a.template_language, variables: vars })
          : undefined,
        text: a.text,
      }),
      signal,
    });
  },
});

// ── templates ───────────────────────────────────────────────────────────────

/** How many variable values each component needs, derived from the template. */
export function templateVariableCounts(t: Record<string, unknown>): Record<string, number> {
  const counts: Record<string, number> = {};
  const countIn = (text: unknown): number => {
    if (typeof text !== "string") return 0;
    const matches = [...text.matchAll(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g)].map((m) => m[1]!);
    if (matches.length === 0) return 0;
    if (matches.every((m) => /^\d+$/.test(m))) return Math.max(...matches.map(Number));
    return new Set(matches).size;
  };
  const comps = Array.isArray(t.components) ? (t.components as Record<string, unknown>[]) : undefined;
  if (comps) {
    for (const c of comps) {
      const type = String(c.type ?? "").toUpperCase();
      if (type === "BODY") counts.BODY = countIn(c.text);
      if (type === "HEADER") {
        const f = String(c.format ?? "TEXT").toUpperCase();
        counts.HEADER = f === "TEXT" ? countIn(c.text) : f === "LOCATION" ? 4 : 1;
      }
      if (type === "BUTTONS" && Array.isArray(c.buttons)) {
        const bs = c.buttons as Record<string, unknown>[];
        const dynamic = bs.some((b) => countIn(b.url) > 0 || String(b.type).toUpperCase() === "COPY_CODE");
        if (dynamic) counts.BUTTONS = bs.length;
      }
    }
    return Object.fromEntries(Object.entries(counts).filter(([, n]) => n > 0));
  }
  const content = (t.content ?? {}) as Record<string, Record<string, unknown> | Record<string, unknown>[] | undefined>;
  const body = content.body as Record<string, unknown> | undefined;
  const header = content.header as Record<string, unknown> | undefined;
  const buttons = content.buttons as Record<string, unknown>[] | undefined;
  if (body) counts.BODY = countIn(body.text);
  if (header) {
    const f = String(header.format ?? "text").toLowerCase();
    counts.HEADER = f === "text" ? countIn(header.text) : f === "location" ? 4 : 1;
  }
  if (buttons?.some((b) => countIn(b.url) > 0 || b.kind === "copy_code")) counts.BUTTONS = buttons.length;
  return Object.fromEntries(Object.entries(counts).filter(([, n]) => n > 0));
}

const TEMPLATE_FIELDS = ["id", "name", "language", "category", "status", "type", "quality_score", "rejected_reason", "updated_at"];

const listTemplates = defineTool({
  name: "list_templates",
  title: "List WhatsApp templates",
  description: "WhatsApp message templates. Only APPROVED ones can be sent; templates are needed outside the 24-hour window and for broadcasts.",
  toolset: "messaging",
  scopes: ["templates:read"],
  risk: "read",
  inputSchema: {
    status: z.array(z.enum(["approved", "pending", "rejected", "paused", "disabled"])).optional().describe("Default: all."),
    category: z.array(z.enum(["MARKETING", "UTILITY", "AUTHENTICATION"])).optional(),
    language: z.string().max(20).optional(),
    search: z.string().max(200).optional(),
    cursor: cursorArg,
    limit: limitArg(100, 25),
  },
  handler: async (a, { signal }) => {
    const page = await pagedList<Record<string, unknown>>(
      "templates",
      "/v2/templates",
      a,
      25,
      { status: csv(a.status), category: csv(a.category), language: a.language, search: a.search },
      signal,
    );
    return { ...page, items: page.items.map((t) => pick(t, TEMPLATE_FIELDS)) };
  },
});

const getTemplate = defineTool({
  name: "get_template",
  title: "Get a WhatsApp template",
  description: "A template's text, buttons and how many variable values each component needs (variables_needed), for sending or broadcasting it.",
  toolset: "messaging",
  scopes: ["templates:read"],
  risk: "read",
  inputSchema: { template_id: z.number().int().positive() },
  handler: async (a, { signal }) => {
    const t = await single<Record<string, unknown>>(`/v2/templates/${seg(a.template_id)}`, { signal });
    return {
      ...pick(t, [...TEMPLATE_FIELDS, "parameter_format", "content", "variable_hints"]),
      ...(t.content ? {} : { components: t.components }),
      variables_needed: templateVariableCounts(t),
    };
  },
});

const createTemplate = defineTool({
  name: "create_template",
  title: "Create a WhatsApp template",
  description:
    "Submit a standard WhatsApp template to Meta for review (usually minutes to hours). Variables are {{1}}, {{2}}… in body_text with one example each. Set validate_only to check it first without submitting.",
  toolset: "messaging",
  scopes: ["templates:write"],
  risk: "write",
  inputSchema: {
    name: z
      .string()
      .regex(/^[a-z0-9_]{1,512}$/, "lowercase letters, digits and _ only")
      .describe("e.g. order_shipped"),
    language: z.string().min(2).max(20).describe("e.g. en_US, ar."),
    category: z.enum(["MARKETING", "UTILITY"]),
    body_text: z.string().min(1).max(1024),
    body_examples: z.array(z.string().max(500)).max(50).optional().describe("One example per {{n}}, in order."),
    header_text: z.string().max(60).optional(),
    footer_text: z.string().max(60).optional(),
    quick_replies: z.array(z.string().min(1).max(25)).max(10).optional().describe("Quick-reply button labels."),
    url_button: z.object({ text: z.string().min(1).max(25), url: z.string().url().max(2000) }).optional(),
    validate_only: z.boolean().optional(),
  },
  handler: async (a, { signal }) => {
    const buttons = [
      ...(a.quick_replies ?? []).map((text: string) => ({ kind: "quick_reply", text })),
      ...(a.url_button ? [{ kind: "url", text: a.url_button.text, url: a.url_button.url }] : []),
    ];
    const intent = defined({
      type: "default",
      name: a.name,
      language: a.language,
      category: a.category,
      content: defined({
        header: a.header_text ? { format: "text", text: a.header_text } : undefined,
        body: defined({ text: a.body_text, examples: a.body_examples }),
        footer: a.footer_text ? { text: a.footer_text } : undefined,
        buttons: buttons.length ? buttons : undefined,
      }),
    });
    if (a.validate_only) return single("/v2/templates/validate", { method: "POST", body: intent, idempotent: true, signal });
    const t = await single<Record<string, unknown>>("/v2/templates", { method: "POST", body: intent, signal });
    return pick(t, [...TEMPLATE_FIELDS, "content"]);
  },
});

// ── media ───────────────────────────────────────────────────────────────────

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

const uploadMedia = defineTool({
  name: "upload_media",
  title: "Upload a file",
  description:
    "Upload an image, video, audio file or document (base64, up to 10 MB) to the workspace's media library, to send with azeer_send_message. Returns its media_id.",
  toolset: "messaging",
  scopes: ["media:write"],
  risk: "write",
  idempotent: true,
  inputSchema: {
    file_name: z.string().min(1).max(255),
    mime_type: z.string().min(3).max(120).describe("e.g. image/jpeg, application/pdf."),
    content_base64: z.string().min(4).max(14_000_000).describe("The file's bytes, base64."),
    title: z.string().max(200).optional(),
  },
  handler: async (a, { signal }) => {
    const bytes = Buffer.from(a.content_base64, "base64");
    if (bytes.length === 0) throw new AzeerToolError("invalid_input", "content_base64 is empty or not base64.");
    if (bytes.length > MAX_UPLOAD_BYTES) throw new AzeerToolError("invalid_input", "The file is over 10 MB.");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const [entry] = await single<Record<string, unknown>[]>("/v2/media-assets/upload-url", {
      method: "POST",
      body: { files: [defined({ file_name: a.file_name, mime_type: a.mime_type, size_bytes: bytes.length, sha256, title: a.title })] },
      idempotent: true,
      signal,
    });
    if (!entry) throw new AzeerToolError("upstream_error", "Azeer returned no upload slot.");
    if (entry.status === "rejected") {
      const e = (entry.error ?? {}) as { code?: string; message?: string };
      throw new AzeerToolError("validation", e.message ?? "The file was rejected.", { azeerCode: e.code });
    }
    if (entry.status === "pending") {
      const up = entry.upload as { url: string; method?: string; headers?: Record<string, string> } | undefined;
      if (!up?.url) throw new AzeerToolError("upstream_error", "Azeer returned no upload URL.");
      // A signed storage URL from core: send exactly its headers, no credentials.
      const res = await fetch(up.url, {
        method: up.method ?? "PUT",
        headers: up.headers ?? {},
        body: bytes,
        signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
      });
      if (!res.ok) throw new AzeerToolError("upstream_error", `Uploading the file failed (${res.status}).`);
      const asset = await single<Record<string, unknown>>(`/v2/media-assets/${seg(Number(entry.asset_id))}/complete`, {
        method: "POST",
        idempotent: true,
        signal,
      });
      return { media_id: asset.pid ?? entry.media_id, file_name: asset.file_name, mime_type: asset.mime_type, type: asset.type };
    }
    return { media_id: entry.media_id, mime_type: entry.mime_type, already_in_library: true };
  },
});

const listMedia = defineTool({
  name: "list_media",
  title: "List media library",
  description: "Files in the workspace's media library, with the media_id used to send them.",
  toolset: "messaging",
  scopes: ["media:read"],
  risk: "read",
  inputSchema: {
    search: z.string().max(200).optional(),
    type: z.array(z.enum(["image", "audio", "video", "document"])).optional(),
    cursor: cursorArg,
    limit: limitArg(100, 25),
  },
  handler: async (a, { signal }) => {
    const page = await pagedList<Record<string, unknown>>(
      "media",
      "/v2/media-assets",
      a,
      25,
      { search: a.search, type: csv(a.type) },
      signal,
    );
    return {
      ...page,
      items: page.items.map((m) => ({ media_id: m.pid, ...pick(m, ["title", "file_name", "mime_type", "type", "media_size", "created_at"]) })),
    };
  },
});

export const MESSAGING_TOOLS: AnyToolSpec[] = [
  sendMessage,
  sendWhatsApp,
  listTemplates,
  getTemplate,
  createTemplate,
  uploadMedia,
  listMedia,
];
