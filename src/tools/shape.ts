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

/**
 * The order in which the model reads a page. A page cut to fit the result
 * budget keeps the items read first: most lists read first to last; a
 * conversation's messages are read from the newest, at the end of the page.
 */
export type ReadingOrder = "first_to_last" | "last_to_first";

/**
 * How to continue a page after a cut (see budget.ts): the cursor that resumes
 * right after the first `kept` items in reading order, so nothing is skipped
 * or repeated. It travels on the page under a symbol key, so it never reaches
 * the JSON the model reads.
 */
export interface Resumption {
  order: ReadingOrder;
  after(kept: number): string;
}

export const RESUME: unique symbol = Symbol("azeer.resume");

export interface Page<T> {
  items: T[];
  has_more: boolean;
  next_cursor?: string;
  total?: number;
  [RESUME]?: Resumption;
}

/**
 * Where a list cursor points: the upstream page to fetch (`at`, whatever that
 * list needs: a page number, an upstream cursor, a message id; `l` is the page
 * size) and how many of that page's items, in reading order, were already
 * delivered before a cut.
 */
export interface Position<At extends Record<string, unknown>> {
  at: At;
  skip: number;
}

/** The position a list's cursor points to; undefined for the first page. */
export function decodePosition<At extends Record<string, unknown>>(cursor: string | undefined, kind: string): Position<At> | undefined {
  const state = decodeCursor<Record<string, unknown>>(cursor, kind);
  if (!state) return undefined;
  const { k: _kind, s, ...at } = state;
  return { at: at as At, skip: typeof s === "number" && Number.isInteger(s) && s > 0 ? s : 0 };
}

/**
 * The items of an upstream page still to deliver, and how to resume within
 * that page if this delivery is cut too. Handlers may map the items (one to
 * one, in order) but never drop any: resuming counts upstream items.
 */
export function deliver<T, At extends Record<string, unknown>>(
  kind: string,
  position: Position<At>,
  upstream: T[],
  order: ReadingOrder,
): { items: T[]; resume: Resumption } {
  const { at, skip } = position;
  const items = order === "first_to_last" ? upstream.slice(skip) : upstream.slice(0, Math.max(0, upstream.length - skip));
  return { items, resume: { order, after: (kept) => encodeCursor({ k: kind, ...at, s: skip + kept }) } };
}

/** The largest page size any list accepts; a size read back from a cursor is held to it. */
const PAGE_SIZE_CAP = 200;

/**
 * The page size for a request. A cursor keeps the size it was made with, so
 * offsets within a page stay exact whatever `limit` comes with it; cursors
 * come back from the model, so that size is checked like any other input.
 */
export function pageLimit(position: Position<{ l?: unknown }> | undefined, requested: number | undefined, def: number): number {
  const fromCursor = position?.at.l;
  if (typeof fromCursor === "number" && Number.isInteger(fromCursor) && fromCursor >= 1 && fromCursor <= PAGE_SIZE_CAP) return fromCursor;
  return requested ?? def;
}

/** The page with how to resume it; mapping the page with a spread keeps it. */
export function resumable<P extends Page<unknown>>(page: P, resume: Resumption): P {
  return Object.assign(page, { [RESUME]: resume });
}

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/** The page a page-numbered list should fetch for this cursor, its size, and what of it was already delivered. */
export function pagePosition(kind: string, cursor: string | undefined, requested: number | undefined, def: number): Position<{ p: number; l: number }> {
  const position = decodePosition<{ p?: unknown; l?: unknown }>(cursor, kind);
  const p = position?.at.p;
  return {
    at: { p: typeof p === "number" && Number.isInteger(p) && p > 0 ? p : 1, l: pageLimit(position, requested, def) },
    skip: position?.skip ?? 0,
  };
}

/**
 * A page-numbered v2 list as one Page. Understands the meta shapes core uses
 * (total / page / limit, has_more, total_pages); falls back to "a full page
 * means there may be more", judged on the upstream page before any skip.
 */
export function pageOf<T>(kind: string, upstream: T[], meta: Record<string, unknown>, position: Position<{ p: number; l: number }>): Page<T> {
  const { p: page, l: limit } = position.at;
  const total = num(meta.total) ?? num(meta.total_count) ?? num(meta.count);
  const totalPages = num(meta.total_pages);
  let hasMore: boolean;
  if (typeof meta.has_more === "boolean") hasMore = meta.has_more;
  else if (totalPages !== undefined) hasMore = page < totalPages;
  else if (total !== undefined) hasMore = page * limit < total;
  else hasMore = upstream.length >= limit;
  const { items, resume } = deliver(kind, position, upstream, "first_to_last");
  return resumable(
    {
      items,
      has_more: hasMore,
      ...(hasMore ? { next_cursor: encodeCursor({ k: kind, p: page + 1, l: limit }) } : {}),
      ...(total !== undefined ? { total } : {}),
    },
    resume,
  );
}
