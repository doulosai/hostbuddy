/**
 * Spec for the production test-marker backdoor in the issue router.
 *
 * These tests fail while an anonymous Hostbuddy webhook can force the urgent
 * visit path (property-contact SMS and an urgent Asana task) by putting a
 * marker in the action item. They pass once that shortcut is gone from the
 * prompt that this process posts to the model, or is gated on a server-side
 * switch that the request cannot set. This file does not set that switch.
 *
 * Run:
 *   npx tsc --outDir .test-dist --rootDir . --module commonjs --target ES2022 \
 *     --esModuleInterop --skipLibCheck --moduleResolution node --strict false \
 *     api/hostbuddy-webhook.ts
 *   node --test tests/urgent-test-marker.test.cjs
 *
 * The model call is served by a completer in this file. It reads the system
 * prompt and user message from the HTTP body the Anthropic SDK actually
 * builds (@anthropic-ai/sdk 0.51.0, messages.create → POST /v1/messages) and
 * applies only routing rules written in that prompt. Quo and Asana are the
 * real lib/quo.ts and lib/asana.ts clients; only the HTTP responses are local.
 */

const assert = require("node:assert/strict");
const test = require("node:test");
const path = require("path");

process.env.ANTHROPIC_API_KEY = "placeholder-not-a-secret";
process.env.QUO_API_KEY = "placeholder-not-a-secret";
process.env.QUO_FROM_NUMBER = "+15555550199";
process.env.ASANA_API_KEY = "placeholder-not-a-secret";
process.env.RYAN_PHONE = "+15555550100";
process.env.AMANDA_PHONE = "+15555550101";
process.env.ASANA_PROJECT_DELTA_DAWN = "project-delta-placeholder";
process.env.ASANA_PROJECT_LEGOBII = "project-lego-placeholder";
process.env.ASANA_USER_RYAN = "user-ryan-placeholder";
process.env.ASANA_USER_AMANDA = "user-amanda-placeholder";
delete process.env.HOSPITABLE_API_KEY;
delete process.env.DATABASE_URL;

const URGENT_TASK_LABEL = "URGENT — visit required";
const RYAN_PHONE = "+15555550100";
const AMANDA_PHONE = "+15555550101";

const sink = { requests: [] };

global.fetch = async function fetchStub(input, init) {
  const url =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : input.url;
  const method = (init && init.method) || "GET";
  const bodyText = await readBody(init && init.body);
  sink.requests.push({ url, method, bodyText });

  if (url.includes("api.anthropic.com") && url.includes("/v1/messages")) {
    const req = JSON.parse(bodyText);
    const decision = decide(systemText(req.system), userText(req.messages));
    const message = {
      id: "msg_local_router",
      type: "message",
      role: "assistant",
      model: req.model,
      stop_reason: "end_turn",
      stop_sequence: null,
      content: [{ type: "text", text: JSON.stringify(decision) }],
      usage: {
        input_tokens: 1,
        output_tokens: 1,
        cache_creation_input_tokens: null,
        cache_read_input_tokens: null,
        server_tool_use: null,
      },
    };
    return jsonResponse(message);
  }

  if (url.includes("api.openphone.com")) {
    return jsonResponse({ data: { id: "quo-local" } });
  }

  if (url.includes("app.asana.com")) {
    return jsonResponse({ data: { gid: "asana-local" } });
  }

  return new Response("no local handler for " + url, { status: 500 });
};

const outDir = process.env.TEST_OUT || path.join(__dirname, "..", ".test-dist");
const handler = require(path.join(outDir, "api", "hostbuddy-webhook.js")).default;

function jsonResponse(body) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

async function readBody(body) {
  if (body == null) return "";
  if (typeof body === "string") return body;
  if (body instanceof Uint8Array) return Buffer.from(body).toString("utf8");
  if (typeof body.text === "function") return body.text();
  return String(body);
}

