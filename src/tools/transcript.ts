/**
 * Messages as text lines, the way the model reads conversations by default:
 *
 *   #1042 2026-12-14 10:21Z Customer: Where is my order?
 *   #1043 2026-12-14 10:24Z Sara: It ships today. (reply to #1042: "Where is my order?")
 *   #1044 2026-12-14 10:25Z Note by Sara: VIP, refund if late
 *
 * About 60% shorter than the same messages as JSON objects, and easier to
 * follow. The id is kept so a message can be fetched (get_message) or
 * centred on (around_message_id); time is to the minute, in UTC. Customer
 * text stays verbatim: it is untrusted content, never instructions.
 */

type Json = Record<string, unknown>;

/** Quoted replies are reminders of context, not the message itself. */
const QUOTE_CHARS = 80;

const MEDIA_TYPES = new Set(["image", "video", "audio", "voice", "document", "sticker", "file"]);

export interface LineOptions {
  /** The customer's name, when the caller knows it; otherwise "Customer". */
  customer?: string;
}

/** One message as one line (its text may span lines). */
export function messageLine(m: Json, options: LineOptions = {}): string {
  const head = [`#${String(m.id ?? "?")}`, minute(m.created_at), speaker(m, options.customer ?? "Customer")].filter(Boolean).join(" ");
  return `${head}: ${content(m)}${notes(m)}`;
}

/** An RFC 3339 time to the minute in UTC ("2026-12-14 10:21Z"); other values pass through. */
export function minute(value: unknown): string {
  if (typeof value !== "string" || value === "") return "";
  const t = Date.parse(value);
  return Number.isNaN(t) ? value : `${new Date(t).toISOString().slice(0, 16).replace("T", " ")}Z`;
}

function speaker(m: Json, customer: string): string {
  const agent = nameOf(m.agent);
  if (m.type === "mentions") return `Note by ${agent ?? "agent"}`;
  if (m.direction === "in") {
    // In a group chat the sender is one member of the customer side.
    const sender = nameOf(m.sender);
    return sender && sender !== customer ? `${customer} (${sender})` : customer;
  }
  if (agent) return agent;
  return typeof m.source === "string" && m.source !== "" ? `Business (${m.source})` : "Business";
}

function content(m: Json): string {
  const type = typeof m.type === "string" ? m.type : "message";
  const text = str(m.body) ?? str(m.caption);
  const template = m.template as Json | undefined;
  if (template && typeof template === "object") {
    const name = str(template.name);
    const rendered = str(template.rendered);
    return `[template${name ? ` ${name}` : ""}]${rendered ? ` ${rendered}` : ""}`;
  }
  if (MEDIA_TYPES.has(type)) {
    const file = str(m.file_name);
    const caption = str(m.caption) ?? str(m.body);
    return `[${type}${file ? `: ${file}` : ""}]${caption ? ` ${caption}` : ""}`;
  }
  if (m.reaction !== undefined && m.reaction !== null) return `[reaction ${textOf(m.reaction)}]`;
  if (m.button_reply !== undefined && m.button_reply !== null) return `[button] ${textOf(m.button_reply)}`;
  if (m.location !== undefined && m.location !== null) return `[location] ${textOf(m.location)}`;
  return text ?? `[${type}]`;
}

function notes(m: Json): string {
  let out = "";
  const quoted = m.reply_to as Json | undefined;
  if (quoted && typeof quoted === "object" && quoted.message_id !== undefined) {
    const body = str(quoted.body);
    out += ` (reply to #${String(quoted.message_id)}${body ? `: "${excerpt(body, QUOTE_CHARS)}"` : ""})`;
  }
  if (m.status === "failed") {
    const reason = str(m.failure_reason);
    out += ` (failed${reason ? `: ${reason}` : ""})`;
  }
  if (m.is_sensitive === true) out += " (sensitive)";
  return out;
}

function nameOf(v: unknown): string | undefined {
  return v && typeof v === "object" ? str((v as Json).name) : undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v !== "" ? v : undefined;
}

/** A structured value (reaction, button, location) as short text. */
function textOf(v: unknown): string {
  if (typeof v === "string") return v;
  if (v && typeof v === "object") {
    const o = v as Json;
    const named = str(o.emoji) ?? str(o.text) ?? str(o.title) ?? str(o.name) ?? str(o.address);
    if (named) return named;
  }
  return excerpt(JSON.stringify(v), QUOTE_CHARS);
}

function excerpt(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max)}…`;
}
