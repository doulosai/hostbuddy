/**
 * api/hostbuddy-webhook.ts
 *
 * Receives POST requests from HostbuddyAI action item webhooks.
 */

import { createHash, timingSafeEqual } from "crypto";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import { processWebhook } from "../lib/pipeline";
import type { HostbuddyPayload } from "../lib/types";

// Each action item can trigger a billed Claude call, so bound the payload.
const MAX_ACTION_ITEMS = 10;
const MAX_FIELD_LENGTH = 2000;

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function hasWebhookSecret(req: VercelRequest): boolean {
  const expected = process.env.HOSTBUDDY_WEBHOOK_SECRET;
  if (!expected) return false;
  const presented = req.headers["x-hostbuddy-secret"];
  if (typeof presented !== "string" || !presented) return false;
  return timingSafeEqual(digest(presented), digest(expected));
}

function validActionItem(item: unknown): boolean {
  if (!item || typeof item !== "object") return false;
  const fields = item as Record<string, unknown>;
  if (typeof fields.item !== "string") return false;
  return Object.values(fields).every(
    (value) =>
      value == null ||
      typeof value === "number" ||
      typeof value === "boolean" ||
      (typeof value === "string" && value.length <= MAX_FIELD_LENGTH)
  );
}

function validatePayload(body: unknown): body is HostbuddyPayload {
  if (!body || typeof body !== "object") return false;
  const b = body as Record<string, unknown>;
  return (
    typeof b.hook_id === "string" &&
    typeof b.hook_type === "string" &&
    Array.isArray(b.action_items) &&
    b.action_items.length > 0 &&
    b.action_items.length <= MAX_ACTION_ITEMS &&
    b.action_items.every(validActionItem)
  );
}

export default async function handler(
  req: VercelRequest,
  res: VercelResponse
): Promise<void> {
  if (req.method !== "POST") {
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  if (!hasWebhookSecret(req)) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  let payload: unknown;
  try {
    payload = typeof req.body === "string" ? JSON.parse(req.body) : req.body;
  } catch {
    res.status(400).json({ error: "Invalid JSON body" });
    return;
  }

  if (!validatePayload(payload)) {
    console.error("[Webhook] Invalid payload:", JSON.stringify(payload).slice(0, 200));
    res.status(400).json({ error: "Invalid payload shape" });
    return;
  }

  try {
    const results = await processWebhook(payload);
    const acted = results.filter((r) => !r.skipped).length;
    const skipped = results.filter((r) => r.skipped).length;
    console.log(`[Webhook] Done: ${acted} acted, ${skipped} skipped`);
    res.status(200).json({ status: "ok", acted, skipped });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[Webhook] Error:", msg);
    res.status(200).json({ status: "error", message: msg });
  }
}
