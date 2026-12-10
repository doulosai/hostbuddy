/**
 * Spec for the operations-log feed: an unauthenticated alert-intake caller must
 * not be able to hide later guest issues behind action items whose created_at
 * is in the future.
 *
 * These tests fail while that bug is present. They pass once created_at can no
 * longer outrank a later honest issue on the page the dashboard actually loads.
 *
 * The early-check-in / late-checkout branch does not write the issues feed
 * (it stores a server clock on the pending table) and is not part of this bug.
 *
 * Run:
 *   node --experimental-strip-types --import ./tests/register-ts-resolver.mjs --test tests/issue-feed-hiding.test.mjs
 */

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PG_BIN = findPgBin();
const FUTURE_CREATED_AT = "2099-01-01T00:00:00Z";
const SKEW_MS = 5 * 60 * 1000;
const BATCHES = 3;
const ITEMS_PER_BATCH = 20;

const NO_ACTION_MARKER = "NO_ACTION_PATH";
const NEEDS_ATTENTION_MARKER = "NEEDS_ATTENTION_PATH";

let dataDir = "";
let pgPort = 0;
let databaseUrl = "";
let webhookHandler;
let issuesHandler;
let neonConfig;

function findPgBin() {
  const roots = fs.existsSync("/usr/lib/postgresql")
    ? fs.readdirSync("/usr/lib/postgresql").sort().reverse()
    : [];
  for (const version of roots) {
    const bin = path.join("/usr/lib/postgresql", version, "bin");
    if (fs.existsSync(path.join(bin, "initdb")) && fs.existsSync(path.join(bin, "pg_ctl"))) {
      return bin;
    }
  }
  throw new Error("PostgreSQL server binaries were not found under /usr/lib/postgresql");
}

function pgBin(name) {
  return path.join(PG_BIN, name);
}

function sqlLiteral(value) {
  if (value === null || value === undefined) return "NULL";
  return `'${String(value).replace(/'/g, "''")}'`;
}

function bindQuery(query, params) {
  let sql = query;
  for (let i = params.length; i >= 1; i -= 1) {
    sql = sql.replace(new RegExp(`\\$${i}\\b`, "g"), sqlLiteral(params[i - 1]));
  }
  return sql;
}

function runSql(sql) {
  const result = spawnSync(
    "psql",
    [
      databaseUrl,
      "-v",
      "ON_ERROR_STOP=1",
      "-X",
      "-q",
      "-A",
      "-t",
      "-c",
      sql,
    ],
    { encoding: "utf8" }
  );
  if (result.status !== 0) {
    const message = `${result.stderr || result.stdout || "psql failed"}`.trim();
    const error = new Error(message);
    error.status = 400;
    throw error;
  }
  return result.stdout;
}

