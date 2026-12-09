/**
 * api/summarize-issues.ts
 *
 * Called by the dashboard to summarize issue clusters using Claude.
 * POST { groups: string[][] } → { labels: string[] }
 *
 * Requires header x-staff-secret matching STAFF_SECRET. Every accepted call
 * bills the Anthropic account, so input size and call rate are capped.
 */

import Anthropic from "@anthropic-ai/sdk";
import { createHash, timingSafeEqual } from "crypto";
import type { VercelRequest, VercelResponse } from "@vercel/node";

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

const MAX_GROUPS = 10;
const MAX_STRINGS_PER_GROUP = 20;
const MAX_STRING_LENGTH = 2000;
const MAX_TOTAL_CHARS = 20000;

const RATE_WINDOW_MS = 60_000;
const MAX_CALLS_PER_CALLER = 8;
const MAX_CALLS_GLOBAL = 30;
const MAX_TRACKED_CALLERS = 1000;

const callsByCaller = new Map<string, number[]>();
let globalCalls: number[] = [];

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function isStaff(req: VercelRequest): boolean {
  const expected = process.env.STAFF_SECRET;
  if (!expected) return false;
  const presented = req.headers["x-staff-secret"];
  if (typeof presented !== "string" || !presented) return false;
  return timingSafeEqual(digest(presented), digest(expected));
}

function callerId(req: VercelRequest): string {
  const forwarded = req.headers["x-forwarded-for"];
  const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(",")[0]?.trim();
  return first || req.socket?.remoteAddress || "unknown";
}

function pruneCallers(now: number): void {
  for (const [key, times] of callsByCaller) {
    if (!times.some((t) => now - t < RATE_WINDOW_MS)) callsByCaller.delete(key);
  }
  while (callsByCaller.size >= MAX_TRACKED_CALLERS) {
    const oldest = callsByCaller.keys().next().value;
    if (oldest === undefined) break;
    callsByCaller.delete(oldest);
  }
}

/** Reserves a model call for this caller, or returns false if over budget. */
function takeRateSlot(caller: string): boolean {
  const now = Date.now();
  globalCalls = globalCalls.filter((t) => now - t < RATE_WINDOW_MS);
  const recent = (callsByCaller.get(caller) ?? []).filter((t) => now - t < RATE_WINDOW_MS);
  if (recent.length >= MAX_CALLS_PER_CALLER || globalCalls.length >= MAX_CALLS_GLOBAL) {
    callsByCaller.set(caller, recent);
    return false;
  }
  if (!callsByCaller.has(caller) && callsByCaller.size >= MAX_TRACKED_CALLERS) pruneCallers(now);
  recent.push(now);
  callsByCaller.set(caller, recent);
  globalCalls.push(now);
  return true;
}

function parseGroups(body: unknown): string[][] | string {
  const groups = body && typeof body === "object" ? (body as { groups?: unknown }).groups : undefined;
  if (!Array.isArray(groups) || groups.length === 0) return "Missing groups";
  if (groups.length > MAX_GROUPS) return `At most ${MAX_GROUPS} groups`;
  let total = 0;
  for (const group of groups) {
    if (!Array.isArray(group) || group.length === 0 || group.length > MAX_STRINGS_PER_GROUP) {
      return `Each group must be a list of 1-${MAX_STRINGS_PER_GROUP} strings`;
    }
    for (const entry of group) {
      if (typeof entry !== "string" || entry.length > MAX_STRING_LENGTH) {
        return `Each entry must be a string of at most ${MAX_STRING_LENGTH} characters`;
      }
      total += entry.length;
    }
  }
  if (total > MAX_TOTAL_CHARS) return `At most ${MAX_TOTAL_CHARS} characters in total`;
  return groups as string[][];
}

export default async function handler(
  req: VercelRequest,
  res: VercelResponse
): Promise<void> {
  if (req.method !== "POST") {
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  if (!isStaff(req)) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const groups = parseGroups(req.body);
  if (typeof groups === "string") {
    res.status(400).json({ error: groups });
    return;
  }

  if (!takeRateSlot(callerId(req))) {
    res.setHeader("Retry-After", String(RATE_WINDOW_MS / 1000));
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
