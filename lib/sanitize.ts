/**
 * lib/sanitize.ts
 *
 * Guest names, property aliases, reservation codes and model-written text
 * arrive from the public HostbuddyAI intake or from the model. Before they go
 * into texts sent from the company number they are reduced to one plain line:
 * no line breaks or control characters, no links, and a length cap. Normal
 * values (a guest's name, a property alias) pass through unchanged, so message
 * wording and recipients stay the same.
 */

const LINK_LIKE = /\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.)\S*|\b[\w-]+(?:\.[\w-]+)*\.(?:com|net|org|io|co|ly|me|app|link|info|biz|xyz|us|gg|to|sh|ai|dev|site|online|top|click)(?:\/\S*)?\b/gi;
const CODE_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** One plain line with links removed and length capped. */
export function oneLine(value: unknown, max = 60, fallback = ""): string {
  if (typeof value !== "string") return fallback;
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
    .replace(LINK_LIKE, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max)
    .trim();
  return cleaned || fallback;
}

/** Guest or property label for a text: one line, at most 40 characters. */
export function safeLabel(value: unknown, fallback = "Guest"): string {
  return oneLine(value, 40, fallback);
}

/** A reservation or platform code safe to place in a URL path, or null. */
export function safeCode(value: unknown): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const s = String(value).trim();
  return CODE_PATTERN.test(s) ? s : null;
}
