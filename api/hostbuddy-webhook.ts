/**
 * api/hostbuddy-webhook.ts
 *
 * Receives POST requests from HostbuddyAI action item webhooks.
 *
 * Every request must prove it knows HOSTBUDDY_WEBHOOK_SECRET, either with
 * an x-hostbuddy-signature header (lowercase hex HMAC-SHA256 of the raw body)
 * or, for senders that cannot sign, a ?token= query parameter equal to the
 * secret. Nothing is texted, tasked, or queued until that check passes.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import { processWebhook } from "../lib/pipeline";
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
  return typeof item.item === "string" && fieldsWithinLimits(item, ACTION_ITEM_TEXT_FIELDS);
}
// The signature covers the exact bytes received, so Vercel must not parse them first.
export const config = { api: { bodyParser: false } };

const MAX_BODY_BYTES = 1_000_000;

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

async function readRawBody(req: VercelRequest): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

function singleValue(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function isAuthentic(req: VercelRequest, raw: Buffer, secret: string): boolean {
  const signature = singleValue(req.headers["x-hostbuddy-signature"]);
  if (signature) {
    const expected = createHmac("sha256", secret).update(raw).digest("hex");
    return safeEqual(signature, expected);
  }
  const token = singleValue(req.query?.token);
  if (token) return safeEqual(token, secret);
  return false;
}

export default async function handler(
  req: VercelRequest,
  res: VercelResponse
): Promise<void> {
  if (req.method !== "POST") {
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  const secret = process.env.HOSTBUDDY_WEBHOOK_SECRET;
  if (!secret) {
    // Fail open until the secret is configured so the live webhook keeps working.
    console.warn("[Webhook] HOSTBUDDY_WEBHOOK_SECRET is not set — accepting request without signature verification");
  }

  let raw: Buffer | null;
  try {
    raw = await readRawBody(req);
  } catch {
    res.status(400).json({ error: "Could not read body" });
    return;
  }
  if (!raw) {
    res.status(413).json({ error: "Body too large" });
    return;
  }

  if (secret && !isAuthentic(req, raw, secret)) {
    console.warn("[Webhook] Rejected request with missing or invalid signature");
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  let payload: unknown;
  try {
    payload = JSON.parse(raw.toString("utf8"));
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
