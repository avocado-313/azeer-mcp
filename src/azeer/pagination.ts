/**
 * Azeer is inconsistent about pagination: v1 list endpoints use `page`+`limit`
 * and return `{total, page, limit, total_pages}`, while v2 endpoints use
 * `offset`+`limit` and return `{limit, offset, sort}`. Every list tool funnels
 * through here so callers always see one envelope.
 */

export const DEFAULT_LIMIT = 20;
export const MAX_LIMIT = 100;

export interface NormalizedPage<T> {
  items: T[];
  page: number;
  limit: number;
  total?: number;
  total_pages?: number;
  has_more: boolean;
}

/** Clamp a requested limit into the allowed range. */
export function clampLimit(limit: number | undefined): number {
  if (!limit || limit < 1) return DEFAULT_LIMIT;
  return Math.min(limit, MAX_LIMIT);
}

interface V1Meta {
  total?: number;
  page?: number;
  limit?: number;
  total_pages?: number;
}

interface V1Envelope<T> {
  data?: T[];
  meta?: V1Meta;
}

/** Normalize a v1 `{success, data, meta}` envelope. */
export function normalizeV1<T>(env: V1Envelope<T>, requestedPage: number, requestedLimit: number): NormalizedPage<T> {
  const items = env.data ?? [];
  const page = env.meta?.page ?? requestedPage;
  const limit = env.meta?.limit ?? requestedLimit;
  const total = env.meta?.total;
  const totalPages = env.meta?.total_pages ?? (total !== undefined ? Math.ceil(total / Math.max(limit, 1)) : undefined);
  const hasMore = totalPages !== undefined ? page < totalPages : items.length >= limit;
  return { items, page, limit, total, total_pages: totalPages, has_more: hasMore };
}

interface V2Meta {
  limit?: number;
  offset?: number;
}

interface V2Envelope<T> {
  data?: T[];
  meta?: V2Meta;
}

/** Normalize a v2 `{data, meta:{limit, offset}}` envelope into page semantics. */
export function normalizeV2<T>(env: V2Envelope<T>, requestedPage: number, requestedLimit: number): NormalizedPage<T> {
  const items = env.data ?? [];
  const limit = env.meta?.limit ?? requestedLimit;
  const offset = env.meta?.offset ?? (requestedPage - 1) * requestedLimit;
  const page = Math.floor(offset / Math.max(limit, 1)) + 1;
  // v2 gives no total; infer "more" from a full page.
  const hasMore = items.length >= limit;
  return { items, page, limit, has_more: hasMore };
}

/** Convert a 1-indexed page into an offset for v2 endpoints. */
export function pageToOffset(page: number, limit: number): number {
  return Math.max(0, (Math.max(page, 1) - 1) * limit);
}

interface PageResponseEnvelope<T> {
  data?: {
    items?: T[];
    page?: number;
    pageSize?: number;
    totalItems?: number;
    totalPages?: number;
  };
}

/**
 * Normalize core's nested PaginatedPageResponse shape
 * (`{data:{items,page,pageSize,totalItems,totalPages}}`), used by e.g.
 * `GET /v1/template/`.
 */
export function normalizePageResponse<T>(
  env: PageResponseEnvelope<T>,
  requestedPage: number,
  requestedLimit: number,
): NormalizedPage<T> {
  const d = env.data ?? {};
  const items = d.items ?? [];
  const page = d.page ?? requestedPage;
  const limit = d.pageSize ?? requestedLimit;
  const total = d.totalItems;
  const totalPages = d.totalPages ?? (total !== undefined ? Math.ceil(total / Math.max(limit, 1)) : undefined);
  const hasMore = totalPages !== undefined ? page < totalPages : items.length >= limit;
  return { items, page, limit, total, total_pages: totalPages, has_more: hasMore };
}
