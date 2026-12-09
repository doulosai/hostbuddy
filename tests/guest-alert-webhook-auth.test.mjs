/**
 * Specification for POST /api/hostbuddy-webhook authentication.
 *
 * These tests fail while the vulnerability is present. An internet client that
 * does not present a matching signature must not text staff, create Asana
 * tasks, call the model, enqueue a stay-time change, message a guest, or
 * change a reservation time.
 *
 * A request is authentic only when the header x-hostbuddy-signature is the
 * lowercase hex HMAC-SHA256 of the exact raw body bytes, keyed by
 * HOSTBUDDY_WEBHOOK_SECRET, compared in constant time (including a length
 * check that does not throw). The bytes that are parsed and acted on must be
 * those signed bytes. Pre-parsed JSON that is not those bytes is rejected.
 * Rejection happens before any outbound call.
 *
 * The scheduled processor (api/process-pending.ts) is invoked after intake,
 * the same way the every-five-minute workflow runs it, so a queued stay-time
 * change is part of the assertion.
 *
 * Run from the repository root:
 *   node --test tests/guest-alert-webhook-auth.test.mjs
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { createRequire } from "node:module";
import path from "node:path";
import { Readable } from "node:stream";
import { before, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(root, "tests", ".build");

const SECRET = "test-webhook-secret-placeholder";
const CRON_SECRET = "test-cron-secret-placeholder";
const BUSINESS_PHONE = "+18652811917";
const RYAN_PHONE = "+15555550101";
const AMANDA_PHONE = "+15555550102";

process.env.HOSTBUDDY_WEBHOOK_SECRET = SECRET;
process.env.ANTHROPIC_API_KEY = "test-anthropic-key-placeholder";
process.env.QUO_API_KEY = "test-quo-key-placeholder";
process.env.QUO_FROM_NUMBER = "+15555550100";
process.env.RYAN_PHONE = RYAN_PHONE;
process.env.AMANDA_PHONE = AMANDA_PHONE;
process.env.ASANA_API_KEY = "test-asana-key-placeholder";
process.env.ASANA_PROJECT_DELTA_DAWN = "test-asana-project-delta";
process.env.ASANA_PROJECT_LEGOBII = "test-asana-project-legobii";
process.env.DATABASE_URL = "postgresql://testuser:testpass@db.example.test/neondb";
process.env.CRON_SECRET = CRON_SECRET;
process.env.HOSPITABLE_API_KEY = "test-hospitable-key-placeholder";

const calls = [];
const pending = [];
const issues = [];
let clockOffsetMs = 0;

function nowMs() {
  return Date.now() + clockOffsetMs;
}

function resetWorld() {
  calls.length = 0;
  pending.length = 0;
  issues.length = 0;
  clockOffsetMs = 0;
}

function sign(raw) {
  return createHmac("sha256", SECRET).update(raw).digest("hex");
}

function actionItem(overrides) {
  return {
    id: "item-1",
    status: "incomplete",
    category: "MAINTENANCE",
    item: "The hallway light is out.",
    guest_name: "Signed Guest",
    reservation_id: "res-signed",
    conversation_id: "conv-1",
    property_name: "Delta Dawn Retreat",
    property_alias: "Delta Dawn",
    created_at_utc: "2026-06-01T15:00:00.000Z",
    ...overrides,
  };
}

function payload(items) {
  return {
    hook_id: "hook-1",
    hook_timestamp: "2026-06-01T15:00:00.000Z",
    hook_type: "action_items",
    user_id: "user-1",
    action_items: items,
  };
}

function makeReq({ raw, body, signature, method = "POST", headers = {} }) {
  const chunks = raw === undefined ? [] : [Buffer.from(raw)];
  const req = Readable.from(chunks);
  req.method = method;
  req.headers = Object.fromEntries(
    Object.entries({
      "content-type": "application/json",
      ...headers,
      ...(signature === undefined ? {} : { "x-hostbuddy-signature": signature }),
    }).map(([key, value]) => [key.toLowerCase(), value])
  );
  req.body = body !== undefined ? body : raw;
  req.rawBody = raw;
  return req;
}

function makeRes() {
  return {
    statusCode: null,
    body: undefined,
    headers: {},
    setHeader(name, value) {
      this.headers[name] = value;
      return this;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payloadBody) {
      this.body = payloadBody;
      return this;
    },
    send(payloadBody) {
      this.body = payloadBody;
      return this;
    },
    end(payloadBody) {
      if (payloadBody !== undefined) this.body = payloadBody;
      return this;
    },
  };
}

function emptyResult(command) {
  return { fields: [], rows: [], rowCount: 0, command };
}

const PENDING_FIELDS = [
  "id",
  "created_at",
  "process_after",
  "status",
  "type",
  "reservation_id",
  "property_id",
  "property_alias",
  "guest_name",
  "guest_first_name",
  "action_item",
  "requested_time",
  "fee",
].map((name) => ({ name, dataTypeID: 25 }));

function rowsResult(rows) {
  return {
    command: "SELECT",
    rowCount: rows.length,
    fields: PENDING_FIELDS,
    rows: rows.map((row) => PENDING_FIELDS.map((field) => {
      const value = row[field.name];
      return value === undefined || value === null ? null : String(value);
    })),
  };
}

/**
 * In-memory stand-in for the Neon HTTP SQL endpoint used by
 * @neondatabase/serverless 0.10.4 (index.mjs neon()/Xs).
 * Queries are the statements in lib/db.ts. NOW() is the test clock.
 */
