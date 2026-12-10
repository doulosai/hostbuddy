/**
 * api/quo-webhook.ts
 *
 * Receives incoming SMS messages from Quo (OpenPhone).
 * Handles Ryan/Amanda replies to early check-in SMS — sends guest all-clear.
 *
 * POST /api/quo-webhook
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import { getOpenSameDayCheckin } from "../lib/db";
import { handleCleanerReply } from "../lib/checkinout";

// The signature covers the exact bytes received, so Vercel must not parse them first.
export const config = { api: { bodyParser: false } };

const SIGNATURE_TOLERANCE_MS = 5 * 60 * 1000;

function readRawBody(req: VercelRequest): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/**
 * Verifies the Quo (OpenPhone) `openphone-signature` header:
 * `hmac;1;<timestamp-ms>;<base64 HMAC-SHA256>` over `${timestamp}.` + raw body,
 * keyed with the base64-decoded QUO_LEGACY_SIGNING_KEY.
 */
function isValidQuoSignature(header: string | string[] | undefined, rawBody: Buffer): boolean {
  const signingKey = process.env.QUO_LEGACY_SIGNING_KEY;
  if (!signingKey) {
    // Fail-open until the signing key is configured, so live cleaner replies keep working.
    console.warn("[QuoWebhook] QUO_LEGACY_SIGNING_KEY is not set — accepting request without signature verification");
    return true;
  }
  if (typeof header !== "string") return false;

  const parts = header.trim().split(";");
  if (parts.length !== 4 || parts[0] !== "hmac" || parts[1] !== "1") return false;

  const [, , timestamp, providedDigest] = parts;
  if (!/^\d+$/.test(timestamp)) return false;
  if (Math.abs(Date.now() - Number(timestamp)) > SIGNATURE_TOLERANCE_MS) return false;

  const key = Buffer.from(signingKey, "base64");
  if (key.length === 0) return false;

  const expected = createHmac("sha256", key)
    .update(Buffer.concat([Buffer.from(`${timestamp}.`), rawBody]))
    .digest();
  const provided = Buffer.from(providedDigest, "base64");
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

/** Canonical NANP digits (11 digits, leading 1), or null if the input is not a full phone number. */
function normalizePhone(phone: unknown): string | null {
  if (typeof phone !== "string") return null;
  const digits = phone.replace(/\D/g, "");
  if (digits.length === 10) return `1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return digits;
  return null;
}

// Keywords that suggest a reply is about property readiness (estimate OR ready)
const REPLY_KEYWORDS = [
  "done", "ready", "finished", "complete", "all set", "good to go",
  "they can come", "send them", "clean", "wrapped up", "just finished",
  "all done", "we're done", "we are done", "about", "around", "hour",
  "minutes", "min", "pm", "am", "o'clock", "another", "more", "later",
  "soon", "almost", "nearly", "right now", "now"
];

export default async function handler(
  req: VercelRequest,
  res: VercelResponse
): Promise<void> {
  if (req.method !== "POST") {
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  try {
    const rawBody = await readRawBody(req);
    if (!isValidQuoSignature(req.headers["openphone-signature"], rawBody)) {
      console.warn("[QuoWebhook] Rejected request with missing or invalid signature");
      res.status(401).json({ error: "Invalid signature" });
      return;
    }

    let body: any;
    try {
      body = JSON.parse(rawBody.toString("utf8"));
    } catch {
      res.status(400).json({ error: "Invalid JSON body" });
      return;
    }
    console.log("[QuoWebhook] Incoming:", JSON.stringify(body).slice(0, 300));

    // Quo sends different payload shapes — handle both
    const messageData = body?.data?.object ?? body?.data ?? body;
    const fromPhone = messageData?.from ?? messageData?.phoneNumber ?? "";
    const rawText = messageData?.body ?? messageData?.text ?? messageData?.content ?? "";
    const messageText = (typeof rawText === "string" ? rawText : "").toLowerCase().trim();
    const direction = messageData?.direction;

    // Only process incoming messages
    if (direction !== "incoming") {
      res.status(200).json({ status: "ignored", reason: "not an incoming message" });
      return;
    }

    console.log(`[QuoWebhook] From: ${fromPhone}, Text: "${messageText}"`);

    // Check if this is from Ryan or Amanda (exact number match only)
    const ryanPhone = normalizePhone(process.env.RYAN_PHONE);
    const amandaPhone = normalizePhone(process.env.AMANDA_PHONE);
    const fromClean = normalizePhone(fromPhone);

    let contactKey: string | null = null;
    let propertyId: string | null = null;

    if (fromClean && ryanPhone && fromClean === ryanPhone) {
      contactKey = "ryan";
      propertyId = "delta-dawn";
    } else if (fromClean && amandaPhone && fromClean === amandaPhone) {
      contactKey = "amanda";
      propertyId = "legobii";
    }

    if (!contactKey || !propertyId) {
      console.log("[QuoWebhook] Message not from Ryan or Amanda — ignoring");
      res.status(200).json({ status: "ignored", reason: "unknown sender" });
      return;
    }

    // Check if message could be about property readiness
    const isReplyMessage = REPLY_KEYWORDS.some((kw) => messageText.includes(kw));

    if (!isReplyMessage) {
      console.log("[QuoWebhook] Message doesn't appear to be about readiness — ignoring");
      res.status(200).json({ status: "ignored", reason: "not a readiness message" });
      return;
    }

    // Find the open same-day early check-in for their property
    const pending = await getOpenSameDayCheckin(propertyId);

    if (!pending) {
      console.log(`[QuoWebhook] No open same-day check-in found for ${propertyId}`);
      res.status(200).json({ status: "ignored", reason: "no open check-in found" });
      return;
    }

    console.log(`[QuoWebhook] Found open check-in for ${pending.guest_name} — processing reply`);

    // Handle the reply — update lock, message guest, SMS business if fee
    await handleCleanerReply(messageText, fromPhone, pending);

    res.status(200).json({ status: "ok", handled: pending.guest_name });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[QuoWebhook] Error:", msg);
    res.status(500).json({ error: msg });
  }
}
