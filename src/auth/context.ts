import { AsyncLocalStorage } from "node:async_hooks";
import { AzeerToolError } from "../util/errors.js";
import type { Credential } from "./credential.js";
import type { Principal } from "./principal.js";

/**
 * The per-call auth context. Under stdio there is one credential for the
 * whole process; under http each request carries its own. AsyncLocalStorage
 * lets the same tool/client code pick up the right credential with no
 * cross-tenant leakage.
 */
export interface AuthContext {
  credential: Credential;
  /** Who the credential acts as (GET /v2/api-keys/me), once resolved. */
  principal?: Principal;
}

const storage = new AsyncLocalStorage<AuthContext>();

/** stdio: the process-wide context (handlers run outside runWithAuth). */
let processContext: AuthContext | undefined;

export function setProcessAuth(ctx: AuthContext | undefined): void {
  processContext = ctx;
}

export function runWithAuth<T>(ctx: AuthContext, fn: () => T): T {
  return storage.run(ctx, fn);
}

export function currentAuth(): AuthContext | undefined {
  return storage.getStore() ?? processContext;
}

/** The active auth context, or an unauthorized tool error. */
export function requireAuth(): AuthContext {
  const ctx = currentAuth();
  if (!ctx) throw new AzeerToolError("unauthorized", "No Azeer credential is present for this request.");
  return ctx;
}
