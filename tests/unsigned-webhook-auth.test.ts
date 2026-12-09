/**
 * Spec for Hostbuddy webhook authentication.
 *
 * POST /api/hostbuddy-webhook must fail closed unless the request presents
 * header `x-hostbuddy-signature`, the lowercase hex HMAC-SHA256 of the exact
 * request body, keyed with the current HOSTBUDDY_WEBHOOK_SECRET.
 *
 * - When the body is a string, sign that string.
 * - When the body is an object, sign JSON.stringify(body).
 * - Read HOSTBUDDY_WEBHOOK_SECRET on every request. Missing or empty rejects.
 * - Compare with crypto.timingSafeEqual. A different length must be a 401,
 *   not a thrown exception.
 * - Reject before any outbound call: no database query, no model call, no
 *   Hospitable read or write, no Quo SMS, and no Asana task.
 *
 * These tests fail while that check is absent.
 */

import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";

const SECRET = "placeholder-webhook-secret";
const CRON_SECRET = "placeholder-cron-secret";
const FROM_NUMBER = "+15555550100";
const RYAN_PHONE = "+15555550111";
const AMANDA_PHONE = "+15555550122";
const BUSINESS_PHONE = "+18652811917";
const DELTA_PROJECT = "placeholder-delta-project";
const STR_TASKS_PROJECT = "1214955401068301";
const RESERVATION_DATES = {
  checkin: "2026-12-10",
  checkout: "2026-12-15",
};

type Call = { url: string; method: string; body: string };
type PendingRow = {
  id: string;
  created_at: string;
  process_after: string;
  status: string;
  type: string;
  reservation_id: string;
  property_id: string;
  property_alias: string;
  guest_name: string;
  guest_first_name: string;
  action_item: string;
  requested_time: string | null;
  fee: number;
};

const calls: Call[] = [];
const pending = new Map<string, PendingRow>();
let simulatedNow = Date.now();
let originalFetch: typeof fetch;
let webhook: (req: any, res: any) => Promise<void>;
let processPending: (req: any, res: any) => Promise<void>;

function setPlaceholderEnv(): void {
  process.env.HOSTBUDDY_WEBHOOK_SECRET = SECRET;
  process.env.CRON_SECRET = CRON_SECRET;
  process.env.ANTHROPIC_API_KEY = "placeholder-anthropic-key";
  process.env.QUO_API_KEY = "placeholder-quo-key";
  process.env.QUO_FROM_NUMBER = FROM_NUMBER;
  process.env.RYAN_PHONE = RYAN_PHONE;
  process.env.AMANDA_PHONE = AMANDA_PHONE;
  process.env.ASANA_API_KEY = "placeholder-asana-key";
  process.env.ASANA_PROJECT_DELTA_DAWN = DELTA_PROJECT;
  process.env.ASANA_PROJECT_LEGOBII = "placeholder-legobii-project";
  process.env.ASANA_USER_RYAN = "placeholder-ryan-user";
  process.env.ASANA_USER_AMANDA = "placeholder-amanda-user";
  process.env.HOSPITABLE_API_KEY = "placeholder-hospitable-key";
  process.env.DATABASE_URL = "postgres://placeholder:placeholder@db.placeholder.local/hostbuddy";
}

