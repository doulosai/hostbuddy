/**
 * api/hostbuddy-webhook.ts
 *
 * Receives POST requests from HostbuddyAI action item webhooks.
 *
 * Requests must carry `x-hostbuddy-signature`: the lowercase hex
 * HMAC-SHA256 of the request body keyed with HOSTBUDDY_WEBHOOK_SECRET.
 */

import type { VercelRequest, VercelResponse } from "@vercel/node";
import { processWebhook } from "../lib/pipeline";
import { rawBodyText, verifyHmacSignature } from "../lib/auth";
import type { HostbuddyPayload } from "../lib/types";

function validatePayload(body: unknown): body is HostbuddyPayload {
  if (!body || typeof body !== "object") return false;
  const b = body as Record<string, unknown>;
  return (
    typeof b.hook_id === "string" &&
    typeof b.hook_type === "string" &&
    Array.isArray(b.action_items) &&
    b.action_items.length > 0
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

  const raw = rawBodyText(req.body);
  if (
    raw === null ||
    !verifyHmacSignature(raw, req.headers?.["x-hostbuddy-signature"], "HOSTBUDDY_WEBHOOK_SECRET")
  ) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  // Parse the verified text so the payload acted on is exactly what was signed.
  let payload: unknown;
  try {
    payload = JSON.parse(raw);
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
