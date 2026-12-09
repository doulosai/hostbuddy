/**
 * Process-wide budget for api/summarize-issues.ts.
 *
 * Runs in its own process so the counter starts at zero. At most 50 model
 * calls may be made in a 60 second window, counting every client address
 * together. The 51st must be 429 and must not send another model request.
 * Rotating x-forwarded-for must not reset that budget.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MAX_CALLS_PER_PROCESS_PER_MINUTE,
  assertNoModelCallSince,
  calls,
  post,
} from "./summarize-issues-harness.ts";

test("rotating client addresses cannot spend the model key more than 50 times in a minute", async () => {
  const since = calls.length;
  for (let i = 1; i <= MAX_CALLS_PER_PROCESS_PER_MINUTE; i++) {
    const res = await post({
      groups: [[`global ${i}`]],
      ip: `203.0.113.${i}`,
    });
    assert.equal(res.statusCode, 200);
  }
  assert.equal(calls.length, since + MAX_CALLS_PER_PROCESS_PER_MINUTE);
  const blocked = await post({
    groups: [["UNTRUSTED_GLOBAL_OVER"]],
    ip: "198.51.100.51",
  });
  assert.equal(blocked.statusCode, 429);
  assertNoModelCallSince(since + MAX_CALLS_PER_PROCESS_PER_MINUTE, "UNTRUSTED_GLOBAL_OVER");
});