function sign(raw: string, secret = SECRET): string {
  return createHmac("sha256", secret).update(raw).digest("hex");
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function emptyNeon(): Response {
  return jsonResponse(200, { fields: [], rows: [], command: "OK", rowCount: 0 });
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
] as const;

function pendingSelect(rows: PendingRow[]): Response {
  return jsonResponse(200, {
    fields: PENDING_FIELDS.map((name) => ({
      name,
      dataTypeID: name === "fee" ? 23 : 25,
    })),
    rows: rows.map((row) =>
      PENDING_FIELDS.map((name) => {
        const value = row[name];
        if (value === null || value === undefined) return null;
        return name === "fee" ? String(value) : value;
      })
    ),
    command: "SELECT",
    rowCount: rows.length,
  });
}

function handleNeon(rawBody: string): Response {
  const parsed = JSON.parse(rawBody) as { query?: string; params?: unknown[] };
  const query = (parsed.query ?? "").replace(/\s+/g, " ").trim();
  const params = parsed.params ?? [];
  const lower = query.toLowerCase();

  if (lower.startsWith("insert into pending_checkinout")) {
    const [
      id,
      created_at,
      process_after,
      status,
      type,
      reservation_id,
      property_id,
      property_alias,
      guest_name,
      guest_first_name,
      action_item,
    ] = params.map((value) => String(value));
    pending.set(id, {
      id,
      created_at,
      process_after,
      status,
      type,
      reservation_id,
      property_id,
      property_alias,
      guest_name,
      guest_first_name,
      action_item,
      requested_time: null,
      fee: 0,
    });
    return emptyNeon();
  }

  if (lower.startsWith("update pending_checkinout set status")) {
    const status = String(params[0]);
    const id = String(params[1]);
    const row = pending.get(id);
    if (row) row.status = status;
    return emptyNeon();
  }

  if (lower.startsWith("update pending_checkinout set requested_time")) {
    const row = pending.get(String(params[2]));
    if (row) {
      row.requested_time = String(params[0]);
      row.fee = Number(params[1]);
    }
    return emptyNeon();
  }

  if (lower.includes("from pending_checkinout") && lower.includes("status = 'pending'")) {
    const due = [...pending.values()]
      .filter((row) => row.status === "pending" && Date.parse(row.process_after) <= simulatedNow)
      .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
    return pendingSelect(due);
  }

  if (lower.includes("from pending_checkinout")) {
    return pendingSelect([]);
  }

  return emptyNeon();
}

function reservationPayload(id: string): unknown {
  return {
    data: {
      id,
      platform: "airbnb",
      code: "HMBTTEST01",
      attributes: {
        start_date: RESERVATION_DATES.checkin,
        end_date: RESERVATION_DATES.checkout,
        check_in_time: "16:00",
        check_out_time: "10:00",
        guest: { name: "Sarah Thompson" },
        property_id: "prop-delta",
      },
    },
  };
}

function modelText(requestBody: string): string {
  const body = JSON.parse(requestBody) as {
    system?: string;
    messages?: Array<{ content?: unknown }>;
  };
  const system = typeof body.system === "string" ? body.system : "";
  const content = body.messages?.[0]?.content;
  const user = typeof content === "string" ? content : JSON.stringify(content ?? "");

  if (user.includes("Did the guest specify a specific time")) {
    const requestText = user.match(/Guest request text: "([^"]*)"/)?.[1] ?? "";
    const clock = requestText.match(/(\d{1,2}):(\d{2})\s*(am|pm)/i);
    if (!clock) {
      return JSON.stringify({ requestedTime: null, hoursEarly: 0, hoursLate: 0, fee: 0 });
    }
    let hour = Number(clock[1]);
    const minute = clock[2];
    const suffix = clock[3].toLowerCase();
    if (suffix === "pm" && hour < 12) hour += 12;
    if (suffix === "am" && hour === 12) hour = 0;
    const requestedTime = `${String(hour).padStart(2, "0")}:${minute}`;
    const late = user.includes("late checkout");
    const hoursLate = late ? Math.floor((hour * 60 + Number(minute) - 10 * 60) / 60) : 0;
    return JSON.stringify({
      requestedTime,
      hoursEarly: 0,
      hoursLate: Math.max(0, hoursLate),
      fee: late ? Math.max(0, hoursLate) * 25 : 0,
    });
  }

  const urgent =
    system.includes('"**TEST**"') &&
    (user.includes("**TEST**") || /can someone come/i.test(user));
  if (urgent) {
    const property = user.match(/property: (.+)/)?.[1] ?? "";
    const key = /legobii|le gobi/i.test(property) ? "amanda" : "ryan";
    return JSON.stringify({
      guest_requesting_visit: true,
      issue_needs_attention: true,
      corrected_category: "MAINTENANCE",
      send_sms: true,
      sms_to_key: key,
      sms_message: `*AI Msg* Sarah at Delta Dawn needs a maintenance visit.`,
      send_call: true,
      call_to_key: key,
      create_task: true,
      task_title: "**TEST** Delta Dawn maintenance visit",
      task_description: "Guest asked for someone to come out.",
      task_priority: "high",
      task_assignee_key: key,
      task_type: "urgent",
      reasoning: "The action item asks for a maintenance visit.",
    });
  }

  if (/arcade/i.test(user)) {
    return JSON.stringify({
      guest_requesting_visit: false,
      issue_needs_attention: true,
      corrected_category: "OTHER",
      send_sms: false,
      sms_to_key: null,
      sms_message: "",
      send_call: false,
      call_to_key: null,
      create_task: true,
      task_title: "Arcade game not working",
      task_description: "Guest reported an arcade game is not working.",
      task_priority: "medium",
      task_assignee_key: null,
      task_type: "next_clean",
      reasoning: "Physical issue for the next clean.",
    });
  }

  return JSON.stringify({
    guest_requesting_visit: false,
    issue_needs_attention: false,
    corrected_category: "OTHER",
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
    reasoning: "No action.",
  });
}

