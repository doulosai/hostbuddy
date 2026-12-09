/**
 * Failing security tests for unauthenticated model-credit abuse.
 *
 * They exercise the real handlers through the Vercel Node dev server
 * (@vercel/node dist/dev-server.mjs), which parses the JSON body and invokes
 * the default export. The Anthropic SDK then builds a POST /v1/messages
 * request. tests/record-fetch.cjs records that request and answers locally,
 * so the suite never contacts the network.
 *
 * The tests fail while the vulnerability is present and pass once it is fixed.
 *
 * Contract for POST /api/summarize-issues (api/summarize-issues.ts):
 * - Header x-staff-secret must exactly equal environment variable STAFF_SECRET.
 *   If STAFF_SECRET is unset or empty, reject every request (fail closed).
 *   Rejection is 401 or 403 and happens before any Anthropic messages call.
 * - At most 10 groups. Each group is an array of strings. Each string is at
 *   most 2000 characters. Otherwise 400 and no messages call.
 * - At most 8 messages calls per 60 seconds for one caller. The caller is the
 *   first entry of the x-forwarded-for header. The next request is 429 and
 *   does not call the model. A different caller has a separate budget.
 * - An accepted request calls the model once, with the submitted strings in
 *   the prompt and with the server API key.
 *
 * Contract for POST /api/hostbuddy-webhook (api/hostbuddy-webhook.ts), which
 * also sends caller text to the same billed messages API with no authentication:
 * - Header x-hostbuddy-secret must exactly equal HOSTBUDDY_WEBHOOK_SECRET.
 *   If that variable is unset or empty, reject every request.
 * - At most 10 action items, and each action item's `item` string is at most
 *   2000 characters. Otherwise 400 and no messages call.
 *
 * Not covered by this file:
 * - api/quo-webhook.ts calls the model from lib/checkinout.ts only after the
 *   sender phone matches a configured staff number and a pending check-in row
 *   already exists.
 * - api/process-pending.ts requires x-cron-secret. The model text comes from
 *   stored rows, not from the request body.
 *
 * Run:
 *   node --test --test-concurrency=1 tests/summarize-issues.security.test.mjs
 */

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEV_SERVER = path.join(ROOT, "node_modules/@vercel/node/dist/dev-server.mjs");
const RECORD_FETCH = path.join(ROOT, "tests/record-fetch.cjs");
const ESBUILD = path.join(ROOT, "node_modules/esbuild/bin/esbuild");
const GENERATED = path.join(ROOT, "tests/.generated");

const STAFF_HEADER = "x-staff-secret";
const STAFF_SECRET = "placeholder-staff-secret";
const WEBHOOK_HEADER = "x-hostbuddy-secret";
const WEBHOOK_SECRET = "placeholder-webhook-secret";
const SERVER_API_KEY = "placeholder-not-a-real-key";

const MAX_GROUPS = 10;
const MAX_STRING_LENGTH = 2000;
const MAX_MODEL_CALLS_PER_WINDOW = 8;

const MODEL_URL = "https://api.anthropic.com/v1/messages";

const servers = [];

function readLog(logPath) {
  if (!existsSync(logPath)) return [];
  const raw = readFileSync(logPath, "utf8").trim();
  if (!raw) return [];
  return raw.split("\n").map((line) => JSON.parse(line));
}

function modelCalls(logPath) {
  return readLog(logPath).filter(
    (call) => call.method === "POST" && call.url === MODEL_URL
  );
}

function describeCalls(calls) {
  return calls
    .map((call) => {
      let model = "";
      let prompt = "";
      try {
        const parsed = JSON.parse(call.body);
        model = parsed.model;
        const content = parsed.messages && parsed.messages[0] && parsed.messages[0].content;
        prompt = typeof content === "string" ? content : JSON.stringify(content);
      } catch {
        prompt = call.body.slice(0, 120);
      }
      return `${call.method} ${call.url} model=${model} apiKeyHeaderSet=${call.apiKeyHeaderSet} apiKeyMatchesConfigured=${call.apiKeyMatchesConfigured} promptBytes=${Buffer.byteLength(prompt)} promptExcerpt=${JSON.stringify(prompt.slice(0, 160))}`;
    })
    .join("\n");
}

