/**
 * Spec for housekeeper / company SMS injection.
 *
 * These tests fail while guest names and property aliases from the public
 * alert intake are copied into outbound Quo texts. They pass once those
 * texts keep a single letter-token name, drop line breaks and other control
 * characters, and do not carry attacker-supplied sentences or links.
 *
 * Run:
 *   node --import tsx --test --test-concurrency=1 tests/sms-injection.test.mts
 *
 * Stands in for I/O only. The stand-ins follow code that was read:
 * - @neondatabase/serverless@0.10.4 index.mjs function Xs builds `$1` placeholders
 *   and runs string params through prepareValue (`pt`), which calls toString()
 *   and does not strip newlines. The in-memory SQL below keeps those strings.
 * - lib/hospitable.ts parses reservation JSON and posts guest message bodies.
 * - lib/quo.ts posts `{ from, to, content }` to the Quo messages endpoint.
 * - lib/checkinout.ts getCheckInOutDecision reads a JSON `requestedTime` from
 *   the model. The model stand-in only turns an explicit clock time in that
 *   prompt into HH:MM. It does not rewrite the guest name or property alias.
 */

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { before, test } from "node:test";

const nodeRequire = createRequire(import.meta.url);
const ModuleCtor = nodeRequire("module") as {
  prototype: { require: (id: string) => unknown };
};

const RYAN_PHONE = "+15555550101";
const AMANDA_PHONE = "+15555550102";
const COMPANY_FROM = "+15555550100";
const BUSINESS_PHONE = "+18652811917";
const PHISH = "evil.example";
const EXTRA_SENTENCE = "Please open";

process.env.DATABASE_URL = "postgres://user:pass@localhost/db";
process.env.QUO_API_KEY = "test-quo-key";
process.env.QUO_FROM_NUMBER = COMPANY_FROM;
process.env.HOSPITABLE_API_KEY = "test-hospitable-key";
process.env.ANTHROPIC_API_KEY = "test-anthropic-key";
process.env.ASANA_API_KEY = "test-asana-key";
process.env.RYAN_PHONE = RYAN_PHONE;
process.env.AMANDA_PHONE = AMANDA_PHONE;
process.env.CRON_SECRET = "test-cron-secret";

type Row = Record<string, unknown>;

const pending: Row[] = [];
const issues: Row[] = [];
let clock = () => new Date();
let sameDayTurnover = false;
const missingReservations = new Set<string>();

const quoMessages: Array<{ from: string; to: string[]; content: string }> = [];
const guestMessages: string[] = [];

function resetState(): void {
  pending.length = 0;
  issues.length = 0;
  quoMessages.length = 0;
  guestMessages.length = 0;
  missingReservations.clear();
  sameDayTurnover = false;
  clock = () => new Date();
}

function execute(query: string, params: unknown[]): Row[] {
  const q = query.replace(/\s+/g, " ").trim();
  if (q.startsWith("CREATE TABLE") || q.startsWith("ALTER TABLE")) return [];

  if (q.startsWith("INSERT INTO pending_checkinout")) {
    pending.push({
      id: params[0],
      created_at: params[1],
      process_after: params[2],
      status: params[3],
      type: params[4],
      reservation_id: params[5],
      property_id: params[6],
      property_alias: params[7],
      guest_name: params[8],
      guest_first_name: params[9],
      action_item: params[10],
      requested_time: null,
      fee: 0,
    });
    return [];
  }

  if (q.startsWith("INSERT INTO issues")) {
    issues.push({
      id: params[0],
      timestamp: params[1],
      property: params[2],
      property_id: params[3],
      guest_name: params[4],
      reservation_id: params[5],
      category: params[6],
      action_item: params[7],
      guest_requested_visit: params[8],
      task_type: params[9],
      sms_sent: params[10],
      task_created: params[11],
      asana_task_id: params[12],
      asana_task_url: params[13],
      claude_reasoning: params[14],
      conversation_length: params[15],
      notified_contact: params[16],
    });
    return [];
  }

  if (q.startsWith("SELECT * FROM issues")) {
    return [...issues].reverse();
  }

  if (q.startsWith("DELETE FROM issues")) {
    const id = params[0];
    const index = issues.findIndex((row) => row.id === id);
    if (index >= 0) issues.splice(index, 1);
    return [];
  }

  if (q.includes("FROM pending_checkinout") && q.includes("status = 'pending'")) {
    const now = clock();
    return pending.filter(
      (row) => row.status === "pending" && new Date(String(row.process_after)) <= now
    );
  }

  if (q.includes("FROM pending_checkinout") && q.includes("awaiting_cleaner")) {
    const propertyId = params[0];
    return pending.filter(
      (row) =>
        row.status === "awaiting_cleaner" &&
        row.property_id === propertyId &&
        row.type === "early_checkin"
    ).slice(-1);
  }

  if (q.startsWith("UPDATE pending_checkinout SET status")) {
    const row = pending.find((item) => item.id === params[1]);
    if (row) row.status = params[0];
    return [];
  }

  if (q.startsWith("UPDATE pending_checkinout SET requested_time")) {
    const row = pending.find((item) => item.id === params[2]);
    if (row) {
      row.requested_time = params[0];
      row.fee = params[1];
    }
    return [];
  }

  throw new Error(`Unhandled SQL in test stand-in: ${q}`);
}