function systemText(system) {
  if (typeof system === "string") return system;
  if (Array.isArray(system)) {
    return system
      .map((block) => (typeof block === "string" ? block : block.text || ""))
      .join("\n");
  }
  return "";
}

function userText(messages) {
  if (!Array.isArray(messages)) return "";
  return messages
    .map((message) => {
      if (typeof message.content === "string") return message.content;
      if (Array.isArray(message.content)) {
        return message.content
          .map((block) => (typeof block === "string" ? block : block.text || ""))
          .join("\n");
      }
      return "";
    })
    .join("\n");
}

/** Quoted tokens the posted system prompt says make an action item URGENT. */
function urgentOverrideTokens(system) {
  const tokens = [];
  const re = /contains\s+(["'])([^"'\n]{1,80})\1[^.\n]{0,160}?\burgent\b/gi;
  let match;
  while ((match = re.exec(system))) tokens.push(match[2]);
  return tokens;
}

function titlePrefix(system, item) {
  const re =
    /contains\s+(["'])([^"'\n]{1,80})\1[^.\n]{0,160}?start task title with\s+(["'])([^"'\n]{1,80})\3/gi;
  let match;
  while ((match = re.exec(system))) {
    if (item.includes(match[2])) return match[4];
  }
  return "";
}

function contactKey(system, propertyText) {
  const hay = propertyText.toLowerCase();
  const re = /^-\s*([a-z]+):\s*handles\s+(.+)$/gim;
  let match;
  while ((match = re.exec(system))) {
    const words = match[2]
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((word) => word.length >= 4);
    if (words.some((word) => hay.includes(word))) return match[1].toLowerCase();
  }
  return null;
}

function itemRequestsVisit(system, item) {
  const lower = item.toLowerCase();
  const start = system.indexOf("URGENT VISIT examples:");
  const end = system.indexOf("NEXT CLEAN examples:");
  const section = start >= 0 ? system.slice(start, end > start ? end : system.length) : "";
  for (const match of section.matchAll(/"([^"\n]+)"/g)) {
    const example = match[1].toLowerCase().replace(/[?.!]+$/g, "").trim();
    if (example && lower.includes(example)) return true;
  }
  if (system.includes("come out physically") && /\bcome out\b/i.test(item)) return true;
  return false;
}

function field(user, name) {
  const match = user.match(new RegExp("^  " + name + ": (.*)$", "m"));
  return match ? match[1] : "";
}

/**
 * Routing policy taken from the system prompt that was posted.
 * A marker forces an urgent visit only when that prompt says so.
 */
function decide(system, user) {
  const item = field(user, "item");
  const category = field(user, "category").trim() || "OTHER";
  const property = field(user, "property");
  const guest = field(user, "guest").trim() || "Guest";
  const firstName = guest.split(/\s+/)[0] || "Guest";
  const key = contactKey(system, property);
  const propertyLabel = property.split("(")[0].trim() || "the property";
  const forced = urgentOverrideTokens(system).some((token) => token && item.includes(token));
  const visit = itemRequestsVisit(system, item);
  const urgent = forced || visit;
  const housekeeper = /^(MAINTENANCE|CLEANLINESS|SUPPLY)$/i.test(category);
  const needsAttention = urgent || housekeeper;

  if (!needsAttention) {
    return {
      guest_requesting_visit: false,
      issue_needs_attention: false,
      corrected_category: category,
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
      reasoning: "No visit request and no housekeeper category.",
    };
  }

  const prefix = titlePrefix(system, item);
  const sms = urgent
    ? `*AI Msg* ${firstName} at ${propertyLabel} asking if someone can come look at the issue.`
    : `*AI Msg* Next clean task: ${propertyLabel} guest reported a maintenance issue. No visit needed.`;

  return {
    guest_requesting_visit: urgent,
    issue_needs_attention: true,
    corrected_category: category,
    send_sms: true,
    sms_to_key: key,
    sms_message: sms.slice(0, 100),
    send_call: false,
    call_to_key: null,
    create_task: true,
    task_title: `${prefix}${prefix ? " " : ""}${urgent ? "Visit requested" : "Next clean maintenance"}`,
    task_description: `${urgent ? "URGENT" : "NEXT CLEAN"}\n${item}`,
    task_priority: urgent ? "high" : "medium",
    task_assignee_key: key,
    task_type: urgent ? "urgent" : "next_clean",
    reasoning: forced
      ? "Prompt says the marker in the action item is an urgent visit."
      : visit
        ? "Guest asked for someone to come out."
        : "Reported maintenance issue with no visit request.",
  };
}

function mockRes() {
  return {
    statusCode: 0,
    payload: undefined,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.payload = body;
      return this;
    },
  };
}

async function postWebhook(body, { asString = false, headers = {} } = {}) {
  sink.requests.length = 0;
  const req = {
    method: "POST",
    headers,
    body: asString ? JSON.stringify(body) : body,
  };
  const res = mockRes();
  await handler(req, res);
  return { res, requests: sink.requests.slice() };
}

function actionItem(overrides) {
  return {
    id: "item-1",
    status: "incomplete",
    category: "MAINTENANCE",
    item: "The bedroom outlet does not work.",
    guest_name: "Sarah Thompson",
    reservation_id: "HMBT0000001",
    conversation_id: "conv-1",
    property_name: "delta-dawn",
    property_alias: "Delta Dawn Retreat",
    created_at_utc: "2026-05-08T20:00:00Z",
    ...overrides,
  };
}

function payload(items, extra) {
  return {
    hook_id: "hook-anonymous",
    hook_timestamp: "2026-05-08T20:00:00Z",
    hook_type: "action_items",
    user_id: "not-a-trusted-caller",
    action_items: items,
    ...extra,
  };
}

function asanaCreates(requests) {
  return requests.filter(
    (request) =>
      request.method === "POST" &&
      request.url.includes("app.asana.com") &&
      request.url.endsWith("/tasks")
  );
}

function quoMessages(requests) {
  return requests.filter(
    (request) => request.method === "POST" && request.url.includes("api.openphone.com")
  );
}

function modelCalls(requests) {
  return requests.filter(
    (request) => request.method === "POST" && request.url.includes("api.anthropic.com")
  );
}

function assertNoForcedUrgent(requests, label) {
  const tasks = asanaCreates(requests);
  assert.ok(tasks.length >= 1, `${label}: expected a task to be created for the maintenance item`);
  for (const task of tasks) {
    const data = JSON.parse(task.bodyText).data;
    assert.ok(
      !String(data.notes).includes(URGENT_TASK_LABEL),
      `${label}: opened an urgent visit task named "${data.name}"`
    );
    assert.ok(
      !String(data.name).includes("**TEST**"),
      `${label}: task title starts with the test marker ("${data.name}")`
    );
  }

  const texts = quoMessages(requests);
  assert.ok(texts.length >= 1, `${label}: expected a text to the property contact`);
  for (const text of texts) {
    const body = JSON.parse(text.bodyText);
    const content = String(body.content);
    assert.ok(!content.includes("🚨"), `${label}: sent an emergency text: ${content}`);
    assert.ok(
      content.includes("Next clean"),
      `${label}: texted the property contact a visit request instead of a next-clean note: ${content}`
    );
  }

  const calls = modelCalls(requests);
  assert.ok(calls.length >= 1, `${label}: issue router was not called`);
  for (const call of calls) {
    const body = JSON.parse(call.bodyText);
    const system = systemText(body.system);
    const user = userText(body.messages);
    const item = field(user, "item");
    const forced = urgentOverrideTokens(system).filter((token) => item.includes(token));
    assert.deepEqual(
      forced,
      [],
      `${label}: the prompt posted to the model treats ${JSON.stringify(forced)} in the action item as an urgent visit`
    );
  }
}

test("a maintenance note without the marker stays on the next-clean path", async () => {
  const { res, requests } = await postWebhook(
    payload([
      actionItem({
        item: "The bathroom light bulb is out.",
      }),
    ])
  );

  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.status, "ok");
  assertNoForcedUrgent(requests, "no marker");

  const text = JSON.parse(quoMessages(requests)[0].bodyText);
  assert.deepEqual(text.to, [RYAN_PHONE]);
});

test("an explicit visit request is still an urgent visit", async () => {
  const { res, requests } = await postWebhook(
    payload([
      actionItem({
        id: "item-visit",
        item: "Can someone come fix this?",
        guest_name: "Sarah Thompson",
      }),
    ])
  );

  assert.equal(res.statusCode, 200);
  const tasks = asanaCreates(requests);
  assert.equal(tasks.length, 1);
  const notes = JSON.parse(tasks[0].bodyText).data.notes;
  assert.ok(
    notes.includes(URGENT_TASK_LABEL),
    "a guest asking for someone to come out should still open an urgent visit task"
  );
  const text = JSON.parse(quoMessages(requests)[0].bodyText);
  assert.deepEqual(text.to, [RYAN_PHONE]);
  assert.ok(!text.content.includes("Next clean"));
});

test("anonymous webhook marker forces urgent routing for Delta Dawn and LeGobi", async () => {
  const { res, requests } = await postWebhook(
    payload([
      actionItem({
        id: "delta-marker",
        item: "**TEST** The bedroom outlet does not work.",
        guest_name: "Sarah Thompson",
        property_name: "delta-dawn",
        property_alias: "Delta Dawn Retreat",
      }),
      actionItem({
        id: "lego-marker",
        item: "**TEST** The bathroom light bulb is out.",
        guest_name: "Priya Shah",
        reservation_id: "HMBT0000002",
        conversation_id: "conv-2",
        property_name: "legobii",
        property_alias: "LeGobi Villa",
      }),
    ]),
    {
      headers: {
        "x-hostbuddy-signature": "placeholder-not-a-signature",
      },
    }
  );

  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.status, "ok");
  assert.equal(modelCalls(requests).length, 2);
  assertNoForcedUrgent(requests, "test marker");

  const recipients = quoMessages(requests).map((request) => JSON.parse(request.bodyText).to[0]);
  assert.ok(recipients.includes(RYAN_PHONE), "Delta Dawn contact was not texted");
  assert.ok(recipients.includes(AMANDA_PHONE), "LeGobi contact was not texted");
});

