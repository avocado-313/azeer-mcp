import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { loadConfig } from "../config.js";
import { AzeerToolError } from "../util/errors.js";

/**
 * Confirmation before a high-impact action (submitting a broadcast, deleting
 * a tag or field, blocking a contact, deleting a webhook).
 *
 * The first call returns a preview and a confirm_token; the action runs only
 * when the same tool is called again with the same arguments and that token.
 * The token is an HMAC over the credential fingerprint, the tool, a hash of
 * the arguments (without confirm_token) and an expiry, so it cannot be
 * reused for another caller, tool or set of arguments, and lapses after five
 * minutes. Clients that support elicitation ask the person directly instead.
 */
const TTL_MS = 5 * 60_000;
const config = loadConfig();
// stdio: a per-process secret is enough (one process, one caller).
const secret = config.confirmSecret ?? randomBytes(32).toString("hex");

/** Canonical JSON (sorted keys) so argument order never changes the hash. */
export function canonical(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
    .join(",")}}`;
}

function argsHash(args: Record<string, unknown>): string {
  const { confirm_token: _ignored, ...rest } = args;
  return createHash("sha256").update(canonical(rest)).digest("base64url");
}

function mac(fp: string, tool: string, hash: string, exp: number): string {
  return createHmac("sha256", secret).update(`${fp}\n${tool}\n${hash}\n${exp}`).digest("base64url");
}

export function issueConfirmToken(fp: string, tool: string, args: Record<string, unknown>, now = Date.now()): {
  token: string;
  expiresAt: string;
} {
  const exp = now + TTL_MS;
  return { token: `${exp}.${mac(fp, tool, argsHash(args), exp)}`, expiresAt: new Date(exp).toISOString() };
}

/** Throws confirmation_invalid unless token matches this caller, tool and arguments. */
export function verifyConfirmToken(
  fp: string,
  tool: string,
  args: Record<string, unknown>,
  token: string,
  now = Date.now(),
): void {
  const [expStr, sig] = token.split(".");
  const exp = Number(expStr);
  if (!sig || !Number.isFinite(exp)) {
    throw new AzeerToolError("confirmation_invalid", "The confirm_token is malformed. Call the tool again without it.");
  }
  if (now > exp) {
    throw new AzeerToolError("confirmation_invalid", "The confirm_token expired. Call the tool again without it.");
  }
  const want = Buffer.from(mac(fp, tool, argsHash(args), exp));
  const got = Buffer.from(sig);
  if (want.length !== got.length || !timingSafeEqual(want, got)) {
    throw new AzeerToolError(
      "confirmation_invalid",
      "The confirm_token does not match these arguments. Call the tool again without it to get a new preview.",
    );
  }
}
