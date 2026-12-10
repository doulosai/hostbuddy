"use strict";

/**
 * Spec for alert intake: only a new action-item webhook (hook_type
 * "action_items") whose item status is still "incomplete" may text staff,
 * message the guest, change a reservation time, or open a task.
 *
 * Completion notices (hook_type "action_items_completed"), any other webhook
 * type, and items that are not incomplete must not do those things, even when
 * the item text still describes a late checkout, early check-in, pet fee, or
 * maintenance visit.
 *
 * These tests fail while that check is missing. They pass once intake ignores
 * those events before any of the side effects above.
 *
 * Not covered: api/quo-webhook.ts handleCleanerReply. That entry receives
 * housekeeper SMS replies, not Hostbuddy action-item webhooks.
 */

const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const neonMemory = require("./neon-memory.cjs");
const anthropicScripted = require("./anthropic-scripted.cjs");

const webhook = require("./.build/api/hostbuddy-webhook.js");
const pendingApi = require("./.build/api/process-pending.js");
const handler = webhook.default;
const processPending = pendingApi.default;

const BUSINESS_PHONE = "+18652811917";
const RESERVATION_ID = "res-stay-100";
const CRON_HEADER = { "x-cron-secret": process.env.CRON_SECRET };

const httpLog = [];

function jsonResponse(status, body) {
  const text = JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => "application/json" },
    json: async () => JSON.parse(text),
    text: async () => text,
  };
}

function reservationPayload(reservationId) {
  return {
    data: {
      platform: "airbnb",
      code: "code-" + reservationId,
      attributes: {
        start_date: "2026-06-01",
        end_date: "2026-06-05",
        check_in_time: "16:00",
        check_out_time: "10:00",
        guest: { name: "Casey Guest" },
        property_id: "prop-delta",
      },
    },
  };
}

function installFetch() {
  global.fetch = async (url, init = {}) => {
    const method = init.method || "GET";
    const body = typeof init.body === "string" ? init.body : init.body ? String(init.body) : "";
    const entry = { url: String(url), method, body };
    httpLog.push(entry);

    if (entry.url.includes("api.openphone.com")) {
      return jsonResponse(200, { data: { id: "quo-msg" } });
    }
    if (entry.url.includes("app.asana.com")) {
      return jsonResponse(200, { data: { gid: "asana-task" } });
    }
    if (entry.url.startsWith("https://public.api.hospitable.com/v2/reservations")) {
      if (method === "PATCH" || method === "POST") return jsonResponse(200, {});
      if (entry.url.includes("/messages") || entry.url.includes("?")) {
        return jsonResponse(200, { data: [] });
      }
      const reservationId = entry.url.split("/reservations/")[1].split(/[/?]/)[0];
      return jsonResponse(200, reservationPayload(reservationId));
    }
    return jsonResponse(500, { error: "unexpected " + method + " " + entry.url });
  };
}

beforeEach(() => {
  neonMemory.__reset();
  anthropicScripted.__reset();
  httpLog.length = 0;
  installFetch();
});

