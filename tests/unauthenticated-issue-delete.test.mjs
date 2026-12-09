/**
 * Unauthenticated deletion of stay-issue rows.
 *
 * These tests exercise the deployed request path:
 *   HTTP DELETE /api/delete-issue?id=...
 *     -> @vercel/node 5.10.2 query parser (helpers.ts getQueryParser)
 *     -> api/delete-issue.ts handler
 *     -> lib/db.ts deleteIssue
 *     -> @neondatabase/serverless 0.10.4 tagged-template query
 *        (index.js neon(), which POSTs {query, params})
 *
 * Neon’s HTTP endpoint is not available here. neonConfig.fetchFunction
 * receives the query the driver already built and applies it to an
 * in-process table using the same parameter binding ($1, $2, ...).
 * The stand-in does not decide authorization; the handlers do.
 *
 * Expected once the vulnerability is fixed:
 *   an anonymous DELETE is refused and the named row is still there.
 *   A placeholder credential is not treated as staff authentication.
 *   Refusing the request must not delete the row first.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test, before } from "node:test";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const buildDir = path.join(repoRoot, ".test-build");
const tsc = path.join(repoRoot, "node_modules", "typescript", "lib", "tsc.js");

// Emit the handlers the product runs. The TypeScript sources import
// extensionless modules, which the repo's tsconfig compiles as CommonJS.
execFileSync(
  process.execPath,
  [
    tsc,
    "--outDir",
    buildDir,
    "--module",
    "commonjs",
    "--esModuleInterop",
    "--target",
    "ES2022",
    "--moduleResolution",
    "node",
    "--skipLibCheck",
    "--strict",
    "false",
    "api/delete-issue.ts",
    "api/issues.ts",
    "lib/db.ts",
  ],
  { cwd: repoRoot, stdio: "inherit" }
);

// The compiled handlers load the CommonJS build of @neondatabase/serverless
// (index.js). The fetch hook has to be installed on that same module instance.
const { neonConfig } = require("@neondatabase/serverless");

const ISSUE_COLUMNS = [
  "id",
  "timestamp",
  "property",
  "property_id",
  "guest_name",
  "reservation_id",
  "category",
  "action_item",
  "guest_requested_visit",
  "task_type",
  "sms_sent",
  "task_created",
  "asana_task_id",
  "asana_task_url",
  "claude_reasoning",
  "conversation_length",
  "notified_contact",
];

/** Rows for the issues table, keyed in CREATE TABLE column order. */
const issues = [];

/**
 * Apply one SQL statement produced by @neondatabase/serverless.
 * Parameter placeholders are the $n tokens the driver emits; values
 * are the already-prepared params array from the POST body.
 */
function applyStatement(query, params) {
  const normalized = query.replace(/\s+/g, " ").trim();

  if (/^CREATE TABLE IF NOT EXISTS issues\b/i.test(normalized)) {
    return emptyResult("CREATE");
  }

  if (/^INSERT INTO issues\b/i.test(normalized)) {
    const columnList = normalized.match(/\(([^)]+)\)\s+VALUES/i);
    if (!columnList) {
      throw new Error("INSERT is missing a column list: " + normalized);
    }
    const columns = columnList[1].split(",").map((column) => column.trim());
    if (columns.length !== params.length) {
      throw new Error(
        `INSERT column count ${columns.length} != param count ${params.length}`
      );
    }
    const row = {};
    columns.forEach((column, index) => {
      row[column] = params[index];
    });
    issues.push(row);
    return emptyResult("INSERT");
  }

  if (/^SELECT \* FROM issues\b/i.test(normalized)) {
    const rows = issues.slice().sort((left, right) => {
      const rightTs = right.timestamp == null ? "" : String(right.timestamp);
      const leftTs = left.timestamp == null ? "" : String(left.timestamp);
      return rightTs < leftTs ? -1 : rightTs > leftTs ? 1 : 0;
    });
    return rowsResult(rows);
  }

  if (/^DELETE FROM issues WHERE id = \$1$/i.test(normalized)) {
    const target = params[0];
    const before = issues.length;
    for (let index = issues.length - 1; index >= 0; index -= 1) {
      if (sameId(issues[index].id, target)) {
        issues.splice(index, 1);
      }
    }
    return {
      command: "DELETE",
      rowCount: before - issues.length,
      fields: [],
      rows: [],
    };
  }

  throw new Error("Unexpected SQL from the application: " + normalized);
}

function sameId(stored, target) {
  if (stored == null || target == null) return stored === target;
  return String(stored) === String(target);
}

function emptyResult(command) {
  return { command, rowCount: 0, fields: [], rows: [] };
}

function rowsResult(rows) {
  return {
    command: "SELECT",
    rowCount: rows.length,
    fields: ISSUE_COLUMNS.map((name) => ({ name, dataTypeID: 25 })),
    rows: rows.map((row) => ISSUE_COLUMNS.map((column) => row[column] ?? null)),
  };
}

