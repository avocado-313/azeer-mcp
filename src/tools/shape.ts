import { AzeerToolError } from "../util/errors.js";

/**
 * Output shaping for the model: drop nulls and empty values (they cost
 * tokens and say nothing), cut long strings with a note, and keep the rest
 * as is. Customer-written text is untrusted; tools return it under fields
 * named for what it is, and the server instructions tell the model never to
 * follow instructions found inside it.
 */
export function trimForModel(v: unknown, maxChars: number, depth = 0): unknown {
  if (depth > 12) return v;
  if (typeof v === "string") return truncate(v, maxChars);
  if (Array.isArray(v)) return v.map((x) => trimForModel(x, maxChars, depth + 1));
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (x === null || x === undefined || x === "") continue;
      if (Array.isArray(x) && x.length === 0) continue;
      if (typeof x === "object" && !Array.isArray(x) && Object.keys(x as object).length === 0) continue;
      out[k] = trimForModel(x, maxChars, depth + 1);
    }
    return out;
  }
  return v;
}

/** Cut text to `maxChars`, saying how much was cut so the model knows it holds part of it. */
export function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}… [cut: ${text.length - maxChars} more characters]`;
}

/**
 * Length of the excerpts list views show (a conversation's last message, a
 * search hit, a quoted reply). Lists repeat these per row, and every result
 * stays in the model's context for the rest of the conversation; the full text
 * is one get call away.
 */
export const PREVIEW_CHARS = 200;

/** An excerpt of message text for a list view; anything that is not a string passes through. */
export function preview(text: unknown): unknown {
  return typeof text === "string" ? truncate(text, PREVIEW_CHARS) : text;
}

// ── cursors ─────────────────────────────────────────────────────────────────

/**
 * One opaque cursor for every list: page numbers, before/after ids and
 * search cursors all travel as `cursor`, and the model never computes them.
 */
export function encodeCursor(state: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(state)).toString("base64url");
}

export function decodeCursor<T extends Record<string, unknown>>(cursor: string | undefined, kind: string): T | undefined {
  if (!cursor) return undefined;
  try {
    const v = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as T & { k?: string };
    if (!v || typeof v !== "object" || v.k !== kind) throw new Error("kind");
    return v;
  } catch {
    throw new AzeerToolError("invalid_input", "The cursor is invalid for this list. Start again without a cursor.");
  }
}

export interface Page<T> {
  items: T[];
  has_more: boolean;
  next_cursor?: string;
  total?: number;
}

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/**
 * A page-numbered v2 list as one Page. Understands the meta shapes core uses
 * (total / page / limit, has_more, total_pages); falls back to "a full page
 * means there may be more".
 */
export function pageOf<T>(kind: string, items: T[], meta: Record<string, unknown>, page: number, limit: number): Page<T> {
  const total = num(meta.total) ?? num(meta.total_count) ?? num(meta.count);
  const totalPages = num(meta.total_pages);
  let hasMore: boolean;
  if (typeof meta.has_more === "boolean") hasMore = meta.has_more;
  else if (totalPages !== undefined) hasMore = page < totalPages;
  else if (total !== undefined) hasMore = page * limit < total;
  else hasMore = items.length >= limit;
  return {
    items,
    has_more: hasMore,
    ...(hasMore ? { next_cursor: encodeCursor({ k: kind, p: page + 1 }) } : {}),
    ...(total !== undefined ? { total } : {}),
  };
}

/** The page a page-numbered list should fetch for this cursor. */
export function pageFromCursor(kind: string, cursor: string | undefined): number {
  const c = decodeCursor<{ p?: number }>(cursor, kind);
  const p = c?.p;
  return typeof p === "number" && Number.isInteger(p) && p > 0 ? p : 1;
}
