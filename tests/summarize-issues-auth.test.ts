/**
 * Spec for api/summarize-issues.ts.
 *
 * The route must not spend ANTHROPIC_API_KEY unless the current request
 * presents x-dashboard-secret equal to a non-empty process.env.DASHBOARD_SECRET,
 * the groups payload is inside the caps below, and neither the client address
 * nor the process has already spent the key up to its per-minute budget.
 * Rejected requests must not send an HTTP request to the model, and must not
 * consume the budget of a later allowed request.
 *
 * Caps, read on every request:
 * - at most 10 groups
 * - at most 30 strings in a group
 * - at most 1000 characters in a string
 * - every group is an array of strings
 * - at most 10 model calls per 60 seconds for one client address
 *   (first hop of x-forwarded-for, otherwise req.socket.remoteAddress)
 * - at most 50 model calls per 60 seconds in the process (see the other file)
 *
 * A missing, blank, or wrong dashboard secret is 401. x-cron-secret does not
 * authorize this route. An over-cap payload is 400. A spent budget is 429.
 * Allowed calls still return 200 and the labels from the model.
 *
 * Sibling model calls that this file does not cover:
 * - api/hostbuddy-webhook.ts → lib/pipeline.ts → lib/claude.ts
 * - api/quo-webhook.ts and api/process-pending.ts → lib/checkinout.ts
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  MAX_CALLS_PER_ADDRESS_PER_MINUTE,
  MAX_GROUPS,
  MAX_STRING_LENGTH,
  MAX_STRINGS_PER_GROUP,
  assertNoModelCallSince,
  assertSpentModel,
  calls,
  post,
} from "./summarize-issues-harness.ts";

const MARKER = "UNTRUSTED_DRAIN_TOKEN";

describe("summarize-issues does not spend the shared model key for anonymous callers", { concurrency: 1 }, () => {
  test("a POST with no dashboard secret does not call the model", async () => {
    const since = calls.length;
    const res = await post({
      omitSecret: true,
      groups: [[MARKER, "hot tub cold"]],
      ip: "203.0.113.11",
    });
    assert.equal(res.statusCode, 401);
    assertNoModelCallSince(since, MARKER);
  });

  test("a wrong dashboard secret does not call the model", async () => {
    const since = calls.length;
    const res = await post({
      secret: "placeholder-wrong-secret",
      groups: [[MARKER]],
      ip: "203.0.113.12",
    });
    assert.equal(res.statusCode, 401);
    assertNoModelCallSince(since, MARKER);
  });

  test("the cron secret does not authorize a model call", async () => {
    process.env.CRON_SECRET = "placeholder-cron-secret";
    const since = calls.length;
    const res = await post({
      omitSecret: true,
      extraHeaders: { "x-cron-secret": "placeholder-cron-secret" },
      groups: [[MARKER]],
      ip: "203.0.113.13",
    });
    assert.equal(res.statusCode, 401);
    assertNoModelCallSince(since, MARKER);
  });

  test("an empty dashboard secret fails closed", async () => {
    const saved = process.env.DASHBOARD_SECRET;
    process.env.DASHBOARD_SECRET = "";
    try {
      const since = calls.length;
      const withBlank = await post({
        secret: "",
        groups: [[MARKER]],
        ip: "203.0.113.14",
      });
      assert.equal(withBlank.statusCode, 401);
      assertNoModelCallSince(since, MARKER);
    } finally {
      process.env.DASHBOARD_SECRET = saved;
    }
  });

  test("an unset dashboard secret fails closed even if the header matches the old value", async () => {
    const saved = process.env.DASHBOARD_SECRET;
    delete process.env.DASHBOARD_SECRET;
    try {
      const since = calls.length;
      const res = await post({
        secret: "placeholder-dashboard-secret",
        groups: [[MARKER]],
        ip: "203.0.113.15",
      });
      assert.equal(res.statusCode, 401);
      assertNoModelCallSince(since, MARKER);
    } finally {
      process.env.DASHBOARD_SECRET = saved;
    }
  });

  test("a previous accepted secret does not authorize the next request", async () => {
    const since = calls.length;
    const allowed = await post({
      groups: [["cabinet hinge loose"]],
      ip: "203.0.113.16",
    });
    assert.equal(allowed.statusCode, 200);
    assert.equal(calls.length, since + 1);
    const denied = await post({
      omitSecret: true,
      groups: [[MARKER]],
      ip: "203.0.113.16",
    });
    assert.equal(denied.statusCode, 401);
    assertNoModelCallSince(since + 1, MARKER);
  });

  test("the secret is read from the environment on that request", async () => {
    const saved = process.env.DASHBOARD_SECRET;
    process.env.DASHBOARD_SECRET = "placeholder-dashboard-secret-rotated";
    try {
      const since = calls.length;
      const denied = await post({
        secret: "placeholder-dashboard-secret",
        groups: [[MARKER]],
        ip: "203.0.113.17",
      });
      assert.equal(denied.statusCode, 401);
      assertNoModelCallSince(since, MARKER);
      const allowed = await post({
        secret: "placeholder-dashboard-secret-rotated",
        groups: [["rotated secret accepted"]],
        ip: "203.0.113.18",
      });
      assert.equal(allowed.statusCode, 200);
      assert.equal(calls.length, since + 1);
      assertSpentModel(calls[since], ["rotated secret accepted"]);
    } finally {
      process.env.DASHBOARD_SECRET = saved;
    }
  });

  test("repeated anonymous posts of a large group list never call the model", async () => {
    const groups = Array.from({ length: 40 }, () => [`${MARKER} hot tub will not heat`]);
    for (let i = 0; i < 3; i++) {
      const since = calls.length;
      const res = await post({
        omitSecret: true,
        groups,
        ip: "203.0.113.19",
      });
      assert.equal(res.statusCode, 401);
      assertNoModelCallSince(since, MARKER);
    }
  });

  test("anonymous requests do not consume the budget of a later allowed request", async () => {
    const ip = "203.0.113.20";
    for (let i = 0; i < 12; i++) {
      const since = calls.length;
      const denied = await post({ omitSecret: true, groups: [[MARKER]], ip });
      assert.equal(denied.statusCode, 401);
      assertNoModelCallSince(since, MARKER);
    }
    const since = calls.length;
    const allowed = await post({ groups: [["budget still available"]], ip });
    assert.equal(allowed.statusCode, 200);
    assert.equal(calls.length, since + 1);
    assertSpentModel(calls[since], ["budget still available"]);
  });
});

describe("summarize-issues rejects unbounded groups before calling the model", { concurrency: 1 }, () => {
  test("missing and empty groups do not call the model", async () => {
    const missingSince = calls.length;
    const missing = await post({ body: {}, ip: "203.0.113.30" });
    assert.equal(missing.statusCode, 400);
    assertNoModelCallSince(missingSince);

    const emptySince = calls.length;
    const empty = await post({ groups: [], ip: "203.0.113.30" });
    assert.equal(empty.statusCode, 400);
    assertNoModelCallSince(emptySince);
  });

  test("a non-POST does not call the model", async () => {
    const since = calls.length;
    const res = await post({ method: "GET", groups: [["hot tub"]], ip: "203.0.113.31" });
    assert.equal(res.statusCode, 405);
    assertNoModelCallSince(since);
  });

  test("more than 10 groups is rejected before the model call", async () => {
    const groups = Array.from({ length: MAX_GROUPS + 1 }, (_, i) => [`group ${i} ${MARKER}`]);
    const since = calls.length;
    const res = await post({ groups, ip: "203.0.113.32" });
    assert.equal(res.statusCode, 400);
    assertNoModelCallSince(since, MARKER);
  });

  test("more than 30 strings in one group is rejected before the model call", async () => {
    const groups = [Array.from({ length: MAX_STRINGS_PER_GROUP + 1 }, (_, i) => `item ${i} ${MARKER}`)];
    const since = calls.length;
    const res = await post({ groups, ip: "203.0.113.33" });
    assert.equal(res.statusCode, 400);
    assertNoModelCallSince(since, MARKER);
  });

  test("a string longer than 1000 characters is rejected before the model call", async () => {
    const groups = [[`${"a".repeat(MAX_STRING_LENGTH + 1)}`]];
    const since = calls.length;
    const res = await post({ groups, ip: "203.0.113.34" });
    assert.equal(res.statusCode, 400);
    assertNoModelCallSince(since);
  });

  test("a non-string entry is rejected before the model call", async () => {
    const since = calls.length;
    const res = await post({ groups: [["hot tub", 12]], ip: "203.0.113.35" });
    assert.equal(res.statusCode, 400);
    assertNoModelCallSince(since);
  });

  test("a group that is not an array is rejected before the model call", async () => {
    const since = calls.length;
    const res = await post({ groups: [MARKER], ip: "203.0.113.36" });
    assert.equal(res.statusCode, 400);
    assertNoModelCallSince(since, MARKER);
  });

  test("the maximum allowed payload is sent, with the posted strings joined", async () => {
    const since = calls.length;
    const full = "b".repeat(MAX_STRING_LENGTH);
    const many = Array.from({ length: MAX_STRINGS_PER_GROUP }, (_, i) => `towel ${i}`);
    const groups = Array.from({ length: MAX_GROUPS }, (_, i) => (i === 0 ? ["UNTRUSTED_HOT_TUB", "UNTRUSTED_COLD_WATER"] : [`issue ${i}`]));
    const exactGroups = await post({ groups, ip: "203.0.113.37" });
    assert.equal(exactGroups.statusCode, 200);
    assert.equal(calls.length, since + 1);
    assertSpentModel(calls[since], ["UNTRUSTED_HOT_TUB | UNTRUSTED_COLD_WATER"]);
    assert.deepEqual(exactGroups.payload, { labels: ["stub-label"] });

    const exactItems = await post({ groups: [many], ip: "203.0.113.38" });
    assert.equal(exactItems.statusCode, 200);
    assertSpentModel(calls[since + 1], ["towel 0 | towel 1"]);

    const exactChars = await post({ groups: [[full]], ip: "203.0.113.39" });
    assert.equal(exactChars.statusCode, 200);
    assertSpentModel(calls[since + 2], [full]);
  });
});

describe("summarize-issues rate-limits model spends", { concurrency: 1 }, () => {
  test("the same forwarded address cannot spend the key an 11th time in the window", async () => {
    const ip = "203.0.113.80";
    const since = calls.length;
    for (let i = 1; i <= MAX_CALLS_PER_ADDRESS_PER_MINUTE; i++) {
      const res = await post({ groups: [[`repeat ${i}`]], ip });
      assert.equal(res.statusCode, 200);
    }
    assert.equal(calls.length, since + MAX_CALLS_PER_ADDRESS_PER_MINUTE);
    const blocked = await post({ groups: [[MARKER]], ip });
    assert.equal(blocked.statusCode, 429);
    assertNoModelCallSince(since + MAX_CALLS_PER_ADDRESS_PER_MINUTE, MARKER);
    const other = await post({ groups: [["other address still allowed"]], ip: "203.0.113.81" });
    assert.equal(other.statusCode, 200);
    assert.equal(calls.length, since + MAX_CALLS_PER_ADDRESS_PER_MINUTE + 1);
  });

  test("requests with no forwarded-for header still share the socket address budget", async () => {
    const ip = "203.0.113.90";
    const since = calls.length;
    for (let i = 1; i <= MAX_CALLS_PER_ADDRESS_PER_MINUTE; i++) {
      const res = await post({
        groups: [[`socket ${i}`]],
        ip,
        includeForwardedFor: false,
      });
      assert.equal(res.statusCode, 200);
    }
    const blocked = await post({
      groups: [[MARKER]],
      ip,
      includeForwardedFor: false,
    });
    assert.equal(blocked.statusCode, 429);
    assertNoModelCallSince(since + MAX_CALLS_PER_ADDRESS_PER_MINUTE, MARKER);
  });
});
