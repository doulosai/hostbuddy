/**
 * api/hostbuddy-webhook.ts
 *
 * Receives POST requests from HostbuddyAI action item webhooks.
 */

import type { VercelRequest, VercelResponse } from "@vercel/node";
import { processWebhook } from "../lib/pipeline";
import { PendingBacklogFullError } from "../lib/db";
import type { HostbuddyPayload } from "../lib/types";

export const MAX_ACTION_ITEMS = 20;
export const MAX_ITEM_CHARS = 4000;
const MAX_FIELD_CHARS = 500;
const SHORT_ITEM_FIELDS = [
  "id", "status", "category", "guest_name", "reservation_id",
  "conversation_id", "property_name", "property_alias", "created_at_utc",
];

function validActionItem(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const a = value as Record<string, unknown>;
  if (typeof a.item !== "string" || a.item.length > MAX_ITEM_CHARS) return false;
  return SHORT_ITEM_FIELDS.every((field) => {
    const v = a[field];
    return v == null || (typeof v === "string" && v.length <= MAX_FIELD_CHARS);
  });
}

function validatePayload(body: unknown): body is HostbuddyPayload {
  if (!body || typeof body !== "object") return false;
  const b = body as Record<string, unknown>;
  return (
    typeof b.hook_id === "string" &&
    b.hook_id.length <= MAX_FIELD_CHARS &&
    typeof b.hook_type === "string" &&
    b.hook_type.length <= MAX_FIELD_CHARS &&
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
    if (err instanceof PendingBacklogFullError) {
      console.error("[Webhook] Refused: check-in/out backlog is full");
      res.status(429).json({ error: "Too many pending check-in/out requests" });
      return;
    }
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[Webhook] Error:", msg);
    res.status(200).json({ status: "error", message: msg });
  }
}