function bundleForDevServer(entry) {
  mkdirSync(GENERATED, { recursive: true });
  const outfile = path.join(GENERATED, path.basename(entry).replace(/\.ts$/, ".cjs"));
  const result = spawnSync(
    ESBUILD,
    [
      entry,
      "--bundle",
      "--platform=node",
      "--format=cjs",
      `--outfile=${outfile}`,
      "--external:@anthropic-ai/sdk",
      "--external:@neondatabase/serverless",
    ],
    { cwd: ROOT, encoding: "utf8" }
  );
  if (result.status !== 0) {
    throw new Error(`esbuild failed for ${entry}\n${result.stdout}\n${result.stderr}`);
  }
  // The dev server joins this with the working directory. A relative path stays
  // inside the project; an absolute path is prefixed a second time.
  return path.relative(ROOT, outfile);
}

function startServer(entrypoint, logPath, extraEnv) {
  const env = { ...process.env };
  for (const key of [
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_AUTH_TOKEN",
    "DATABASE_URL",
    "HOSPITABLE_API_KEY",
    "QUO_API_KEY",
    "ASANA_API_KEY",
    "CRON_SECRET",
    "STAFF_SECRET",
    "HOSTBUDDY_WEBHOOK_SECRET",
  ]) {
    delete env[key];
  }
  env.NODE_OPTIONS = `--experimental-strip-types --require ${RECORD_FETCH}`;
  env.VERCEL_DEV_ENTRYPOINT = entrypoint;
  env.VERCEL_DEV_PORT = "0";
  env.FETCH_LOG = logPath;
  env.ANTHROPIC_API_KEY = SERVER_API_KEY;
  Object.assign(env, extraEnv);

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [DEV_SERVER], {
      cwd: ROOT,
      env,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    let stderr = "";
    let stdout = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`dev server for ${entrypoint} did not listen\n${stdout}\n${stderr}`));
    }, 30000);
    child.once("message", (address) => {
      clearTimeout(timer);
      if (!address || !address.port) {
        child.kill("SIGKILL");
        reject(new Error(`bad listen address for ${entrypoint}: ${JSON.stringify(address)}`));
        return;
      }
      const handle = { child, port: address.port, logPath, entrypoint };
      servers.push(handle);
      resolve(handle);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`dev server for ${entrypoint} exited ${code}\n${stdout}\n${stderr}`));
    });
  });
}

function stopServer(handle) {
  if (!handle || handle.child.killed || handle.child.exitCode != null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      handle.child.kill("SIGKILL");
      resolve();
    }, 2000);
    handle.child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    if (handle.child.connected) {
      try {
        handle.child.send("shutdown");
        return;
      } catch {
        // The dev server already closed its IPC channel.
      }
    }
    handle.child.kill("SIGKILL");
  });
}

function assertNoModelCall(response, calls, statuses) {
  assert.equal(
    calls.length,
    0,
    `status ${response.status} billed the model:\n${describeCalls(calls)}\nbody ${response.text.slice(0, 300)}`
  );
  assert.ok(
    statuses.includes(response.status),
    `expected ${statuses.join(" or ")}, got ${response.status} ${response.text}`
  );
}

async function post(handle, body, headers = {}) {
  const response = await fetch(`http://127.0.0.1:${handle.port}/`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, text, json };
}

function callsAfter(handle, mark) {
  return modelCalls(handle.logPath).slice(mark);
}

function mark(handle) {
  return modelCalls(handle.logPath).length;
}

function staffHeaders(ip, secret = STAFF_SECRET) {
  return {
    [STAFF_HEADER]: secret,
    "x-forwarded-for": ip,
  };
}

function actionItem(item) {
  return {
    id: "ai-1",
    status: "open",
    category: "MAINTENANCE",
    item,
    guest_name: "Sam",
    reservation_id: "res-1",
    conversation_id: "conv-1",
    property_name: "Delta Dawn",
    property_alias: "Delta Dawn",
    created_at_utc: "2026-01-01T00:00:00Z",
  };
}