neonConfig.fetchFunction = async function fetchFunction(_url, options) {
  const payload = JSON.parse(options.body);
  if (payload.query == null) {
    throw new Error("Expected a single neon query, got " + options.body);
  }
  const result = applyStatement(payload.query, payload.params ?? []);
  return new Response(JSON.stringify(result), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
};

process.env.DATABASE_URL = "postgresql://test:test@localhost/issues";

/**
 * Query parser copied from the helpers shipped with @vercel/node 5.10.2
 * (dist/dev-server.mjs, getQueryParser). Repeated keys become arrays.
 */
function parseQuery(url = "/") {
  const urlObj = new URL(url, "http://localhost");
  const query = {};
  urlObj.searchParams.forEach((value, key) => {
    const existing = query[key];
    if (existing !== undefined) {
      query[key] = Array.isArray(existing) ? [...existing, value] : [existing, value];
    } else {
      query[key] = value;
    }
  });
  return query;
}

function createRequest(method, url, headers) {
  const req = {
    method,
    url,
    headers: {},
  };
  for (const [name, value] of Object.entries(headers)) {
    req.headers[name.toLowerCase()] = value;
  }
  let query;
  Object.defineProperty(req, "query", {
    configurable: true,
    enumerable: true,
    get() {
      if (query === undefined) query = parseQuery(req.url);
      return query;
    },
  });
  return req;
}

function createResponse() {
  const state = { statusCode: 200, body: undefined };
  const res = {
    status(code) {
      state.statusCode = code;
      return res;
    },
    json(payload) {
      state.body = payload;
      return res;
    },
  };
  return { res, state };
}

async function callHandler(handler, method, url, headers = {}) {
  const req = createRequest(method, url, headers);
  const { res, state } = createResponse();
  await handler(req, res);
  return { status: state.statusCode, body: state.body };
}

function issueRecord(id, timestamp) {
  return {
    id,
    timestamp,
    property: "Delta Dawn Retreat",
    property_id: "delta-dawn",
    guest_name: "Guest Example",
    reservation_id: "HMBT0000001",
    category: "MAINTENANCE",
    action_item: "Hot tub not reaching temperature",
    guest_requested_visit: true,
    task_type: "urgent",
    sms_sent: true,
    task_created: true,
    asana_task_id: "task-1",
    asana_task_url: "https://app.asana.com/0/1/1",
    claude_reasoning: "Guest asked for a visit.",
    conversation_length: 4,
    notified_contact: "ryan",
  };
}

let saveIssue;
let getAllIssues;
let deleteIssueHandler;
let issuesHandler;

before(() => {
  const db = require(path.join(buildDir, "lib/db.js"));
  const deleteIssueModule = require(path.join(buildDir, "api/delete-issue.js"));
  const issuesModule = require(path.join(buildDir, "api/issues.js"));
  saveIssue = db.saveIssue;
  getAllIssues = db.getAllIssues;
  deleteIssueHandler = deleteIssueModule.default;
  issuesHandler = issuesModule.default;
});

async function seedPair() {
  issues.length = 0;
  const targetId = "stay&log=1";
  const otherId = "stay-log-kept";
  await saveIssue(issueRecord(targetId, "2026-05-08T20:00:00.000Z"));
  await saveIssue(issueRecord(otherId, "2026-05-07T20:00:00.000Z"));
  const stored = await getAllIssues();
  assert.deepEqual(
    stored.map((row) => row.id).sort(),
    [targetId, otherId].sort(),
    "seed must land in the issues table before the request under test"
  );
  return { targetId, otherId };
}

function assertRefused(response) {
  assert.ok(
    response.status === 401 || response.status === 403,
    `anonymous delete must be refused, got ${response.status} ${JSON.stringify(response.body)}`
  );
  assert.notEqual(response.body && response.body.status, "ok");
}

test("anonymous DELETE /api/delete-issue does not erase the stay issue", async () => {
  const { targetId, otherId } = await seedPair();

  const listed = await callHandler(issuesHandler, "GET", "/api/issues");
  let idToDelete = targetId;
  if (listed.status === 200 && Array.isArray(listed.body && listed.body.issues)) {
    const found = listed.body.issues.find((row) => row.id === targetId);
    if (found) idToDelete = found.id;
  }

  const response = await callHandler(
    deleteIssueHandler,
    "DELETE",
    "/api/delete-issue?id=" + encodeURIComponent(idToDelete)
  );

  assertRefused(response);
  const remaining = (await getAllIssues()).map((row) => row.id);
  assert.ok(remaining.includes(targetId), "target issue was deleted by an anonymous request");
  assert.ok(remaining.includes(otherId), "a different issue was deleted");
});

test("a placeholder Authorization header does not authorize deleting the requested issue", async () => {
  const { targetId, otherId } = await seedPair();

  const response = await callHandler(
    deleteIssueHandler,
    "DELETE",
    "/api/delete-issue?id=" + encodeURIComponent(targetId),
    { authorization: "Bearer placeholder-not-a-credential" }
  );

  assertRefused(response);
  const remaining = (await getAllIssues()).map((row) => row.id);
  assert.ok(remaining.includes(targetId));
  assert.ok(remaining.includes(otherId));
});

test("anonymous DELETE leaves the row in place when the id is supplied twice", async () => {
  const { targetId, otherId } = await seedPair();

  const response = await callHandler(
    deleteIssueHandler,
    "DELETE",
    "/api/delete-issue?id=" +
      encodeURIComponent(targetId) +
      "&id=" +
      encodeURIComponent(otherId)
  );

  assertRefused(response);
  const remaining = (await getAllIssues()).map((row) => row.id);
  assert.ok(remaining.includes(targetId));
  assert.ok(remaining.includes(otherId));
});
