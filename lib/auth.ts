/**
 * lib/auth.ts
 *
 * Shared-secret checks for inbound webhooks and cron calls.
 * Every check fails closed when the server-side secret is unset or empty.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

function firstHeader(value: string | string[] | undefined): string | null {
  if (Array.isArray(value)) return value.length === 1 ? value[0] : null;
  return typeof value === "string" ? value : null;
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/**
 * Returns the exact body text that was signed, or null when the request body
 * has a shape we cannot sign deterministically.
 */
export function rawBodyText(body: unknown): string | null {
  if (typeof body === "string") return body;
  if (Buffer.isBuffer(body)) return body.toString("utf8");
  if (body && typeof body === "object") return JSON.stringify(body);
  return null;
}

/**
 * Verifies a lowercase hex HMAC-SHA256 of `raw` keyed with the secret in
 * `secretEnvVar`. The secret is read on every call.
 */
export function verifyHmacSignature(
  raw: string,
  signatureHeader: string | string[] | undefined,
  secretEnvVar: string
): boolean {
  const secret = process.env[secretEnvVar];
  if (!secret) return false;
  const provided = firstHeader(signatureHeader);
  if (!provided) return false;
  const expected = createHmac("sha256", secret).update(raw, "utf8").digest("hex");
  return safeEqual(provided, expected);
}

/** Constant-time comparison of a header against a shared secret env var. */
export function verifySharedSecret(
  header: string | string[] | undefined,
  secretEnvVar: string
): boolean {
  const secret = process.env[secretEnvVar];
  if (!secret) return false;
  const provided = firstHeader(header);
  if (!provided) return false;
  return safeEqual(provided, secret);
}