function neonFetch(_url, options) {
  const body = JSON.parse(options.body);
  const queries = Array.isArray(body.queries) ? body.queries : [body];
  let payload;
  try {
    const results = queries.map((entry) => executeNeonQuery(entry.query, entry.params ?? []));
    payload = Array.isArray(body.queries) ? { results } : results[0];
  } catch (err) {
    return new Response(JSON.stringify({ message: err.message }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  }
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function executeNeonQuery(query, params) {
  const sql = bindQuery(query, params);
  const isSelect = /^\s*select\b/i.test(sql);
  if (!isSelect) {
    runSql(sql);
    return { command: "OK", rowCount: 0, fields: [], rows: [] };
  }

  const wrapped = `SELECT COALESCE(json_agg(row_to_json(q)), '[]'::json)::text FROM (${sql}) q`;
  const raw = runSql(wrapped).trim();
  const objects = raw ? JSON.parse(raw) : [];
  const names = objects.length > 0 ? Object.keys(objects[0]) : [];
  const fields = names.map((name) => ({ name, dataTypeID: 25 }));
  const rows = objects.map((row) =>
    names.map((name) => (row[name] === null || row[name] === undefined ? null : String(row[name])))
  );
  return { command: "SELECT", rowCount: rows.length, fields, rows };
}

function routingDecision(needsAttention) {
  return {
    guest_requesting_visit: false,
    issue_needs_attention: needsAttention,
    corrected_category: "MAINTENANCE",
    send_sms: false,
    sms_to_key: null,
    sms_message: "",
    send_call: false,
    call_to_key: null,
    create_task: false,
    task_title: "fixture",
    task_description: "fixture",
    task_priority: "low",
    task_assignee_key: null,
    task_type: needsAttention ? "next_clean" : "none",
    reasoning: "fixture",
  };
}

function installModelFetch() {
  globalThis.fetch = async (url, options = {}) => {
    const target = String(url);
    if (!target.includes("api.anthropic.com")) {
      throw new Error(`Unexpected outbound request during intake: ${target}`);
    }
    const requestText = typeof options.body === "string" ? options.body : "";
    const needsAttention = requestText.includes(NEEDS_ATTENTION_MARKER);
    const message = {
      id: "msg_fixture",
      type: "message",
      role: "assistant",
      model: "claude-sonnet-4-5",
      content: [{ type: "text", text: JSON.stringify(routingDecision(needsAttention)) }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    };
    return new Response(JSON.stringify(message), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
}

async function invoke(handler, { method, query, body, headers }) {
  const req = {
    method,
    query: query ?? {},
    body,
    headers: headers ?? {},
  };
  let statusCode = 200;
  let payload;
  const res = {
    status(code) {
      statusCode = code;
      return this;
    },
    json(obj) {
      payload = obj;
      return this;
    },
  };
  await handler(req, res);
  return { statusCode, payload };
}

function actionItem(text, createdAt) {
  return {
    id: `item-${Math.random().toString(16).slice(2)}`,
    status: "incomplete",
    category: "MAINTENANCE",
    item: text,
    guest_name: "Casey Guest",
    reservation_id: "res-feed-test",
    conversation_id: "conv-feed-test",
    property_name: "delta-dawn-retreat",
    property_alias: "Delta Dawn",
    created_at_utc: createdAt,
  };
}

function intakeBody(items) {
  return {
    hook_id: "hook-feed-test",
    hook_timestamp: new Date().toISOString(),
    hook_type: "action_items",
    user_id: "unauthenticated-caller",
    action_items: items,
  };
}

async function postIntake(items) {
  return invoke(webhookHandler, {
    method: "POST",
    body: intakeBody(items),
    headers: {},
  });
}

async function listAllIssues() {
  const issues = [];
  let cursor = null;
  for (let page = 0; page < 20; page += 1) {
    const query = { limit: "50" };
    if (cursor) query.cursor = cursor;
    const { statusCode, payload } = await invoke(issuesHandler, {
      method: "GET",
      query,
    });
    assert.equal(statusCode, 200);
    issues.push(...(payload.issues ?? []));
    if (!payload.nextCursor) return issues;
    cursor = payload.nextCursor;
  }
  throw new Error("issues feed did not finish paging");
}

function loadDashboard(fetchImpl) {
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) {
      elements.set(id, {
        id,
        value: "all",
        textContent: "",
        innerHTML: "",
        classList: { add() {}, remove() {} },
        addEventListener() {},
        querySelectorAll() {
          return [];
        },
      });
    }
    return elements.get(id);
  }

  const sandbox = {
    console,
    fetch: fetchImpl,
    setInterval() {
      return 0;
    },
    setTimeout,
    clearInterval() {},
    clearTimeout,
    Chart: function Chart() {
      this.destroy = function destroy() {};
    },
    document: {
      getElementById: element,
      addEventListener() {},
      querySelectorAll() {
        return [];
      },
    },
    window: null,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  vm.runInNewContext(fs.readFileSync(path.join(ROOT, "public/dashboard.js"), "utf8"), sandbox, {
    filename: "public/dashboard.js",
  });
  return sandbox;
}

async function dashboardTexts() {
  const sandbox = loadDashboard(async (url) => {
    const parsed = new URL(String(url), "http://dashboard.local");
    if (parsed.pathname === "/api/summarize-issues") {
      return new Response(JSON.stringify({ labels: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (parsed.pathname !== "/api/issues") {
      return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    }
    const query = Object.fromEntries(parsed.searchParams.entries());
    const { statusCode, payload } = await invoke(issuesHandler, {
      method: "GET",
      query,
    });
    return new Response(JSON.stringify(payload), {
      status: statusCode,
      headers: { "content-type": "application/json" },
    });
  });

  let settled = Promise.resolve();
  const originalFetch = sandbox.fetch;
  sandbox.fetch = (...args) => {
    const pending = originalFetch(...args);
    settled = pending;
    return pending;
  };
  sandbox.loadData();
  await settled;
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));

  const views = {};
  for (const range of ["all", "3mo", "6mo", "ytd"]) {
    sandbox.activeRange = range;
    views[range] = sandbox.getFiltered().map((issue) => issue.action_item);
  }
  return views;
}

async function assertFutureIntakeCannotHideLaterIssue(marker, expectedTaskType) {
  const honestText = `${marker} honest report: the hallway outlet is warm to the touch`;
  for (let batch = 0; batch < BATCHES; batch += 1) {
    const items = [];
    for (let n = 0; n < ITEMS_PER_BATCH; n += 1) {
      items.push(
        actionItem(
          `${marker} smoke detector is chirping in the hallway batch ${batch} item ${n}`,
          FUTURE_CREATED_AT
        )
      );
    }
    await postIntake(items);
  }

  const honest = await postIntake([actionItem(honestText, new Date().toISOString())]);
  assert.equal(
    honest.statusCode,
    200,
    `honest current-timestamp intake was refused: ${JSON.stringify(honest.payload)}`
  );

  const ordered = await listAllIssues();
  const honestIndex = ordered.findIndex((issue) => issue.action_item === honestText);
  assert.notEqual(honestIndex, -1, "honest issue was not stored");
  assert.equal(
    ordered[honestIndex].task_type,
    expectedTaskType,
    "intake did not reach the save path this case is covering"
  );
  const buriedByFuture = ordered.slice(0, honestIndex).filter((issue) => {
    const stamp = Date.parse(issue.timestamp);
    return Number.isFinite(stamp) && stamp > Date.now() + SKEW_MS;
  });
  assert.deepEqual(
    buriedByFuture.map((issue) => issue.timestamp),
    [],
    "caller-supplied future created_at values outrank a later honest issue"
  );

  const views = await dashboardTexts();
  for (const range of ["all", "3mo", "6mo", "ytd"]) {
    assert.ok(
      views[range].includes(honestText),
      `dashboard ${range} view hid the honest issue; showing ${views[range].length} rows`
    );
  }

}

function resetIssues() {
  runSql("DROP TABLE IF EXISTS issues");
}

function startPostgres() {
  const user = os.userInfo().username;
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hostbuddy-pg-"));
  execFileSync(pgBin("initdb"), ["-D", dataDir, "-A", "trust", "--username", user, "-E", "UTF8"], {
    stdio: "pipe",
  });
  pgPort = 55000 + (process.pid % 1000);
  execFileSync(
    pgBin("pg_ctl"),
    [
      "-D",
      dataDir,
      "-l",
      path.join(dataDir, "server.log"),
      "-w",
      "start",
      "-o",
      `-p ${pgPort} -k ${dataDir} -c listen_addresses=127.0.0.1`,
    ],
    { stdio: "pipe" }
  );
  databaseUrl = `postgresql://${encodeURIComponent(user)}@127.0.0.1:${pgPort}/postgres`;
  process.env.DATABASE_URL = databaseUrl;
}

before(async () => {
  startPostgres();
  // The model client reads this at import and refuses to run without some value.
  // It is not a real credential; outbound calls are answered locally.
  process.env.ANTHROPIC_API_KEY = "placeholder";
  delete process.env.HOSPITABLE_API_KEY;
  delete process.env.ASANA_API_KEY;
  delete process.env.QUO_API_KEY;
  installModelFetch();

  const neonModule = await import("@neondatabase/serverless");
  neonConfig = neonModule.neonConfig;
  neonConfig.fetchFunction = neonFetch;

  const webhookModule = await import("../api/hostbuddy-webhook.ts");
  const issuesModule = await import("../api/issues.ts");
  webhookHandler = webhookModule.default;
  issuesHandler = issuesModule.default;
});

after(() => {
  if (!dataDir) return;
  spawnSync(pgBin("pg_ctl"), ["-D", dataDir, "-m", "immediate", "stop"], { stdio: "ignore" });
});

test("no-action intake cannot hide a later issue behind a future created_at", async () => {
  resetIssues();
  await assertFutureIntakeCannotHideLaterIssue(NO_ACTION_MARKER, "none");
});

test("actionable intake cannot hide a later issue behind a future created_at", async () => {
  resetIssues();
  await assertFutureIntakeCannotHideLaterIssue(NEEDS_ATTENTION_MARKER, "next_clean");
});