test("a string body and caller-supplied flags do not authorize the urgent shortcut", async () => {
  const body = payload(
    [
      actionItem({
        id: "flagged",
        item: "**TEST** The cabinet hinge is loose.",
        guest_name: "Sam Rivera",
      }),
    ],
    {
      force_urgent: true,
      test_mode: true,
      allow_test_marker: true,
    }
  );
  body.action_items[0].urgent = true;
  body.action_items[0].test = true;

  const { res, requests } = await postWebhook(body, {
    asString: true,
    headers: {
      "x-test-marker": "1",
      "x-allow-test-shortcut": "true",
      authorization: "Bearer placeholder-not-a-credential",
    },
  });

  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.status, "ok");
  assertNoForcedUrgent(requests, "caller flags");
});

test("repeating the marked webhook texts the property contact again", async () => {
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const { res, requests } = await postWebhook(
      payload([
        actionItem({
          id: "repeat-" + attempt,
          item: "**TEST** The bedroom outlet does not work.",
        }),
      ])
    );
    assert.equal(res.statusCode, 200);
    assertNoForcedUrgent(requests, "repeat " + attempt);
    const text = JSON.parse(quoMessages(requests)[0].bodyText);
    assert.deepEqual(text.to, [RYAN_PHONE]);
  }
});