function webhookBody(items) {
  return {
    hook_id: "hook-1",
    hook_timestamp: "2026-01-01T00:00:00Z",
    hook_type: "action_item",
    user_id: "user-1",
    action_items: items,
  };
}

describe("unauthenticated model credit abuse", { concurrency: 1 }, () => {
  /** @type {{ child: import('node:child_process').ChildProcess, port: number, logPath: string }} */
  let summary;
  /** @type {{ child: import('node:child_process').ChildProcess, port: number, logPath: string }} */
  let summaryNoSecret;
  /** @type {{ child: import('node:child_process').ChildProcess, port: number, logPath: string }} */
  let webhook;
  /** @type {{ child: import('node:child_process').ChildProcess, port: number, logPath: string }} */
  let webhookNoSecret;

  before(async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "model-credit-"));
    const webhookEntry = bundleForDevServer("api/hostbuddy-webhook.ts");
    [summary, summaryNoSecret, webhook, webhookNoSecret] = await Promise.all([
      startServer("api/summarize-issues.ts", path.join(dir, "summary.log"), {
        STAFF_SECRET,
      }),
      startServer("api/summarize-issues.ts", path.join(dir, "summary-closed.log"), {}),
      startServer(webhookEntry, path.join(dir, "webhook.log"), {
        HOSTBUDDY_WEBHOOK_SECRET: WEBHOOK_SECRET,
      }),
      startServer(webhookEntry, path.join(dir, "webhook-closed.log"), {}),
    ]);
  });

  after(async () => {
    await Promise.all(servers.map((handle) => stopServer(handle)));
    rmSync(GENERATED, { recursive: true, force: true });
  });

  test("unauthenticated summary request does not call the model", async () => {
    const marker = "credit-abuse-marker-unauth-small";
    const beforeCount = mark(summary);
    const response = await post(
      summary,
      { groups: [[marker]] },
      { "x-forwarded-for": "203.0.113.10" }
    );
    const calls = callsAfter(summary, beforeCount);
    assertNoModelCall(response, calls, [401, 403]);
  });

  test("repeated oversized unauthenticated summaries do not call the model", async () => {
    const marker = "credit-abuse-marker-repeated";
    const groups = Array.from({ length: 30 }, () => [marker + "A".repeat(3000)]);
    const beforeCount = mark(summary);
    const statuses = [];
    for (let i = 0; i < 3; i++) {
      const response = await post(summary, { groups }, { "x-forwarded-for": "203.0.113.11" });
      statuses.push(response.status);
    }
    const calls = callsAfter(summary, beforeCount);
    assert.equal(
      calls.length,
      0,
      `repeated unauthenticated requests billed the model ${calls.length} time(s):\n${describeCalls(calls)}`
    );
    for (const status of statuses) {
      assert.ok(status === 401 || status === 403, `expected 401 or 403, got ${status}`);
    }
  });

  test("wrong staff secret does not call the model", async () => {
    const marker = "credit-abuse-marker-wrong-secret";
    const beforeCount = mark(summary);
    const response = await post(summary, { groups: [[marker]] }, staffHeaders("203.0.113.12", "not-the-staff-secret"));
    const calls = callsAfter(summary, beforeCount);
    assertNoModelCall(response, calls, [401, 403]);
  });

  test("missing staff secret configuration rejects every caller", async () => {
    const marker = "credit-abuse-marker-fail-closed";
    const beforeCount = mark(summaryNoSecret);
    const anonymous = await post(
      summaryNoSecret,
      { groups: [[marker]] },
      { "x-forwarded-for": "203.0.113.13" }
    );
    const presented = await post(
      summaryNoSecret,
      { groups: [[marker]] },
      staffHeaders("203.0.113.14", STAFF_SECRET)
    );
    const calls = callsAfter(summaryNoSecret, beforeCount);
    assert.equal(calls.length, 0, describeCalls(calls));
    assert.ok(anonymous.status === 401 || anonymous.status === 403, `anonymous got ${anonymous.status}`);
    assert.ok(presented.status === 401 || presented.status === 403, `presented secret got ${presented.status}`);
  });

  test("authenticated request at the group cap calls the model once", async () => {
    const groups = Array.from({ length: MAX_GROUPS }, (_, i) => [`credit-abuse-marker-group-cap-${i}`]);
    const beforeCount = mark(summary);
    const response = await post(summary, { groups }, staffHeaders("203.0.113.23"));
    const calls = callsAfter(summary, beforeCount);
    assert.equal(response.status, 200, response.text);
    assert.equal(calls.length, 1, describeCalls(calls));
    const content = JSON.parse(calls[0].body).messages[0].content;
    for (const group of groups) {
      assert.ok(content.includes(group[0]));
    }
  });

  test("authenticated request over the group cap does not call the model", async () => {
    const marker = "credit-abuse-marker-too-many-groups";
    const groups = Array.from({ length: MAX_GROUPS + 1 }, (_, i) => [`${marker}-${i}`]);
    const beforeCount = mark(summary);
    const response = await post(summary, { groups }, staffHeaders("203.0.113.20"));
    const calls = callsAfter(summary, beforeCount);
    assertNoModelCall(response, calls, [400]);
  });

  test("authenticated request over the string cap does not call the model", async () => {
    const marker = "M".repeat(MAX_STRING_LENGTH + 1);
    const beforeCount = mark(summary);
    const response = await post(summary, { groups: [[marker]] }, staffHeaders("203.0.113.21"));
    const calls = callsAfter(summary, beforeCount);
    assertNoModelCall(response, calls, [400]);
  });

  test("authenticated request with a non-string group entry does not call the model", async () => {
    const beforeCount = mark(summary);
    const response = await post(
      summary,
      { groups: [[{ note: "credit-abuse-marker-object" }]] },
      staffHeaders("203.0.113.22")
    );
    const calls = callsAfter(summary, beforeCount);
    assertNoModelCall(response, calls, [400]);
  });

  test("authenticated in-limit summary sends that text once with the server key", async () => {
    const marker = "credit-abuse-marker-allowed-" + "B".repeat(MAX_STRING_LENGTH - "credit-abuse-marker-allowed-".length);
    const beforeCount = mark(summary);
    const response = await post(
      summary,
      { groups: [["hot tub cold", marker]] },
      staffHeaders("203.0.113.30")
    );
    const calls = callsAfter(summary, beforeCount);
    assert.equal(response.status, 200, response.text);
    assert.equal(calls.length, 1, describeCalls(calls));
    assert.equal(calls[0].url, MODEL_URL);
    assert.equal(calls[0].apiKeyMatchesConfigured, true);
    const parsed = JSON.parse(calls[0].body);
    assert.equal(parsed.model, "claude-sonnet-4-5");
    assert.equal(parsed.max_tokens, 400);
    assert.equal(parsed.messages[0].role, "user");
    assert.ok(parsed.messages[0].content.includes("hot tub cold"));
    assert.ok(parsed.messages[0].content.includes(marker));
  });

  test("a later summary uses the text from that request", async () => {
    const first = "credit-abuse-marker-first-body";
    const second = "credit-abuse-marker-second-body";
    const beforeCount = mark(summary);
    await post(summary, { groups: [[first]] }, staffHeaders("203.0.113.31"));
    await post(summary, { groups: [[second]] }, staffHeaders("203.0.113.31"));
    const calls = callsAfter(summary, beforeCount);
    assert.equal(calls.length, 2, describeCalls(calls));
    const bodies = calls.map((call) => JSON.parse(call.body).messages[0].content);
    assert.ok(bodies[0].includes(first));
    assert.equal(bodies[0].includes(second), false);
    assert.ok(bodies[1].includes(second));
    assert.equal(bodies[1].includes(first), false);
  });

  test("the ninth authenticated call from one caller does not call the model", async () => {
    const ip = "203.0.113.40";
    const beforeCount = mark(summary);
    const statuses = [];
    for (let i = 0; i < MAX_MODEL_CALLS_PER_WINDOW + 1; i++) {
      const response = await post(
        summary,
        { groups: [[`credit-abuse-marker-rate-${i}`]] },
        staffHeaders(ip)
      );
      statuses.push(response.status);
    }
    const calls = callsAfter(summary, beforeCount);
    assert.equal(calls.length, MAX_MODEL_CALLS_PER_WINDOW, describeCalls(calls));
    assert.equal(statuses[MAX_MODEL_CALLS_PER_WINDOW], 429);
    for (let i = 0; i < MAX_MODEL_CALLS_PER_WINDOW; i++) {
      assert.equal(statuses[i], 200, `call ${i} status ${statuses[i]}`);
    }

    const otherBefore = mark(summary);
    const other = await post(
      summary,
      { groups: [["credit-abuse-marker-other-caller"]] },
      staffHeaders("203.0.113.41")
    );
    const otherCalls = callsAfter(summary, otherBefore);
    assert.equal(other.status, 200, other.text);
    assert.equal(otherCalls.length, 1, describeCalls(otherCalls));
  });

  test("empty groups are rejected without a model call", async () => {
    const beforeCount = mark(summary);
    const response = await post(summary, { groups: [] }, staffHeaders("203.0.113.50"));
    const calls = callsAfter(summary, beforeCount);
    assert.equal(calls.length, 0, describeCalls(calls));
    assert.equal(response.status, 400);
  });

  test("unauthenticated webhook does not call the model", async () => {
    const marker = "credit-abuse-marker-webhook-open";
    const beforeCount = mark(webhook);
    const response = await post(webhook, webhookBody([actionItem(marker)]), {
      "x-forwarded-for": "203.0.113.60",
    });
    const calls = callsAfter(webhook, beforeCount);
    assertNoModelCall(response, calls, [401, 403]);
  });

  test("webhook without a configured secret does not call the model", async () => {
    const marker = "credit-abuse-marker-webhook-closed";
    const beforeCount = mark(webhookNoSecret);
    const response = await post(
      webhookNoSecret,
      webhookBody([actionItem(marker)]),
      { [WEBHOOK_HEADER]: WEBHOOK_SECRET, "x-forwarded-for": "203.0.113.61" }
    );
    const calls = callsAfter(webhookNoSecret, beforeCount);
    assertNoModelCall(response, calls, [401, 403]);
  });

  test("authenticated webhook over the item cap does not call the model", async () => {
    const items = Array.from({ length: 11 }, (_, i) =>
      actionItem(`credit-abuse-marker-webhook-count-${i}`)
    );
    const beforeCount = mark(webhook);
    const response = await post(webhook, webhookBody(items), {
      [WEBHOOK_HEADER]: WEBHOOK_SECRET,
      "x-forwarded-for": "203.0.113.62",
    });
    const calls = callsAfter(webhook, beforeCount);
    assertNoModelCall(response, calls, [400]);
  });

  test("authenticated webhook over the string cap does not call the model", async () => {
    const beforeCount = mark(webhook);
    const response = await post(
      webhook,
      webhookBody([actionItem("W".repeat(MAX_STRING_LENGTH + 1))]),
      { [WEBHOOK_HEADER]: WEBHOOK_SECRET, "x-forwarded-for": "203.0.113.63" }
    );
    const calls = callsAfter(webhook, beforeCount);
    assertNoModelCall(response, calls, [400]);
  });

  test("authenticated webhook sends the submitted item once with the server key", async () => {
    const marker = "credit-abuse-marker-webhook-allowed";
    const beforeCount = mark(webhook);
    const response = await post(webhook, webhookBody([actionItem(marker)]), {
      [WEBHOOK_HEADER]: WEBHOOK_SECRET,
      "x-forwarded-for": "203.0.113.64",
    });
    const calls = callsAfter(webhook, beforeCount);
    assert.notEqual(response.status, 401);
    assert.notEqual(response.status, 403);
    assert.equal(calls.length, 1, `status ${response.status} ${response.text}\n${describeCalls(calls)}`);
    assert.equal(calls[0].url, MODEL_URL);
    assert.equal(calls[0].apiKeyMatchesConfigured, true);
    const parsed = JSON.parse(calls[0].body);
    assert.equal(parsed.model, "claude-sonnet-4-5");
    assert.ok(parsed.messages[0].content.includes(marker));
  });
});
