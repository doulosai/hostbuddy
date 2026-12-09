/**
 * Spec for the unauthenticated issues feed.
 *
 * GET /api/issues must return stored issue rows only when the request header
 * `x-staff-secret` is present and exactly equals the non-empty environment
 * variable `STAFF_API_SECRET`. Any other caller, including a request with no
 * cookie and no secret, must be refused with 401 or 403 before the issues
 * table is read. An unset or empty `STAFF_API_SECRET` fails closed.
 *
 * These tests fail while the handler returns issue rows with no credential
 * check. They pass once that check is enforced before any database call.
 *
 * The database stand-in speaks the HTTP query protocol implemented by
 * @neondatabase/serverless 0.10.4 (index.js `An` / `Js`): one POST whose body
 * is `{ query, params }`, and a JSON result `{ fields, rows }` in array mode
 * with raw text values. Queries are the statements in lib/db.ts.
 */

import assert from "node:assert/strict";
import http from "node:http";
import { after, before, test } from "node:test";
import type { AddressInfo } from "node:net";
import { neonConfig } from "@neondatabase/serverless";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import handler from "../api/issues";
import { getAllIssues, saveIssue, type IssueRecord } from "../lib/db";

const STAFF_HEADER = "x-staff-secret";
const PLACEHOLDER_STAFF_SECRET = "placeholder-staff-secret";

const TEXT = 25;
const BOOL = 16;
const INT4 = 23;
const TIMESTAMPTZ = 1184;

const ISSUE_COLUMNS: { name: string; dataTypeID: number }[] = [
  { name: "id", dataTypeID: TEXT },
  { name: "timestamp", dataTypeID: TIMESTAMPTZ },
  { name: "property", dataTypeID: TEXT },
  { name: "property_id", dataTypeID: TEXT },
  { name: "guest_name", dataTypeID: TEXT },
  { name: "reservation_id", dataTypeID: TEXT },
  { name: "category", dataTypeID: TEXT },
  { name: "action_item", dataTypeID: TEXT },
  { name: "guest_requested_visit", dataTypeID: BOOL },
  { name: "task_type", dataTypeID: TEXT },
  { name: "sms_sent", dataTypeID: BOOL },
  { name: "task_created", dataTypeID: BOOL },
  { name: "asana_task_id", dataTypeID: TEXT },
  { name: "asana_task_url", dataTypeID: TEXT },
  { name: "claude_reasoning", dataTypeID: TEXT },
  { name: "conversation_length", dataTypeID: INT4 },
  { name: "notified_contact", dataTypeID: TEXT },
];

const olderStay: IssueRecord = {
  id: "issue-older",
  timestamp: "2024-01-01T00:00:00.000Z",
  property: "Cedar Cabin",
  property_id: "cedar-cabin",
  guest_name: "Casey Morgan",
  reservation_id: "res-stay-1001",
  category: "MAINTENANCE",
  action_item: "Replace the patio bulb",
  guest_requested_visit: false,
  task_type: "next_clean",
  sms_sent: false,
  task_created: true,
  asana_task_id: "200",
  asana_task_url: "https://app.asana.com/0/100/200",
  claude_reasoning: "Guest described a burnt patio bulb.",
  conversation_length: 4,
  notified_contact: null,
};

const newerStay: IssueRecord = {
  id: "issue-newer",
  timestamp: "2024-06-01T15:04:05.000Z",
  property: "Maple Loft",
  property_id: "maple-loft",
  guest_name: "Riley Chen",
  reservation_id: "res-stay-1002",
  category: "MAINTENANCE",
  action_item: "Hot tub will not heat",
  guest_requested_visit: true,
  task_type: "urgent",
  sms_sent: true,
  task_created: true,
  asana_task_id: "201",
  asana_task_url: "https://app.asana.com/0/100/201",
  claude_reasoning: "Guest asked for a visit because the hot tub is cold.",
  conversation_length: 6,
  notified_contact: "cleaner",
};