function installFetch(): void {
  originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? (typeof input !== "string" && !(input instanceof URL) ? input.method : "GET")).toUpperCase();
    const body = typeof init?.body === "string" ? init.body : "";
    calls.push({ url, method, body });
    const parsed = new URL(url);
    const host = parsed.hostname;

    if (host === "api.anthropic.com" && parsed.pathname === "/v1/messages") {
      return jsonResponse(200, {
        id: "msg_test",
        type: "message",
        role: "assistant",
        model: "claude-sonnet-4-5",
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
        content: [{ type: "text", text: modelText(body) }],
      });
    }

    if (host === "public.api.hospitable.com") {
      if (parsed.pathname.endsWith("/messages") && method === "GET") {
        return jsonResponse(200, { data: [] });
      }
      if (parsed.pathname.endsWith("/messages") && method === "POST") {
        return jsonResponse(200, { data: { id: "message-1" } });
      }
      if (method === "PATCH") {
        return jsonResponse(200, { data: {} });
      }
      if (parsed.pathname === "/v2/reservations") {
        const day = parsed.searchParams.get("start_date");
        if (day === RESERVATION_DATES.checkin) {
          return jsonResponse(200, {
            data: [{ attributes: { end_date: RESERVATION_DATES.checkin, start_date: "2026-12-09" } }],
          });
        }
        return jsonResponse(200, { data: [] });
      }
      const reservationId = parsed.pathname.split("/")[3] ?? "reservation";
      return jsonResponse(200, reservationPayload(reservationId));
    }

    if (host === "api.openphone.com" && parsed.pathname === "/v1/messages") {
      return jsonResponse(200, { data: { id: "quo-message-1" } });
    }

    if (host === "app.asana.com") {
      if (parsed.pathname === "/api/1.0/tasks") {
        return jsonResponse(200, { data: { gid: "asana-task-1" } });
      }
      return jsonResponse(200, { data: {} });
    }

    if (parsed.pathname === "/sql") {
      return handleNeon(body);
    }

    return jsonResponse(400, { error: "unhandled test fetch" });
  };
}

type MockResponse = {
  statusCode: number;
  body: any;
  status: (code: number) => MockResponse;
  json: (payload: unknown) => MockResponse;
};

function mockResponse(): MockResponse {
  return {
    statusCode: 0,
    body: undefined,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
  };
}

function actionItem(overrides: Record<string, string>): Record<string, string> {
  return {
    id: "action-1",
    status: "incomplete",
    category: "MAINTENANCE",
    item: "**TEST** Can someone come fix the hot tub at Delta Dawn?",
    guest_name: "Sarah Thompson",
    reservation_id: "res-delta",
    conversation_id: "conv-1",
    property_name: "Delta Dawn Retreat",
    property_alias: "Delta Dawn",
    created_at_utc: "2026-12-09T03:00:00.000Z",
    ...overrides,
  };
}

function payload(item: Record<string, string>): Record<string, unknown> {
  return {
    hook_id: "hook-1",
    hook_timestamp: "2026-12-09T03:00:00.000Z",
    hook_type: "action_items",
    user_id: "attacker",
    action_items: [item],
  };
}

async function postWebhook(
  body: unknown,
  headers: Record<string, string> = {}
): Promise<MockResponse> {
  const res = mockResponse();
  await webhook({ method: "POST", headers, body }, res);
  return res;
}