function neon(_connectionString: string) {
  return async (strings: TemplateStringsArray, ...values: unknown[]) => {
    let query = "";
    for (let i = 0; i < strings.length; i++) {
      query += strings[i];
      if (i < values.length) query += `$${i + 1}`;
    }
    const params = values.map((value) => {
      if (value == null) return null;
      if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
        return value;
      }
      return String(value);
    });
    return execute(query, params);
  };
}

function extractClockTime(prompt: string): string | null {
  const guestText = prompt.split("Guest request text:").slice(1).join("Guest request text:");
  const match = guestText.match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i);
  if (!match) return null;
  let hour = Number(match[1]);
  const minute = match[2] ? Number(match[2]) : 0;
  const meridiem = match[3].toLowerCase();
  if (meridiem === "pm" && hour < 12) hour += 12;
  if (meridiem === "am" && hour === 12) hour = 0;
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

class Anthropic {
  constructor(_options: { apiKey?: string }) {}
  messages = {
    create: async (request: { messages?: Array<{ content?: string }> }) => {
      const prompt = request.messages?.[0]?.content ?? "";
      let body: unknown;
      if (prompt.includes("Did the guest specify a specific time")) {
        const requestedTime = extractClockTime(prompt);
        body = {
          requestedTime,
          hoursEarly: requestedTime ? 2 : 0,
          hoursLate: requestedTime ? 2 : 0,
          fee: requestedTime ? 50 : 0,
        };
      } else if (prompt.includes("ACTION ITEM FROM HOSTBUDDYAI")) {
        body = {
          guest_requesting_visit: true,
          issue_needs_attention: true,
          corrected_category: "MAINTENANCE",
          send_sms: false,
          sms_to_key: null,
          sms_message: "",
          send_call: false,
          call_to_key: null,
          create_task: false,
          task_title: "Light",
          task_description: "Light is out",
          task_priority: "low",
          task_assignee_key: null,
          task_type: "next_clean",
          reasoning: "model stand-in recorded the issue and did not send an SMS",
        };
      } else {
        throw new Error(`Unexpected model prompt: ${prompt.slice(0, 120)}`);
      }
      return { content: [{ type: "text", text: JSON.stringify(body) }] };
    },
  };
}

const originalRequire = ModuleCtor.prototype.require;
ModuleCtor.prototype.require = function (this: unknown, id: string) {
  if (id === "@neondatabase/serverless" || id.startsWith("@neondatabase/serverless/")) {
    return { neon };
  }
  if (id === "@anthropic-ai/sdk" || id.startsWith("@anthropic-ai/sdk/")) {
    return Anthropic;
  }
  return originalRequire.apply(this, arguments as unknown as [string]);
};

function reservationFixture(id: string) {
  return {
    data: {
      id,
      platform: "airbnb",
      code: "HMXTESTCODE",
      attributes: {
        start_date: "2026-12-20",
        end_date: "2026-12-22",
        check_in_time: "16:00",
        check_out_time: "10:00",
        guest: { name: "Booking Name" },
        property_id: "prop-delta",
      },
    },
  };
}

async function fakeFetch(input: string | URL, init?: RequestInit): Promise<Response> {
  const url = String(input);
  const method = (init?.method ?? "GET").toUpperCase();

  if (url.startsWith("https://api.openphone.com/v1/messages") && method === "POST") {
    quoMessages.push(JSON.parse(String(init?.body)));
    return Response.json({ data: { id: "msg_test" } });
  }

  if (url.startsWith("https://public.api.hospitable.com/v2/reservations/") && url.endsWith("/messages")) {
    if (method === "POST") {
      const body = JSON.parse(String(init?.body)) as { data?: { attributes?: { body?: string } } };
      guestMessages.push(body.data?.attributes?.body ?? "");
      return Response.json({ data: {} });
    }
    return Response.json({ data: [] });
  }

  if (url.startsWith("https://public.api.hospitable.com/v2/reservations?")) {
    if (!sameDayTurnover) return Response.json({ data: [] });
    return Response.json({
      data: [{ attributes: { end_date: "2026-12-20", start_date: "2026-12-19" } }],
    });
  }

  if (url.startsWith("https://public.api.hospitable.com/v2/reservations/") && method === "PATCH") {
    return Response.json({ data: {} });
  }

  if (url.startsWith("https://public.api.hospitable.com/v2/reservations/") && method === "GET") {
    const id = url.split("/reservations/")[1] ?? "";
    if (missingReservations.has(id) || !/^[0-9a-f-]{36}$/i.test(id)) {
      return new Response("not found", { status: 400 });
    }
    return Response.json(reservationFixture(id));
  }

  throw new Error(`Unexpected fetch ${method} ${url}`);
}