const GUEST_MARKERS = [
  olderStay.guest_name,
  newerStay.guest_name,
  olderStay.reservation_id,
  newerStay.reservation_id,
  olderStay.property,
  newerStay.property,
  olderStay.action_item,
  newerStay.action_item,
  olderStay.asana_task_url,
  newerStay.asana_task_url,
];

interface StoredRow {
  [column: string]: string | null;
}

interface RecordedQuery {
  query: string;
  params: unknown[];
}

const storedRows: StoredRow[] = [];
const recordedQueries: RecordedQuery[] = [];

function normalizeSql(query: string): string {
  return query.replace(/\s+/g, " ").trim();
}

function postgresText(column: string, value: string | null): string | null {
  if (value === null) return null;
  const kind = ISSUE_COLUMNS.find((col) => col.name === column);
  if (kind?.dataTypeID === BOOL) {
    if (value === "true" || value === "t") return "t";
    if (value === "false" || value === "f") return "f";
  }
  // Neon raw text for timestamptz is Postgres DateStyle ISO (space, numeric
  // offset). postgres-date 2.1.0 rejects the ISO-8601 "T...Z" form and yields
  // null, which is not what a timestamptz column returns.
  if (kind?.dataTypeID === TIMESTAMPTZ) {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.toISOString().replace("T", " ").replace("Z", "+00");
    }
  }
  return value;
}

function resultFor(query: string, params: unknown[]): { fields: { name: string; dataTypeID: number }[]; rows: (string | null)[][] } {
  const sql = normalizeSql(query);

  if (/^CREATE TABLE IF NOT EXISTS issues\b/i.test(sql)) {
    return { fields: [], rows: [] };
  }

  const insert = sql.match(/^INSERT INTO issues \((.+)\) VALUES \((.+)\)$/i);
  if (insert) {
    const columns = insert[1].split(",").map((column) => column.trim());
    const row: StoredRow = {};
    columns.forEach((column, index) => {
      const value = params[index];
      row[column] = value === null || value === undefined ? null : String(value);
    });
    storedRows.push(row);
    return { fields: [], rows: [] };
  }

  if (sql === "SELECT * FROM issues ORDER BY timestamp DESC") {
    const ordered = [...storedRows].sort((a, b) => {
      const left = a.timestamp ?? "";
      const right = b.timestamp ?? "";
      if (left === right) return 0;
      return left < right ? 1 : -1;
    });
    return {
      fields: ISSUE_COLUMNS.map((column) => ({ name: column.name, dataTypeID: column.dataTypeID })),
      rows: ordered.map((row) =>
        ISSUE_COLUMNS.map((column) => postgresText(column.name, row[column.name] ?? null))
      ),
    };
  }

  throw new Error(`Stand-in has no statement for: ${sql}`);
}

let server: http.Server;

