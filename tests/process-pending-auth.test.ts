/**
 * Spec for the pending-processor cron check.
 *
 * These tests fail while an unset or empty CRON_SECRET still lets a POST
 * through when the cron header is missing or empty. They pass once the
 * handler refuses that call before it reads the queue or messages anyone,
 * and accepts a call only when the header is present and matches the
 * configured secret.
 *
 * Run:
 *   npx --yes tsx --test tests/process-pending-auth.test.ts
 *
 * The only product operation that compares CRON_SECRET to a request header
 * is api/process-pending.ts. Early-check-in reservation updates that wait
 * for a cleaner reply live in lib/checkinout.ts handleCleanerReply and are
 * reached from api/quo-webhook.ts, which does not use this secret.
 */

import assert from "node:assert/strict";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { connect as connectTcp, type Socket } from "node:net";
import { after, before, beforeEach, describe, test } from "node:test";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { neonConfig } from "@neondatabase/serverless";

const CRON_HEADER = "x-cron-secret";
const PLACEHOLDER_CRON_SECRET = "placeholder-cron-secret";
const LATE_RESERVATION = "res-late-due";
const EARLY_RESERVATION = "res-early-due";
const FUTURE_RESERVATION = "res-future";
const DONE_RESERVATION = "res-already-done";
const BODY_ONLY_RESERVATION = "res-attacker-chosen";
const CHECKIN_DATE = "2026-07-01";
const CHECKOUT_DATE = "2026-07-05";
const APPROVED_CHECKOUT_TIME = "13:00";

interface PendingRow {
  id: string;
  created_at: string;
  process_after: string;
  status: string;
  type: string;
  reservation_id: string;
  property_id: string;
  property_alias: string;
  guest_name: string;
  guest_first_name: string;
  action_item: string;
  requested_time: string | null;
  fee: string;
}

interface RecordedCall {
  method: string;
  path: string;
  body: unknown;
}

const COLUMNS: (keyof PendingRow)[] = [
  "id",
  "created_at",
  "process_after",
  "status",
  "type",
  "reservation_id",
  "property_id",
  "property_alias",
  "guest_name",
  "guest_first_name",
  "action_item",
  "requested_time",
  "fee",
];

let rows: PendingRow[] = [];
let calls: RecordedCall[] = [];
let seenCronHeaders: Array<string | string[] | undefined> = [];
let dependencyServer: ReturnType<typeof createServer>;
let appServer: ReturnType<typeof createServer>;
let dependencyPort = 0;
let appPort = 0;
let handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>;

function isoOffset(ms: number): string {
  return new Date(Date.now() + ms).toISOString();
}

function seedRows(): void {
  rows = [
    {
      id: "pending-late",
      created_at: "2026-07-01T12:00:00.000Z",
      process_after: isoOffset(-60_000),
      status: "pending",
      type: "late_checkout",
      reservation_id: LATE_RESERVATION,
      property_id: "delta-dawn",
      property_alias: "Delta Dawn",
      guest_name: "Casey Guest",
      guest_first_name: "Casey",
      action_item: "Can we check out at 1:00pm?",
      requested_time: null,
      fee: "0",
    },
    {
      id: "pending-early",
      created_at: "2026-07-01T12:05:00.000Z",
      process_after: isoOffset(-30_000),
      status: "pending",
      type: "early_checkin",
      reservation_id: EARLY_RESERVATION,
      property_id: "delta-dawn",
      property_alias: "Delta Dawn",
      guest_name: "Jordan Guest",
      guest_first_name: "Jordan",
      action_item: "Can we check in early?",
      requested_time: null,
      fee: "0",
    },
    {
      id: "pending-future",
      created_at: "2026-07-01T12:10:00.000Z",
      process_after: isoOffset(24 * 60 * 60 * 1000),
      status: "pending",
      type: "late_checkout",
      reservation_id: FUTURE_RESERVATION,
      property_id: "delta-dawn",
      property_alias: "Delta Dawn",
      guest_name: "Future Guest",
      guest_first_name: "Future",
      action_item: "Check out at 2:00pm tomorrow",
      requested_time: null,
      fee: "0",
    },
    {
      id: "already-done",
      created_at: "2026-07-01T11:00:00.000Z",
      process_after: isoOffset(-120_000),
      status: "processed",
      type: "late_checkout",
      reservation_id: DONE_RESERVATION,
      property_id: "delta-dawn",
      property_alias: "Delta Dawn",
      guest_name: "Done Guest",
      guest_first_name: "Done",
      action_item: "Already handled",
      requested_time: null,
      fee: "0",
    },
  ];
}

