/**
 * api/process-pending.ts
 *
 * Called by GitHub Action every 5 minutes.
 * Processes any pending check-in/out requests that are ready.
 *
 * Protected by a simple shared secret to prevent unauthorized calls.
 */

import type { VercelRequest, VercelResponse } from "@vercel/node";
import { claimCheckInOut, getPendingCheckInOuts, markCheckInOutProcessed } from "../lib/db";
import { processCheckInOut } from "../lib/checkinout";
import { createHash, timingSafeEqual } from "node:crypto";

// Fails closed: an unset or empty CRON_SECRET rejects every request.
function isAuthorizedCron(
  header: string | string[] | undefined,
  expected: string | undefined
): boolean {
  if (typeof expected !== "string" || expected.length === 0) return false;
  if (typeof header !== "string" || header.length === 0) return false;
  const a = createHash("sha256").update(header).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

export default async function handler(
  req: VercelRequest,
  res: VercelResponse
): Promise<void> {
  if (req.method !== "POST") {
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  if (!isAuthorizedCron(req.headers["x-cron-secret"], process.env.CRON_SECRET)) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  try {
    const pending = await getPendingCheckInOuts();
    console.log(`[ProcessPending] Found ${pending.length} pending check-in/out requests`);

    let processed = 0;
    let failed = 0;
    let skipped = 0;

    for (const item of pending) {
      if (!(await claimCheckInOut(item.id, "pending"))) {
        console.log(`[ProcessPending] ${item.id} already claimed by another run — skipping`);
        skipped++;
        continue;
      }
      try {
        await processCheckInOut(item);
        await markCheckInOutProcessed(item.id, "processed");
        processed++;
      } catch (err) {
        console.error(`[ProcessPending] Failed to process ${item.id}:`, err);
        await markCheckInOutProcessed(item.id, "failed");
        failed++;
      }
    }

    console.log(`[ProcessPending] Done: ${processed} processed, ${failed} failed, ${skipped} skipped`);
    res.status(200).json({ status: "ok", processed, failed, skipped });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[ProcessPending] Error:", msg);
    res.status(500).json({ error: msg });
  }
}
