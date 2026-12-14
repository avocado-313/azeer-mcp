import { RESUME, type Resumption } from "./shape.js";

/**
 * The result budget: no tool result is longer than `maxResultChars`.
 *
 * Every result stays in the model's context for the rest of the conversation,
 * and per-field limits alone do not bound a page (100 messages of 4,000
 * characters each is 400,000 characters). A list that does not fit is cut to
 * the items that do, in reading order, marked `page_shortened`, and continues
 * with `next_cursor` from exactly where it stopped. A list that cannot be
 * continued (it has no pages) says how many items it left out. Anything else is returned whole:
 * its strings are already limited, and cutting it would change its shape.
 */

export interface FitResult {
  /** The result to send. */
  data: unknown;
  /** Its JSON length. */
  chars: number;
  /** Set when a list was cut: how many of its items were kept. */
  cut?: { kept: number; of: number };
  /** Set when the result is over budget and nothing in it can be cut. */
  oversize?: true;
}

type Json = Record<string, unknown>;

export function fitResult(data: unknown, resume: Resumption | undefined, maxChars: number): FitResult {
  const text = JSON.stringify(data);
  if (text.length <= maxChars) return { data, chars: text.length };
  if (!isList(data) || data.items.length <= 1) return { data, chars: text.length, oversize: true };

  const items = data.items;
  const frame = (kept: number): Json =>
    resume
      ? { ...data, items: [], has_more: true, next_cursor: resume.after(kept), page_shortened: true }
      : { ...data, items: [], omitted_items: items.length - kept, omitted_hint: "Narrow the request (filters, search) to see the rest." };

  // Reading order decides which end is kept; measure the items in that order.
  const ordered = resume?.order === "last_to_first" ? [...items].reverse() : items;
  // The frame's cursor grows at most by a digit or two with `kept`; measure it at its longest.
  let used = JSON.stringify(frame(items.length)).length;
  let kept = 0;
  for (const item of ordered) {
    const cost = JSON.stringify(item).length + (kept > 0 ? 1 : 0);
    // Always keep one item, so a page that is cut still moves the reader forward.
    if (kept > 0 && used + cost > maxChars) break;
    used += cost;
    kept++;
  }

  const keptItems = resume?.order === "last_to_first" ? items.slice(items.length - kept) : items.slice(0, kept);
  const fitted = { ...frame(kept), items: keptItems };
  return { data: fitted, chars: JSON.stringify(fitted).length, cut: { kept, of: items.length } };
}

function isList(v: unknown): v is Json & { items: unknown[] } {
  return v !== null && typeof v === "object" && !Array.isArray(v) && Array.isArray((v as Json).items);
}

/** The resumption a handler attached to its page, if any. */
export function resumptionOf(data: unknown): Resumption | undefined {
  return data !== null && typeof data === "object" ? (data as { [RESUME]?: Resumption })[RESUME] : undefined;
}