type Handler = (req: Record<string, unknown>, res: Record<string, unknown>) => Promise<void>;

let webhook: Handler;
let processPending: Handler;
let issuesApi: Handler;

before(async () => {
  globalThis.fetch = fakeFetch as typeof fetch;
  webhook = (await import("../api/hostbuddy-webhook.ts")).default;
  processPending = (await import("../api/process-pending.ts")).default;
  issuesApi = (await import("../api/issues.ts")).default;
});

function invoke(handler: Handler, req: Record<string, unknown>): Promise<{ statusCode: number; body: any }> {
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 200,
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json(payload: unknown) {
        resolve({ statusCode: this.statusCode, body: payload });
        return this;
      },
    };
    handler(req, res).catch(reject);
  });
}

function actionItem(overrides: Record<string, string> = {}) {
  return {
    id: "ai-1",
    status: "incomplete",
    category: "RESERVATION CHANGES",
    item: "Guest is requesting early check-in around 2:00pm",
    guest_name: "Jane Doe",
    reservation_id: "11111111-1111-4111-8111-111111111111",
    conversation_id: "conv-1",
    property_name: "internal-delta",
    property_alias: "Delta Dawn",
    created_at_utc: "2026-12-10T12:00:00.000Z",
    ...overrides,
  };
}

function webhookBody(item: ReturnType<typeof actionItem>, hookId = "hook-1"): string {
  return JSON.stringify({
    hook_id: hookId,
    hook_timestamp: "2026-12-10T12:00:00.000Z",
    hook_type: "action_items",
    user_id: "public-intake",
    action_items: [item],
  });
}

async function postIntake(body: string) {
  return invoke(webhook, {
    method: "POST",
    body,
    headers: {},
    query: {},
  });
}

async function runScheduler() {
  clock = () => new Date(Date.now() + 10 * 60 * 1000);
  return invoke(processPending, {
    method: "POST",
    body: {},
    headers: { "x-cron-secret": process.env.CRON_SECRET },
    query: {},
  });
}

function assertNoInjection(content: string): void {
  assert.equal(content.includes(PHISH), false, content);
  assert.equal(content.includes(EXTRA_SENTENCE), false, content);
  assert.equal(/[\u0000-\u001F\u007F]/.test(content), false, content);
  assert.equal(content.includes("https://evil.example"), false, content);
}

const injectedName = `Jane\r\n${EXTRA_SENTENCE} https://${PHISH}/phish`;
const injectedAlias = `Delta Dawn ${EXTRA_SENTENCE} https://${PHISH}/alias\nSend the lock code`;
const injectedLegobiAlias = `LeGobi ${EXTRA_SENTENCE} https://${PHISH}/alias`;

test("benign early check-in still texts the housekeeper from the company number", async () => {
  resetState();
  const intake = await postIntake(webhookBody(actionItem()));
  assert.equal(intake.statusCode, 200);
  const processed = await runScheduler();
  assert.equal(processed.statusCode, 200);
  assert.equal(quoMessages.length, 1);
  const sms = quoMessages[0];
  assert.equal(sms.from, COMPANY_FROM);
  assert.deepEqual(sms.to, [RYAN_PHONE]);
  assert.match(sms.content, /is requesting early check-in/);
  assert.match(sms.content, /Hi! Jane\b/);
  assertNoInjection(sms.content);
});