async function postSigned(body: unknown, asObject: boolean): Promise<MockResponse> {
  const raw = JSON.stringify(body);
  assert.equal(JSON.stringify(JSON.parse(raw)), raw);
  return postWebhook(asObject ? JSON.parse(raw) : raw, {
    "x-hostbuddy-signature": sign(raw),
  });
}

async function runCron(): Promise<MockResponse> {
  const res = mockResponse();
  await processPending(
    { method: "POST", headers: { "x-cron-secret": CRON_SECRET }, body: {} },
    res
  );
  return res;
}

function ofKind(kind: "quo" | "asana" | "hospitable" | "anthropic" | "neon"): Call[] {
  return calls.filter((call) => {
    const url = new URL(call.url);
    if (kind === "quo") return url.hostname === "api.openphone.com";
    if (kind === "asana") return url.hostname === "app.asana.com";
    if (kind === "hospitable") return url.hostname === "public.api.hospitable.com";
    if (kind === "anthropic") return url.hostname === "api.anthropic.com";
    return url.pathname === "/sql";
  });
}

function assertNoOutbound(label: string): void {
  assert.deepEqual(
    calls.map((call) => `${call.method} ${call.url}`),
    [],
    `${label} performed outbound calls`
  );
  assert.equal(pending.size, 0, `${label} wrote a pending check-in/out row`);
}

function quoMessages(): Array<{ from: string; to: string[]; content: string }> {
  return ofKind("quo").map((call) => JSON.parse(call.body) as { from: string; to: string[]; content: string });
}

function asanaTasks(): Array<{ name: string; notes: string; projects: string[] }> {
  return ofKind("asana")
    .filter((call) => new URL(call.url).pathname === "/api/1.0/tasks")
    .map((call) => (JSON.parse(call.body) as { data: { name: string; notes: string; projects: string[] } }).data);
}

function guestMessages(): Array<{ url: string; body: string }> {
  return ofKind("hospitable")
    .filter((call) => call.method === "POST" && call.url.includes("/messages"))
    .map((call) => ({
      url: call.url,
      body: (JSON.parse(call.body) as { data: { attributes: { body: string } } }).data.attributes.body,
    }));
}

function reservationPatches(): Array<{ url: string; attributes: Record<string, string> }> {
  return ofKind("hospitable")
    .filter((call) => call.method === "PATCH")
    .map((call) => ({
      url: call.url,
      attributes: (JSON.parse(call.body) as { data: { attributes: Record<string, string> } }).data.attributes,
    }));
}

before(async () => {
  setPlaceholderEnv();
  installFetch();
  webhook = (await import("../api/hostbuddy-webhook")).default;
  processPending = (await import("../api/process-pending")).default;
});

beforeEach(() => {
  calls.length = 0;
  pending.clear();
  simulatedNow = Date.now();
  process.env.HOSTBUDDY_WEBHOOK_SECRET = SECRET;
});

after(() => {
  globalThis.fetch = originalFetch;
});

const maintenance = () =>
  payload(
    actionItem({
      reservation_id: "res-maint-delta",
      item: "**TEST** Can someone come fix the hot tub at Delta Dawn?",
    })
  );

test("unsigned maintenance webhook does not text staff or create an Asana task", async () => {
  const res = await postWebhook(maintenance());
  assert.equal(res.statusCode, 401);
  assertNoOutbound("unsigned maintenance webhook");
});

test("signed maintenance webhook texts the property contact and creates the Asana task", async () => {
  const res = await postSigned(maintenance(), true);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.status, "ok");

  const texts = quoMessages();
  assert.ok(texts.some((message) => message.to.includes(RYAN_PHONE) && message.from === FROM_NUMBER && message.content.includes("*AI Msg*")));
  assert.ok(texts.some((message) => message.to.includes(RYAN_PHONE) && message.content.includes("URGENT")));

  const tasks = asanaTasks();
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].name, "**TEST** Delta Dawn maintenance visit");
  assert.ok(tasks[0].projects.includes(DELTA_PROJECT));
  assert.ok(tasks[0].notes.includes("res-maint-delta"));
});

