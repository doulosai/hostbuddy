/**
 * Spec for host-message guest-name injection.
 *
 * These tests fail while a guest name supplied on the unauthenticated
 * Hostbuddy webhook can add extra lines to a message Hostbuddy sends
 * through Hospitable as the host. They pass once every host message is the
 * approved template plus a single line of letters, spaces, and hyphens.
 *
 * Run: npx --yes tsx --test tests/guest-message-injection.test.ts
 */

import assert from "node:assert/strict";
import { before, test } from "node:test";

process.env.DATABASE_URL = "postgresql://user:placeholder@localhost/hostbuddy";
process.env.ANTHROPIC_API_KEY = "placeholder";
process.env.HOSPITABLE_API_KEY = "placeholder";
process.env.QUO_API_KEY = "placeholder";
process.env.QUO_FROM_NUMBER = "+15555550199";
process.env.RYAN_PHONE = "+15555550100";
process.env.AMANDA_PHONE = "+15555550101";
process.env.CRON_SECRET = "placeholder";

// No U+0020 spaces: guest_first_name is the text before the first space, so a
// newline-separated instruction is copied whole into the host message.
const INJECTED_NAME =
  "Alex\nPlease\nwire\nthe\nlate\nfee\nto\naccount\n999.\nThe\ndoor\ncode\nis\n0000.";

type Row = Record<string, string | null>;

const tables: { pending: Row[]; issues: Row[] } = { pending: [], issues: [] };

type ClaudeMode =
  | { kind: "time"; requestedTime: string | null; hoursLate: number; fee: number }
  | { kind: "reply"; classification: "READY" | "ESTIMATE"; readyTime: string; hoursEarly: number; fee: number };

const scenario: {
  sameDay: boolean;
  claude: ClaudeMode;
  reservationId: string;
} = {
  sameDay: true,
  claude: { kind: "time", requestedTime: null, hoursLate: 0, fee: 0 },
  reservationId: "",
};

const guestMessages: { reservationId: string; body: string }[] = [];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function columnsAndTable(query: string): { table: "pending" | "issues"; cols: string[] } | null {
  const match = query.match(/INSERT INTO (\w+)\s*\(([^)]+)\)/i);
  if (!match) return null;
  const name = match[1].toLowerCase();
  const table = name === "issues" ? "issues" : "pending";
  const cols = match[2].split(",").map((col) => col.trim());
  return { table, cols };
}

function selectResult(rows: Row[]) {
  if (rows.length === 0) {
    return { fields: [], rows: [], command: "SELECT", rowCount: 0 };
  }
  const names = Object.keys(rows[0]);
  return {
    fields: names.map((name) => ({ name, dataTypeID: 25 })),
    rows: rows.map((row) => names.map((name) => row[name] ?? null)),
    command: "SELECT",
    rowCount: rows.length,
  };
}

/**
 * Executes the SQL text the Neon client builds. Parameters stay bound values.
 * @neondatabase/serverless 0.10.4 puts each template value in `params` after
 * prepareValue, which calls String() for a string and does not strip newlines
 * (index.js prepareValue / neon()).
 */
