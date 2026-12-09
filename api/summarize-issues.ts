/**
 * api/summarize-issues.ts
 *
 * Called by the dashboard to summarize issue clusters using Claude.
 * POST { groups: string[][] } → { labels: string[] }
 *
 * Requires the x-dashboard-secret header to match DASHBOARD_SECRET. This
 * route spends the same Anthropic key the alert pipeline uses, so payload
 * size and call rate are capped before the model is called.
 */

import Anthropic from "@anthropic-ai/sdk";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import { createHash, timingSafeEqual } from "node:crypto";

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

const MAX_GROUPS = 10;
const MAX_STRINGS_PER_GROUP = 30;
const MAX_STRING_LENGTH = 1000;
const RATE_WINDOW_MS = 60_000;
const MAX_CALLS_PER_ADDRESS = 10;
const MAX_CALLS_PER_PROCESS = 50;

const callsByAddress = new Map<string, number[]>();
let processCalls: number[] = [];

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function isAuthorized(req: VercelRequest): boolean {
  const expected = process.env.DASHBOARD_SECRET;
  if (!expected) return false;
  const provided = req.headers["x-dashboard-secret"];
  if (typeof provided !== "string" || provided.length === 0) return false;
  return timingSafeEqual(digest(provided), digest(expected));
}

function parseGroups(body: unknown): string[][] | null {
  const groups = (body as { groups?: unknown } | null | undefined)?.groups;
  if (!Array.isArray(groups) || groups.length === 0 || groups.length > MAX_GROUPS) {
    return null;
  }
  for (const group of groups) {
    if (!Array.isArray(group) || group.length > MAX_STRINGS_PER_GROUP) return null;
    for (const item of group) {
      if (typeof item !== "string" || item.length > MAX_STRING_LENGTH) return null;
    }
  }
  return groups as string[][];
}

function clientAddress(req: VercelRequest): string {
  const forwarded = req.headers["x-forwarded-for"];
  const raw = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  const first = raw?.split(",")[0]?.trim();
  return first || req.socket?.remoteAddress || "unknown";
}

/** Records a call and returns true if both the address and process budgets allow it. */
function takeRateBudget(address: string, now: number): boolean {
  const cutoff = now - RATE_WINDOW_MS;
  processCalls = processCalls.filter((t) => t > cutoff);
  for (const [key, times] of callsByAddress) {
    const live = times.filter((t) => t > cutoff);
    if (live.length === 0) callsByAddress.delete(key);
    else callsByAddress.set(key, live);
  }

  const addressCalls = callsByAddress.get(address) ?? [];
  if (addressCalls.length >= MAX_CALLS_PER_ADDRESS || processCalls.length >= MAX_CALLS_PER_PROCESS) {
    return false;
  }
  addressCalls.push(now);
  callsByAddress.set(address, addressCalls);
  processCalls.push(now);
  return true;
}

export default async function handler(
  req: VercelRequest,
  res: VercelResponse
): Promise<void> {
  if (req.method !== "POST") {
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  if (!isAuthorized(req)) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const groups = parseGroups(req.body);
  if (!groups) {
    res.status(400).json({
      error: `groups must be 1-${MAX_GROUPS} arrays of at most ${MAX_STRINGS_PER_GROUP} strings, each at most ${MAX_STRING_LENGTH} characters`,
    });
    return;
  }

  if (!takeRateBudget(clientAddress(req), Date.now())) {
    res.status(429).json({ error: "Too many requests" });
    return;
  }

  const prompt = `You are summarizing vacation rental guest issues for an operations dashboard.

For each group of related issues below, write a clear 4-7 word summary that describes the problem pattern in plain English. Be specific and useful — not generic.

Good examples:
- "Hot tub not reaching temperature"
- "Insufficient towels for group size"  
- "Arcade game controls not working"
- "WiFi connectivity dropping intermittently"
- "Master bathroom cleanliness concerns"

Bad examples (too vague):
- "Guest reported issue"
- "Maintenance needed"
- "Supply problem"

Groups:
${groups.map(function(g, i) { return (i + 1) + '. ' + g.join(' | '); }).join('\n')}

Respond ONLY with a JSON array of strings, one per group, no explanation, no markdown.`;

  try {
    const response = await client.messages.create({
      model: "claude-sonnet-4-5",
      max_tokens: 400,
      messages: [{ role: "user", content: prompt }],
    });

    const raw = response.content[0].type === "text" ? response.content[0].text : "[]";
    const cleaned = raw.replace(/```json\n?|```\n?/g, "").trim();
    const labels = JSON.parse(cleaned);

    res.status(200).json({ labels });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[Summarize] Error:", msg);
    res.status(500).json({ error: msg });
  }
}
