import { randomUUID } from "node:crypto";
import { z } from "zod";
import { list, type QueryValue } from "../azeer/client.js";
import { decodeCursor, encodeCursor, type Page, pageFromCursor, pageOf } from "./shape.js";

/**
 * Small building blocks shared by every toolset: argument schemas the model
 * sees again and again (cursor, limit, ids), and the two list shapes core
 * uses (page-numbered and cursor-based) folded into one Page with an opaque
 * cursor.
 */

export const cursorArg = z
  .string()
  .max(2048)
  .optional()
  .describe("Opaque cursor from a previous call's next_cursor. Omit for the first page.");

export const limitArg = (max: number, def: number) =>
  z.number().int().min(1).max(max).optional().describe(`Items per page (1-${max}, default ${def}).`);

export const intId = (what: string) => z.number().int().positive().describe(`The ${what}'s numeric id.`);
export const uuidId = (what: string) => z.string().uuid().describe(`The ${what}'s id (UUID).`);

/** YYYY-MM-DD. */
export const dateArg = (what: string) =>
  z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "use YYYY-MM-DD")
    .optional()
    .describe(what);

/** RFC 3339 timestamp. */
export const timestampArg = (what: string) => z.string().datetime({ offset: true }).describe(what);

/** A client-chosen key that makes a create safe to repeat. */
export const requestIdArg = z
  .string()
  .min(8)
  .max(64)
  .regex(/^[A-Za-z0-9._:-]+$/)
  .optional()
  .describe(
    "Optional key you choose (8-64 characters) so repeating this exact call never creates a second copy. Reuse it only when retrying the same action.",
  );

/** The Idempotency-Key for a create: the caller's own, or a fresh one that covers this call's retries. */
export function idempotencyKey(requested: string | undefined): string {
  return requested ?? `mcp-${randomUUID()}`;
}

export const csv = (v: readonly (string | number)[] | undefined): string | undefined =>
  v && v.length > 0 ? v.join(",") : undefined;

/** A page-numbered v2 list (meta total/page/limit) as one Page. */
export async function pagedList<T>(
  kind: string,
  path: string,
  args: { cursor?: string; limit?: number },
  defLimit: number,
  query: Record<string, QueryValue>,
  signal: AbortSignal,
): Promise<Page<T>> {
  const page = pageFromCursor(kind, args.cursor);
  const limit = args.limit ?? defLimit;
  const { items, meta } = await list<T>(path, { query: { ...query, page, limit }, signal });
  return pageOf(kind, items, meta, page, limit);
}

/** A cursor-based v2 list (meta next_cursor) as one Page. */
export async function cursorList<T>(
  kind: string,
  path: string,
  args: { cursor?: string; limit?: number },
  defLimit: number,
  query: Record<string, QueryValue>,
  signal: AbortSignal,
): Promise<Page<T>> {
  const c = decodeCursor<{ c?: string | number }>(args.cursor, kind);
  const limit = args.limit ?? defLimit;
  const { items, meta } = await list<T>(path, { query: { ...query, cursor: c?.c, limit }, signal });
  const next = meta.next_cursor;
  const hasMore = (typeof next === "string" && next !== "") || (typeof next === "number" && next > 0);
  const total = typeof meta.total === "number" ? meta.total : undefined;
  return {
    items,
    has_more: hasMore,
    ...(hasMore ? { next_cursor: encodeCursor({ k: kind, c: next as string | number }) } : {}),
    ...(total !== undefined ? { total } : {}),
  };
}

/** Drop undefined keys so a PATCH body carries only what the model set. */
export function defined<T extends Record<string, unknown>>(o: T): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined) out[k] = v;
  return out as Partial<T>;
}

/** Pick fields from a wire object (keeps output small and stable). */
export function pick<T extends Record<string, unknown>>(o: T | undefined | null, keys: readonly string[]): Record<string, unknown> {
  if (!o) return {};
  const out: Record<string, unknown> = {};
  for (const k of keys) if (o[k] !== undefined) out[k] = o[k];
  return out;
}
