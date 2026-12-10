/**
 * lib/sanitize.ts
 *
 * Guest names, property aliases and reservation ids arrive on the public
 * HostbuddyAI intake and must never carry line breaks, extra sentences or
 * links into texts sent from the company number.
 */

import { PROPERTIES } from "./team";

const MAX_FIRST_NAME_LENGTH = 20;
const FIRST_NAME_PATTERN = /[\p{L}\p{M}]+(?:['’-][\p{L}\p{M}]+)*/u;
const RESERVATION_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** First letter-only token of a name, capped in length; fallback when none. */
export function safeFirstName(name: unknown, fallback = "Guest"): string {
  if (typeof name !== "string") return fallback;
  const match = name.match(FIRST_NAME_PATTERN);
  if (!match) return fallback;
  return match[0].slice(0, MAX_FIRST_NAME_LENGTH);
}

/** Fixed label from the known property list; never the supplied alias. */
export function propertyLabel(propertyId: string | null | undefined): string {
  const property = propertyId ? PROPERTIES[propertyId] : undefined;
  return property ? property.name : "the property";
}

/** Reservation id safe to place in a URL path, or null if it is not a plain id. */
export function safeReservationId(id: unknown): string | null {
  return typeof id === "string" && RESERVATION_ID_PATTERN.test(id) ? id : null;
}

/** Category label reduced to letters, spaces and a few separators. */
export function safeCategory(category: unknown): string {
  if (typeof category !== "string") return "Issue";
  const cleaned = category.replace(/[^A-Za-z &/-]/g, "").replace(/\s+/g, " ").trim().slice(0, 40);
  return cleaned || "Issue";
}
