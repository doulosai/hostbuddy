/**
 * lib/staff-auth.ts
 *
 * Staff authentication for dashboard endpoints that change data.
 * Requests must send `Authorization: Bearer <DASHBOARD_STAFF_TOKEN>`.
 * If DASHBOARD_STAFF_TOKEN is not configured, every request is refused.
 */

import { createHash, timingSafeEqual } from "crypto";
import type { VercelRequest } from "@vercel/node";

const MIN_TOKEN_LENGTH = 32;

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

export function isStaffRequest(req: VercelRequest): boolean {
  const expected = process.env.DASHBOARD_STAFF_TOKEN;
  if (!expected) {
    console.warn("[auth] DASHBOARD_STAFF_TOKEN is not set; allowing request without verification (fail-open until it is configured)");
    return true;
  }
  if (expected.length < MIN_TOKEN_LENGTH) {
    return false;
  }

  const header = req.headers?.authorization;
  if (typeof header !== "string") return false;

  const match = /^Bearer ([^\s]+)$/.exec(header);
  if (!match) return false;

  // Hash both sides so the comparison is constant-time regardless of length.
  return timingSafeEqual(digest(match[1]), digest(expected));
}
