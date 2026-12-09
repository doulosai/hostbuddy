/**
 * lib/operators.ts
 *
 * Operator authentication for dashboard write actions.
 *
 * ISSUE_OPERATORS is a JSON object mapping each operator's bearer token to
 * the property_id values that operator may manage, e.g.
 *   {"<token>": ["delta-dawn", "legobii"]}
 */

import { createHash, timingSafeEqual } from "node:crypto";

export interface Operator {
  propertyIds: string[];
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function loadOperators(): Array<[string, string[]]> {
  const raw = process.env.ISSUE_OPERATORS;
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    console.error("[Operators] ISSUE_OPERATORS is not valid JSON");
    return [];
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];

  const operators: Array<[string, string[]]> = [];
  for (const [token, propertyIds] of Object.entries(parsed as Record<string, unknown>)) {
    if (!token || !Array.isArray(propertyIds)) continue;
    const ids = propertyIds.filter((p): p is string => typeof p === "string" && p.length > 0);
    operators.push([token, ids]);
  }
  return operators;
}

/** Resolve the operator for an Authorization header, or null if not authenticated. */
export function authenticateOperator(authorization: unknown): Operator | null {
  if (typeof authorization !== "string") return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(authorization);
  if (!match) return null;

  const presented = digest(match[1]);
  let found: Operator | null = null;
  for (const [token, propertyIds] of loadOperators()) {
    if (timingSafeEqual(presented, digest(token)) && !found) {
      found = { propertyIds };
    }
  }
  return found;
}
