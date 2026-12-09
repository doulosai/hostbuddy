/**
 * api/delete-issue.ts
 * DELETE /api/delete-issue?id=xxx
 * Requires Authorization: Bearer <operator token> (see lib/operators.ts).
 */

import type { VercelRequest, VercelResponse } from "@vercel/node";
import { deleteIssueForProperties } from "../lib/db";
import { authenticateOperator } from "../lib/operators";

export default async function handler(
  req: VercelRequest,
  res: VercelResponse
): Promise<void> {
  if (req.method !== "DELETE") {
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  const operator = authenticateOperator(req.headers.authorization);
  if (!operator) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const id = req.query.id;
  if (typeof id !== "string" || !id) {
    res.status(400).json({ error: "Missing or ambiguous id" });
    return;
  }

  try {
    const result = await deleteIssueForProperties(id, operator.propertyIds);
    switch (result) {
      case "deleted":
        res.status(200).json({ status: "ok", deleted: id });
        return;
      case "forbidden":
        res.status(403).json({ error: "Forbidden" });
        return;
      case "not_found":
        res.status(404).json({ error: "Issue not found" });
        return;
      default:
        res.status(500).json({ error: "Delete failed" });
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[Delete] Error:", msg);
    res.status(500).json({ error: msg });
  }
}
