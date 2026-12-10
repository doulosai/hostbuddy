/**
 * api/summarize-issues.ts
 *
 * Called by the dashboard to summarize issue clusters using Claude.
 * POST { groups: string[][] } → { labels: string[] }
 */

import Anthropic from "@anthropic-ai/sdk";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import { isStaffRequest } from "../lib/staff-auth";

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

const MAX_SUMMARY_GROUPS = 10;
const MAX_SUMMARY_GROUP_ITEMS = 20;
const MAX_TEXT_CHARS = 2000;

function validGroups(groups: unknown[]): groups is string[][] {
  if (groups.length > MAX_SUMMARY_GROUPS) return false;
  return groups.every(
    (g) =>
      Array.isArray(g) &&
      g.length > 0 &&
      g.length <= MAX_SUMMARY_GROUP_ITEMS &&
      g.every((s) => typeof s === "string" && s.length <= MAX_TEXT_CHARS)
  );
}

export default async function handler(
  req: VercelRequest,
  res: VercelResponse
): Promise<void> {
  // Staff-only: checks Authorization: Bearer DASHBOARD_STAFF_TOKEN (fail-open with a warning while it is unset).
  if (!isStaffRequest(req)) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  if (req.method !== "POST") {
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  const groups = (req.body as { groups?: unknown } | undefined)?.groups;

  if (!Array.isArray(groups) || !groups.length) {
    res.status(400).json({ error: "Missing groups" });
    return;
  }
  if (!validGroups(groups)) {
    res.status(400).json({
      error: `At most ${MAX_SUMMARY_GROUPS} groups of at most ${MAX_SUMMARY_GROUP_ITEMS} strings, each at most ${MAX_TEXT_CHARS} characters`,
    });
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
    console.error("[Summarize] Error:", err);
    res.status(500).json({ error: "Failed to summarize issues" });
  }
}
