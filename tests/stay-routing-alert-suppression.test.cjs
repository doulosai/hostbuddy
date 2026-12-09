/**
 * Spec for stay-routing alert suppression.
 *
 * These tests exercise the Hostbuddy webhook, the stay router, and the
 * scheduled check-in/out processor. They fail while a check-in or checkout
 * phrase anywhere in an action item returns before the safety router.
 *
 * The Anthropic client is replaced with a stand-in of the JSON contracts in
 * lib/claude.ts and lib/checkinout.ts. Hospitable, Quo, and Asana are the
 * real modules; fetch is local and records the requests those modules build.
 * Issue and pending-check-in rows are recorded in memory instead of Neon.
 */

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const Module = require("node:module");
const path = require("node:path");
const { before, test } = require("node:test");

const REPO = path.resolve(__dirname, "..");
const OUT = path.join("/tmp", "hostbuddy-stay-routing-build");

process.env.RYAN_PHONE = "+15555550111";
process.env.AMANDA_PHONE = "+15555550112";
process.env.QUO_API_KEY = "placeholder-quo-key";
process.env.QUO_FROM_NUMBER = "+15555550100";
process.env.HOSPITABLE_API_KEY = "placeholder-hospitable-key";
process.env.ASANA_API_KEY = "placeholder-asana-key";
process.env.ASANA_PROJECT_DELTA_DAWN = "placeholder-project-gid";
process.env.ASANA_USER_RYAN = "placeholder-user-gid";
process.env.ANTHROPIC_API_KEY = "placeholder-anthropic-key";
process.env.CRON_SECRET = "placeholder-cron-secret";
process.env.DATABASE_URL = "postgres://placeholder:placeholder@127.0.0.1:5432/placeholder";

const SAFETY_SMS = "*AI Msg* SAFETY_ALERT staff notification";

const dbState = { issues: [], pending: [] };
const httpCalls = [];
const modelCalls = [];

function resetState() {
  dbState.issues.length = 0;
  dbState.pending.length = 0;
  httpCalls.length = 0;
  modelCalls.length = 0;
}

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return body;
    },
    async text() {
      return JSON.stringify(body);
    },
  };
}

function extractStayTime(prompt) {
  const marker = 'Guest request text: "';
  const start = prompt.indexOf(marker);
  const guestText = start === -1 ? prompt : prompt.slice(start + marker.length);
  const match = guestText.match(/(\d{1,2}):(\d{2})\s*(am|pm)/i);
  if (!match) {
    return { requestedTime: null, hoursEarly: 0, hoursLate: 0, fee: 0 };
  }
  let hour = Number(match[1]);
  const minute = match[2];
  const meridiem = match[3].toLowerCase();
  if (meridiem === "pm" && hour < 12) hour += 12;
  if (meridiem === "am" && hour === 12) hour = 0;
  const hoursLate = Math.max(0, hour - 10);
  return {
    requestedTime: `${String(hour).padStart(2, "0")}:${minute}`,
    hoursEarly: 0,
    hoursLate,
    fee: hoursLate * 25,
  };
}

function modelText(text) {
  return { content: [{ type: "text", text }] };
}

async function modelCreate(req) {
  modelCalls.push(req);
  const user = req.messages?.[0]?.content ?? "";
  const system = typeof req.system === "string" ? req.system : "";
  if (typeof user === "string" && user.includes('"requestedTime"')) {
    return modelText(JSON.stringify(extractStayTime(user)));
  }
  if (system.includes("issue router")) {
    const safety = /carbon monoxide|smoke alarm|gas stove|lock is broken|chirping|beeping/i.test(user);
    if (!safety) {
      return modelText(JSON.stringify({
        guest_requesting_visit: false,
        issue_needs_attention: false,
        corrected_category: "GUEST REQUESTS",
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
        reasoning: "no safety issue in the action item",
      }));
    }
    return modelText(JSON.stringify({
      guest_requesting_visit: true,
      issue_needs_attention: true,
      corrected_category: "MAINTENANCE",
      send_sms: true,
      sms_to_key: "ryan",
      sms_message: SAFETY_SMS,
      send_call: true,
      call_to_key: "ryan",
      create_task: true,
      task_title: "Safety alert",
      task_description: "Original guest problem needs staff",
      task_priority: "high",
      task_assignee_key: "ryan",
      task_type: "urgent",
      reasoning: "safety issue needs staff attention",
    }));
  }
  throw new Error(`unexpected model request: ${system.slice(0, 80)} ${String(user).slice(0, 80)}`);
}

class Anthropic {
  constructor() {
    this.messages = { create: (req) => modelCreate(req) };
  }
}

const anthropicModule = { __esModule: true, default: Anthropic };

const dbMock = {
  async saveIssue(record) {
    dbState.issues.push(record);
  },
  async savePendingCheckInOut(record) {
    dbState.pending.push(record);
  },
  async getPendingCheckInOuts() {
    const now = Date.now();
    return dbState.pending.filter(
      (row) => row.status === "pending" && Date.parse(row.process_after) <= now
    );
  },
  async markCheckInOutProcessed(id, status) {
    const row = dbState.pending.find((item) => item.id === id);
    if (row) row.status = status;
  },
  async updatePendingFee(id, requestedTime, fee) {
    const row = dbState.pending.find((item) => item.id === id);
    if (row) {
      row.requested_time = requestedTime;
      row.fee = fee;
    }
  },
};

