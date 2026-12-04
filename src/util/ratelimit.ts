import { loadConfig } from "../config.js";
import { AzeerToolError } from "./errors.js";

/**
 * A small in-memory token bucket per credential, to stop a runaway tool loop
 * before it reaches the API. It is sized from the key's own rate limit when
 * known (GET /v2/api-keys/me), else RATE_LIMIT_RPS; core's per-key limit is
 * the authority and its 429 still reaches the model with retry_after.
 */
interface Bucket {
  tokens: number;
  capacity: number;
  lastRefill: number;
  lastUsed: number;
}

const config = loadConfig();
const buckets = new Map<string, Bucket>();
const IDLE_MS = 10 * 60_000;
const MAX_BUCKETS = 50_000;

export function checkRateLimit(key: string, perSecond = config.rateLimitRps, now = Date.now()): void {
  const capacity = Math.max(1, Math.min(perSecond, config.rateLimitRps * 10));
  let bucket = buckets.get(key);
  if (!bucket) {
    if (buckets.size >= MAX_BUCKETS) sweep(now);
    bucket = { tokens: capacity, capacity, lastRefill: now, lastUsed: now };
    buckets.set(key, bucket);
  }
  bucket.capacity = capacity;
  const refillPerMs = capacity / 1000;
  bucket.tokens = Math.min(capacity, bucket.tokens + (now - bucket.lastRefill) * refillPerMs);
  bucket.lastRefill = now;
  bucket.lastUsed = now;
  if (bucket.tokens < 1) {
    const waitMs = (1 - bucket.tokens) / refillPerMs;
    throw new AzeerToolError("rate_limited", "Too many tool calls; slow down.", {
      retryAfterSeconds: Math.max(1, Math.ceil(waitMs / 1000)),
    });
  }
  bucket.tokens -= 1;
}

function sweep(now: number): void {
  for (const [k, b] of buckets) if (now - b.lastUsed > IDLE_MS) buckets.delete(k);
}

/** Test helper. */
export function resetRateLimiterForTests(): void {
  buckets.clear();
}