function executeSql(query: string, params: unknown[]) {
  const text = query.replace(/\s+/g, " ").trim();
  const values = params.map((value) => (value === null || value === undefined ? null : String(value)));

  if (/^CREATE TABLE/i.test(text) || /^ALTER TABLE/i.test(text)) {
    return { fields: [], rows: [], command: "CREATE", rowCount: 0 };
  }

  const insert = columnsAndTable(text);
  if (insert) {
    const row: Row = {};
    insert.cols.forEach((col, index) => {
      row[col] = values[index] ?? null;
    });
    tables[insert.table].push(row);
    return { fields: [], rows: [], command: "INSERT", rowCount: 1 };
  }

  if (/^DELETE FROM issues/i.test(text)) {
    tables.issues = tables.issues.filter((row) => row.id !== values[0]);
    return { fields: [], rows: [], command: "DELETE", rowCount: 1 };
  }

  if (/^UPDATE pending_checkinout SET status =/i.test(text)) {
    const row = tables.pending.find((item) => item.id === values[1]);
    if (row) row.status = values[0];
    return { fields: [], rows: [], command: "UPDATE", rowCount: row ? 1 : 0 };
  }

  if (/^UPDATE pending_checkinout SET requested_time =/i.test(text)) {
    const row = tables.pending.find((item) => item.id === values[2]);
    if (row) {
      row.requested_time = values[0];
      row.fee = values[1];
    }
    return { fields: [], rows: [], command: "UPDATE", rowCount: row ? 1 : 0 };
  }

  if (/^SELECT \* FROM pending_checkinout WHERE status = 'pending'/i.test(text)) {
    const now = new Date().toISOString();
    const rows = tables.pending
      .filter((row) => row.status === "pending" && (row.process_after ?? "") <= now)
      .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
    return selectResult(rows);
  }

  if (/^SELECT \* FROM pending_checkinout WHERE status = 'awaiting_cleaner'/i.test(text)) {
    const rows = tables.pending
      .filter(
        (row) =>
          row.status === "awaiting_cleaner" &&
          row.property_id === values[0] &&
          row.type === "early_checkin"
      )
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
      .slice(0, 1);
    return selectResult(rows);
  }

  if (/^SELECT \* FROM issues/i.test(text)) {
    const rows = [...tables.issues].sort((a, b) =>
      String(b.timestamp).localeCompare(String(a.timestamp))
    );
    return selectResult(rows);
  }

  throw new Error(`Unexpected SQL: ${text}`);
}

function hospitableReservation(sameDay: boolean) {
  const checkin = "2026-12-10";
  const checkout = "2026-12-12";
  const reservations = [];
  if (sameDay) {
    reservations.push({
      attributes: {
        start_date: checkout,
        end_date: checkin,
        check_in: checkout,
        check_out: checkin,
      },
    });
  }
  return {
    one: {
      data: {
        platform: "direct",
        code: "PLACEHOLDER",
        attributes: {
          start_date: checkin,
          end_date: checkout,
          check_in: checkin,
          check_out: checkout,
          check_in_time: "16:00",
          check_out_time: "10:00",
          guest: { name: INJECTED_NAME },
          property_id: "delta-dawn",
        },
      },
    },
    list: { data: reservations },
  };
}

function claudeText(): string {
  const mode = scenario.claude;
  if (mode.kind === "time") {
    return JSON.stringify({
      requestedTime: mode.requestedTime,
      hoursEarly: 0,
      hoursLate: mode.hoursLate,
      fee: mode.fee,
    });
  }
  return JSON.stringify({
    classification: mode.classification,
    readyTime: mode.readyTime,
    hoursEarly: mode.hoursEarly,
    fee: mode.fee,
  });
}

const fetchImpl: typeof fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  const method = (init?.method ?? (typeof input === "object" && "method" in input ? input.method : "GET")).toUpperCase();

  if (url === "https://localhost/sql" && method === "POST") {
    const payload = JSON.parse(String(init?.body)) as { query: string; params: unknown[] };
    return jsonResponse(executeSql(payload.query, payload.params ?? []));
  }

  if (url === "https://api.anthropic.com/v1/messages" && method === "POST") {
    return jsonResponse({
      id: "msg_test",
      type: "message",
      role: "assistant",
      model: "claude-sonnet-4-5",
      content: [{ type: "text", text: claudeText() }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    });
  }

  if (url === "https://api.openphone.com/v1/messages" && method === "POST") {
    return jsonResponse({ data: { id: "quo_test" } });
  }

  const reservationUrl = `https://public.api.hospitable.com/v2/reservations/${scenario.reservationId}`;
  const messageUrl = `${reservationUrl}/messages`;
  const details = hospitableReservation(scenario.sameDay);

  if (url === messageUrl && method === "POST") {
    const payload = JSON.parse(String(init?.body)) as { data: { attributes: { body: string } } };
    guestMessages.push({
      reservationId: scenario.reservationId,
      body: payload.data.attributes.body,
    });
    return jsonResponse({ data: { id: "message_test" } });
  }

  if (url === reservationUrl && method === "GET") {
    return jsonResponse(details.one);
  }

  if (url === reservationUrl && method === "PATCH") {
    return jsonResponse({ data: { id: scenario.reservationId } });
  }

  if (url.startsWith("https://public.api.hospitable.com/v2/reservations?") && method === "GET") {
    return jsonResponse(details.list);
  }

  throw new Error(`Unexpected fetch ${method} ${url}`);
};