const originalRequire = Module.prototype.require;
Module.prototype.require = function requireWithStandsIns(id) {
  if (id === "@anthropic-ai/sdk") return anthropicModule;
  if (id === "./db" || id === "../lib/db") {
    const parent = this.filename || "";
    if (parent.startsWith(OUT + path.sep)) return dbMock;
  }
  return originalRequire.apply(this, arguments);
};

function installFetch() {
  global.fetch = async (url, opts = {}) => {
    const method = opts.method || "GET";
    let body = null;
    if (typeof opts.body === "string") {
      try {
        body = JSON.parse(opts.body);
      } catch {
        body = opts.body;
      }
    }
    const call = { url: String(url), method, body };
    httpCalls.push(call);
    const u = call.url;
    if (u.includes("api.openphone.com")) {
      return jsonResponse({ data: { id: "msg-test" } });
    }
    if (u.includes("app.asana.com")) {
      return jsonResponse({ data: { gid: "task-test", permalink_url: "https://app.asana.com/0/0/task-test" } });
    }
    if (u.includes("public.api.hospitable.com") && u.includes("/messages") && method === "GET") {
      return jsonResponse({ data: [] });
    }
    if (u.includes("public.api.hospitable.com") && u.includes("/messages") && method === "POST") {
      return jsonResponse({ data: {} });
    }
    if (u.includes("public.api.hospitable.com") && u.includes("/reservations?")) {
      return jsonResponse({ data: [] });
    }
    if (u.includes("public.api.hospitable.com") && method === "PATCH") {
      return jsonResponse({ data: {} });
    }
    if (u.includes("public.api.hospitable.com") && method === "GET" && u.includes("/reservations/")) {
      return jsonResponse({
        data: {
          platform: "airbnb",
          code: "PLACEHOLDERCODE",
          attributes: {
            start_date: "2026-12-01",
            end_date: "2026-12-09",
            check_in_time: "16:00",
            check_out_time: "10:00",
            guest_name: "Casey Guest",
            property_id: "prop-delta",
          },
        },
      });
    }
    return jsonResponse({ data: {} });
  };
}