test("unsigned pet-fee webhook does not text the business line", async () => {
  const res = await postWebhook(
    payload(
      actionItem({
        category: "GUEST REQUESTS",
        reservation_id: "res-pet-delta",
        item: "The guest is bringing a dog and asked to pay the pet fee.",
      })
    )
  );
  assert.equal(res.statusCode, 401);
  assertNoOutbound("unsigned pet-fee webhook");
});

test("signed pet-fee webhook texts the business line", async () => {
  const res = await postSigned(
    payload(
      actionItem({
        category: "GUEST REQUESTS",
        reservation_id: "res-pet-delta",
        item: "The guest is bringing a dog and asked to pay the pet fee.",
      })
    ),
    true
  );
  assert.equal(res.statusCode, 200);
  const texts = quoMessages();
  assert.equal(texts.length, 1);
  assert.deepEqual(texts[0].to, [BUSINESS_PHONE]);
  assert.equal(texts[0].from, FROM_NUMBER);
  assert.match(texts[0].content, /Pet fee needed for Sarah Thompson/);
  assert.match(texts[0].content, /res-pet-delta|HMBTTEST01/);
});

test("unsigned late checkout does not queue a reservation change or message the guest", async () => {
  const res = await postWebhook(
    payload(
      actionItem({
        category: "RESERVATION CHANGES",
        reservation_id: "res-late-delta",
        item: "Please approve a late checkout at 2:00pm.",
      })
    )
  );
  assert.equal(res.statusCode, 401);
  assertNoOutbound("unsigned late checkout");

  simulatedNow += 8 * 60 * 1000;
  const cron = await runCron();
  assert.equal(cron.statusCode, 200);
  assert.equal(cron.body.processed, 0);
  assert.equal(reservationPatches().length, 0);
  assert.equal(guestMessages().length, 0);
  assert.equal(quoMessages().length, 0);
});

test("signed late checkout changes that reservation after the delay and messages the guest", async () => {
  const body = payload(
    actionItem({
      category: "RESERVATION CHANGES",
      reservation_id: "res-late-delta",
      item: "Please approve a late checkout at 2:00pm.",
    })
  );
  const res = await postSigned(body, false);
  assert.equal(res.statusCode, 200);
  assert.equal(pending.size, 1);
  const queued = [...pending.values()][0];
  assert.equal(queued.type, "late_checkout");
  assert.equal(queued.reservation_id, "res-late-delta");
  assert.equal(queued.property_id, "delta-dawn");
  const delay = Date.parse(queued.process_after) - Date.parse(queued.created_at);
  assert.ok(delay >= 6 * 60 * 1000 && delay <= 8 * 60 * 1000);

  const immediate = await runCron();
  assert.equal(immediate.body.processed, 0);
  assert.equal(reservationPatches().length, 0);

  simulatedNow = Date.parse(queued.process_after) + 1000;
  const cron = await runCron();
  assert.equal(cron.statusCode, 200);
  assert.equal(cron.body.processed, 1);

  const patches = reservationPatches();
  assert.equal(patches.length, 1);
  assert.ok(patches[0].url.includes("/reservations/res-late-delta"));
  assert.deepEqual(patches[0].attributes, { check_out_time: "14:00" });

  const messages = guestMessages();
  assert.equal(messages.length, 1);
  assert.ok(messages[0].url.includes("/reservations/res-late-delta/messages"));
  assert.match(messages[0].body, /You're all set for a 2:00pm checkout/);

  const texts = quoMessages();
  assert.ok(texts.some((message) => message.to.includes(BUSINESS_PHONE) && /Late checkout approved/.test(message.content) && message.content.includes("res-late-delta")));
  assert.ok(texts.some((message) => message.to.includes(RYAN_PHONE) && /checkout moved to 2:00pm/.test(message.content)));
});

test("unsigned early check-in does not message the guest or the housekeeper", async () => {
  const res = await postWebhook(
    payload(
      actionItem({
        category: "RESERVATION CHANGES",
        reservation_id: "res-early-delta",
        item: "We would like an early check-in if the house is ready.",
      })
    )
  );
  assert.equal(res.statusCode, 401);
  assertNoOutbound("unsigned early check-in");

  simulatedNow += 8 * 60 * 1000;
  await runCron();
  assert.equal(guestMessages().length, 0);
  assert.equal(quoMessages().length, 0);
  assert.equal(reservationPatches().length, 0);
});

test("signed early check-in with a same-day turnover messages the guest and the housekeeper", async () => {
  const res = await postSigned(
    payload(
      actionItem({
        category: "RESERVATION CHANGES",
        reservation_id: "res-early-delta",
        item: "We would like an early check-in if the house is ready.",
      })
    ),
    false
  );
  assert.equal(res.statusCode, 200);
  const queued = [...pending.values()][0];
  assert.equal(queued.type, "early_checkin");
  assert.equal(queued.reservation_id, "res-early-delta");

  simulatedNow = Date.parse(queued.process_after) + 1000;
  const cron = await runCron();
  assert.equal(cron.body.processed, 1);

  const messages = guestMessages();
  assert.equal(messages.length, 1);
  assert.ok(messages[0].url.includes("/reservations/res-early-delta/messages"));
  assert.match(messages[0].body, /can't guarantee early access/);

  const texts = quoMessages();
  assert.ok(texts.some((message) => message.to.includes(RYAN_PHONE) && /early check-in/.test(message.content)));
  assert.equal(reservationPatches().length, 0);
});

test("unsigned non-housekeeper issue does not create an Asana task", async () => {
  const res = await postWebhook(
    payload(
      actionItem({
        category: "OTHER",
        reservation_id: "res-arcade-delta",
        item: "The arcade game is not working.",
      })
    )
  );
  assert.equal(res.statusCode, 401);
  assertNoOutbound("unsigned arcade issue");
});

test("signed non-housekeeper issue creates an Asana task in the STR project", async () => {
  const res = await postSigned(
    payload(
      actionItem({
        category: "OTHER",
        reservation_id: "res-arcade-delta",
        item: "The arcade game is not working.",
      })
    ),
    true
  );
  assert.equal(res.statusCode, 200);
  const tasks = asanaTasks();
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].name, "Arcade game not working");
  assert.ok(tasks[0].projects.includes(STR_TASKS_PROJECT));
  assert.ok(tasks[0].notes.includes("res-arcade-delta"));
  assert.equal(quoMessages().length, 0);
});

