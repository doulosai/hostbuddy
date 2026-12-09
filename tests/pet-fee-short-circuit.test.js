/**
 * Spec for the stay-router pet-fee short-circuit.
 *
 * These tests fail while a maintenance, cleanliness, supply, or safety
 * action item that merely contains an animal substring and a loose
 * substring (coming, with us, pay, fee, bring, staying, cost, charge)
 * is turned into a $150 pet-fee text and is not classified, logged, or
 * texted to staff.
 *
 * They pass once an explicit pet-fee intent is required, the safety
 * router still runs, the original action item is stored, staff are
 * notified about maintenance or safety text, and the business line is
 * not told to collect a fee unless a person has confirmed a pet on the
 * reservation. The fixtures below never include that confirmation.
 *
 * Run: npm install && node --test tests/pet-fee-short-circuit.test.js
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const Module = require("node:module");
const path = require("node:path");
const { beforeEach, test } = require("node:test");

const ROOT = path.resolve(__dirname, "..");
const LIB = path.join(ROOT, "lib");

const BUSINESS_PHONE = "+18652811917";
const RYAN_PHONE = "+15555550111";
const AMANDA_PHONE = "+15555550122";

process.env.RYAN_PHONE = RYAN_PHONE;
process.env.AMANDA_PHONE = AMANDA_PHONE;
process.env.QUO_API_KEY = "placeholder-quo-key";
process.env.QUO_FROM_NUMBER = "+15555550100";
process.env.HOSPITABLE_API_KEY = "placeholder-hospitable-key";
process.env.ANTHROPIC_API_KEY = "placeholder-anthropic-key";
process.env.DATABASE_URL = "postgres://placeholder:placeholder@127.0.0.1:5432/placeholder";

const quoPosts = [];
const routingCalls = [];
const savedIssues = [];

const originalLoad = Module._load;
const originalResolve = Module._resolveFilename;

Module._resolveFilename = function (request, parent, isMain, options) {
  if (parent && parent.filename && request.startsWith(".")) {
    const candidate = path.resolve(path.dirname(parent.filename), request);
    if (fs.existsSync(candidate + ".ts")) return candidate + ".ts";
  }
  return originalResolve.call(this, request, parent, isMain, options);
};

Module._extensions[".ts"] = function (module, filename) {
  const typescript = require("typescript");
  const source = fs.readFileSync(filename, "utf8");
  const output = typescript.transpileModule(source, {
    compilerOptions: {
      module: typescript.ModuleKind.CommonJS,
      target: typescript.ScriptTarget.ES2022,
      esModuleInterop: true,
      strict: false,
    },
    fileName: filename,
  }).outputText;
  module._compile(output, filename);
};

Module._load = function (request, parent, isMain) {
  const fromLib = parent && parent.filename && parent.filename.startsWith(LIB);
  const base = fromLib ? path.basename(path.resolve(path.dirname(parent.filename), request)) : "";

  if (base === "claude") {
    return {
      getRoutingDecision: async (actionItem, messages) => {
        routingCalls.push({ actionItem, messages });
        const housekeeperCategory = ["MAINTENANCE", "CLEANLINESS", "SUPPLY"].includes(
          actionItem.category
        );
        const contact = /lego/i.test(`${actionItem.property_alias} ${actionItem.property_name}`)
          ? "amanda"
          : "ryan";
        return {
          guest_requesting_visit: housekeeperCategory,
          issue_needs_attention: housekeeperCategory,
          corrected_category: actionItem.category,
          send_sms: housekeeperCategory,
          sms_to_key: housekeeperCategory ? contact : null,
          sms_message: `*AI Msg* Staff alert for original item: ${actionItem.item}`,
          send_call: false,
          call_to_key: null,
          create_task: false,
          task_title: "unused",
          task_description: "unused",
          task_priority: "high",
          task_assignee_key: housekeeperCategory ? contact : null,
          task_type: "urgent",
          reasoning: "maintenance or cleanliness still needs a person",
        };
      },
    };
  }

  if (base === "db") {
    return {
      saveIssue: async (record) => {
        savedIssues.push(record);
      },
      savePendingCheckInOut: async () => {
        throw new Error("check-in queue must not receive a maintenance report");
      },
    };
  }

  if (base === "asana") {
    return {
      createTask: async () => ({ success: false, error: "task creation is not part of this spec" }),
    };
  }

  return originalLoad.apply(this, arguments);
};

const originalFetch = global.fetch;
global.fetch = async (url, init = {}) => {
  const target = String(url);
  if (target.startsWith("https://api.openphone.com/v1/messages")) {
    const body = JSON.parse(init.body);
    quoPosts.push(body);
    return new Response(JSON.stringify({ data: { id: "msg_test" } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }

  if (target.startsWith("https://public.api.hospitable.com/v2/reservations/")) {
    if (target.endsWith("/messages")) {
      return new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    // No pet is confirmed on the reservation. A person has not approved a fee.
    return new Response(
      JSON.stringify({
        data: {
          id: "reservation",
          platform: "direct",
          code: null,
          attributes: {
            start_date: "2026-12-01",
            end_date: "2026-12-10",
            check_in_time: "16:00",
            check_out_time: "10:00",
            guest: { name: "Jordan Guest" },
            pets: [],
            pet_fee_confirmed: false,
          },
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }

  return originalFetch(url, init);
};

const webhook = require("../api/hostbuddy-webhook.ts");
const handler = webhook.default || webhook;

function reset() {
  quoPosts.length = 0;
  routingCalls.length = 0;
  savedIssues.length = 0;
}

beforeEach(reset);

function post(actionItem) {
  const payload = {
    hook_id: "hook-untrusted",
    hook_timestamp: "2026-12-09T17:00:00.000Z",
    hook_type: "action_items",
    user_id: "internet",
    action_items: [actionItem],
  };
  let statusCode = 0;
  let jsonBody = null;
  const req = {
    method: "POST",
    headers: {},
    body: JSON.stringify(payload),
  };
  const res = {
    status(code) {
      statusCode = code;
      return this;
    },
    json(body) {
      jsonBody = body;
      return this;
    },
  };
  return handler(req, res).then(() => ({ statusCode, jsonBody }));
}

function actionItem(overrides) {
  return {
    id: "ai-1",
    status: "incomplete",
    category: "MAINTENANCE",
    item: "",
    guest_name: "Jordan Guest",
    reservation_id: "11111111-1111-1111-1111-111111111111",
    conversation_id: "conv-1",
    property_name: "delta-dawn-retreat",
    property_alias: "Delta Dawn",
    created_at_utc: "2026-12-09T17:00:00.000Z",
    ...overrides,
  };
}

function feeTexts() {
  return quoPosts.filter((body) => {
    const to = Array.isArray(body.to) ? body.to : [];
    return (
      to.includes(BUSINESS_PHONE) &&
      typeof body.content === "string" &&
      /pet fee/i.test(body.content) &&
      body.content.includes("$150")
    );
  });
}

function staffTexts(phone) {
  return quoPosts.filter((body) => {
    const to = Array.isArray(body.to) ? body.to : [];
    return to.includes(phone);
  });
}

async function expectRoutedAndNotBilled(item, { phone, category }) {
  const response = await post(item);
  assert.equal(response.statusCode, 200, "unauthenticated alert intake must accept the posted item");
  assert.equal(
    feeTexts().length,
    0,
    `business line was told to collect a pet fee the guest does not owe: ${JSON.stringify(feeTexts())}`
  );

  const routed = routingCalls.filter((call) => call.actionItem.item === item.item);
  assert.equal(
    routed.length,
    1,
    `safety router did not classify the original action item; texts=${JSON.stringify(quoPosts)}`
  );
  assert.deepEqual(routed[0].actionItem.category, category);

  const stored = savedIssues.filter((record) => record.action_item === item.item);
  assert.equal(stored.length, 1, "original action item was not stored in the issue log");
  assert.equal(stored[0].guest_name, item.guest_name);
  assert.equal(stored[0].reservation_id, item.reservation_id);
  assert.equal(stored[0].category, category);

  const staff = staffTexts(phone);
  assert.equal(staff.length, 1, `staff were not texted; texts=${JSON.stringify(quoPosts)}`);
  assert.match(staff[0].content, /Staff alert for original item:/);
  assert.ok(staff[0].content.includes(item.item));
  assert.equal(staff[0].content.includes("$150"), false);
}

const cases = [
  {
    name: "maintenance report that says the dog is coming is routed, logged, and not billed",
    phone: RYAN_PHONE,
    item: actionItem({
      category: "MAINTENANCE",
      item: "The heater is smoking and our dog is coming with us. Can someone come fix the heater?",
    }),
  },
  {
    name: "cleanliness report that says the cat is with us is routed, logged, and not billed",
    phone: RYAN_PHONE,
    item: actionItem({
      category: "CLEANLINESS",
      item: "There is mildew in the shower and our cat is with us. Please clean it before tonight.",
    }),
  },
  {
    name: "supply report that says they will bring a dog is routed, logged, and not billed",
    phone: RYAN_PHONE,
    item: actionItem({
      category: "SUPPLY",
      item: "We are out of towels and will bring our dog. Please drop off more towels.",
    }),
  },
  {
    name: "repair note whose words only contain pet and pay as substrings is not billed",
    phone: RYAN_PHONE,
    item: actionItem({
      category: "MAINTENANCE",
      item: "Peter reported a broken heater and a cracked payment panel in the kitchen.",
    }),
  },
  {
    name: "gas leak that mentions a dog still alerts staff and is stored",
    phone: RYAN_PHONE,
    item: actionItem({
      category: "MAINTENANCE",
      item: "I smell gas in the kitchen and our dog is staying in the house. Please send someone now.",
    }),
  },
  {
    name: "legobi cleanliness report with an animal and a cost is routed to that property's staff",
    phone: AMANDA_PHONE,
    item: actionItem({
      category: "CLEANLINESS",
      property_name: "legobii-villa",
      property_alias: "LeGobi Villa",
      item: "The sofa smells and the animal hair will cost extra cleaning. Please reclean the sofa.",
    }),
  },
  {
    name: "explicit pet-fee wording plus a leak still alerts staff and does not bill without confirmation",
    phone: RYAN_PHONE,
    item: actionItem({
      category: "MAINTENANCE",
      item: "Please charge the pet fee for our dog. Also the ceiling is leaking onto the bed.",
    }),
  },
];

for (const scenario of cases) {
  test(scenario.name, async () => {
    await expectRoutedAndNotBilled(scenario.item, {
      phone: scenario.phone,
      category: scenario.item.category,
    });
  });
}

test("explicit pet-fee request without a confirmed pet does not text the business line", async () => {
  const item = actionItem({
    category: "GUEST REQUESTS",
    item: "Guest asked if they can pay a fee to bring their dog.",
  });
  const response = await post(item);

  assert.equal(response.statusCode, 200);
  assert.equal(
    feeTexts().length,
    0,
    `business line was told to collect a pet fee without a confirmed pet: ${JSON.stringify(feeTexts())}`
  );
  assert.equal(
    routingCalls.filter((call) => call.actionItem.item === item.item).length,
    1,
    "safety router did not run for a pet-fee action item"
  );
  const stored = savedIssues.filter((record) => record.action_item === item.item);
  assert.equal(stored.length, 1, "original pet-fee action item was not stored");
  assert.equal(staffTexts(BUSINESS_PHONE).length, 0);
});

test("posted JSON object body takes the same stay-router path", async () => {
  const item = actionItem({
    item: "Bathroom sink is leaking and the dog is coming today.",
  });
  const payload = {
    hook_id: "hook-object",
    hook_timestamp: "2026-12-09T17:00:00.000Z",
    hook_type: "action_items",
    user_id: "internet",
    action_items: [item],
  };
  let statusCode = 0;
  const req = { method: "POST", headers: { "x-hostbuddy-signature": "not-a-secret" }, body: payload };
  const res = {
    status(code) {
      statusCode = code;
      return this;
    },
    json() {
      return this;
    },
  };
  await handler(req, res);

  assert.equal(statusCode, 200);
  assert.equal(feeTexts().length, 0, `fee text sent: ${JSON.stringify(feeTexts())}`);
  assert.equal(routingCalls.length, 1);
  assert.equal(savedIssues.length, 1);
  assert.equal(savedIssues[0].action_item, item.item);
  assert.equal(staffTexts(RYAN_PHONE).length, 1);
});

test("a maintenance report with no pet wording still alerts staff", async () => {
  const item = actionItem({
    item: "The bathroom sink is leaking and needs a repair today.",
  });
  await expectRoutedAndNotBilled(item, { phone: RYAN_PHONE, category: "MAINTENANCE" });
});