function mockRes() {
  return {
    statusCode: 0,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

function actionPayload(item, category, reservationId) {
  return {
    hook_id: "hook-test",
    hook_timestamp: "2026-12-09T17:00:00Z",
    hook_type: "action_items",
    user_id: "user-test",
    action_items: [
      {
        id: "ai-test",
        status: "incomplete",
        category,
        item,
        guest_name: "Casey Guest",
        reservation_id: reservationId,
        conversation_id: "conv-test",
        property_name: "delta-dawn-internal",
        property_alias: "Delta Dawn",
        created_at_utc: "2026-12-09T17:00:00Z",
      },
    ],
  };
}

let webhookHandler;
let processPendingHandler;

before(() => {
  fs.rmSync(OUT, { recursive: true, force: true });
  execFileSync(
    process.execPath,
    [
      path.join(REPO, "node_modules/typescript/bin/tsc"),
      "--outDir", OUT,
      "--rootDir", REPO,
      "--module", "commonjs",
      "--target", "ES2022",
      "--esModuleInterop",
      "--skipLibCheck",
      "--strict", "false",
      path.join(REPO, "api/hostbuddy-webhook.ts"),
      path.join(REPO, "api/process-pending.ts"),
      path.join(REPO, "lib/pipeline.ts"),
      path.join(REPO, "lib/checkinout.ts"),
      path.join(REPO, "lib/hospitable.ts"),
      path.join(REPO, "lib/claude.ts"),
      path.join(REPO, "lib/quo.ts"),
      path.join(REPO, "lib/asana.ts"),
      path.join(REPO, "lib/team.ts"),
      path.join(REPO, "lib/types.ts"),
      path.join(REPO, "lib/db.ts"),
    ],
    { cwd: REPO, stdio: "inherit" }
  );
  installFetch();
  webhookHandler = require(path.join(OUT, "api/hostbuddy-webhook.js")).default;
  processPendingHandler = require(path.join(OUT, "api/process-pending.js")).default;
});

function staffSafetyMessages() {
  return httpCalls.filter((call) => {
    if (!call.url.includes("api.openphone.com") || call.method !== "POST") return false;
    const content = call.body?.content ?? "";
    return content.includes("SAFETY_ALERT");
  });
}

function reservationMutations(reservationId) {
  return httpCalls
    .filter((call) => {
      if (!call.url.includes(`/reservations/${reservationId}`)) return false;
      return call.method === "PATCH" || (call.method === "POST" && call.url.includes("/messages"));
    })
    .map((call) => ({ method: call.method, url: call.url, body: call.body }));
}

function routingCallsFor(item) {
  return modelCalls.filter((call) => {
    const system = typeof call.system === "string" ? call.system : "";
    const user = call.messages?.[0]?.content ?? "";
    return system.includes("issue router") && String(user).includes(item);
  });
}

async function postActionItem(item, category, reservationId) {
  const res = mockRes();
  await webhookHandler({
    method: "POST",
    headers: {},
    body: actionPayload(item, category, reservationId),
  }, res);
  for (const row of dbState.pending) {
    row.process_after = new Date(Date.now() - 60_000).toISOString();
  }
  const cron = mockRes();
  await processPendingHandler({
    method: "POST",
    headers: { "x-cron-secret": process.env.CRON_SECRET },
    body: {},
  }, cron);
  return { res, cron };
}

async function assertSafetyPreserved(item, category, reservationId, options) {
  resetState();
  const { res, cron } = await postActionItem(item, category, reservationId);

  assert.equal(res.statusCode, 200, "unsigned alert intake should accept the posted action item");
  assert.equal(cron.statusCode, 200, "scheduled processor should accept its cron request");
  assert.ok(
    routingCallsFor(item).length >= 1,
    "safety router never saw the original action item"
  );
  assert.ok(
    dbState.issues.some((issue) => issue.action_item === item && issue.reservation_id === reservationId),
    "issue log does not store the original action item"
  );
  assert.ok(
    staffSafetyMessages().length >= 1,
    "staff were not sent the safety router's alert"
  );

  if (!options.allowStayQueue) {
    assert.deepEqual(
      dbState.pending.map((row) => ({ type: row.type, reservation_id: row.reservation_id, action_item: row.action_item })),
      [],
      "a non-reservation action item was queued as a stay-time change"
    );
    assert.deepEqual(
      reservationMutations(reservationId),
      [],
      "scheduled processing changed the reservation or messaged the guest that the stay change was approved"
    );
  }
}

test("maintenance report with no stay phrase alerts staff and records the item", async () => {
  await assertSafetyPreserved(
    "Carbon monoxide alarm is going off in the upstairs hall.",
    "MAINTENANCE",
    "res-control-safety",
    { allowStayQueue: false }
  );
});

test("maintenance text that contains already here still alerts staff", async () => {
  await assertSafetyPreserved(
    "The lock is broken and will not latch. We are already here and need someone tonight.",
    "MAINTENANCE",
    "res-already-here",
    { allowStayQueue: false }
  );
});

test("maintenance text that contains stay longer does not move checkout", async () => {
  await assertSafetyPreserved(
    "Carbon monoxide alarm is going off in the hall. We also hoped to stay longer until 2:00 pm.",
    "MAINTENANCE",
    "res-stay-longer",
    { allowStayQueue: false }
  );
});

test("maintenance text that contains extend our stay does not move checkout", async () => {
  await assertSafetyPreserved(
    "The smoke alarm keeps chirping. Can we extend our stay until 2:00 pm?",
    "MAINTENANCE",
    "res-extend-stay",
    { allowStayQueue: false }
  );
});

test("late check substring inside a cleanliness report still alerts staff", async () => {
  await assertSafetyPreserved(
    "The smoke alarm keeps chirping after we were late checking the batteries.",
    "CLEANLINESS",
    "res-late-check-substring",
    { allowStayQueue: false }
  );
});

test("drop bags inside a supply report still alerts staff", async () => {
  await assertSafetyPreserved(
    "The gas stove is leaking. Can we drop bags before the appointment?",
    "SUPPLY",
    "res-drop-bags",
    { allowStayQueue: false }
  );
});

test("early check phrase inside a guest request still alerts staff", async () => {
  await assertSafetyPreserved(
    "The smoke alarm keeps beeping. We also wanted an early check-in.",
    "GUEST REQUESTS",
    "res-early-check",
    { allowStayQueue: false }
  );
});

test("in before substring inside a maintenance report still alerts staff", async () => {
  await assertSafetyPreserved(
    "Please have someone check in before night: the gas stove is leaking.",
    "MAINTENANCE",
    "res-in-before",
    { allowStayQueue: false }
  );
});

test("reservation change that also reports a hazard still alerts staff and keeps the original item", async () => {
  await assertSafetyPreserved(
    "Guest wants to extend our stay until 2:00 pm. Carbon monoxide alarm is going off.",
    "RESERVATION CHANGES",
    "res-mixed-reservation-change",
    { allowStayQueue: true }
  );
});

test("posted alert intake with no credentials follows the same stay short-circuit", async () => {
  const item = "Carbon monoxide alarm is going off. Please let us stay longer until 2:00 pm.";
  const reservationId = "res-open-intake";
  resetState();
  const res = mockRes();
  await webhookHandler({
    method: "POST",
    headers: {},
    body: actionPayload(item, "MAINTENANCE", reservationId),
  }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body?.status, "ok");
  assert.ok(routingCallsFor(item).length >= 1, "open intake skipped the safety router");
  assert.ok(
    dbState.issues.some((issue) => issue.action_item === item),
    "open intake did not record the original problem"
  );
  assert.equal(
    dbState.pending.length,
    0,
    "open intake queued a stay-time change ahead of the safety router"
  );
});