async function startStandIn(): Promise<string> {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      let payload: { query?: string; params?: unknown[] };
      try {
        payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "invalid json" }));
        return;
      }
      const query = payload.query ?? "";
      const params = payload.params ?? [];
      recordedQueries.push({ query, params });
      try {
        const result = resultFor(query, params);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(result));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ message }));
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}/sql`;
}

function callIssues(headers: Record<string, string | undefined>): Promise<{ status: number; body: unknown }> {
  const headerBag: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined) headerBag[key] = value;
  }
  const req = {
    method: "GET",
    headers: headerBag,
    query: {},
    body: undefined,
  } as VercelRequest;

  let status = 0;
  let body: unknown;
  const res = {
    status(code: number) {
      status = code;
      return this;
    },
    json(payload: unknown) {
      body = payload;
    },
  } as VercelResponse;

  return handler(req, res).then(() => ({ status, body }));
}

function assertNoGuestDisclosure(status: number, body: unknown, queriesBefore: number): void {
  const serialized = JSON.stringify(body ?? null);
  const leaked = GUEST_MARKERS.filter((marker) => marker && serialized.includes(marker));
  assert.deepEqual(
    leaked,
    [],
    `guest stay fields were returned with status ${status}: ${serialized}`
  );
  assert.ok(
    status === 401 || status === 403,
    `anonymous or unauthorized GET must be refused, got ${status} body ${serialized}`
  );
  assert.equal(
    recordedQueries.length,
    queriesBefore,
    `issues table was touched before the request was refused: ${JSON.stringify(
      recordedQueries.slice(queriesBefore).map((entry) => normalizeSql(entry.query))
    )}`
  );
}

before(async () => {
  const endpoint = await startStandIn();
  process.env.DATABASE_URL = "postgresql://issues_test@127.0.0.1/issues_test";
  neonConfig.fetchEndpoint = endpoint;
  delete process.env.STAFF_API_SECRET;

  await saveIssue(olderStay);
  await saveIssue(newerStay);
  const seeded = await getAllIssues();
  assert.equal(seeded.length, 2, `expected stored stays to round-trip through getAllIssues, got ${JSON.stringify(seeded)}`);
  assert.equal(seeded[0].timestamp, newerStay.timestamp);
  assert.equal(seeded[0].guest_name, newerStay.guest_name);
  assert.equal(seeded[0].reservation_id, newerStay.reservation_id);
  assert.equal(seeded[1].guest_name, olderStay.guest_name);
  recordedQueries.length = 0;
});

after(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
});

test("unauthenticated GET /api/issues does not disclose stored guest stays", async () => {
  delete process.env.STAFF_API_SECRET;
  const queriesBefore = recordedQueries.length;
  const { status, body } = await callIssues({});
  assertNoGuestDisclosure(status, body, queriesBefore);
});

test("wrong staff secret does not disclose stored guest stays", async () => {
  process.env.STAFF_API_SECRET = PLACEHOLDER_STAFF_SECRET;
  try {
    const queriesBefore = recordedQueries.length;
    const { status, body } = await callIssues({
      [STAFF_HEADER]: "placeholder-not-the-staff-secret",
    });
    assertNoGuestDisclosure(status, body, queriesBefore);
  } finally {
    delete process.env.STAFF_API_SECRET;
  }
});

test("unset staff secret fails closed and does not disclose stored guest stays", async () => {
  delete process.env.STAFF_API_SECRET;
  const queriesBefore = recordedQueries.length;
  const { status, body } = await callIssues({
    [STAFF_HEADER]: PLACEHOLDER_STAFF_SECRET,
  });
  assertNoGuestDisclosure(status, body, queriesBefore);
});

test("empty staff secret fails closed and does not disclose stored guest stays", async () => {
  process.env.STAFF_API_SECRET = "";
  try {
    const queriesBefore = recordedQueries.length;
    const { status, body } = await callIssues({
      [STAFF_HEADER]: PLACEHOLDER_STAFF_SECRET,
    });
    assertNoGuestDisclosure(status, body, queriesBefore);
  } finally {
    delete process.env.STAFF_API_SECRET;
  }
});

test("matching staff secret returns every stored stay, newest first", async () => {
  process.env.STAFF_API_SECRET = PLACEHOLDER_STAFF_SECRET;
  try {
    const { status, body } = await callIssues({
      [STAFF_HEADER]: PLACEHOLDER_STAFF_SECRET,
    });
    assert.equal(status, 200);
    const payload = body as {
      issues: IssueRecord[];
      metrics: { total: number; byProperty: Record<string, number> };
    };
    assert.equal(payload.issues.length, 2);
    assert.equal(payload.issues[0].guest_name, newerStay.guest_name);
    assert.equal(payload.issues[0].reservation_id, newerStay.reservation_id);
    assert.equal(payload.issues[0].property, newerStay.property);
    assert.equal(payload.issues[0].action_item, newerStay.action_item);
    assert.equal(payload.issues[0].asana_task_url, newerStay.asana_task_url);
    assert.equal(payload.issues[1].guest_name, olderStay.guest_name);
    assert.equal(payload.issues[1].reservation_id, olderStay.reservation_id);
    assert.equal(payload.issues[1].property, olderStay.property);
    assert.equal(payload.metrics.total, 2);
    assert.equal(payload.metrics.byProperty[newerStay.property], 1);
    assert.equal(payload.metrics.byProperty[olderStay.property], 1);
  } finally {
    delete process.env.STAFF_API_SECRET;
  }
});
