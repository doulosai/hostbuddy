/**
 * lib/sms-safe.ts
 *
 * Staff texts are sent from the company number, so text that comes from a
 * booking, a webhook, or a model must not be able to add a line break, a
 * link, or a second instruction to them.
 */

import { PROPERTIES } from "./team";

const CONTROL_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const SCHEME_OR_WWW = /:\/\/|^[^\p{L}\p{N}]*www\./iu;
const BARE_DOMAIN =
  /^[^\p{L}\p{N}]*[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.\p{L}{2,}(?:[\/?#:\\@].*|[^\p{L}\p{N}]*)$/u;
const RESERVATION_CODE = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_LABEL_WORDS = 5;
const MAX_LABEL_LENGTH = 40;

function isLinkLike(word: string): boolean {
  return SCHEME_OR_WWW.test(word) || BARE_DOMAIN.test(word) || word.includes("@");
}

function words(value: string): string[] {
  return value
    .normalize("NFKC")
    .replace(CONTROL_CHARS, " ")
    .split(/\s+/)
    .filter((word) => word && !isLinkLike(word));
}

/**
 * Reduce a guest-controlled field (guest name, property alias) to a short
 * plain label: letters only, no links, no line breaks, a few words at most.
 */
export function smsLabel(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const label = words(value)
    .map((word) => word.replace(/[^\p{L}\p{M}'’&-]/gu, ""))
    .filter((word) => /\p{L}/u.test(word))
    .slice(0, MAX_LABEL_WORDS)
    .join(" ")
    .slice(0, MAX_LABEL_LENGTH)
    .trim();
  return label || fallback;
}

/** Free-form text (e.g. a model-written message) on one line with links removed. */
export function smsText(value: unknown): string {
  if (typeof value !== "string") return "";
  return words(value).join(" ");
}

/** Prefer the configured property name over the alias the webhook sent. */
export function propertyLabel(propertyId: string | null | undefined, alias: unknown): string {
  const property = propertyId ? PROPERTIES[propertyId] : undefined;
  return property?.name ?? smsLabel(alias, "the property");
}

/** A reservation id or platform code that is safe to place in a URL path. */
export function safeReservationCode(value: unknown): string | null {
  return typeof value === "string" && RESERVATION_CODE.test(value) ? value : null;
}
