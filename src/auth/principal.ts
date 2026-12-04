import { single } from "../azeer/client.js";
import { requireAuth } from "./context.js";

/**
 * Who a credential acts as, from GET /v2/api-keys/me:
 *
 *  - actor_type api_key: an API key, acting for the workspace with its scopes;
 *  - actor_type delegated: a member's connection (Claude, Codex), acting as
 *    that member with their role, capped by the approved scopes.
 *
 * effective_scopes is what the caller can really use (for a member, the
 * scopes their role allows). Tools are offered from it. Core enforces every
 * check again on each call; this only keeps the model from seeing tools it
 * cannot use.
 */
export interface Principal {
  actorType: "api_key" | "delegated";
  businessId: string;
  businessName?: string;
  name: string;
  scopes: string[];
  effectiveScopes: string[];
  rateLimitPs?: number;
  expiresAt?: string;
  user?: { id: number; name: string; email?: string };
  app?: string;
}

interface MeWire {
  id: string;
  business_id: string;
  name: string;
  status: string;
  scopes: string[] | null;
  effective_scopes?: string[] | null;
  actor_type?: string;
  rate_limit_ps?: number;
  expires_at?: string | null;
  connection?: {
    app?: { name?: string };
    user?: { id: number; name: string; email?: string };
    business_name?: string;
  } | null;
}

const TTL_MS = 60_000;
const MAX = 20_000;
const cache = new Map<string, { at: number; p: Principal }>();
const inflight = new Map<string, Promise<Principal>>();

/** The active caller's principal (cached 60 s per credential). */
export async function resolvePrincipal(signal?: AbortSignal): Promise<Principal> {
  const auth = requireAuth();
  if (auth.principal) return auth.principal;
  const fp = auth.credential.fingerprint;
  const hit = cache.get(fp);
  if (hit && Date.now() - hit.at < TTL_MS) {
    auth.principal = hit.p;
    return hit.p;
  }
  let p = inflight.get(fp);
  if (!p) {
    p = fetchPrincipal(signal).finally(() => inflight.delete(fp));
    inflight.set(fp, p);
  }
  const principal = await p;
  if (cache.size >= MAX) cache.clear();
  cache.set(fp, { at: Date.now(), p: principal });
  auth.principal = principal;
  return principal;
}

async function fetchPrincipal(signal?: AbortSignal): Promise<Principal> {
  const me = await single<MeWire>("/v2/api-keys/me", { signal });
  const scopes = me.scopes ?? [];
  return {
    actorType: me.actor_type === "delegated" ? "delegated" : "api_key",
    businessId: me.business_id,
    businessName: me.connection?.business_name,
    name: me.name,
    scopes,
    effectiveScopes: me.effective_scopes ?? scopes,
    rateLimitPs: me.rate_limit_ps,
    expiresAt: me.expires_at ?? undefined,
    user: me.connection?.user,
    app: me.connection?.app?.name,
  };
}

/** Test helper. */
export function resetPrincipalCacheForTests(): void {
  cache.clear();
  inflight.clear();
}
