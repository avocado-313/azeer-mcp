/**
 * Shields Azeer from credential spraying through this server.
 *
 * Core counts unknown keys per client IP, and every call from here arrives
 * from this server's pods: without a guard, one client trying random keys
 * would get the pods refused by core for every user. So, per replica:
 *  - a credential core just refused is answered from memory for a minute,
 *    without asking core again;
 *  - a client (Cloudflare's client IP, else the socket peer) with too many
 *    refused credentials in a minute is turned away before reaching core.
 */
const REFUSED_TTL_MS = 60_000;
const WINDOW_MS = 60_000;
const MAX_FAILURES_PER_WINDOW = 20;
const MAX_ENTRIES = 50_000;

const refused = new Map<string, number>();
const failures = new Map<string, { start: number; count: number }>();

function bound<K, V>(m: Map<K, V>): void {
  if (m.size < MAX_ENTRIES) return;
  // Maps iterate in insertion order: drop the oldest tenth.
  let n = Math.ceil(MAX_ENTRIES / 10);
  for (const k of m.keys()) {
    m.delete(k);
    if (--n <= 0) break;
  }
}

/** Seconds the client must wait, or 0 when it may try. */
export function clientBlockedFor(client: string, now = Date.now()): number {
  const f = failures.get(client);
  if (!f || now - f.start >= WINDOW_MS || f.count < MAX_FAILURES_PER_WINDOW) return 0;
  return Math.max(1, Math.ceil((f.start + WINDOW_MS - now) / 1000));
}

/** True when core refused this credential within the last minute. */
export function recentlyRefused(fingerprint: string, now = Date.now()): boolean {
  const until = refused.get(fingerprint);
  if (until === undefined) return false;
  if (until > now) return true;
  refused.delete(fingerprint);
  return false;
}

/** Record a refused credential from a client. */
export function recordRefusal(client: string, fingerprint: string | undefined, now = Date.now()): void {
  if (fingerprint) {
    bound(refused);
    refused.set(fingerprint, now + REFUSED_TTL_MS);
  }
  const f = failures.get(client);
  if (!f || now - f.start >= WINDOW_MS) {
    bound(failures);
    failures.set(client, { start: now, count: 1 });
  } else {
    f.count++;
  }
}

/** Test helper. */
export function resetAuthGuardForTests(): void {
  refused.clear();
  failures.clear();
}