test("a missing signature is rejected before any work", async () => {
  const res = await postWebhook(JSON.stringify(maintenance()));
  assert.equal(res.statusCode, 401);
  assertNoOutbound("missing signature");
});

test("a wrong signature of the same length is rejected before any work", async () => {
  const raw = JSON.stringify(maintenance());
  const res = await postWebhook(raw, { "x-hostbuddy-signature": "0".repeat(sign(raw).length) });
  assert.equal(res.statusCode, 401);
  assertNoOutbound("wrong signature");
});

test("a signature for a different body is rejected and that body is not acted on", async () => {
  const original = maintenance();
  const raw = JSON.stringify(original);
  const signature = sign(raw);
  const tampered = JSON.parse(raw) as { action_items: Array<{ reservation_id: string }> };
  tampered.action_items[0].reservation_id = "res-not-authorized";
  const res = await postWebhook(tampered, { "x-hostbuddy-signature": signature });
  assert.equal(res.statusCode, 401);
  assertNoOutbound("tampered body");
  assert.equal(
    calls.some((call) => call.body.includes("res-not-authorized")),
    false
  );
});

test("a short signature is a 401 and not an exception", async () => {
  const res = await postWebhook(JSON.stringify(maintenance()), { "x-hostbuddy-signature": "abc" });
  assert.equal(res.statusCode, 401);
  assertNoOutbound("short signature");
});

test("an unset webhook secret fails closed", async () => {
  delete process.env.HOSTBUDDY_WEBHOOK_SECRET;
  const raw = JSON.stringify(maintenance());
  const res = await postWebhook(raw, { "x-hostbuddy-signature": sign(raw) });
  assert.equal(res.statusCode, 401);
  assertNoOutbound("unset secret");
});

test("an empty webhook secret fails closed", async () => {
  process.env.HOSTBUDDY_WEBHOOK_SECRET = "";
  const raw = JSON.stringify(maintenance());
  const res = await postWebhook(raw, { "x-hostbuddy-signature": sign(raw, "placeholder-webhook-secret") });
  assert.equal(res.statusCode, 401);
  assertNoOutbound("empty secret");
});
