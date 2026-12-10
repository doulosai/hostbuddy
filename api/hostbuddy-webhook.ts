/**
 * api/hostbuddy-webhook.ts
 *
 * Receives POST requests from HostbuddyAI action item webhooks.
 */

import type { VercelRequest, VercelResponse } from "@vercel/node";
import { processWebhook } from "../lib/pipeline";
import { isReservationId } from "../lib/hospitable";
import type { HostbuddyPayload } from "../lib/types";

const MAX_ACTION_ITEMS = 20;
const MAX_TEXT_CHARS = 2000;

const PAYLOAD_TEXT_FIELDS = ["hook_id", "hook_timestamp", "hook_type", "user_id"];
const ACTION_ITEM_TEXT_FIELDS = [
  "id", "status", "category", "item", "guest_name", "reservation_id",
  "conversation_id", "property_name", "property_alias", "created_at_utc",
];

/** Known fields must be strings (or absent); every string on the object must fit the cap. */
function fieldsWithinLimits(
  obj: Record<string, unknown>,
  textFields: string[],
  skip: string[] = []
): boolean {
  return Object.entries(obj).every(([key, value]) => {
    if (skip.includes(key)) return true;
    if (typeof value === "string") return value.length <= MAX_TEXT_CHARS;
    return !textFields.includes(key) || value == null;
  });
}

function validActionItem(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.item === "string" &&
    isReservationId(item.reservation_id) &&
    fieldsWithinLimits(item, ACTION_ITEM_TEXT_FIELDS)
  );
}

function validatePayload(body: unknown): body is HostbuddyPayload {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const b = body as Record<string, unknown>;
  return (
    typeof b.hook_id === "string" &&
    typeof b.hook_type === "string" &&
    Array.isArray(b.action_items) &&
    b.action_items.length > 0 &&
    b.action_items.length <= MAX_ACTION_ITEMS &&
    fieldsWithinLimits(b, PAYLOAD_TEXT_FIELDS, ["action_items"]) &&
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
    // Errors can carry guest thread text or upstream response bodies; keep them server-side.
    console.error("[Webhook] Error:", err);
    res.status(200).json({ status: "error", message: "Failed to process action items" });
  }
}