function rowStatus(id: string): string | undefined {
  return rows.find((row) => row.id === id)?.status;
}

function normalizeSql(query: string): string {
  return query.replace(/\s+/g, " ").trim();
}

function textResult(selected: PendingRow[], command: string) {
  return {
    command,
    rowCount: selected.length,
    fields: COLUMNS.map((name) => ({ name, dataTypeID: 25 })),
    rows: selected.map((row) => COLUMNS.map((column) => row[column])),
  };
}

function executeSql(query: string, params: unknown[]) {
  const sql = normalizeSql(query);
  if (/^CREATE TABLE IF NOT EXISTS pending_checkinout\b/i.test(sql)) {
    return textResult([], "CREATE");
  }
  if (/^ALTER TABLE pending_checkinout\b/i.test(sql)) {
    return textResult([], "ALTER");
  }
  if (/^SELECT \* FROM pending_checkinout\b/i.test(sql)) {
    if (!/status = 'pending'/i.test(sql) || !/process_after <= NOW\(\)/i.test(sql)) {
      throw new Error(`pending select dropped a filter: ${sql}`);
    }
    const now = Date.now();
    const selected = rows
      .filter((row) => row.status === "pending" && Date.parse(row.process_after) <= now)
      .sort((a, b) => a.created_at.localeCompare(b.created_at));
    return textResult(selected, "SELECT");
  }
  if (/^UPDATE pending_checkinout SET status = \$1 WHERE id = \$2$/i.test(sql)) {
    const status = String(params[0]);
    const id = String(params[1]);
    const row = rows.find((item) => item.id === id);
    if (!row) throw new Error(`update targeted missing id ${id}`);
    row.status = status;
    return textResult([], "UPDATE");
  }
  if (/^UPDATE pending_checkinout SET requested_time = \$1, fee = \$2 WHERE id = \$3$/i.test(sql)) {
    const id = String(params[2]);
    const row = rows.find((item) => item.id === id);
    if (!row) throw new Error(`fee update targeted missing id ${id}`);
    row.requested_time = params[0] == null ? null : String(params[0]);
    row.fee = String(params[1]);
    return textResult([], "UPDATE");
  }
  throw new Error(`unrecognized SQL: ${sql}`);
}

function reservationPayload(id: string) {
  const early = id === EARLY_RESERVATION;
  return {
    data: {
      id,
      platform: "airbnb",
      code: "PLACEHOLDERCODE",
      attributes: {
        start_date: CHECKIN_DATE,
        end_date: CHECKOUT_DATE,
        check_in_time: "16:00",
        check_out_time: "10:00",
        guest_name: early ? "Jordan Guest" : "Casey Guest",
        property_id: "prop-delta",
      },
    },
  };
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

function listen(server: ReturnType<typeof createServer>): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve((server.address() as AddressInfo).port);
    });
  });
}

function installFetchRewrite(port: number): void {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlString =
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(urlString);
    if (url.hostname === "public.api.hospitable.com" || url.hostname === "api.openphone.com") {
      url.protocol = "http:";
      url.hostname = "127.0.0.1";
      url.port = String(port);
      return originalFetch(url, init);
    }
    return originalFetch(input, init);
  }) as typeof fetch;
}

