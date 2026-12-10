/**
 * api/summarize-issues.ts
 *
 * Called by the dashboard to summarize issue clusters using Claude.
 * POST { groups: string[][] } → { labels: string[] }
 */

import Anthropic from "@anthropic-ai/sdk";
import type { VercelRequest, VercelResponse } from "@vercel/node";

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// The dashboard sends at most 10 clusters and asks for 4–7 word labels.
const MAX_GROUPS = 10;
const MAX_LABEL_CHARS = 80;

function isStringGroups(value: unknown): value is string[][] {
  return (
    Array.isArray(value) &&
    value.every(
      (g) => Array.isArray(g) && g.length > 0 && g.every((item) => typeof item === "string")
    )
  );
}

// Model output is untrusted: it is steered by guest-supplied issue text.
function parseLabels(raw: string, expected: number): string[] | null {
  const cleaned = raw.replace(/```json\n?|```\n?/g, "").trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length !== expected) return null;
  for (const label of parsed) {
    if (typeof label !== "string" || label.length === 0 || label.length > MAX_LABEL_CHARS) {
      return null;
    }
  }
  return parsed as string[];
}

export default async function handler(
  req: VercelRequest,
  res: VercelResponse
): Promise<void> {
  if (req.method !== "POST") {
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  const groups = (req.body as { groups?: unknown } | undefined)?.groups;

  if (!Array.isArray(groups) || !groups.length) {
    res.status(400).json({ error: "Missing groups" });
    return;
  }
  if (groups.length > MAX_GROUPS || !isStringGroups(groups)) {
    res.status(400).json({ error: `groups must be 1-${MAX_GROUPS} non-empty arrays of strings` });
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
    const labels = parseLabels(raw, groups.length);

    if (!labels) {
      console.error("[Summarize] Rejected malformed model response");
      res.status(422).json({ error: "Model returned an invalid summary" });
      return;
    }

    res.status(200).json({ labels });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[Summarize] Error:", msg);
    res.status(500).json({ error: msg });
  }
}
