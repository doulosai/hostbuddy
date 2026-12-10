"use strict";

/**
 * Security spec for the public alert intake and the check-in scheduler.
 *
 * These tests fail while one unauthenticated POST can enqueue an unbounded
 * number of early check-in / late checkout rows, and while the scheduled job
 * loads every due row and can run the same row twice.
 *
 * Required bounds (the tests are the spec):
 *   MAX_ACTION_ITEMS     20 action items in one post; 21 is rejected
 *   MAX_ITEM_CHARS       4000 characters in one action item's text; 4001 is rejected
 *   MAX_PENDING_BACKLOG  50 pending check-in/out rows; further posts are rejected
 *   MAX_BATCH            8 due rows claimed per scheduled run
 *
 * A rejected post must not insert rows or call Hospitable or Anthropic.
 * Pending rows that are not yet due must not be sent to the booking API.
 * Two overlapping scheduled runs must call the booking API at most once per row,
 * which means each row is claimed before that call, not after it.
 * The backlog check must hold across concurrent posts: two posts that both
 * observe one free slot must not both insert.
 */

const assert = require("node:assert/strict");
const { before, after, beforeEach, test } = require("node:test");
const { createSqlBridge } = require("./sql-bridge.cjs");

const MAX_ACTION_ITEMS = 20;
const MAX_ITEM_CHARS = 4000;
const MAX_PENDING_BACKLOG = 50;
const MAX_BATCH = 8;

const DATABASE_URL = "postgresql://hbtest@127.0.0.1:5432/hbtest";
const CRON_SECRET = "test-cron-secret";

let bridge;
let webhook;
let processPending;
let externalCalls;
let fetchDelayMs = 0;

function textOfLength(phrase, length) {
  const raw = phrase.repeat(Math.ceil(length / phrase.length));
  return raw.slice(0, length);
}

function actionItem(overrides = {}) {
  return {
    id: overrides.id || `item-${Math.random().toString(16).slice(2)}`,
    status: "incomplete",
    category: overrides.category || "RESERVATION CHANGES",
    item: overrides.item || "Guest asked for early check-in",
    guest_name: overrides.guest_name || "Alex Guest",
    reservation_id: overrides.reservation_id || `res-${Math.random().toString(16).slice(2)}`,
    conversation_id: "conv-test",
    property_name: overrides.property_name || "delta",
    property_alias: overrides.property_alias || "Delta Dawn",
    created_at_utc: overrides.created_at_utc || new Date().toISOString(),
  };
}

function alertBody(items) {
  return {
    hook_id: `hook-${Math.random().toString(16).slice(2)}`,
    hook_timestamp: new Date().toISOString(),
    hook_type: "action_items",
    user_id: "not-a-signed-in-operator",
    action_items: items,
  };
}