function guestMessages(): RecordedCall[] {
  return calls.filter(
    (call) => call.method === "POST" && /^\/v2\/reservations\/[^/]+\/messages$/.test(call.path)
  );
}

function reservationUpdates(): RecordedCall[] {
  return calls.filter(
    (call) => call.method === "PATCH" && /^\/v2\/reservations\/[^/]+$/.test(call.path)
  );
}

function smsMessages(): RecordedCall[] {
  return calls.filter((call) => call.method === "POST" && call.path === "/v1/messages");
}

function effectSummary(): string {
  return JSON.stringify({
    sql: calls.filter((call) => call.path === "/sql").length,
    guestMessages: guestMessages().map((call) => call.path),
    reservationUpdates: reservationUpdates().map((call) => call.path),
    sms: smsMessages().length,
    statuses: rows.map((row) => [row.id, row.status]),
  });
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 200));
}

async function postPending(
  headers: Record<string, string | string[]>,
  body = ""
): Promise<{ status: number; text: string; json: unknown }> {
  const payload = body;
  const response = await new Promise<{ status: number; text: string }>((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port: appPort,
        path: "/api/process-pending",
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
          ...headers,
        },
      },
      (res: IncomingMessage) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            text: Buffer.concat(chunks).toString("utf8"),
          });
        });
      }
    );
    req.on("error", reject);
    req.end(payload);
  });
  let json: unknown = null;
  try {
    json = JSON.parse(response.text);
  } catch {
    json = null;
  }
  return { ...response, json };
}

function rawRequest(raw: string): Promise<{ status: number; text: string }> {
  const message = raw.replace(/\n/g, "\r\n");
  return new Promise((resolve, reject) => {
    const socket: Socket = connectTcp(appPort, "127.0.0.1", () => {
      socket.write(message);
    });
    const chunks: Buffer[] = [];
    socket.on("data", (chunk) => chunks.push(chunk));
    socket.on("error", reject);
    socket.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const statusLine = text.split("\r\n", 1)[0] ?? "";
      const status = Number(statusLine.split(" ")[1] ?? 0);
      const bodyStart = text.indexOf("\r\n\r\n");
      resolve({ status, text: bodyStart >= 0 ? text.slice(bodyStart + 4) : text });
    });
  });
}