function handleSql(query, params) {
  const q = query.replace(/\s+/g, " ").trim();
  if (/^CREATE TABLE/i.test(q) || /^ALTER TABLE/i.test(q)) return emptyResult("CREATE");
  if (/^INSERT INTO pending_checkinout/i.test(q)) {
    const [
      id, created_at, process_after, status, type, reservation_id, property_id,
      property_alias, guest_name, guest_first_name, action_item,
    ] = params;
    pending.push({
      id, created_at, process_after, status, type, reservation_id, property_id,
      property_alias, guest_name, guest_first_name, action_item,
      requested_time: null,
      fee: 0,
    });
    return emptyResult("INSERT");
  }
  if (/^INSERT INTO issues/i.test(q)) {
    issues.push(params);
    return emptyResult("INSERT");
  }
  if (/^UPDATE pending_checkinout SET status/i.test(q)) {
    const [status, id] = params;
    const row = pending.find((item) => item.id === id);
    if (row) row.status = status;
    return emptyResult("UPDATE");
  }
  if (/^UPDATE pending_checkinout SET requested_time/i.test(q)) {
    const [requestedTime, fee, id] = params;
    const row = pending.find((item) => item.id === id);
    if (row) {
      row.requested_time = requestedTime;
      row.fee = fee;
    }
    return emptyResult("UPDATE");
  }
  if (/^DELETE FROM issues/i.test(q)) return emptyResult("DELETE");
  if (/^SELECT \* FROM issues/i.test(q)) return emptyResult("SELECT");
  if (/^SELECT \* FROM pending_checkinout/i.test(q) && /awaiting_cleaner/i.test(q)) {
    const propertyId = params[0];
    const rows = pending.filter((row) =>
      row.status === "awaiting_cleaner" &&
      row.property_id === propertyId &&
      row.type === "early_checkin"
    );
    return rowsResult(rows.slice(0, 1));
  }
  if (/^SELECT \* FROM pending_checkinout/i.test(q)) {
    const due = pending
      .filter((row) => row.status === "pending" && Date.parse(row.process_after) <= nowMs())
      .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
    return rowsResult(due);
  }
  throw new Error(`Unhandled SQL: ${q}`);
}

