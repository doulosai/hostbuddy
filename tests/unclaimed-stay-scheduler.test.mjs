/**
 * Spec for duplicate stay-scheduler side effects.
 *
 * These tests fail while a due pending row can be processed by two overlapping
 * runs. They pass once each row is claimed atomically before any lock update,
 * guest message, or payment text, and the scheduled workflow will not overlap
 * itself. A second read of the row between the select and the side effect is
 * not a claim: both runs still observe status pending and both tests stay red.
 *
 * Run:
 *   npm install
 *   node --import ./tests/register-ts-resolve.mjs --experimental-strip-types --experimental-test-module-mocks --test-concurrency=1 --test tests/unclaimed-stay-scheduler.test.mjs
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test, mock } from "node:test";
import { fileURLToPath } from "node:url";

process.env.DATABASE_URL = "postgres://test:test@localhost/hostbuddy";
process.env.CRON_SECRET = "test-cron-secret";
process.env.ANTHROPIC_API_KEY = "test-anthropic-key";
process.env.HOSPITABLE_API_KEY = "test-hospitable-key";
process.env.QUO_API_KEY = "test-quo-key";
process.env.QUO_FROM_NUMBER = "+15555550199";
process.env.RYAN_PHONE = "+15555550100";
process.env.AMANDA_PHONE = "+15555550101";

const BUSINESS_PHONE = "+18652811917";
const HOUSEKEEPER_PHONE = process.env.RYAN_PHONE;
const RESERVATION_ID = "11111111-1111-4111-8111-111111111111";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const clock = { ms: Date.now() };
const tables = new Map();
const httpCalls = [];
const scenario = { turnover: false, requestedTime: "13:00" };

function rowsOf(table) {
  if (!tables.has(table)) tables.set(table, []);
  return tables.get(table);
}

function resetStore() {
  tables.clear();
  httpCalls.length = 0;
  clock.ms = Date.now();
  scenario.turnover = false;
  scenario.requestedTime = "13:00";
}

function compile(strings, values) {
  let text = "";
  const params = [];
  for (let i = 0; i < strings.length; i++) {
    text += strings[i];
    if (i < values.length) {
      params.push(values[i]);
      text += `$${params.length}`;
    }
  }
  return { text: text.replace(/\s+/g, " ").trim(), params };
}

function evalExpr(token, params) {
  const trimmed = token.trim();
  const param = /^\$(\d+)$/.exec(trimmed);
  if (param) return params[Number(param[1]) - 1];
  const quoted = /^'(.*)'$/.exec(trimmed);
  if (quoted) return quoted[1].replace(/''/g, "'");
  if (/^now\(\)$/i.test(trimmed)) return new Date(clock.ms).toISOString();
  if (/^null$/i.test(trimmed)) return null;
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed);
  throw new Error(`Unsupported SQL value: ${trimmed}`);
}

function splitCsv(input) {
  return input.split(",").map((part) => part.trim()).filter(Boolean);
}

function matchesWhere(row, where, params) {
  if (!where) return true;
  const clauses = where.split(/\s+AND\s+/i);
  return clauses.every((clause) => {
    const match = /^(\w+)\s*(<=|>=|<>|!=|=)\s*(.+)$/.exec(clause.trim());
    if (!match) throw new Error(`Unsupported SQL predicate: ${clause}`);
    const actual = row[match[1]];
    const expected = evalExpr(match[3], params);
    if (match[2] === "=") return actual === expected;
    if (match[2] === "<=" ) return actual <= expected;
    if (match[2] === ">=") return actual >= expected;
    return actual !== expected;
  });
}

function finish(command, rows, rowCount, opts) {
  if (opts && opts.fullResults) {
    return { command, rows, rowCount, fields: [], rowAsArray: false };
  }
  return rows;
}

function execute(query, params, opts = {}) {
  const text = query.replace(/\s+/g, " ").trim().replace(/;$/, "");
  if (/^(CREATE TABLE|ALTER TABLE)\b/i.test(text)) {
    return finish("CREATE", [], 0, opts);
  }

  const insert = /^INSERT INTO\s+(\w+)\s*\(([^)]+)\)\s*VALUES\s*\(([^)]+)\)$/i.exec(text);
  if (insert) {
    const cols = splitCsv(insert[2]);
    const vals = splitCsv(insert[3]).map((token) => evalExpr(token, params));
    const row = {};
    cols.forEach((col, index) => {
      row[col] = vals[index];
    });
    rowsOf(insert[1]).push(row);
    return finish("INSERT", [], 1, opts);
  }

  const select = /^SELECT\s+\*\s+FROM\s+(\w+)(?:\s+WHERE\s+(.+?))?(?:\s+ORDER BY\s+(\w+)(?:\s+(ASC|DESC))?)?(?:\s+LIMIT\s+(\d+))?$/i.exec(text);
  if (select) {
    let matched = rowsOf(select[1]).filter((row) => matchesWhere(row, select[2], params));
    if (select[3]) {
      const column = select[3];
      const direction = (select[4] || "ASC").toUpperCase() === "DESC" ? -1 : 1;
      matched = [...matched].sort((a, b) => {
        if (a[column] === b[column]) return 0;
        return a[column] < b[column] ? -direction : direction;
      });
    }
    if (select[5]) matched = matched.slice(0, Number(select[5]));
    return finish("SELECT", matched.map((row) => ({ ...row })), matched.length, opts);
  }

  const update = /^UPDATE\s+(\w+)\s+SET\s+(.+?)(?:\s+WHERE\s+(.+?))?(?:\s+RETURNING\s+(.+))?$/i.exec(text);
  if (update) {
    const assignments = splitCsv(update[2]).map((assignment) => {
      const parts = /^(\w+)\s*=\s*(.+)$/.exec(assignment.trim());
      if (!parts) throw new Error(`Unsupported SQL assignment: ${assignment}`);
      return [parts[1], evalExpr(parts[2], params)];
    });
    const stored = rowsOf(update[1]);
    const updated = [];
    for (const row of stored) {
      if (!matchesWhere(row, update[3], params)) continue;
      for (const [column, value] of assignments) row[column] = value;
      updated.push(row);
    }
    const returning = update[4];
    let resultRows = [];
    if (returning) {
      resultRows = updated.map((row) => {
        if (returning.trim() === "*") return { ...row };
        const projected = {};
        for (const column of splitCsv(returning)) projected[column] = row[column];
        return projected;
      });
    }
    return finish("UPDATE", resultRows, updated.length, opts);
  }

  throw new Error(`Unsupported SQL: ${text}`);
}

function makeQuery(query, params, opts) {
  let pending;
  const promise = {
    parameterizedQuery: { query, params },
    opts,
    then(onFulfilled, onRejected) {
      if (!pending) {
        pending = Promise.resolve().then(() => execute(query, params, opts));
      }
      return pending.then(onFulfilled, onRejected);
    },
    catch(onRejected) {
      return this.then(undefined, onRejected);
    },
    finally(onFinally) {
      return this.then(
        (value) => Promise.resolve(onFinally()).then(() => value),
        (error) => Promise.resolve(onFinally()).then(() => { throw error; })
      );
    },
  };
  return promise;
}

function sql(stringsOrQuery, ...rest) {
  if (typeof stringsOrQuery === "string") {
    return makeQuery(stringsOrQuery, rest[0] || [], rest[1] || {});
  }
  const compiled = compile(stringsOrQuery, rest);
  return makeQuery(compiled.text, compiled.params, {});
}

sql.transaction = async (queriesOrFn, opts = {}) => {
  const queries = typeof queriesOrFn === "function" ? queriesOrFn(sql) : queriesOrFn;
  const results = [];
  for (const query of queries) {
    results.push(await execute(query.parameterizedQuery.query, query.parameterizedQuery.params, opts));
  }
  return results;
};

mock.module("@neondatabase/serverless", {
  namedExports: {
    // @neondatabase/serverless@0.10.4 neon() returns one auto-committed query
    // function. Each call sees rows already committed by earlier calls.
    neon: () => sql,
  },
});

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

globalThis.fetch = async (url, init = {}) => {
  await new Promise((resolve) => setTimeout(resolve, 15));
  const target = String(url);
  const method = (init.method || "GET").toUpperCase();
  const body = typeof init.body === "string" ? JSON.parse(init.body) : init.body;
  httpCalls.push({ url: target, method, body });

  if (target.startsWith("https://api.anthropic.com/")) {
    const decision = {
      requestedTime: scenario.requestedTime,
      hoursEarly: 0,
      hoursLate: scenario.requestedTime ? 3 : 0,
      fee: scenario.requestedTime ? 75 : 0,
    };
    return jsonResponse({
      id: "msg_test",
      type: "message",
      role: "assistant",
      model: "claude-sonnet-4-5",
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
      content: [{ type: "text", text: JSON.stringify(decision) }],
    });
  }

  if (target.startsWith("https://public.api.hospitable.com/v2/reservations?")) {
    if (!scenario.turnover) return jsonResponse({ data: [] });
    return jsonResponse({
      data: [{ attributes: { start_date: "2026-06-05", end_date: "2026-06-08" } }],
    });
  }

  if (method === "GET" && target.startsWith("https://public.api.hospitable.com/v2/reservations/")) {
    return jsonResponse({
      data: {
        platform: "airbnb",
        code: "TESTCODE",
        attributes: {
          start_date: "2026-06-01",
          end_date: "2026-06-05",
          check_in_time: "16:00",
          check_out_time: "10:00",
          guest: { name: "Sam Guest" },
          property_id: "prop-delta",
        },
      },
    });
  }

  if (method === "PATCH" || method === "POST") {
    return jsonResponse({ data: { id: "remote-1" } });
  }

  throw new Error(`Unexpected fetch ${method} ${target}`);
};

const processPending = (await import("../api/process-pending.ts")).default;
const webhook = (await import("../api/hostbuddy-webhook.ts")).default;

function mockRes() {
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

function actionItem(typeText) {
  return {
    hook_id: "hook-attacker",
    hook_timestamp: "2026-06-01T15:00:00.000Z",
    hook_type: "action_items",
    user_id: "attacker",
    action_items: [
      {
        id: "item-attacker",
        status: "incomplete",
        category: "RESERVATION CHANGES",
        item: typeText,
        guest_name: "Sam Guest",
        reservation_id: RESERVATION_ID,
        conversation_id: "conv-attacker",
        property_name: "delta-dawn",
        property_alias: "Delta Dawn Retreat",
        created_at_utc: "2026-06-01T15:00:00.000Z",
      },
    ],
  };
}

async function postWebhook(typeText) {
  const req = { method: "POST", headers: {}, body: actionItem(typeText) };
  const res = mockRes();
  await webhook(req, res);
  return res;
}

async function postProcessor() {
  const req = {
    method: "POST",
    headers: { "x-cron-secret": process.env.CRON_SECRET },
    body: {},
  };
  const res = mockRes();
  await processPending(req, res);
  return res;
}

function becomeDue() {
  clock.ms = Date.now() + 8 * 60 * 1000;
}

function lockUpdates() {
  return httpCalls.filter(
    (call) =>
      call.method === "PATCH" &&
      call.url === `https://public.api.hospitable.com/v2/reservations/${RESERVATION_ID}`
  );
}

function guestMessages() {
  return httpCalls.filter(
    (call) =>
      call.method === "POST" &&
      call.url === `https://public.api.hospitable.com/v2/reservations/${RESERVATION_ID}/messages`
  );
}

function smsTo(phone) {
  return httpCalls.filter(
    (call) =>
      call.method === "POST" &&
      call.url === "https://api.openphone.com/v1/messages" &&
      Array.isArray(call.body?.to) &&
      call.body.to.includes(phone)
  );
}

describe("unclaimed stay scheduler", { concurrency: false }, () => {
  test("one due late checkout moves the lock and texts the business once when two runs overlap", async () => {
    resetStore();
    const intake = await postWebhook(
      "Guest wants a late checkout at 1:00pm and asked to extend checkout."
    );
    assert.equal(intake.statusCode, 200, JSON.stringify(intake.body));
    becomeDue();

    const runs = await Promise.all([postProcessor(), postProcessor()]);
    for (const run of runs) {
      assert.equal(run.statusCode, 200, JSON.stringify(run.body));
      assert.equal(run.body.failed, 0, JSON.stringify(run.body));
    }

    const locks = lockUpdates();
    const payments = smsTo(BUSINESS_PHONE);
    const guests = guestMessages();
    assert.equal(locks.length, 1, `lock updates ran ${locks.length} times`);
    assert.equal(payments.length, 1, `business payment texts ran ${payments.length} times`);
    assert.equal(guests.length, 1, `guest messages ran ${guests.length} times`);
    assert.equal(locks[0].body.data.attributes.check_out_time, "13:00");
    assert.match(payments[0].body.content, /Send payment request/);
    assert.match(payments[0].body.content, /Sam Guest/);
    assert.equal(
      smsTo(HOUSEKEEPER_PHONE).length,
      1,
      "housekeeper checkout notice ran more than once"
    );
  });

  test("a same-day late checkout tells the guest once when two runs overlap", async () => {
    resetStore();
    scenario.turnover = true;
    const intake = await postWebhook(
      "Guest wants a late checkout at 1:00pm and asked to extend checkout."
    );
    assert.equal(intake.statusCode, 200, JSON.stringify(intake.body));
    becomeDue();

    await Promise.all([postProcessor(), postProcessor()]);

    assert.equal(lockUpdates().length, 0);
    assert.equal(smsTo(BUSINESS_PHONE).length, 0);
    assert.equal(guestMessages().length, 1, `guest messages ran ${guestMessages().length} times`);
    assert.match(guestMessages()[0].body.data.attributes.body, /aren't able to accommodate a late checkout/);
  });

  test("a late checkout with no time asks the guest once when two runs overlap", async () => {
    resetStore();
    scenario.requestedTime = null;
    const intake = await postWebhook(
      "Guest wants a late checkout and asked to extend checkout."
    );
    assert.equal(intake.statusCode, 200, JSON.stringify(intake.body));
    becomeDue();

    await Promise.all([postProcessor(), postProcessor()]);

    assert.equal(lockUpdates().length, 0);
    assert.equal(smsTo(BUSINESS_PHONE).length, 0);
    assert.equal(guestMessages().length, 1, `guest messages ran ${guestMessages().length} times`);
    assert.match(guestMessages()[0].body.data.attributes.body, /What time were you hoping to check out/);
  });

  test("one due early check-in texts the housekeeper once when two runs overlap", async () => {
    resetStore();
    const intake = await postWebhook(
      "Guest asked if they can check in early around 2:00pm."
    );
    assert.equal(intake.statusCode, 200, JSON.stringify(intake.body));
    becomeDue();

    const runs = await Promise.all([postProcessor(), postProcessor()]);
    for (const run of runs) {
      assert.equal(run.statusCode, 200, JSON.stringify(run.body));
      assert.equal(run.body.failed, 0, JSON.stringify(run.body));
    }

    assert.equal(lockUpdates().length, 0);
    assert.equal(
      smsTo(HOUSEKEEPER_PHONE).length,
      1,
      `housekeeper texts ran ${smsTo(HOUSEKEEPER_PHONE).length} times`
    );
  });

  test("a later run does not repeat a late checkout that already finished", async () => {
    resetStore();
    const intake = await postWebhook(
      "Guest wants a late checkout at 1:00pm and asked to extend checkout."
    );
    assert.equal(intake.statusCode, 200, JSON.stringify(intake.body));
    becomeDue();

    const first = await postProcessor();
    const second = await postProcessor();
    assert.equal(first.statusCode, 200, JSON.stringify(first.body));
    assert.equal(second.statusCode, 200, JSON.stringify(second.body));
    assert.equal(lockUpdates().length, 1);
    assert.equal(smsTo(BUSINESS_PHONE).length, 1);
    assert.equal(guestMessages().length, 1);
  });

  test("the five-minute workflow waits for the previous process-pending run", () => {
    const workflow = fs.readFileSync(
      path.join(ROOT, ".github/workflows/process-pending.yml"),
      "utf8"
    );
    assert.match(
      workflow,
      /concurrency\s*:/,
      "process-pending.yml must set a concurrency group so the next schedule waits"
    );
    assert.doesNotMatch(
      workflow,
      /cancel-in-progress\s*:\s*true/,
      "cancelling the in-flight curl does not stop the processor request already sent"
    );
  });
});