function mockRes() {
  return {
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
}

async function postAlert(items) {
  const req = {
    method: "POST",
    headers: {},
    body: JSON.stringify(alertBody(items)),
  };
  const res = mockRes();
  await webhook(req, res);
  return res;
}

async function runScheduler() {
  const req = {
    method: "POST",
    headers: { "x-cron-secret": CRON_SECRET },
    body: {},
  };
  const res = mockRes();
  await processPending(req, res);
  return res;
}

function takeCalls() {
  const calls = externalCalls.splice(0, externalCalls.length);
  return calls;
}

function reservationGets(calls) {
  return calls.filter((call) => {
    if (call.method !== "GET") return false;
    try {
      const url = new URL(call.url);
      return url.hostname === "public.api.hospitable.com"
        && /^\/v2\/reservations\/[^/]+$/.test(url.pathname);
    } catch {
      return false;
    }
  }).map((call) => decodeURIComponent(new URL(call.url).pathname.split("/").pop()));
}

function anthropicCalls(calls) {
  return calls.filter((call) => {
    try {
      return new URL(call.url).hostname === "api.anthropic.com";
    } catch {
      return false;
    }
  });
}

async function pendingCount() {
  try {
    const result = await bridge.pool.query(
      "SELECT COUNT(*)::int AS n FROM pending_checkinout WHERE status = 'pending'"
    );
    return result.rows[0].n;
  } catch (err) {
    if (err.code === "42P01") return 0;
    throw err;
  }
}

async function issueCount() {
  try {
    const result = await bridge.pool.query("SELECT COUNT(*)::int AS n FROM issues");
    return result.rows[0].n;
  } catch (err) {
    if (err.code === "42P01") return 0;
    throw err;
  }
}

async function makeDue() {
  await bridge.pool.query(
    "UPDATE pending_checkinout SET process_after = NOW() - INTERVAL '1 minute' WHERE status = 'pending'"
  );
}

async function resetDb() {
  await bridge.pool.query("DROP TABLE IF EXISTS pending_checkinout");
  await bridge.pool.query("DROP TABLE IF EXISTS issues");
}

async function seedPending(count, prefix) {
  let remaining = count;
  let index = 0;
  while (remaining > 0) {
    const size = Math.min(MAX_ACTION_ITEMS, remaining);
    const items = [];
    for (let i = 0; i < size; i += 1) {
      items.push(actionItem({
        reservation_id: `${prefix}-${index}`,
        item: index % 2 === 0 ? "early check-in please" : "late checkout please",
      }));
      index += 1;
    }
    const res = await postAlert(items);
    assert.equal(res.statusCode, 200, `seeding a legal post failed: ${JSON.stringify(res.body)}`);
    remaining -= size;
  }
}

before(async () => {
  process.env.DATABASE_URL = DATABASE_URL;
  process.env.CRON_SECRET = CRON_SECRET;
  process.env.HOSPITABLE_API_KEY = "test-hospitable-key";
  process.env.ANTHROPIC_API_KEY = "test-anthropic-key";
  process.env.QUO_API_KEY = "test-quo-key";
  process.env.QUO_FROM_NUMBER = "+10000000000";
  process.env.ASANA_API_KEY = "test-asana-key";

  bridge = createSqlBridge(DATABASE_URL);
  const port = await bridge.listen();

  const { neonConfig } = require("@neondatabase/serverless");
  const originalFetch = global.fetch.bind(global);
  neonConfig.fetchEndpoint = `http://127.0.0.1:${port}/sql`;
  neonConfig.fetchFunction = originalFetch;

  externalCalls = [];
  global.fetch = async (url, options = {}) => {
    const method = String(options.method || "GET").toUpperCase();
    const href = String(url);
    externalCalls.push({ url: href, method });
    if (fetchDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, fetchDelayMs));
    }
    let hostname = "";
    try { hostname = new URL(href).hostname; } catch {}
    if (hostname === "public.api.hospitable.com") {
      return new Response(JSON.stringify({ error: "not found" }), {
        status: 404,
        headers: { "content-type": "application/json" },
      });
    }
    if (hostname === "api.anthropic.com") {
      return new Response(JSON.stringify({ type: "error", error: { message: "refused by test" } }), {
        status: 401,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("unexpected outbound request", { status: 500 });
  };

  webhook = require("../.test-build/api/hostbuddy-webhook.js").default;
  processPending = require("../.test-build/api/process-pending.js").default;
});

after(async () => {
  if (bridge) await bridge.close();
});

beforeEach(async () => {
  fetchDelayMs = 0;
  bridge.setDelay(0);
  externalCalls.length = 0;
  await resetDb();
});

test("a normal unauthenticated check-in post queues one row and the job calls the booking API once it is due", async () => {
  const reservationId = "guest-real-stay";
  const res = await postAlert([
    actionItem({ reservation_id: reservationId, item: "Can we do an early check-in?" }),
    actionItem({ reservation_id: "guest-late-1", item: "We need a late checkout around 1pm" }),
  ]);
  assert.equal(res.statusCode, 200);
  assert.equal(await pendingCount(), 2);
  assert.equal(reservationGets(takeCalls()).length, 0, "intake must not call the booking API");

  const queued = await bridge.pool.query(
    "SELECT reservation_id, type, status, process_after FROM pending_checkinout ORDER BY created_at ASC"
  );
  assert.deepEqual(queued.rows.map((row) => row.type), ["early_checkin", "late_checkout"]);
  assert.ok(queued.rows.every((row) => row.status === "pending"));
  const soonest = new Date(queued.rows[0].process_after).getTime();
  assert.ok(soonest > Date.now() + 6 * 60 * 1000);
  assert.ok(soonest < Date.now() + 8 * 60 * 1000);

  const early = await runScheduler();
  assert.equal(early.statusCode, 200);
  assert.equal(reservationGets(takeCalls()).length, 0, "rows that are not due yet must stay queued");
  assert.equal(await pendingCount(), 2);

  await makeDue();
  const ran = await runScheduler();
  assert.equal(ran.statusCode, 200);
  assert.deepEqual(reservationGets(takeCalls()).sort(), ["guest-late-1", reservationId].sort());
  assert.equal(await pendingCount(), 0);

  await runScheduler();
  assert.deepEqual(reservationGets(takeCalls()), [], "a finished row must not be sent to the booking API again");
});

test("the scheduler rejects a caller that does not present the cron secret", async () => {
  await seedPending(1, "secret-guard");
  await makeDue();
  takeCalls();
  const req = { method: "POST", headers: {}, body: {} };
  const res = mockRes();
  await processPending(req, res);
  assert.equal(res.statusCode, 401);
  assert.deepEqual(reservationGets(takeCalls()), []);
  assert.equal(await pendingCount(), 1);
});

test("one post may contain the action-item cap and one more is refused with no rows stored", async () => {
  const accepted = await postAlert(
    Array.from({ length: MAX_ACTION_ITEMS }, (_, i) => actionItem({
      reservation_id: `cap-ok-${i}`,
      item: "early check-in",
    }))
  );
  assert.equal(accepted.statusCode, 200);
  assert.equal(await pendingCount(), MAX_ACTION_ITEMS);
  await resetDb();
  takeCalls();

  const refused = await postAlert(
    Array.from({ length: MAX_ACTION_ITEMS + 1 }, (_, i) => actionItem({
      reservation_id: `cap-over-${i}`,
      item: i % 2 === 0 ? "early check-in please" : "late checkout please",
    }))
  );
  assert.ok(refused.statusCode >= 400 && refused.statusCode < 500, `expected 4xx, got ${refused.statusCode} ${JSON.stringify(refused.body)}`);
  assert.equal(await pendingCount(), 0, "a refused post must not leave check-in rows behind");
  assert.equal(await issueCount(), 0);
  const calls = takeCalls();
  assert.deepEqual(reservationGets(calls), []);
  assert.equal(anthropicCalls(calls).length, 0);
});

test("action item text at the cap is stored and one character over is refused with nothing stored", async () => {
  const acceptedText = textOfLength("early check-in ", MAX_ITEM_CHARS);
  assert.equal(acceptedText.length, MAX_ITEM_CHARS);
  const accepted = await postAlert([
    actionItem({ reservation_id: "text-ok", item: acceptedText }),
  ]);
  assert.equal(accepted.statusCode, 200);
  assert.equal(await pendingCount(), 1);
  const stored = await bridge.pool.query("SELECT action_item FROM pending_checkinout");
  assert.equal(stored.rows[0].action_item.length, MAX_ITEM_CHARS);
  await resetDb();

  const refusedText = textOfLength("late checkout ", MAX_ITEM_CHARS + 1);
  assert.equal(refusedText.length, MAX_ITEM_CHARS + 1);
  const refused = await postAlert([
    actionItem({ reservation_id: "text-over", item: refusedText }),
  ]);
  assert.ok(refused.statusCode >= 400 && refused.statusCode < 500, `expected 4xx, got ${refused.statusCode}`);
  assert.equal(await pendingCount(), 0, "over-long text must not be inserted, even truncated");
  const calls = takeCalls();
  assert.deepEqual(reservationGets(calls), []);
  assert.equal(anthropicCalls(calls).length, 0);
});

test("a non-check-in post over the item or text cap is refused before any booking or model call", async () => {
  const tooMany = await postAlert(
    Array.from({ length: MAX_ACTION_ITEMS + 1 }, (_, i) => actionItem({
      reservation_id: `maint-${i}`,
      category: "MAINTENANCE",
      item: "The bathroom light bulb is out",
    }))
  );
  assert.ok(tooMany.statusCode >= 400 && tooMany.statusCode < 500, `expected 4xx, got ${tooMany.statusCode} ${JSON.stringify(tooMany.body)}`);
  assert.equal(await pendingCount(), 0);
  assert.equal(await issueCount(), 0);
  let calls = takeCalls();
  assert.deepEqual(reservationGets(calls), []);
  assert.equal(calls.filter((call) => call.url.includes("hospitable")).length, 0);
  assert.equal(anthropicCalls(calls).length, 0);

  const tooLong = await postAlert([
    actionItem({
      reservation_id: "maint-long",
      category: "MAINTENANCE",
      item: textOfLength("The sink is leaking. ", MAX_ITEM_CHARS + 1),
    }),
  ]);
  assert.ok(tooLong.statusCode >= 400 && tooLong.statusCode < 500, `expected 4xx, got ${tooLong.statusCode}`);
  assert.equal(await issueCount(), 0);
  assert.equal(await pendingCount(), 0);
  calls = takeCalls();
  assert.equal(calls.filter((call) => call.url.includes("hospitable")).length, 0);
  assert.equal(anthropicCalls(calls).length, 0);
});

test("new check-in posts are refused once the pending backlog is full", async () => {
  await seedPending(MAX_PENDING_BACKLOG, "backlog");
  assert.equal(await pendingCount(), MAX_PENDING_BACKLOG);
  takeCalls();

  const extra = await postAlert([
    actionItem({ reservation_id: "backlog-extra", item: "early check-in" }),
  ]);
  assert.ok(extra.statusCode >= 400 && extra.statusCode < 500, `expected 4xx, got ${extra.statusCode} ${JSON.stringify(extra.body)}`);
  assert.equal(await pendingCount(), MAX_PENDING_BACKLOG, "a refused post must not grow the backlog");
  assert.deepEqual(reservationGets(takeCalls()), []);

  for (let i = 0; i < 5; i += 1) {
    const again = await postAlert([
      actionItem({ reservation_id: `backlog-repeat-${i}`, item: "late checkout" }),
    ]);
    assert.ok(again.statusCode >= 400 && again.statusCode < 500);
  }
  assert.equal(await pendingCount(), MAX_PENDING_BACKLOG);
});

test("concurrent posts cannot pass the backlog cap by both observing one free slot", async () => {
  await seedPending(MAX_PENDING_BACKLOG - 1, "race");
  assert.equal(await pendingCount(), MAX_PENDING_BACKLOG - 1);
  bridge.setDelay(150);

  const [first, second] = await Promise.all([
    postAlert([actionItem({ reservation_id: "race-a", item: "early check-in" })]),
    postAlert([actionItem({ reservation_id: "race-b", item: "late checkout" })]),
  ]);
  bridge.setDelay(0);

  const left = await pendingCount();
  assert.ok(left <= MAX_PENDING_BACKLOG, `backlog grew to ${left}`);
  const accepted = [first, second].filter((res) => res.statusCode >= 200 && res.statusCode < 300);
  assert.ok(accepted.length <= 1, "only one of the two racing posts can take the last slot");
  if (accepted.length === 1) {
    assert.equal(left, MAX_PENDING_BACKLOG);
  }
  const refused = [first, second].filter((res) => res.statusCode >= 400 && res.statusCode < 500);
  assert.equal(accepted.length + refused.length, 2);
});

test("one scheduler run claims a small batch and a later guest is not stuck behind a refused flood", async () => {
  const flood = await postAlert(
    Array.from({ length: 200 }, (_, i) => actionItem({
      reservation_id: `flood-${i}`,
      item: "early check-in",
    }))
  );
  assert.ok(flood.statusCode >= 400 && flood.statusCode < 500, `expected the flood to be refused, got ${flood.statusCode}`);
  assert.equal(await pendingCount(), 0, "the flood must not occupy the queue");

  const guestId = "guest-after-flood";
  const guest = await postAlert([
    actionItem({ reservation_id: guestId, item: "early check-in", guest_name: "Real Guest" }),
  ]);
  assert.equal(guest.statusCode, 200);
  assert.equal(await pendingCount(), 1);
  await makeDue();
  takeCalls();

  const ran = await runScheduler();
  assert.equal(ran.statusCode, 200);
  assert.deepEqual(reservationGets(takeCalls()), [guestId]);
});

test("a scheduler run loads only a small batch of due rows, oldest first, and the next run continues", async () => {
  const total = MAX_BATCH * 3;
  await seedPending(total, "batch");
  await bridge.pool.query(
    `UPDATE pending_checkinout
     SET created_at = TIMESTAMPTZ '2020-01-01' + (substring(reservation_id from '[0-9]+$')::int * INTERVAL '1 second')
     WHERE reservation_id LIKE 'batch-%'`
  );
  await makeDue();
  takeCalls();

  const first = await runScheduler();
  assert.equal(first.statusCode, 200);
  const firstIds = reservationGets(takeCalls());
  assert.ok(firstIds.length >= 1, "a due row must be processed");
  assert.ok(firstIds.length <= MAX_BATCH, `one run loaded ${firstIds.length} rows`);
  assert.equal(new Set(firstIds).size, firstIds.length);
  assert.deepEqual(firstIds, Array.from({ length: firstIds.length }, (_, i) => `batch-${i}`));
  const leftAfterFirst = await pendingCount();
  assert.equal(leftAfterFirst, total - firstIds.length);

  const second = await runScheduler();
  assert.equal(second.statusCode, 200);
  const secondIds = reservationGets(takeCalls());
  assert.ok(secondIds.length >= 1);
  assert.ok(secondIds.length <= MAX_BATCH);
  assert.deepEqual(secondIds, Array.from({ length: secondIds.length }, (_, i) => `batch-${firstIds.length + i}`));
  for (const id of secondIds) {
    assert.equal(firstIds.includes(id), false);
  }
});

test("overlapping scheduler runs call the booking API at most once for each due row", async () => {
  const total = 5;
  await seedPending(total, "lock");
  await makeDue();
  takeCalls();
  fetchDelayMs = 250;

  const [first, second] = await Promise.all([runScheduler(), runScheduler()]);
  fetchDelayMs = 0;

  assert.equal(first.statusCode, 200);
  assert.equal(second.statusCode, 200);
  const ids = reservationGets(takeCalls());
  const counts = new Map();
  for (const id of ids) counts.set(id, (counts.get(id) || 0) + 1);
  for (const [id, count] of counts) {
    assert.equal(count, 1, `${id} was sent to the booking API ${count} times`);
  }
  assert.equal(ids.length, total, `expected each due row once, got ${ids.join(",")}`);
  assert.equal(await pendingCount(), 0);
});