before(async () => {
  dependencyServer = createServer(async (req, res) => {
    const path = req.url?.split("?")[0] ?? "/";
    const search = new URL(req.url ?? "/", "http://127.0.0.1").searchParams;
    const raw = await readBody(req);
    let body: unknown = raw;
    if (raw) {
      try {
        body = JSON.parse(raw);
      } catch {
        body = raw;
      }
    }
    calls.push({ method: req.method ?? "", path, body });

    try {
      if (req.method === "POST" && path === "/sql") {
        const queryBody = body as { query?: string; params?: unknown[] };
        sendJson(res, 200, executeSql(queryBody.query ?? "", queryBody.params ?? []));
        return;
      }
      if (req.method === "POST" && path === "/anthropic/v1/messages") {
        const prompt = JSON.stringify(body);
        const late = prompt.includes("late checkout");
        const decision = late
          ? {
              requestedTime: APPROVED_CHECKOUT_TIME,
              hoursEarly: 0,
              hoursLate: 3,
              fee: 75,
            }
          : { requestedTime: "14:00", hoursEarly: 2, hoursLate: 0, fee: 50 };
        sendJson(res, 200, {
          id: "msg_placeholder",
          type: "message",
          role: "assistant",
          content: [{ type: "text", text: JSON.stringify(decision) }],
          model: "claude-sonnet-4-5",
          stop_reason: "end_turn",
        });
        return;
      }
      if (req.method === "GET" && /^\/v2\/reservations\/[^/]+$/.test(path)) {
        const id = path.split("/")[3];
        sendJson(res, 200, reservationPayload(id));
        return;
      }
      if (req.method === "GET" && path === "/v2/reservations") {
        const date = search.get("start_date");
        const data =
          date === CHECKIN_DATE
            ? [{ attributes: { start_date: "2026-06-28", end_date: CHECKIN_DATE } }]
            : [];
        sendJson(res, 200, { data });
        return;
      }
      if (req.method === "POST" && /^\/v2\/reservations\/[^/]+\/messages$/.test(path)) {
        sendJson(res, 200, { data: { id: "guest-message-placeholder" } });
        return;
      }
      if (req.method === "PATCH" && /^\/v2\/reservations\/[^/]+$/.test(path)) {
        sendJson(res, 200, { data: { id: path.split("/")[3] } });
        return;
      }
      if (req.method === "POST" && path === "/v1/messages") {
        sendJson(res, 200, { data: { id: "sms-placeholder" } });
        return;
      }
      sendJson(res, 404, { error: `unexpected ${req.method} ${path}` });
    } catch (err) {
      sendJson(res, 400, { message: err instanceof Error ? err.message : String(err) });
    }
  });
  dependencyPort = await listen(dependencyServer);

  process.env.DATABASE_URL = "postgresql://test-user:placeholder@127.0.0.1/hostbuddy_test";
  process.env.ANTHROPIC_API_KEY = "placeholder-anthropic-key";
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${dependencyPort}/anthropic`;
  process.env.HOSPITABLE_API_KEY = "placeholder-hospitable-key";
  process.env.QUO_API_KEY = "placeholder-quo-key";
  process.env.QUO_FROM_NUMBER = "+15555550199";
  process.env.RYAN_PHONE = "+15555550100";
  delete process.env.CRON_SECRET;

  installFetchRewrite(dependencyPort);
  neonConfig.fetchEndpoint = `http://127.0.0.1:${dependencyPort}/sql`;

  const imported = await import("../api/process-pending.ts");
  handler = imported.default;

  appServer = createServer(async (req, res) => {
    seenCronHeaders.push(req.headers[CRON_HEADER]);
    const response = res as ServerResponse & {
      status: (code: number) => ServerResponse;
      json: (body: unknown) => ServerResponse;
    };
    response.status = (code: number) => {
      response.statusCode = code;
      return response;
    };
    response.json = (jsonBody: unknown) => {
      const payload = JSON.stringify(jsonBody);
      if (!response.getHeader("content-type")) {
        response.setHeader("content-type", "application/json; charset=utf-8");
      }
      response.setHeader("content-length", Buffer.byteLength(payload));
      response.end(payload);
      return response;
    };
    try {
      await handler(req, response);
    } catch (err) {
      if (!response.headersSent) {
        response.statusCode = 500;
        response.end(err instanceof Error ? err.message : String(err));
      }
    }
  });
  appPort = await listen(appServer);
});

beforeEach(() => {
  seedRows();
  calls = [];
  seenCronHeaders = [];
  delete process.env.CRON_SECRET;
});

after(async () => {
  await new Promise<void>((resolve) => appServer.close(() => resolve()));
  await new Promise<void>((resolve) => dependencyServer.close(() => resolve()));
});

test("an omitted cron header is absent and an empty cron header is an empty string", async () => {
  await rawRequest(
    "POST /api/process-pending HTTP/1.1\nHost: 127.0.0.1\nContent-Length: 0\nConnection: close\n\n"
  );
  await rawRequest(
    "POST /api/process-pending HTTP/1.1\nHost: 127.0.0.1\nx-cron-secret:\nContent-Length: 0\nConnection: close\n\n"
  );
  assert.equal(seenCronHeaders[0], undefined);
  assert.equal(seenCronHeaders[1], "");
});

