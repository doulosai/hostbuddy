/**
 * lib/staff-auth.ts
 *
 * Gate for staff-only endpoints (the operations dashboard and its API).
 * A request is staff only when its `x-staff-secret` header exactly matches
 * the STAFF_API_SECRET environment variable. An unset or empty secret
 * refuses every request.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import type { VercelRequest, VercelResponse } from "@vercel/node";

export const STAFF_SECRET_HEADER = "x-staff-secret";

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

export function isStaffRequest(req: VercelRequest): boolean {
  const expected = process.env.STAFF_API_SECRET;
  if (typeof expected !== "string" || expected.length === 0) return false;

  const provided = req.headers?.[STAFF_SECRET_HEADER];
  if (typeof provided !== "string" || provided.length === 0) return false;

  return timingSafeEqual(digest(provided), digest(expected));
}

/** Sends 401 and returns false unless the request carries the staff secret. */
export function requireStaff(req: VercelRequest, res: VercelResponse): boolean {
  if (isStaffRequest(req)) return true;
  res.status(401).json({ error: "Unauthorized" });
  return false;
}