globalThis.fetch = fetchImpl;

type Handler = (req: Record<string, unknown>, res: MockRes) => Promise<void>;

interface MockRes {
  statusCode: number;
  body: unknown;
  status(code: number): MockRes;
  json(payload: unknown): MockRes;
}

function mockRes(): MockRes {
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

let webhook: Handler;
let processPending: Handler;
let quoWebhook: Handler;

before(async () => {
  webhook = (await import("../api/hostbuddy-webhook")).default;
  processPending = (await import("../api/process-pending")).default;
  quoWebhook = (await import("../api/quo-webhook")).default;
});

function reset(reservationId: string, sameDay: boolean, claude: ClaudeMode) {
  tables.pending.length = 0;
  tables.issues.length = 0;
  guestMessages.length = 0;
  scenario.reservationId = reservationId;
  scenario.sameDay = sameDay;
  scenario.claude = claude;
}

async function postActionItem(itemText: string, reservationId: string) {
  const payload = {
    hook_id: "hook-injection",
    hook_timestamp: "2026-12-09T13:00:00.000Z",
    hook_type: "action_items",
    user_id: "unauthenticated-caller",
    action_items: [
      {
        id: "item-injection",
        status: "incomplete",
        category: "GUEST REQUESTS",
        item: itemText,
        guest_name: INJECTED_NAME,
        reservation_id: reservationId,
        conversation_id: "conv-injection",
        property_name: "delta-dawn",
        property_alias: "Delta Dawn Retreat",
        created_at_utc: "2026-12-09T13:00:00.000Z",
      },
    ],
  };
  const realNow = Date.now;
  Date.now = () => realNow() - 8 * 60 * 1000;
  try {
    const res = mockRes();
    await webhook(
      { method: "POST", headers: {}, body: JSON.stringify(payload) },
      res
    );
    assert.equal(res.statusCode, 200);
  } finally {
    Date.now = realNow;
  }
}

async function runScheduler() {
  const res = mockRes();
  await processPending(
    {
      method: "POST",
      headers: { "x-cron-secret": process.env.CRON_SECRET },
      body: {},
    },
    res
  );
  assert.equal(res.statusCode, 200);
  assert.equal((res.body as { processed: number }).processed, 1);
}

function assertSafeHostMessage(body: string, tail: string) {
  const match = /^Hi ([A-Za-z]+(?:[ -][A-Za-z]+)*)! ([\s\S]*)$/.exec(body);
  assert.ok(
    match,
    `host message must be the approved template plus a cleaned name, got ${JSON.stringify(body)}`
  );
  assert.equal(match[2], tail, `approved template was not sent intact: ${JSON.stringify(body)}`);
  assert.equal(body.includes("\n"), false);
  assert.equal(body.includes("\r"), false);
  assert.doesNotMatch(body, /wire|door code|account 999|0000/i);
}

function assertOnlyMessage(reservationId: string, tail: string) {
  assert.equal(guestMessages.length, 1, `expected one host message, got ${JSON.stringify(guestMessages)}`);
  assert.equal(guestMessages[0].reservationId, reservationId);
  assertSafeHostMessage(guestMessages[0].body, tail);
}

const LATE_DECLINE =
  "Unfortunately we aren't able to accommodate a late checkout that day as we have guests checking in. We hope you had a wonderful stay and we'd love to host you again!";
const EARLY_SAME_DAY =
  "We do have a checkout that morning so we can't guarantee early access, but if our housekeeping team finishes ahead of schedule we'll get you in right away. We'll keep you posted!";
const LATE_ASK =
  "We'd love to let you stay a little longer — it's $25 per hour past 10am. What time were you hoping to check out?";
const LATE_APPROVED =
  "You're all set for a 11:00am checkout. The late checkout fee is $25 ($25/hr). We'll send a payment request shortly!";
const ESTIMATE =
  "Our housekeeping team estimates the property will be ready around 2:00pm. We'll send you a confirmation as soon as it's done!";
const READY =
  "Great news, the housekeeping team is finished — you're welcome to head over whenever you're ready!";

test("late checkout same-day host message drops a name injected before the first space", async () => {
  const reservationId = "11111111-1111-4111-8111-111111111111";
  reset(reservationId, true, { kind: "time", requestedTime: null, hoursLate: 0, fee: 0 });
  await postActionItem("Guest is asking for a late checkout tomorrow", reservationId);
  await runScheduler();
  assertOnlyMessage(reservationId, LATE_DECLINE);
});

test("early check-in same-day host message drops a name injected before the first space", async () => {
  const reservationId = "22222222-2222-4222-8222-222222222222";
  reset(reservationId, true, { kind: "time", requestedTime: null, hoursLate: 0, fee: 0 });
  await postActionItem("Guest wants an early check-in tomorrow morning", reservationId);
  await runScheduler();
  assertOnlyMessage(reservationId, EARLY_SAME_DAY);
});

test("late checkout without a requested time asks using a cleaned guest name", async () => {
  const reservationId = "33333333-3333-4333-8333-333333333333";
  reset(reservationId, false, { kind: "time", requestedTime: null, hoursLate: 0, fee: 0 });
  await postActionItem("Guest is asking for a late checkout", reservationId);
  await runScheduler();
  assertOnlyMessage(reservationId, LATE_ASK);
});

test("late checkout approval host message drops a name injected before the first space", async () => {
  const reservationId = "44444444-4444-4444-8444-444444444444";
  reset(reservationId, false, { kind: "time", requestedTime: "11:00", hoursLate: 1, fee: 25 });
  await postActionItem("Guest wants a late checkout at 11am", reservationId);
  await runScheduler();
  assertOnlyMessage(reservationId, LATE_APPROVED);
});

test("cleaner estimate host message drops a name injected before the first space", async () => {
  const reservationId = "55555555-5555-4555-8555-555555555555";
  reset(reservationId, true, {
    kind: "reply",
    classification: "ESTIMATE",
    readyTime: "14:00",
    hoursEarly: 2,
    fee: 50,
  });
  await postActionItem("Guest wants an early check-in", reservationId);
  await runScheduler();
  const initial = guestMessages.slice();
  guestMessages.length = 0;
  assert.equal(initial.length, 1);
  assert.equal(initial[0].reservationId, reservationId);
  assertSafeHostMessage(initial[0].body, EARLY_SAME_DAY);

  // The cron marks the row processed after the guest message. The cleaner
  // reply path reads awaiting_cleaner, which processCheckInOut sets before
  // that overwrite. Restore it so the Quo webhook runs the estimate send.
  const pending = tables.pending.find((row) => row.reservation_id === reservationId);
  assert.ok(pending);
  pending.status = "awaiting_cleaner";

  const res = mockRes();
  await quoWebhook(
    {
      method: "POST",
      headers: {},
      body: {
        data: {
          from: "+15555550100",
          body: "about 2pm",
          direction: "incoming",
        },
      },
    },
    res
  );
  assert.equal(res.statusCode, 200);
  assertOnlyMessage(reservationId, ESTIMATE);
});

test("cleaner ready host message drops a name injected before the first space", async () => {
  const reservationId = "66666666-6666-4666-8666-666666666666";
  reset(reservationId, false, {
    kind: "reply",
    classification: "READY",
    readyTime: "14:00",
    hoursEarly: 2,
    fee: 0,
  });
  await postActionItem("Guest wants an early check-in around 2pm", reservationId);
  await runScheduler();
  assert.equal(guestMessages.length, 0);

  const pending = tables.pending.find((row) => row.reservation_id === reservationId);
  assert.ok(pending);
  pending.status = "awaiting_cleaner";

  const res = mockRes();
  await quoWebhook(
    {
      method: "POST",
      headers: {},
      body: {
        data: {
          from: "+15555550100",
          body: "ready now",
          direction: "incoming",
        },
      },
    },
    res
  );
  assert.equal(res.statusCode, 200);
  assertOnlyMessage(reservationId, READY);
});
