/**
 * api/issues.ts
 *
 * Returns one page of issue records + metrics for that page as JSON.
 * Used by the dashboard page.
 *
 * GET ?limit=1..50&cursor=<id of last row on the previous page>
 * → { metrics, issues, nextCursor }
 */

import type { VercelRequest, VercelResponse } from "@vercel/node";
import { getIssuesPage, buildMetrics, MAX_ISSUE_PAGE_SIZE } from "../lib/db";
import { isStaffRequest } from "../lib/staff-auth";

const MAX_CURSOR_CHARS = 200;

function firstParam(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export default async function handler(
  req: VercelRequest,
  res: VercelResponse
): Promise<void> {
  // Staff-only: checks Authorization: Bearer DASHBOARD_STAFF_TOKEN (fail-open with a warning while it is unset).
  if (!isStaffRequest(req)) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  if (req.method !== "GET") {
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  const rawLimit = firstParam(req.query?.limit);
  let limit = MAX_ISSUE_PAGE_SIZE;
  if (rawLimit !== undefined && rawLimit !== "") {
    const parsed = Number(rawLimit);
    if (!Number.isInteger(parsed) || parsed < 1) {
      res.status(400).json({ error: "limit must be a positive integer" });
      return;
    }
    limit = Math.min(parsed, MAX_ISSUE_PAGE_SIZE);
  }

  const rawCursor = firstParam(req.query?.cursor);
  const cursor = rawCursor ? rawCursor : null;
  if (cursor && cursor.length > MAX_CURSOR_CHARS) {
    res.status(400).json({ error: "Invalid cursor" });
    return;
  }

  try {
    const { issues, nextCursor } = await getIssuesPage(limit, cursor);
    const metrics = buildMetrics(issues);
    res.status(200).json({ metrics, issues, nextCursor });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[Issues API] Error:", msg);
    res.status(500).json({ error: msg });
  }
}