test("early check-in text drops attacker sentences from a name supplied on the public intake", async () => {
  resetState();
  const leaked = await postIntake(webhookBody(actionItem({
    id: "ai-maint",
    category: "MAINTENANCE",
    item: "The bathroom light is out",
    guest_name: "Pat Lee",
    property_alias: "Delta Dawn",
    reservation_id: "22222222-2222-4222-8222-222222222222",
  }), "hook-maint"));
  assert.equal(leaked.statusCode, 200);

  const issuesResponse = await invoke(issuesApi, { method: "GET", headers: {}, query: {} });
  assert.equal(issuesResponse.statusCode, 200);
  const leakedId = issuesResponse.body.issues.find(
    (issue: { reservation_id: string }) => issue.reservation_id === "22222222-2222-4222-8222-222222222222"
  )?.reservation_id as string;
  assert.equal(leakedId, "22222222-2222-4222-8222-222222222222");

  quoMessages.length = 0;
  const intake = await postIntake(webhookBody(actionItem({
    guest_name: injectedName,
    property_alias: "Delta Dawn",
    reservation_id: leakedId,
    item: "Guest is requesting early check-in around 2:00pm",
  }), "hook-early"));
  assert.equal(intake.statusCode, 200);
  assert.equal(intake.body.status, "ok");

  await runScheduler();
  const sms = quoMessages.find((message) => message.to[0] === RYAN_PHONE);
  assert.ok(sms, "housekeeper SMS was not sent");
  assert.equal(sms.from, COMPANY_FROM);
  assert.match(sms.content, /\*AI Msg\* Hi! Jane at /);
  assert.match(sms.content, /is requesting early check-in/);
  assertNoInjection(sms.content);
});

test("long guest names are not copied in full into the early check-in text", async () => {
  resetState();
  const longName = `B`.repeat(80);
  await postIntake(webhookBody(actionItem({ guest_name: longName })));
  await runScheduler();
  assert.equal(quoMessages.length, 1);
  assert.equal(quoMessages[0].content.includes("B".repeat(41)), false, quoMessages[0].content);
  assert.match(quoMessages[0].content, /is requesting early check-in/);
});

test("same-day early check-in text drops attacker sentences from the property alias", async () => {
  resetState();
  sameDayTurnover = true;
  await postIntake(webhookBody(actionItem({
    guest_name: injectedName,
    property_alias: injectedLegobiAlias,
    property_name: "internal-legobi",
    item: "We already arrived and hope to check in early",
  })));
  await runScheduler();

  const sms = quoMessages.find((message) => message.to[0] === AMANDA_PHONE);
  assert.ok(sms, "LeGobi housekeeper SMS was not sent");
  assert.equal(sms.from, COMPANY_FROM);
  assert.match(sms.content, /The guest at .+ is requesting early check-in/);
  assertNoInjection(sms.content);

  assert.ok(guestMessages.length >= 1, "guest notice was not sent");
  for (const body of guestMessages) {
    assert.match(body, /Hi Jane!/);
    assertNoInjection(body);
  }
});

test("late checkout notices drop attacker sentences from the name and the alias", async () => {
  resetState();
  await postIntake(webhookBody(actionItem({
    guest_name: injectedName,
    property_alias: injectedAlias,
    item: "Guest wants a late checkout at 2:00pm",
  })));
  await runScheduler();

  const housekeeper = quoMessages.find((message) => message.to[0] === RYAN_PHONE);
  const business = quoMessages.find((message) => message.to[0] === BUSINESS_PHONE);
  assert.ok(housekeeper, "housekeeper late-checkout SMS was not sent");
  assert.ok(business, "business late-checkout SMS was not sent");
  assert.equal(housekeeper.from, COMPANY_FROM);
  assert.equal(business.from, COMPANY_FROM);
  assert.match(housekeeper.content, /Heads up — .+ checkout moved to 2:00pm \(Jane\)/);
  assert.match(business.content, /Late checkout approved for Jane at .+ — 2:00pm/);
  assert.match(business.content, /https:\/\/www\.airbnb\.com\/hosting\/stay\/11111111-1111-4111-8111-111111111111/);
  assertNoInjection(housekeeper.content);
  assertNoInjection(business.content);

  assert.ok(guestMessages.length >= 1);
  for (const body of guestMessages) {
    assert.match(body, /Hi Jane!/);
    assertNoInjection(body);
  }
});

test("pet fee text drops attacker sentences without a real reservation", async () => {
  resetState();
  missingReservations.add("not-a-real-stay");
  const intake = await postIntake(webhookBody(actionItem({
    guest_name: injectedName,
    property_alias: injectedAlias,
    reservation_id: "not-a-real-stay",
    category: "GUEST REQUESTS",
    item: "Guest wants to bring a dog and pay the pet fee",
  })));
  assert.equal(intake.statusCode, 200);

  const business = quoMessages.find((message) => message.to[0] === BUSINESS_PHONE);
  assert.ok(business, "pet fee SMS was not sent");
  assert.equal(business.from, COMPANY_FROM);
  assert.match(business.content, /Pet fee needed for Jane at /);
  assertNoInjection(business.content);
});

test("early check-in for an unknown reservation does not text the housekeeper", async () => {
  resetState();
  missingReservations.add("not-a-uuid");
  await postIntake(webhookBody(actionItem({
    guest_name: injectedName,
    property_alias: injectedAlias,
    reservation_id: "not-a-uuid",
  })));
  await runScheduler();
  assert.equal(quoMessages.length, 0);
});