test("rejects a post with no cron header when CRON_SECRET is unset, before any queue read or guest action", async () => {
  delete process.env.CRON_SECRET;
  const response = await postPending({});
  await settle();
  assert.equal(
    response.status,
    401,
    `expected unauthorized, got ${response.status} ${response.text} ${effectSummary()}`
  );
  assert.equal(calls.length, 0, effectSummary());
  assert.equal(rowStatus("pending-late"), "pending");
  assert.equal(rowStatus("pending-early"), "pending");
  assert.equal(guestMessages().length, 0);
  assert.equal(reservationUpdates().length, 0);
  assert.equal(smsMessages().length, 0);
});

test("rejects a post whose cron header is the word undefined when CRON_SECRET is unset", async () => {
  delete process.env.CRON_SECRET;
  const response = await postPending({ [CRON_HEADER]: "undefined" });
  await settle();
  assert.equal(response.status, 401, effectSummary());
  assert.equal(calls.length, 0, effectSummary());
});

test("rejects an empty cron header when CRON_SECRET is empty, before any queue read or guest action", async () => {
  process.env.CRON_SECRET = "";
  const response = await rawRequest(
    "POST /api/process-pending HTTP/1.1\nHost: 127.0.0.1\nx-cron-secret:\nContent-Type: application/json\nContent-Length: 0\nConnection: close\n\n"
  );
  await settle();
  assert.equal(response.status, 401, `${response.text} ${effectSummary()}`);
  assert.equal(calls.length, 0, effectSummary());
  assert.equal(rowStatus("pending-late"), "pending");
  assert.equal(guestMessages().length, 0);
  assert.equal(reservationUpdates().length, 0);
});

test("rejects a missing cron header when CRON_SECRET is empty", async () => {
  process.env.CRON_SECRET = "";
  const response = await postPending({});
  await settle();
  assert.equal(response.status, 401, effectSummary());
  assert.equal(calls.length, 0, effectSummary());
});

test("rejects the workflow-shaped empty cron header when CRON_SECRET is unset", async () => {
  delete process.env.CRON_SECRET;
  const response = await rawRequest(
    "POST /api/process-pending HTTP/1.1\nHost: 127.0.0.1\nContent-Type: application/json\nx-cron-secret:\nContent-Length: 2\nConnection: close\n\n{}"
  );
  await settle();
  assert.equal(response.status, 401, effectSummary());
  assert.equal(calls.length, 0, effectSummary());
});

test("the scheduled job always sends the cron header", () => {
  const workflow = readFileSync(".github/workflows/process-pending.yml", "utf8");
  const run = workflow.slice(workflow.indexOf("run:"));
  assert.match(run, /-H "x-cron-secret: \$\{?\{ secrets\.CRON_SECRET \}\}"/);
  assert.equal(run.includes("--header") && run.includes("x-cron-secret") ? true : run.includes('x-cron-secret:'), true);
});

test("rejects a missing, wrong, or different-length cron header when CRON_SECRET is set", async () => {
  process.env.CRON_SECRET = PLACEHOLDER_CRON_SECRET;
  const missing = await postPending({});
  await settle();
  assert.equal(missing.status, 401, effectSummary());
  assert.equal(calls.length, 0, effectSummary());

  calls = [];
  const wrong = await postPending({ [CRON_HEADER]: "placeholder-wrong-secret" });
  await settle();
  assert.equal(wrong.status, 401, effectSummary());
  assert.equal(calls.length, 0, effectSummary());

  calls = [];
  const shorter = await postPending({ [CRON_HEADER]: "placeholder" });
  await settle();
  assert.equal(shorter.status, 401, effectSummary());
  assert.equal(calls.length, 0, effectSummary());
  assert.equal(rowStatus("pending-late"), "pending");
});

