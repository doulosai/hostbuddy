/**
 * lib/dashboardAuth.ts
 *
 * Operator check for the dashboard API. The caller must send header
 * `x-dashboard-secret` equal to the DASHBOARD_SECRET env var. Fails closed
 * when DASHBOARD_SECRET is unset or empty.
 */

import { createHash, timingSafeEqual } from "crypto";
import type { VercelRequest, VercelResponse } from "@vercel/node";

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

export function isDashboardOperator(req: VercelRequest): boolean {
  const expected = process.env.DASHBOARD_SECRET;
  if (!expected) return false;

  const provided = req.headers["x-dashboard-secret"];
  if (typeof provided !== "string" || provided.length === 0) return false;

  return timingSafeEqual(digest(provided), digest(expected));
}

/** Sends 401 and returns false when the caller is not an operator. */
export function requireDashboardOperator(
  req: VercelRequest,
  res: VercelResponse
): boolean {
  if (isDashboardOperator(req)) return true;
  res.status(401).json({ error: "Unauthorized" });
  return false;
}
