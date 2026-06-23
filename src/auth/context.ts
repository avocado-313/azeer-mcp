import { AsyncLocalStorage } from "node:async_hooks";
import { AzeerToolError } from "../util/errors.js";

/**
 * The per-call auth context. Under stdio there is a single token for the whole
 * process; under http each request carries its own token. AsyncLocalStorage
 * lets the same tool/client code transparently pick up the right credential.
 */
export interface AuthContext {
  token: string;
}

const storage = new AsyncLocalStorage<AuthContext>();

/**
 * Process-wide fallback token for stdio, where the single env credential applies
 * to every request and message handlers run outside any runWithAuth() scope.
 * HTTP never sets this; it scopes each request via runWithAuth().
 */
let processToken: string | undefined;

export function setProcessToken(token: string): void {
  processToken = token;
}

export function runWithAuth<T>(ctx: AuthContext, fn: () => T): T {
  return storage.run(ctx, fn);
}

/** Retrieve the active token (per-request, then process fallback), or throw unauthorized. */
export function requireToken(): string {
  const token = storage.getStore()?.token ?? processToken;
  if (!token) {
    throw new AzeerToolError("unauthorized", "No Azeer API key present for this request.");
  }
  return token;
}