test("rejects a repeated cron header that is not exactly the configured secret", async () => {
  process.env.CRON_SECRET = PLACEHOLDER_CRON_SECRET;
  const response = await rawRequest(
    `POST /api/process-pending HTTP/1.1\nHost: 127.0.0.1\n${CRON_HEADER}: ${PLACEHOLDER_CRON_SECRET}\n${CRON_HEADER}: placeholder-other\nContent-Length: 0\nConnection: close\n\n`
  );
  await settle();
  assert.equal(response.status, 401, `${response.text} ${effectSummary()}`);
  assert.equal(calls.length, 0, effectSummary());
});

test("does not process the queue for a non-POST request even when the cron header matches", async () => {
  process.env.CRON_SECRET = PLACEHOLDER_CRON_SECRET;
  const response = await new Promise<{ status: number }>((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port: appPort,
        path: "/api/process-pending",
        method: "GET",
        headers: { [CRON_HEADER]: PLACEHOLDER_CRON_SECRET },
      },
      (res: IncomingMessage) => {
        res.resume();
        res.on("end", () => resolve({ status: res.statusCode ?? 0 }));
      }
    );
    req.on("error", reject);
    req.end();
  });
  await settle();
  assert.equal(response.status, 405);
  assert.equal(calls.length, 0, effectSummary());
});

test("processes only due pending rows when the cron header matches, then still rejects a follow-up with no header", async () => {
  process.env.CRON_SECRET = PLACEHOLDER_CRON_SECRET;
  const response = await postPending(
    { [CRON_HEADER]: PLACEHOLDER_CRON_SECRET },
    JSON.stringify({ reservation_id: BODY_ONLY_RESERVATION })
  );
  assert.equal(response.status, 200, `${response.text} ${effectSummary()}`);
  assert.deepEqual(response.json, { status: "ok", processed: 2, failed: 0 });

  const guestPaths = guestMessages().map((call) => call.path);
  assert.ok(guestPaths.includes(`/v2/reservations/${LATE_RESERVATION}/messages`), effectSummary());
  assert.ok(guestPaths.includes(`/v2/reservations/${EARLY_RESERVATION}/messages`), effectSummary());
  assert.equal(
    guestPaths.some((path) => path.includes(FUTURE_RESERVATION) || path.includes(DONE_RESERVATION) || path.includes(BODY_ONLY_RESERVATION)),
    false,
    effectSummary()
  );

  const lateMessage = guestMessages().find((call) => call.path.includes(LATE_RESERVATION));
  const lateBody = JSON.stringify(lateMessage?.body);
  assert.match(lateBody, /Casey/);
  assert.match(lateBody, /1:00pm/);
  assert.match(lateBody, /\$75/);

  const earlyMessage = guestMessages().find((call) => call.path.includes(EARLY_RESERVATION));
  assert.match(JSON.stringify(earlyMessage?.body), /Jordan/);
  assert.match(JSON.stringify(earlyMessage?.body), /can't guarantee early access/);

  assert.equal(reservationUpdates().length, 1, effectSummary());
  const update = reservationUpdates()[0];
  assert.equal(update.path, `/v2/reservations/${LATE_RESERVATION}`);
  assert.deepEqual(update.body, {
    data: { attributes: { check_out_time: APPROVED_CHECKOUT_TIME } },
  });
  assert.equal(
    reservationUpdates().some((call) => call.path.includes(BODY_ONLY_RESERVATION)),
    false
  );

  assert.ok(smsMessages().length >= 1, effectSummary());
  const smsTargets = smsMessages().map((call) => JSON.stringify(call.body));
  assert.ok(smsTargets.some((body) => body.includes("+15555550100")), effectSummary());

  assert.equal(rowStatus("pending-late"), "processed");
  assert.equal(rowStatus("pending-early"), "processed");
  assert.equal(rowStatus("pending-future"), "pending");
  assert.equal(rowStatus("already-done"), "processed");

  calls = [];
  seedRows();
  const followUp = await postPending({});
  await settle();
  assert.equal(followUp.status, 401, effectSummary());
  assert.equal(calls.length, 0, effectSummary());
  assert.equal(rowStatus("pending-late"), "pending");
});
