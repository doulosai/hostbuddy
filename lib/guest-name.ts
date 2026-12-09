/**
 * lib/guest-name.ts
 *
 * Guest names arrive from the Hostbuddy webhook and from Hospitable bookings,
 * so they are untrusted text. Anything built into an outgoing message must go
 * through these helpers so a name cannot add lines or sentences to it.
 */

const FALLBACK_FIRST_NAME = "there";
const MAX_FIRST_NAME_LENGTH = 40;
const MAX_DISPLAY_NAME_LENGTH = 60;
const FIRST_NAME = /^\p{L}+(?:-\p{L}+)*$/u;

/**
 * First name for a guest-facing greeting: the first word of the name if it is
 * only letters and inner hyphens, otherwise "there" ("Hi there!").
 */
export function cleanGuestFirstName(raw: unknown): string {
  if (typeof raw !== "string") return FALLBACK_FIRST_NAME;
  const firstWord = raw.normalize("NFC").trim().split(/\s/u)[0] ?? "";
  if (firstWord.length > MAX_FIRST_NAME_LENGTH || !FIRST_NAME.test(firstWord)) {
    return FALLBACK_FIRST_NAME;
  }
  return firstWord;
}

/**
 * Full guest name for staff SMS and task notes: the first line only, reduced
 * to letters, spaces, hyphens and apostrophes.
 */
export function cleanGuestDisplayName(raw: unknown): string {
  if (typeof raw !== "string") return "Guest";
  const firstLine = raw.normalize("NFC").split(/[\n\r\v\f\u0085\u2028\u2029]/u)[0] ?? "";
  const cleaned = firstLine
    .replace(/[^\p{L} '\-]/gu, "")
    .replace(/ {2,}/g, " ")
    .trim()
    .slice(0, MAX_DISPLAY_NAME_LENGTH)
    .trim();
  return cleaned || "Guest";
}