function reservationBody(id) {
  return {
    data: {
      id,
      platform: "direct",
      code: "TESTCODE",
      attributes: {
        start_date: "2026-06-01",
        end_date: "2026-06-05",
        check_in_time: "16:00",
        check_out_time: "10:00",
        guest: { name: "Stored Guest" },
        property_id: "prop-delta",
      },
    },
  };
}

/**
 * Model stand-in. It answers only from the instructions in lib/claude.ts and
 * lib/checkinout.ts getCheckInOutDecision, which this process receives as the
 * request body. It does not call the network.
 */
function modelText(requestBody) {
  const system = typeof requestBody.system === "string" ? requestBody.system : "";
  const user = requestBody.messages?.[0]?.content ?? "";
  const userText = typeof user === "string" ? user : JSON.stringify(user);

  if (system.includes('If the action item contains "**TEST**"')) {
    const actionSection = (userText.split("ACTION ITEM FROM HOSTBUDDYAI:")[1] || userText)
      .split("FULL CONVERSATION")[0];
    const legobii = /legobii|legobi/i.test(actionSection);
    const key = legobii ? "amanda" : "ryan";
    const urgent = userText.includes("**TEST**");
    return JSON.stringify({
      guest_requesting_visit: urgent,
      issue_needs_attention: urgent,
      corrected_category: urgent ? "MAINTENANCE" : "OTHER",
      send_sms: urgent,
      sms_to_key: urgent ? key : null,
      sms_message: urgent ? "*AI Msg* Guest at the property asked for a visit." : "",
      send_call: urgent,
      call_to_key: urgent ? key : null,
      create_task: urgent,
      task_title: urgent ? "**TEST** visit requested" : "",
      task_description: urgent ? "Guest asked for someone to come out." : "",
      task_priority: "high",
      task_assignee_key: urgent ? key : null,
      task_type: urgent ? "urgent" : "next_clean",
      reasoning: urgent ? "TEST marker is an urgent visit" : "no action",
    });
  }

  const marker = 'Guest request text: "';
  const start = userText.indexOf(marker);
  let item = userText;
  if (start >= 0) {
    const rest = userText.slice(start + marker.length);
    const end = rest.indexOf('"');
    item = end >= 0 ? rest.slice(0, end) : rest;
  }
  const match = item.match(/\b([01]\d|2[0-3]):([0-5]\d)\b/);
  if (!match) {
    return JSON.stringify({ requestedTime: null, hoursEarly: 0, hoursLate: 0, fee: 0 });
  }
  const requestedTime = `${match[1]}:${match[2]}`;
  const minutes = Number(match[1]) * 60 + Number(match[2]);
  if (/late checkout/i.test(userText)) {
    const hoursLate = Math.floor((minutes - 10 * 60) / 60);
    return JSON.stringify({
      requestedTime,
      hoursEarly: 0,
      hoursLate: Math.max(0, hoursLate),
      fee: Math.max(0, hoursLate) * 25,
    });
  }
  const hoursEarly = Math.floor((15 * 60 - minutes) / 60);
  return JSON.stringify({
    requestedTime,
    hoursEarly: Math.max(0, hoursEarly),
    hoursLate: 0,
    fee: Math.max(0, hoursEarly) * 25,
  });
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function routedFetch(url, init = {}) {
  const method = (init.method || "GET").toUpperCase();
  const bodyText = init.body === undefined ? "" : String(init.body);
  const record = { url: String(url), method, body: bodyText };
  calls.push(record);
  const parsed = new URL(record.url);

  if (parsed.hostname === "api.example.test" && parsed.pathname === "/sql") {
    const sqlBody = JSON.parse(bodyText);
    try {
      return jsonResponse(handleSql(sqlBody.query, sqlBody.params || []));
    } catch (err) {
      return jsonResponse({ message: err.message }, 400);
    }
  }

  if (parsed.hostname === "api.anthropic.com" && parsed.pathname === "/v1/messages") {
    const requestBody = JSON.parse(bodyText);
    return jsonResponse({
      id: "msg_test",
      type: "message",
      role: "assistant",
      model: requestBody.model,
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
      content: [{ type: "text", text: modelText(requestBody) }],
    });
  }

  if (parsed.hostname === "public.api.hospitable.com") {
    if (method === "GET" && parsed.pathname.endsWith("/messages")) {
      return jsonResponse({ data: [] });
    }
    if (method === "GET" && parsed.searchParams.has("property_id")) {
      return jsonResponse({ data: [] });
    }
    if (method === "GET" && /\/reservations\/[^/]+$/.test(parsed.pathname)) {
      const id = parsed.pathname.split("/").pop();
      return jsonResponse(reservationBody(id));
    }
    if (method === "POST" && parsed.pathname.endsWith("/messages")) {
      return jsonResponse({ data: { id: "guest-message-1" } });
    }
    if (method === "PATCH" && /\/reservations\/[^/]+$/.test(parsed.pathname)) {
      return jsonResponse({ data: { id: parsed.pathname.split("/").pop() } });
    }
  }

  if (parsed.hostname === "api.openphone.com" && parsed.pathname === "/v1/messages") {
    return jsonResponse({ data: { id: "sms-1" } });
  }

  if (parsed.hostname === "app.asana.com") {
    if (method === "POST" && parsed.pathname === "/api/1.0/tasks") {
      return jsonResponse({ data: { gid: "task-1" } });
    }
    if (method === "POST" && parsed.pathname.includes("/addTask")) {
      return jsonResponse({ data: {} });
    }
  }

  return jsonResponse({ error: `unexpected outbound ${method} ${record.url}` }, 599);
}

function summarize(list) {
  return list.map((call) => `${call.method} ${call.url} ${call.body.slice(0, 400)}`).join("\n");
}

function isStaffOrVendor(call) {
  return /openphone\.com|asana\.com|anthropic\.com|hospitable\.com|api\.example\.test/.test(call.url);
}

function isEffect(call) {
  return /openphone\.com|asana\.com|anthropic\.com|hospitable\.com/.test(call.url);
}

let webhook;
let processPending;

before(() => {
  global.fetch = routedFetch;
  execFileSync(
    path.join(root, "node_modules", ".bin", "tsc"),
    ["-p", path.join(root, "tests", "tsconfig.json"), "--outDir", outDir],
    { cwd: root, stdio: "inherit" }
  );
  const require = createRequire(import.meta.url);
  webhook = require("./.build/api/hostbuddy-webhook.js").default;
  processPending = require("./.build/api/process-pending.js").default;
});

beforeEach(() => {
  resetWorld();
});

async function postWebhook(req) {
  const res = makeRes();
  await webhook(req, res);
  return res;
}

async function runDueProcessor() {
  clockOffsetMs = 10 * 60 * 1000;
  const req = Readable.from([]);
  req.method = "POST";
  req.headers = { "x-cron-secret": CRON_SECRET, "content-type": "application/json" };
  req.body = {};
  const res = makeRes();
  await processPending(req, res);
  return res;
}

async function intake(raw, { body, signature } = {}) {
  const mark = calls.length;
  const res = await postWebhook(makeReq({
    raw,
    body,
    signature,
  }));
  const duringIntake = calls.slice(mark);
  return { res, duringIntake };
}

test("unsigned pet-fee alert is rejected before any text or vendor call", async () => {
  const body = payload([
    actionItem({
      guest_name: "Pat Example",
      property_alias: "Delta Dawn",
      property_name: "Delta Dawn Retreat",
      item: "Guest wants to bring a dog and pay the pet fee.",
      category: "GUEST REQUESTS",
    }),
  ]);
  const raw = JSON.stringify(body);
  const { res, duringIntake } = await intake(raw, { body, signature: undefined });
  await runDueProcessor();
  assert.deepEqual(
    { status: res.statusCode, calls: duringIntake.filter(isStaffOrVendor).map((c) => c.url) },
    { status: 401, calls: [] },
    `unsigned pet-fee intake must not text ${BUSINESS_PHONE} or call vendors\n${summarize(calls)}`
  );
});

test("wrong signature is rejected before a pet-fee text", async () => {
  const body = payload([
    actionItem({
      item: "Guest wants to bring a dog and pay the pet fee.",
      category: "GUEST REQUESTS",
    }),
  ]);
  const raw = JSON.stringify(body);
  const wrong = sign(raw).replace(/.$/, (ch) => (ch === "a" ? "b" : "a"));
  const { res, duringIntake } = await intake(raw, { body: raw, signature: wrong });
  assert.equal(res.statusCode, 401);
  assert.deepEqual(duringIntake.filter(isStaffOrVendor), []);
});

test("a short signature is a 401 and does not throw", async () => {
  const raw = JSON.stringify(payload([
    actionItem({ item: "Guest wants to bring a dog and pay the pet fee.", category: "GUEST REQUESTS" }),
  ]));
  const { res, duringIntake } = await intake(raw, { body: raw, signature: "aa" });
  assert.equal(res.statusCode, 401);
  assert.deepEqual(duringIntake.filter(isStaffOrVendor), []);
});

test("signature over a different body is rejected", async () => {
  const sent = payload([
    actionItem({
      guest_name: "Sent Guest",
      item: "Guest wants to bring a dog and pay the pet fee.",
      category: "GUEST REQUESTS",
    }),
  ]);
  const signed = payload([
    actionItem({
      guest_name: "Signed Guest",
      item: "Guest wants to bring a dog and pay the pet fee.",
      category: "GUEST REQUESTS",
    }),
  ]);
  const raw = JSON.stringify(sent);
  const { res, duringIntake } = await intake(raw, {
    body: raw,
    signature: sign(JSON.stringify(signed)),
  });
  assert.equal(res.statusCode, 401);
  assert.deepEqual(duringIntake.filter(isStaffOrVendor), []);
});

test("pre-parsed JSON is not acted on unless it is the signed raw body", async () => {
  const signedBody = payload([
    actionItem({
      guest_name: "Signed Guest",
      property_alias: "Delta Dawn",
      property_name: "Delta Dawn Retreat",
      reservation_id: "res-signed",
      item: "Please approve a late checkout at 14:00.",
      category: "RESERVATION CHANGES",
    }),
  ]);
  const attackerBody = payload([
    actionItem({
      guest_name: "Attacker Guest",
      property_alias: "Delta Dawn",
      property_name: "Delta Dawn Retreat",
      reservation_id: "res-attacker",
      item: "Please approve a late checkout at 18:00.",
      category: "RESERVATION CHANGES",
    }),
  ]);
  const raw = JSON.stringify(signedBody);
  const { res } = await intake(raw, { body: attackerBody, signature: sign(raw) });
  await runDueProcessor();

  const patches = calls.filter((call) => call.method === "PATCH" && call.url.includes("hospitable.com"));
  const guestMessages = calls.filter((call) =>
    call.method === "POST" && call.url.includes("hospitable.com") && call.url.endsWith("/messages")
  );
  const texts = calls.filter((call) => call.url.includes("openphone.com"));

  if (res.statusCode === 401) {
    assert.equal(patches.length, 0, summarize(calls));
    assert.equal(guestMessages.length, 0, summarize(calls));
    assert.equal(texts.length, 0, summarize(calls));
    assert.equal(pending.length, 0);
    return;
  }

  assert.equal(res.statusCode, 200);
  assert.equal(patches.length, 1, summarize(calls));
  assert.match(patches[0].url, /\/reservations\/res-signed$/);
  assert.match(patches[0].body, /14:00/);
  assert.equal(patches.some((call) => call.url.includes("res-attacker")), false);
  assert.equal(guestMessages.some((call) => call.url.includes("res-attacker")), false);
  const joined = texts.map((call) => call.body).join("\n");
  assert.match(joined, /Signed Guest/);
  assert.equal(joined.includes("Attacker Guest"), false);
});

test("unsigned urgent test-marker alert does not text the housekeeper or create a task", async () => {
  const raw = JSON.stringify(payload([
    actionItem({
      property_name: "Delta Dawn Retreat",
      property_alias: "Delta Dawn",
      item: "**TEST** Guest is asking if someone can come look at the AC.",
      category: "MAINTENANCE",
    }),
  ]));
  const { res, duringIntake } = await intake(raw, { body: JSON.parse(raw) });
  await runDueProcessor();
  assert.equal(res.statusCode, 401, summarize(calls));
  assert.deepEqual(duringIntake.filter(isStaffOrVendor), [], summarize(calls));
  assert.equal(calls.filter(isEffect).length, 0, summarize(calls));
});

test("unsigned LeGobi urgent alert does not text that housekeeper", async () => {
  const raw = JSON.stringify(payload([
    actionItem({
      property_name: "LeGobi Villa",
      property_alias: "legobii",
      item: "**TEST** Guest is asking if someone can come look at the AC.",
      category: "MAINTENANCE",
      reservation_id: "res-legobii",
    }),
  ]));
  const { res, duringIntake } = await intake(raw, { body: JSON.parse(raw) });
  assert.equal(res.statusCode, 401);
  assert.deepEqual(duringIntake.filter(isStaffOrVendor), []);
  assert.equal(
    calls.some((call) => call.body.includes(AMANDA_PHONE)),
    false,
    summarize(calls)
  );
});

test("unsigned early check-in is rejected before a housekeeper text", async () => {
  const raw = JSON.stringify(payload([
    actionItem({
      item: "Can we do an early check-in at 14:00?",
      category: "RESERVATION CHANGES",
      reservation_id: "res-early",
      guest_name: "Early Guest",
    }),
  ]));
  const { res, duringIntake } = await intake(raw, { body: JSON.parse(raw) });
  await runDueProcessor();
  assert.equal(res.statusCode, 401, summarize(calls));
  assert.deepEqual(duringIntake.filter(isStaffOrVendor), []);
  assert.equal(calls.filter(isEffect).length, 0, summarize(calls));
  assert.equal(pending.length, 0);
});

test("unsigned late checkout is rejected before the reservation time changes", async () => {
  const raw = JSON.stringify(payload([
    actionItem({
      guest_name: "Late Guest",
      property_alias: "Delta Dawn",
      property_name: "Delta Dawn Retreat",
      reservation_id: "res-late",
      item: "Please approve a late checkout at 14:00.",
      category: "RESERVATION CHANGES",
    }),
  ]));
  const { res, duringIntake } = await intake(raw, { body: JSON.parse(raw) });
  const processor = await runDueProcessor();
  const patches = calls.filter((call) => call.method === "PATCH");
  const guestMessages = calls.filter((call) =>
    call.method === "POST" && call.url.includes("/messages") && call.url.includes("hospitable.com")
  );
  assert.equal(res.statusCode, 401, `processor ${processor.statusCode}\n${summarize(calls)}`);
  assert.deepEqual(duringIntake.filter(isStaffOrVendor), [], summarize(calls));
  assert.equal(patches.length, 0, summarize(calls));
  assert.equal(guestMessages.length, 0, summarize(calls));
  assert.equal(calls.filter((call) => call.url.includes("openphone.com")).length, 0, summarize(calls));
  assert.equal(pending.length, 0);
});

test("one unsigned payload with a pet fee and a late checkout does neither", async () => {
  const raw = JSON.stringify(payload([
    actionItem({
      id: "pet",
      item: "Guest wants to bring a dog and pay the pet fee.",
      category: "GUEST REQUESTS",
      guest_name: "Pet Guest",
    }),
    actionItem({
      id: "late",
      item: "Please approve a late checkout at 14:00.",
      category: "RESERVATION CHANGES",
      reservation_id: "res-both",
      guest_name: "Late Guest",
    }),
  ]));
  const { res, duringIntake } = await intake(raw, { body: JSON.parse(raw) });
  await runDueProcessor();
  assert.equal(res.statusCode, 401, summarize(calls));
  assert.deepEqual(duringIntake.filter(isStaffOrVendor), []);
  assert.equal(calls.filter(isEffect).length, 0, summarize(calls));
});

test("a matching signature still sends the pet-fee text for that body", async () => {
  const body = payload([
    actionItem({
      guest_name: "Signed Guest",
      property_alias: "Delta Dawn",
      property_name: "Delta Dawn Retreat",
      item: "Guest wants to bring a dog and pay the pet fee.",
      category: "GUEST REQUESTS",
      reservation_id: "res-pet",
    }),
  ]);
  const raw = JSON.stringify(body);
  const { res } = await intake(raw, { body: raw, signature: sign(raw) });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  const texts = calls.filter((call) => call.method === "POST" && call.url.includes("api.openphone.com"));
  assert.equal(texts.length, 1, summarize(calls));
  const sms = JSON.parse(texts[0].body);
  assert.deepEqual(sms.to, [BUSINESS_PHONE]);
  assert.match(sms.content, /Signed Guest/);
  assert.match(sms.content, /Delta Dawn/);
});

test("a matching signature still texts the housekeeper and creates a task for a test marker", async () => {
  const body = payload([
    actionItem({
      property_name: "Delta Dawn Retreat",
      property_alias: "Delta Dawn",
      guest_name: "Test Family",
      item: "**TEST** Guest is asking if someone can come look at the AC.",
      category: "MAINTENANCE",
      reservation_id: "res-test-marker",
    }),
  ]);
  const raw = JSON.stringify(body);
  const { res } = await intake(raw, { body: raw, signature: sign(raw) });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  const texts = calls.filter((call) => call.method === "POST" && call.url.includes("api.openphone.com"));
  assert.ok(texts.length >= 1, summarize(calls));
  assert.ok(
    texts.some((call) => JSON.parse(call.body).to.includes(RYAN_PHONE)),
    summarize(calls)
  );
  assert.ok(
    calls.some((call) => call.method === "POST" && call.url.includes("app.asana.com/api/1.0/tasks")),
    summarize(calls)
  );
  assert.ok(calls.some((call) => call.url.includes("api.anthropic.com")), summarize(calls));
});

test("a matching signature still lets the scheduler apply that stay's late checkout", async () => {
  const body = payload([
    actionItem({
      guest_name: "Signed Guest",
      property_alias: "Delta Dawn",
      property_name: "Delta Dawn Retreat",
      reservation_id: "res-signed-late",
      item: "Please approve a late checkout at 14:00.",
      category: "RESERVATION CHANGES",
    }),
  ]);
  const raw = JSON.stringify(body);
  const { res } = await intake(raw, { body: raw, signature: sign(raw) });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  const processor = await runDueProcessor();
  assert.equal(processor.statusCode, 200, JSON.stringify(processor.body));
  const patches = calls.filter((call) => call.method === "PATCH" && call.url.includes("hospitable.com"));
  assert.equal(patches.length, 1, summarize(calls));
  assert.match(patches[0].url, /\/reservations\/res-signed-late$/);
  assert.match(patches[0].body, /check_out_time/);
  assert.match(patches[0].body, /14:00/);
  const guestMessages = calls.filter((call) =>
    call.method === "POST" &&
    call.url.includes("hospitable.com") &&
    call.url.endsWith("/messages")
  );
  assert.equal(guestMessages.length, 1, summarize(calls));
  assert.match(guestMessages[0].url, /res-signed-late/);
  assert.match(guestMessages[0].body, /2:00pm/);
});