function response() {
  return {
    statusCode: 0,
    body: undefined,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
}

async function postWebhook(payload) {
  const res = response();
  await handler({ method: "POST", headers: {}, body: payload }, res);
  return res;
}

async function runScheduler() {
  neonMemory.__setClockMs(Date.now() + 8 * 60 * 1000);
  const res = response();
  await processPending({ method: "POST", headers: { ...CRON_HEADER }, body: {} }, res);
  return res;
}

function parsedBodies(predicate) {
  return httpLog.filter(predicate).map((entry) => {
    try {
      return JSON.parse(entry.body || "{}");
    } catch {
      return {};
    }
  });
}

function checkoutPatches() {
  return httpLog.filter((entry) => {
    if (entry.method !== "PATCH") return false;
    if (!entry.url.startsWith("https://public.api.hospitable.com/v2/reservations/")) return false;
    const body = JSON.parse(entry.body || "{}");
    return body.data?.attributes?.check_out_time != null;
  });
}

function checkinPatches() {
  return httpLog.filter((entry) => {
    if (entry.method !== "PATCH") return false;
    const body = JSON.parse(entry.body || "{}");
    return body.data?.attributes?.check_in_time != null;
  });
}

function guestMessages() {
  return httpLog.filter(
    (entry) =>
      entry.method === "POST" &&
      entry.url.startsWith("https://public.api.hospitable.com/v2/reservations/") &&
      entry.url.endsWith("/messages")
  );
}

function smsMessages() {
  return parsedBodies(
    (entry) => entry.method === "POST" && entry.url.includes("api.openphone.com/v1/messages")
  ).map((body) => ({
    to: Array.isArray(body.to) ? body.to[0] : body.to,
    content: body.content || "",
  }));
}

function paymentTexts() {
  return smsMessages().filter(
    (sms) => sms.to === BUSINESS_PHONE && sms.content.includes("Late checkout approved")
  );
}

function petFeeTexts() {
  return smsMessages().filter(
    (sms) => sms.to === BUSINESS_PHONE && sms.content.includes("Pet fee needed")
  );
}

function asanaTaskCreates() {
  return httpLog.filter(
    (entry) => entry.method === "POST" && entry.url === "https://app.asana.com/api/1.0/tasks"
  );
}

function baseItem(overrides) {
  return {
    id: "item-1",
    status: "incomplete",
    category: "RESERVATION CHANGES",
    item: "Guest requested a late checkout at 13:00.",
    guest_name: "Casey Guest",
    reservation_id: RESERVATION_ID,
    conversation_id: "conv-1",
    property_name: "delta-dawn-internal",
    property_alias: "Delta Dawn Retreat",
    created_at_utc: "2026-06-04T15:00:00.000Z",
    ...overrides,
  };
}

function payload(hookType, item) {
  return {
    hook_id: "hook-1",
    hook_timestamp: "2026-06-04T15:00:00.000Z",
    hook_type: hookType,
    user_id: "admin_example",
    action_items: [item],
  };
}

async function acceptNewLateCheckout() {
  const res = await postWebhook(payload("action_items", baseItem({})));
  assert.equal(res.statusCode, 200);
  await runScheduler();
  assert.equal(checkoutPatches().length, 1, "a new late checkout did not change the reservation time");
  const patch = JSON.parse(checkoutPatches()[0].body);
  assert.equal(patch.data.attributes.check_out_time, "13:00");
  assert.ok(
    checkoutPatches()[0].url.endsWith("/" + RESERVATION_ID),
    "checkout time was changed on a different reservation than the webhook named"
  );
  assert.equal(paymentTexts().length, 1, "a new late checkout did not text the business to collect the fee");
  assert.match(paymentTexts()[0].content, /\$75/);
  assert.match(paymentTexts()[0].content, new RegExp(RESERVATION_ID));
  assert.equal(guestMessages().length, 1, "a new late checkout did not message the guest");
  assert.equal(neonMemory.__pending().length, 1);
}

test("a new incomplete late checkout still updates the lock time and texts for the fee", async () => {
  await acceptNewLateCheckout();
});

test("a completion notice for that late checkout does not update the lock or text for the fee again", async () => {
  await acceptNewLateCheckout();

  const completion = payload(
    "action_items_completed",
    baseItem({
      id: "item-1",
      status: "incomplete",
      item: "Guest requested a late checkout at 13:00.",
    })
  );
  await postWebhook(completion);
  await runScheduler();

  assert.equal(
    neonMemory.__pending().length,
    1,
    "completion notice queued another late checkout"
  );
  assert.equal(
    checkoutPatches().length,
    1,
    "completion notice changed the checkout time again"
  );
  assert.equal(
    paymentTexts().length,
    1,
    "completion notice texted the business to collect the late fee again"
  );
  assert.equal(guestMessages().length, 1, "completion notice messaged the guest again");
  assert.equal(checkinPatches().length, 0);
});

test("a completion notice whose item status is complete does not change the stay", async () => {
  const res = await postWebhook(
    payload("action_items_completed", baseItem({ status: "complete" }))
  );
  assert.notEqual(res.statusCode, 500);
  await runScheduler();
  assert.equal(neonMemory.__pending().length, 0);
  assert.equal(checkoutPatches().length, 0);
  assert.equal(paymentTexts().length, 0);
  assert.equal(guestMessages().length, 0);
  assert.equal(smsMessages().length, 0);
});

test("the new-item hook does not act on an item that is no longer incomplete", async () => {
  for (const status of ["complete", "resolved", "completed", ""]) {
    neonMemory.__reset();
    httpLog.length = 0;
    await postWebhook(payload("action_items", baseItem({ status })));
    await runScheduler();
    assert.equal(neonMemory.__pending().length, 0, `status ${JSON.stringify(status)} was queued`);
    assert.equal(checkoutPatches().length, 0, `status ${JSON.stringify(status)} changed checkout time`);
    assert.equal(paymentTexts().length, 0, `status ${JSON.stringify(status)} texted for payment`);
    assert.equal(guestMessages().length, 0, `status ${JSON.stringify(status)} messaged the guest`);
  }
});

test("an action item with no status is not treated as incomplete", async () => {
  const item = baseItem({});
  delete item.status;
  await postWebhook(payload("action_items", item));
  await runScheduler();
  assert.equal(neonMemory.__pending().length, 0);
  assert.equal(checkoutPatches().length, 0);
  assert.equal(paymentTexts().length, 0);
});

test("a webhook type other than action_items does not change the stay", async () => {
  await postWebhook(payload("notes", baseItem({ status: "incomplete" })));
  await runScheduler();
  assert.equal(neonMemory.__pending().length, 0);
  assert.equal(checkoutPatches().length, 0);
  assert.equal(paymentTexts().length, 0);
  assert.equal(guestMessages().length, 0);
});

test("a completion notice does not schedule an early check-in or text the housekeeper", async () => {
  const early = baseItem({
    id: "item-early",
    category: "GUEST REQUESTS",
    item: "Guest asked to check in early at 13:00.",
    reservation_id: "res-early-200",
  });

  await postWebhook(payload("action_items", early));
  await runScheduler();
  const housekeeperTexts = smsMessages().filter((sms) => sms.content.includes("early check-in"));
  assert.equal(housekeeperTexts.length, 1, "harness: a new early check-in did not text the housekeeper");
  assert.equal(neonMemory.__pending().length, 1);

  await postWebhook(payload("action_items_completed", { ...early, status: "incomplete" }));
  await runScheduler();
  const after = smsMessages().filter((sms) => sms.content.includes("early check-in"));
  assert.equal(neonMemory.__pending().length, 1, "completion notice queued another early check-in");
  assert.equal(after.length, 1, "completion notice texted the housekeeper again");
  assert.equal(guestMessages().length, 0);
  assert.equal(checkinPatches().length, 0);
  assert.equal(checkoutPatches().length, 0);
});

test("a completion notice does not text the business to collect a pet fee", async () => {
  const pet = baseItem({
    id: "item-pet",
    category: "GUEST REQUESTS",
    item: "Guest is bringing a dog and asked to pay the pet fee.",
    reservation_id: "res-pet-300",
  });

  await postWebhook(payload("action_items", pet));
  assert.equal(petFeeTexts().length, 1, "harness: a new pet-fee item did not text the business");
  assert.match(petFeeTexts()[0].content, /\$150/);
  assert.match(petFeeTexts()[0].content, /code-res-pet-300/);

  await postWebhook(payload("action_items_completed", { ...pet, status: "incomplete" }));
  assert.equal(petFeeTexts().length, 1, "completion notice texted the business to collect the pet fee again");
  assert.equal(smsMessages().length, 1);
});

test("a completed pet-fee item on the new-item hook does not text the business", async () => {
  const pet = baseItem({
    id: "item-pet",
    status: "complete",
    category: "GUEST REQUESTS",
    item: "Guest is bringing a dog and asked to pay the pet fee.",
    reservation_id: "res-pet-301",
  });
  await postWebhook(payload("action_items", pet));
  assert.equal(petFeeTexts().length, 0);
  assert.equal(smsMessages().length, 0);
  assert.equal(neonMemory.__pending().length, 0);
});

test("a completion notice does not text staff or open a task for a maintenance visit", async () => {
  const maintenance = baseItem({
    id: "item-ac",
    category: "MAINTENANCE",
    item: "The bedroom AC is not cooling and the guest asked if someone can come look at it.",
    reservation_id: "res-ac-400",
  });

  await postWebhook(payload("action_items", maintenance));
  assert.equal(asanaTaskCreates().length, 1, "harness: a new maintenance item did not open a task");
  assert.ok(smsMessages().length >= 1, "harness: a new maintenance item did not text staff");
  assert.equal(neonMemory.__issues().length, 1);

  const tasks = asanaTaskCreates().length;
  const texts = smsMessages().length;
  const issues = neonMemory.__issues().length;

  await postWebhook(
    payload("action_items_completed", { ...maintenance, status: "incomplete" })
  );

  assert.equal(asanaTaskCreates().length, tasks, "completion notice opened another task");
  assert.equal(smsMessages().length, texts, "completion notice texted staff again");
  assert.equal(neonMemory.__issues().length, issues, "completion notice stored another issue");
  assert.equal(checkoutPatches().length, 0);
  assert.equal(checkinPatches().length, 0);
});

test("one completion notice with a late checkout and an early check-in schedules neither", async () => {
  const late = baseItem({ id: "item-late", reservation_id: "res-batch-1" });
  const early = baseItem({
    id: "item-early",
    reservation_id: "res-batch-2",
    item: "Guest asked to check in early at 13:00.",
  });
  await postWebhook({
    hook_id: "hook-batch",
    hook_timestamp: "2026-06-04T15:00:00.000Z",
    hook_type: "action_items_completed",
    user_id: "admin_example",
    action_items: [late, early],
  });
  await runScheduler();
  assert.equal(neonMemory.__pending().length, 0);
  assert.equal(checkoutPatches().length, 0);
  assert.equal(checkinPatches().length, 0);
  assert.equal(paymentTexts().length, 0);
  assert.equal(smsMessages().length, 0);
  assert.equal(guestMessages().length, 0);
});

test("the scheduler still applies a stay change that intake already stored", async () => {
  await postWebhook(payload("action_items", baseItem({ reservation_id: "res-owned-500" })));
  assert.equal(checkoutPatches().length, 0, "intake itself must not change the lock before the scheduler runs");
  assert.equal(paymentTexts().length, 0, "intake itself must not text for payment before the scheduler runs");
  const stored = neonMemory.__pending();
  assert.equal(stored.length, 1);
  assert.equal(stored[0].reservation_id, "res-owned-500");
  assert.equal(stored[0].action_item, "Guest requested a late checkout at 13:00.");

  await runScheduler();
  assert.equal(checkoutPatches().length, 1);
  assert.ok(checkoutPatches()[0].url.endsWith("/res-owned-500"));
  assert.equal(paymentTexts().length, 1);
  assert.match(paymentTexts()[0].content, /res-owned-500/);
});
