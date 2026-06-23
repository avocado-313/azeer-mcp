import { loadConfig } from "../config.js";
import { AzeerToolError } from "./errors.js";

/**
 * A tiny in-memory token-bucket rate limiter, keyed per caller token, to shield
 * the Azeer API from runaway tool loops. This is a best-effort guard for a
 * single process; core enforces its own authoritative limits.
 */
interface Bucket {
  tokens: number;
  lastRefill: number;
}

const config = loadConfig();
const CAPACITY = config.rateLimitRps;
const REFILL_PER_MS = config.rateLimitRps / 1000;
const buckets = new Map<string, Bucket>();

export function checkRateLimit(key: string, now = Date.now()): void {
  let bucket = buckets.get(key);
  if (!bucket) {
    bucket = { tokens: CAPACITY, lastRefill: now };
    buckets.set(key, bucket);
  }
  const elapsed = now - bucket.lastRefill;
  bucket.tokens = Math.min(CAPACITY, bucket.tokens + elapsed * REFILL_PER_MS);
  bucket.lastRefill = now;

  if (bucket.tokens < 1) {
    const waitMs = (1 - bucket.tokens) / REFILL_PER_MS;
    throw new AzeerToolError("rate_limited", "Local rate limit exceeded; slow down tool calls.", {
      retryAfterSeconds: Math.ceil(waitMs / 1000),
    });
  }
  bucket.tokens -= 1;
}

/** Test helper. */
export function resetRateLimiterForTests(): void {
  buckets.clear();
}
