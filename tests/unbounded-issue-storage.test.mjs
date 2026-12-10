/**
 * Spec tests for unbounded intake and the unpaged operations feed.
 *
 * These tests fail while a public caller can store an unlimited batch, send
 * that batch to the paid model or SMS provider, or read the whole issue table
 * back in one response. They pass once all of the following hold:
 *
 * - POST /api/hostbuddy-webhook rejects the request with HTTP 400 before any
 *   insert, model call, or SMS when action_items contains more than
 *   MAX_ACTION_ITEMS items, or when any string field on the payload or an
 *   action item is longer than MAX_TEXT_CHARS. A rejected request must not
 *   insert a prefix of the batch.
 * - A request at the cap, with no credential header, is still processed.
 * - GET /api/issues never selects issue bodies without a SQL LIMIT of
 *   1..MAX_PAGE_SIZE. A limit query above that cap is rejected or clamped.
 *   The default page is MAX_PAGE_SIZE rows, newest first
 *   (timestamp DESC, id DESC). nextCursor is the id of the last row in the
 *   page, or null on the last page. The following request binds that id and
 *   returns only older rows. Pages do not overlap and together cover the table.
 * - public/dashboard.js polls /api/issues with a limit query of 1..MAX_PAGE_SIZE
 *   and repeat-issue clustering reads action_item for at most MAX_PAGE_SIZE
 *   operational issues.
 * - POST /api/summarize-issues rejects more than MAX_SUMMARY_GROUPS groups,
 *   more than MAX_SUMMARY_GROUP_ITEMS strings in a group, or any string longer
 *   than MAX_TEXT_CHARS, and does not call the model when it rejects.
 *
 * The Neon driver and outbound HTTP are stood in here. The stand-ins apply the
 * SQL text this process builds and the HTTP the shipped Anthropic and Quo
 * clients send. They do not add a limit of their own.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const MAX_ACTION_ITEMS = 20;
const MAX_TEXT_CHARS = 2000;
const MAX_PAGE_SIZE = 50;
const MAX_SUMMARY_GROUPS = 10;
const MAX_SUMMARY_GROUP_ITEMS = 20;

process.env.DATABASE_URL = "postgres://placeholder:placeholder@db.placeholder.invalid/hostbuddy";
process.env.ANTHROPIC_API_KEY = "test-placeholder";
process.env.QUO_API_KEY = "test-placeholder";
process.env.QUO_FROM_NUMBER = "+15555550100";
process.env.RYAN_PHONE = "+15555550101";
process.env.AMANDA_PHONE = "+15555550102";
delete process.env.HOSPITABLE_API_KEY;
delete process.env.ASANA_PROJECT_DELTA_DAWN;
delete process.env.ASANA_PROJECT_LEGOBII;

const issues = [];
const pending = [];
const queries = [];
const http = [];

function limitFrom(query, params) {
  const literal = query.match(/LIMIT\s+(\d+)/i);
  if (literal) return Number(literal[1]);
  const bound = query.match(/LIMIT\s+\$(\d+)/i);
  if (!bound) return null;
  const n = Number(params[Number(bound[1]) - 1]);
  return Number.isInteger(n) ? n : null;
}

function sortedIssues() {
  return issues.slice().sort((a, b) => {
    const byTime = String(b.timestamp).localeCompare(String(a.timestamp));
    if (byTime !== 0) return byTime;
    return String(b.id).localeCompare(String(a.id));
  });
}

const BOOL_COLUMNS = new Set(["guest_requested_visit", "sms_sent", "task_created"]);
const INT_COLUMNS = new Set(["conversation_length", "fee"]);

function rowsResponse(rows) {
  if (!rows.length) return { fields: [], rows: [], command: "SELECT", rowCount: 0 };
  const names = Object.keys(rows[0]);
  return {
    command: "SELECT",
    rowCount: rows.length,
    fields: names.map((name) => ({
      name,
      dataTypeID: BOOL_COLUMNS.has(name) ? 16 : INT_COLUMNS.has(name) ? 23 : 25,
    })),
    rows: rows.map((row) => names.map((name) => (row[name] == null ? null : String(row[name])))),
  };
}

function selectIssues(query, params) {
  let list = sortedIssues();
  const known = new Set(issues.map((row) => row.id));
  let paged = false;
  for (const value of params) {
    if (typeof value === "string" && known.has(value)) {
      const index = list.findIndex((row) => row.id === value);
      if (index >= 0) {
        list = list.slice(index + 1);
        paged = true;
      }
    }
  }
  if (!paged) {
    for (const value of params) {
      const index = list.findIndex((row) => String(row.timestamp) === String(value));
      if (index >= 0 && /</.test(query)) {
        list = list.slice(index + 1);
        break;
      }
    }
  }
  const offsetLiteral = query.match(/OFFSET\s+(\d+)/i);
  const offsetBound = query.match(/OFFSET\s+\$(\d+)/i);
  const offset = offsetLiteral
    ? Number(offsetLiteral[1])
    : offsetBound
      ? Number(params[Number(offsetBound[1]) - 1])
      : 0;
  if (!paged && Number.isInteger(offset) && offset > 0) list = list.slice(offset);
  const limit = limitFrom(query, params);
  if (limit == null) return list;
  return list.slice(0, limit);
}

function applySql(query, params) {
  queries.push({ text: query, values: params });
  const insert = query.match(/INSERT INTO\s+(\w+)\s*\(([^)]+)\)/i);
  if (insert) {
    const columns = insert[2].split(",").map((column) => column.trim());
    const row = {};
    columns.forEach((column, index) => {
      row[column] = params[index] ?? null;
    });
    if (insert[1] === "issues") issues.push(row);
    if (insert[1] === "pending_checkinout") pending.push(row);
    return { fields: [], rows: [], command: "INSERT", rowCount: 1 };
  }
  if (/SELECT/i.test(query) && /FROM\s+issues/i.test(query)) {
    if (/COUNT\s*\(/i.test(query)) {
      return {
        fields: [{ name: "count", dataTypeID: 20 }],
        rows: [[String(issues.length)]],
        command: "SELECT",
        rowCount: 1,
      };
    }
    return rowsResponse(selectIssues(query, params));
  }
  return { fields: [], rows: [], command: "OK", rowCount: 0 };
}

function decision(urgent) {
  if (!urgent) {
    return {
      guest_requesting_visit: false,
      issue_needs_attention: false,
      corrected_category: "MAINTENANCE",
      send_sms: false,
      sms_to_key: null,
      sms_message: "",
      send_call: false,
      call_to_key: null,
      create_task: false,
      task_title: "",
      task_description: "",
      task_priority: "low",
      task_assignee_key: null,
      task_type: "next_clean",
      reasoning: "no visit was requested",
    };
  }
  return {
    guest_requesting_visit: true,
    issue_needs_attention: true,
    corrected_category: "MAINTENANCE",
    send_sms: true,
    sms_to_key: "ryan",
    sms_message: "*AI Msg* Pat at Delta Dawn asking if someone can come look at the hot tub.",
    send_call: false,
    call_to_key: null,
    create_task: false,
    task_title: "Hot tub",
    task_description: "Guest asked for a visit.",
    task_priority: "high",
    task_assignee_key: "ryan",
    task_type: "urgent",
    reasoning: "guest asked for someone to come out",
  };
}

function jsonResponse(body) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

globalThis.fetch = async (url, init = {}) => {
  const href = String(url);
  const host = new URL(href).host;
  const method = init.method || "GET";
  const body = init.body == null ? "" : String(init.body);
  if (host === "api.placeholder.invalid") {
    const message = JSON.parse(body);
    const result = applySql(message.query, message.params ?? []);
    return jsonResponse(result);
  }
  http.push({ href, host, method, body });
  if (host === "api.anthropic.com") {
    const message = JSON.parse(body);
    const userText = JSON.stringify(message.messages ?? "");
    if (userText.includes("summarizing vacation rental")) {
      return jsonResponse({
        id: "msg_test",
        type: "message",
        role: "assistant",
        model: "claude-sonnet-4-5",
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
        content: [{ type: "text", text: JSON.stringify(["Hot tub temperature"]) }],
      });
    }
    // The system prompt's examples also contain this phrase. Only the caller's
    // action item, which is placed in the user message, decides the stubbed route.
    const urgent = userText.includes("come fix");
    return jsonResponse({
      id: "msg_test",
      type: "message",
      role: "assistant",
      model: "claude-sonnet-4-5",
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
      content: [{ type: "text", text: JSON.stringify(decision(urgent)) }],
    });
  }
  if (host === "api.openphone.com") {
    return jsonResponse({ data: { id: "msg_test" } });
  }
  throw new Error(`unexpected network request ${method} ${href}`);
};

const db = await import("../lib/db.ts");
const webhookModule = await import("../api/hostbuddy-webhook.ts");
const issuesModule = await import("../api/issues.ts");
const summarizeModule = await import("../api/summarize-issues.ts");

const webhook = webhookModule.default;
const issuesHandler = issuesModule.default;
const summarize = summarizeModule.default;

function reset() {
  issues.length = 0;
  pending.length = 0;
  queries.length = 0;
  http.length = 0;
}

function modelCalls() {
  return http.filter((call) => call.host === "api.anthropic.com" && call.href.includes("/v1/messages"));
}

function smsCalls() {
  return http.filter((call) => call.host === "api.openphone.com" && call.href.includes("/messages"));
}

function issueInserts() {
  return queries.filter((query) => /INSERT INTO issues/i.test(query.text));
}

function pendingInserts() {
  return queries.filter((query) => /INSERT INTO pending_checkinout/i.test(query.text));
}

function issueBodySelects() {
  return queries.filter(
    (query) =>
      /SELECT/i.test(query.text) &&
      /FROM\s+issues/i.test(query.text) &&
      !/COUNT\s*\(/i.test(query.text)
  );
}

async function invoke(handler, req) {
  const res = {
    statusCode: 0,
    body: undefined,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
  await handler(req, res);
  return res;
}

function actionItem(overrides = {}) {
  return {
    id: "action-1",
    status: "incomplete",
    category: "MAINTENANCE",
    item: "The hot tub heater is not reaching temperature.",
    guest_name: "Pat Guest",
    reservation_id: "reservation-1",
    conversation_id: "conversation-1",
    property_name: "delta-dawn-retreat",
    property_alias: "Delta Dawn Retreat",
    created_at_utc: "2026-06-01T15:00:00.000Z",
    ...overrides,
  };
}

function payload(items, overrides = {}) {
  return {
    hook_id: "hook-1",
    hook_timestamp: "2026-06-01T15:00:00.000Z",
    hook_type: "action_items",
    user_id: "public-caller",
    action_items: items,
    ...overrides,
  };
}

function postWebhook(body) {
  return invoke(webhook, {
    method: "POST",
    headers: {},
    query: {},
    body,
  });
}

test("an unauthenticated maintenance item is stored and sent to the model", async () => {
  reset();
  const item = actionItem({ item: "The hot tub heater is not reaching temperature." });
  const res = await postWebhook(payload([item]));

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.status, "ok");
  assert.equal(modelCalls().length, 1);
  assert.equal(issueInserts().length, 1);
  assert.match(modelCalls()[0].body, /hot tub heater/);
  assert.equal(issueInserts()[0].values[7], item.item);
  assert.equal(smsCalls().length, 0);

  const feed = await invoke(issuesHandler, { method: "GET", headers: {}, query: {} });
  assert.equal(feed.statusCode, 200);
  assert.ok(feed.body.issues.some((row) => row.action_item === item.item));
});

test("an unauthenticated visit request can send an SMS", async () => {
  reset();
  const item = actionItem({
    item: "Can someone come fix the hot tub heater today?",
  });
  const res = await postWebhook(payload([item]));

  assert.equal(res.statusCode, 200);
  assert.equal(modelCalls().length, 1);
  assert.equal(smsCalls().length, 1);
  assert.match(smsCalls()[0].body, /come look at the hot tub/);
  assert.equal(issueInserts().length, 1);
});

test("a batch larger than the action-item cap is refused before any side effect", async () => {
  reset();
  const items = Array.from({ length: MAX_ACTION_ITEMS + 1 }, (_, index) =>
    actionItem({
      id: `action-${index}`,
      item: `The hot tub heater is not reaching temperature (${index}).`,
    })
  );
  const res = await postWebhook(payload(items));

  assert.ok(res.statusCode >= 400 && res.statusCode < 500, `status ${res.statusCode}`);
  assert.equal(modelCalls().length, 0);
  assert.equal(smsCalls().length, 0);
  assert.equal(issueInserts().length, 0);
  assert.equal(pendingInserts().length, 0);
});

test("the same oversized batch is refused when the body arrives as a JSON string", async () => {
  reset();
  const items = Array.from({ length: MAX_ACTION_ITEMS + 1 }, (_, index) =>
    actionItem({
      id: `string-body-${index}`,
      item: `Supply of towels is short for this stay (${index}).`,
      category: "SUPPLY",
    })
  );
  const res = await postWebhook(JSON.stringify(payload(items)));

  assert.ok(res.statusCode >= 400 && res.statusCode < 500, `status ${res.statusCode}`);
  assert.equal(modelCalls().length, 0);
  assert.equal(issueInserts().length, 0);
});

test("a batch at the action-item cap is still accepted", async () => {
  reset();
  const items = Array.from({ length: MAX_ACTION_ITEMS }, (_, index) =>
    actionItem({
      id: `capped-${index}`,
      item: `The arcade cabinet is unplugged (${index}).`,
    })
  );
  const res = await postWebhook(payload(items));

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.status, "ok");
  assert.equal(modelCalls().length, MAX_ACTION_ITEMS);
  assert.equal(issueInserts().length, MAX_ACTION_ITEMS);
});

test("text longer than the field cap is refused before save or a model call", async () => {
  const fields = [
    ["hook_id", (value) => payload([actionItem()], { hook_id: value })],
    ["hook_type", (value) => payload([actionItem()], { hook_type: value })],
    ["hook_timestamp", (value) => payload([actionItem()], { hook_timestamp: value })],
    ["user_id", (value) => payload([actionItem()], { user_id: value })],
    ["id", (value) => payload([actionItem({ id: value })])],
    ["status", (value) => payload([actionItem({ status: value })])],
    ["category", (value) => payload([actionItem({ category: value })])],
    ["item", (value) => payload([actionItem({ item: value })])],
    ["guest_name", (value) => payload([actionItem({ guest_name: value })])],
    ["reservation_id", (value) => payload([actionItem({ reservation_id: value })])],
    ["conversation_id", (value) => payload([actionItem({ conversation_id: value })])],
    ["property_name", (value) => payload([actionItem({ property_name: value })])],
    ["property_alias", (value) => payload([actionItem({ property_alias: value })])],
    ["created_at_utc", (value) => payload([actionItem({ created_at_utc: value })])],
  ];
  const tooLong = "x".repeat(MAX_TEXT_CHARS + 1);

  for (const [name, build] of fields) {
    reset();
    const res = await postWebhook(build(tooLong));
    assert.ok(res.statusCode >= 400 && res.statusCode < 500, name);
    assert.equal(modelCalls().length, 0, name);
    assert.equal(smsCalls().length, 0, name);
    assert.equal(issueInserts().length, 0, name);
    assert.equal(pendingInserts().length, 0, name);
  }
});

test("text at the field cap is still accepted", async () => {
  reset();
  const item = actionItem({ item: "n".repeat(MAX_TEXT_CHARS) });
  const res = await postWebhook(payload([item]));

  assert.equal(res.statusCode, 200);
  assert.equal(modelCalls().length, 1);
  assert.equal(issueInserts().length, 1);
  assert.equal(issueInserts()[0].values[7].length, MAX_TEXT_CHARS);
});

test("an oversized early check-in batch is refused before pending rows are stored", async () => {
  reset();
  const items = Array.from({ length: MAX_ACTION_ITEMS + 1 }, (_, index) =>
    actionItem({
      id: `checkin-${index}`,
      item: `Guest asked for an early check-in with bags (${index}).`,
      category: "RESERVATION CHANGES",
    })
  );
  const res = await postWebhook(payload(items));

  assert.ok(res.statusCode >= 400 && res.statusCode < 500, `status ${res.statusCode}`);
  assert.equal(modelCalls().length, 0);
  assert.equal(pendingInserts().length, 0);
  assert.equal(issueInserts().length, 0);
});

test("one early check-in is queued and does not call the model", async () => {
  reset();
  const res = await postWebhook(
    payload([actionItem({ item: "Guest asked for an early check-in with bags." })])
  );

  assert.equal(res.statusCode, 200);
  assert.equal(modelCalls().length, 0);
  assert.equal(pendingInserts().length, 1);
  assert.equal(issueInserts().length, 0);
});

test("an oversized pet-fee batch is refused before any SMS", async () => {
  reset();
  const items = Array.from({ length: MAX_ACTION_ITEMS + 1 }, (_, index) =>
    actionItem({
      id: `pet-${index}`,
      item: `Guest wants to bring a dog and pay the pet fee (${index}).`,
      category: "GUEST REQUESTS",
    })
  );
  const res = await postWebhook(payload(items));

  assert.ok(res.statusCode >= 400 && res.statusCode < 500, `status ${res.statusCode}`);
  assert.equal(smsCalls().length, 0);
  assert.equal(modelCalls().length, 0);
  assert.equal(issueInserts().length, 0);
  assert.equal(pendingInserts().length, 0);
});

test("one pet-fee item sends one SMS and does not call the model", async () => {
  reset();
  const res = await postWebhook(
    payload([
      actionItem({
        item: "Guest wants to bring a dog and pay the pet fee.",
        category: "GUEST REQUESTS",
      }),
    ])
  );

  assert.equal(res.statusCode, 200);
  assert.equal(modelCalls().length, 0);
  assert.equal(smsCalls().length, 1);
});

test("a long early check-in description is refused before it is stored", async () => {
  reset();
  const res = await postWebhook(
    payload([
      actionItem({
        item: `Guest asked for an early check-in. ${"y".repeat(MAX_TEXT_CHARS)}`,
      }),
    ])
  );

  assert.ok(res.statusCode >= 400 && res.statusCode < 500);
  assert.equal(pendingInserts().length, 0);
  assert.equal(modelCalls().length, 0);
});

async function seedIssues(count) {
  for (let index = 0; index < count; index++) {
    await db.saveIssue({
      id: `seed-${String(index).padStart(4, "0")}`,
      timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
      property: "Delta Dawn Retreat",
      property_id: "delta-dawn",
      guest_name: "Pat Guest",
      reservation_id: "reservation-1",
      category: "MAINTENANCE",
      action_item: `Seeded heater report ${index}`,
      guest_requested_visit: false,
      task_type: "none",
      sms_sent: false,
      task_created: false,
      asana_task_id: null,
      asana_task_url: null,
      claude_reasoning: "seed",
      conversation_length: 0,
      notified_contact: null,
    });
  }
}

test("the issue feed pages at a fixed size and does not select every row", async () => {
  reset();
  const total = MAX_PAGE_SIZE * 2 + 20;
  await seedIssues(total);
  queries.length = 0;

  const seen = [];
  let cursor;
  let pages = 0;
  while (pages < 6) {
    const query = cursor ? { limit: String(MAX_PAGE_SIZE), cursor } : {};
    const res = await invoke(issuesHandler, { method: "GET", headers: {}, query });
    assert.equal(res.statusCode, 200);
    assert.ok(Array.isArray(res.body.issues));
    assert.ok(res.body.issues.length <= MAX_PAGE_SIZE);
    if (!cursor) {
      assert.equal(res.body.issues.length, MAX_PAGE_SIZE);
      assert.equal(res.body.issues[0].id, `seed-${String(total - 1).padStart(4, "0")}`);
    }
    for (const row of res.body.issues) {
      assert.ok(!seen.includes(row.id), row.id);
      seen.push(row.id);
    }
    for (const select of issueBodySelects()) {
      const limit = limitFrom(select.text, select.values);
      assert.ok(
        limit != null && limit >= 1 && limit <= MAX_PAGE_SIZE,
        `issue select has no bounded LIMIT: ${select.text}`
      );
    }
    cursor = res.body.nextCursor;
    pages += 1;
    if (!cursor) break;
  }

  assert.equal(seen.length, total);
  assert.equal(cursor, null);
});

test("a requested page size above the cap is not honored", async () => {
  reset();
  await seedIssues(MAX_PAGE_SIZE + 5);
  queries.length = 0;

  const res = await invoke(issuesHandler, {
    method: "GET",
    headers: {},
    query: { limit: String(MAX_PAGE_SIZE + 100) },
  });

  if (res.statusCode === 400) {
    assert.equal(issueBodySelects().length, 0);
    return;
  }
  assert.equal(res.statusCode, 200);
  assert.ok(res.body.issues.length <= MAX_PAGE_SIZE);
  assert.ok(issueBodySelects().length > 0);
  for (const select of issueBodySelects()) {
    const limit = limitFrom(select.text, select.values);
    assert.ok(limit != null && limit >= 1 && limit <= MAX_PAGE_SIZE, select.text);
  }
});

function loadDashboard(fetchImpl) {
  const code = readFileSync(new URL("../public/dashboard.js", import.meta.url), "utf8");
  const context = {
    console,
    setInterval() {
      return 0;
    },
    setTimeout,
    clearInterval() {},
    fetch: fetchImpl,
    document: {
      addEventListener() {},
      getElementById() {
        return {
          innerHTML: "",
          textContent: "",
          value: "all",
          classList: { add() {}, remove() {} },
          addEventListener() {},
          querySelectorAll() {
            return [];
          },
        };
      },
    },
  };
  vm.createContext(context);
  vm.runInContext(code, context);
  return context;
}

test("the dashboard poll requests a bounded issue page", () => {
  const urls = [];
  const context = loadDashboard((url) => {
    urls.push(String(url));
    return new Promise(() => {});
  });
  context.loadData();

  assert.equal(urls.length, 1);
  const parsed = new URL(urls[0], "http://dashboard.local");
  assert.equal(parsed.pathname, "/api/issues");
  const limit = Number(parsed.searchParams.get("limit"));
  assert.ok(Number.isInteger(limit) && limit >= 1 && limit <= MAX_PAGE_SIZE);
});

test("repeat-issue clustering does not read the full operational history", async () => {
  let reads = 0;
  const many = Array.from({ length: MAX_PAGE_SIZE * 5 }, (_, index) => ({
    category: "MAINTENANCE",
    property_id: index % 2 === 0 ? "delta-dawn" : "legobii",
    timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
    get action_item() {
      reads += 1;
      return `uniqueword${index}a uniqueword${index}b uniqueword${index}c`;
    },
  }));
  const context = loadDashboard(async () => ({
    ok: true,
    json: async () => ({ labels: [] }),
  }));

  context.renderRepeatIssues(many);
  await new Promise((resolve) => setTimeout(resolve, 0));

  // Fingerprints read each included item once, and the summary request can read
  // those same items again. A full-history pass is several times this budget.
  assert.ok(reads <= MAX_PAGE_SIZE * 3, `action_item reads ${reads}`);
});

test("summarize-issues rejects an oversized group list before calling the model", async () => {
  reset();
  const groups = Array.from({ length: MAX_SUMMARY_GROUPS + 1 }, (_, index) => [
    `Hot tub heater report ${index}`,
  ]);
  const res = await invoke(summarize, {
    method: "POST",
    headers: {},
    query: {},
    body: { groups },
  });

  assert.ok(res.statusCode >= 400 && res.statusCode < 500, `status ${res.statusCode}`);
  assert.equal(modelCalls().length, 0);
});

test("summarize-issues rejects an oversized group before calling the model", async () => {
  reset();
  const groups = [
    Array.from({ length: MAX_SUMMARY_GROUP_ITEMS + 1 }, (_, index) => `towel report ${index}`),
  ];
  const res = await invoke(summarize, {
    method: "POST",
    headers: {},
    query: {},
    body: { groups },
  });

  assert.ok(res.statusCode >= 400 && res.statusCode < 500);
  assert.equal(modelCalls().length, 0);
});

test("summarize-issues rejects an oversized string before calling the model", async () => {
  reset();
  const res = await invoke(summarize, {
    method: "POST",
    headers: {},
    query: {},
    body: { groups: [["z".repeat(MAX_TEXT_CHARS + 1)]] },
  });

  assert.ok(res.statusCode >= 400 && res.statusCode < 500);
  assert.equal(modelCalls().length, 0);
});

test("summarize-issues still summarizes a small group", async () => {
  reset();
  const res = await invoke(summarize, {
    method: "POST",
    headers: {},
    query: {},
    body: { groups: [["Hot tub is not reaching temperature"]] },
  });

  assert.equal(res.statusCode, 200);
  assert.ok(Array.isArray(res.body.labels));
  assert.equal(modelCalls().length, 1);
});
