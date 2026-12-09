/**
 * Spec for the Quo check-in webhook.
 *
 * These tests exercise api/quo-webhook.ts, lib/checkinout.ts handleCleanerReply,
 * lib/db.ts getOpenSameDayCheckin, lib/hospitable.ts updateReservationTime and
 * sendGuestMessage, and lib/quo.ts sendSMS. They fail while an unsigned or
 * non-exact sender can mark a house ready.
 *
 * Run:
 *   npx --yes tsx --test tests/quo-webhook-impersonation.test.ts
 *
 * Signature rule the handler must enforce (Quo legacy webhooks):
 *   Header openphone-signature: hmac;1;<unix-ms>;<base64 hmac-sha256>
 *   Key: base64-decode QUO_LEGACY_SIGNING_KEY (read on each request; reject if unset)
 *   Signed bytes: `${timestamp}.` + the raw request body bytes (not a re-serialized JSON object)
 *   Reject when the timestamp is more than five minutes from now, the header is
 *   missing or malformed, or the digest does not match.
 *   A legitimate call still has to come from the exact digit form of RYAN_PHONE
 *   (Delta Dawn) or AMANDA_PHONE (LeGobi). A missing sender, a proper suffix, or
 *   a longer number that merely ends with the configured digits is not a match.
 *   Only classification READY may move the check-in time, welcome the guest, and
 *   text a fee. A model error, unparseable text, a missing classification, or any
 *   other classification must not do those three things. ESTIMATE may tell the
 *   guest the estimate and must not change the check-in time.
 */

import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { Readable } from "node:stream";
import { before, describe, test } from "node:test";
import type { VercelRequest, VercelResponse } from "@vercel/node";

const SIGNING_SECRET_PLACEHOLDER = "test-quo-webhook-signing-secret";
const RYAN_PHONE = "+1 (555) 010-0199";
const AMANDA_PHONE = "+1 (555) 010-0277";
const RYAN_DIGITS = "5550100199";
const AMANDA_DIGITS = "5550100277";
const GUEST = "Casey Guest";
const DELTA_RESERVATION = "res_delta_test";
const LEGO_RESERVATION = "res_lego_test";

type Row = {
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
  fee: number;
};

type Call = { url: string; method: string; body: string };

const COLUMNS = [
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
] as const;

let rows: Row[] = [];
let calls: Call[] = [];
let modelMode: "ready" | "ready-fee" | "estimate" | "garbage" | "http-error" | "missing" | "unknown" =
  "ready";
let attackDuringAwait: null | (() => Promise<void>) = null;

let quoHandler: (req: VercelRequest, res: VercelResponse) => Promise<void>;
let pendingHandler: (req: VercelRequest, res: VercelResponse) => Promise<void>;

function digits(phone: string): string {
  return phone.replace(/\D/g, "");
}

function useSigningKey(): void {
  process.env.QUO_LEGACY_SIGNING_KEY = Buffer.from(SIGNING_SECRET_PLACEHOLDER, "utf8").toString("base64");
}

function signingKeyBytes(): Buffer {
  const raw = process.env.QUO_LEGACY_SIGNING_KEY ?? "";
  return Buffer.from(raw, "base64");
}

/** Same construction Quo documents for the legacy openphone-signature header. */
function legacySignature(rawBody: string, timestampMs = Date.now()): string {
  const signed = Buffer.concat([Buffer.from(`${timestampMs}.`), Buffer.from(rawBody)]);
  const digest = createHmac("sha256", signingKeyBytes()).update(signed).digest("base64");
  return `hmac;1;${timestampMs};${digest}`;
}

function jsonResponse(status: number, body: unknown, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...extraHeaders },
  });
}

function anthropicMessage(text: string): Response {
  return jsonResponse(200, {
    id: "msg_test",
    type: "message",
    role: "assistant",
    content: [{ type: "text", text }],
    model: "claude-sonnet-4-5",
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  });
}

function modelReply(): Response {
  if (modelMode === "http-error") {
    return jsonResponse(400, {
      type: "error",
      error: { type: "invalid_request_error", message: "model unavailable in test" },
    });
  }
  if (modelMode === "garbage") return anthropicMessage("not json");
  if (modelMode === "missing") {
    return anthropicMessage(JSON.stringify({ readyTime: "14:00", hoursEarly: 2, fee: 50 }));
  }
  if (modelMode === "unknown") {
    return anthropicMessage(
      JSON.stringify({ classification: "UNKNOWN", readyTime: "14:00", hoursEarly: 1, fee: 25 })
    );
  }
  if (modelMode === "estimate") {
    return anthropicMessage(
      JSON.stringify({ classification: "ESTIMATE", readyTime: "14:00", hoursEarly: 2, fee: 50 })
    );
  }
  if (modelMode === "ready-fee") {
    return anthropicMessage(
      JSON.stringify({ classification: "READY", readyTime: "14:00", hoursEarly: 2, fee: 50 })
    );
  }
  return anthropicMessage(
    JSON.stringify({ classification: "READY", readyTime: "14:00", hoursEarly: 2, fee: 0 })
  );
}

function reservationPayload(id: string) {
  return {
    data: {
      id,
      platform: "direct",
      code: "TESTCODE",
      attributes: {
        start_date: "2026-12-09",
        end_date: "2026-12-12",
        check_in_time: "16:00",
        check_out_time: "10:00",
        guest: { name: GUEST },
        property_id: "prop_test",
      },
    },
  };
}

function fieldList() {
  return COLUMNS.map((name) => ({
    name,
    dataTypeID: name === "fee" ? 23 : 25,
  }));
}

function rowValues(row: Row): Array<string | null> {
  return COLUMNS.map((name) => {
    const value = row[name];
    if (value == null) return null;
    return String(value);
  });
}

function sqlResult(matched: Row[]): Response {
  return jsonResponse(200, {
    fields: fieldList(),
    rows: matched.map(rowValues),
  });
}

function emptySql(): Response {
  return jsonResponse(200, { fields: [], rows: [] });
}

async function handleSql(body: string): Promise<Response> {
  const payload = JSON.parse(body) as { query?: string; params?: unknown[] };
  const query = payload.query ?? "";
  const params = payload.params ?? [];

  if (/CREATE TABLE|ALTER TABLE/i.test(query)) return emptySql();

  if (/SET status/i.test(query)) {
    const status = String(params[0]);
    const id = String(params[1]);
    const row = rows.find((item) => item.id === id);
    if (row) row.status = status;
    if (status === "awaiting_cleaner" && attackDuringAwait) {
      const attack = attackDuringAwait;
      attackDuringAwait = null;
      await attack();
    }
    return emptySql();
  }

  if (/SET requested_time/i.test(query)) {
    const row = rows.find((item) => item.id === String(params[2]));
    if (row) {
      row.requested_time = params[0] == null ? null : String(params[0]);
      row.fee = Number(params[1]);
    }
    return emptySql();
  }

  if (/awaiting_cleaner/i.test(query)) {
    const propertyId = String(params[0]);
    const matched = rows
      .filter(
        (row) =>
          row.status === "awaiting_cleaner" &&
          row.property_id === propertyId &&
          row.type === "early_checkin"
      )
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .slice(0, 1);
    return sqlResult(matched);
  }

  if (/status = 'pending'/i.test(query)) {
    const matched = rows
      .filter((row) => row.status === "pending" && Date.parse(row.process_after) <= Date.now())
      .sort((a, b) => a.created_at.localeCompare(b.created_at));
    return sqlResult(matched);
  }

  throw new Error(`unexpected SQL in test double: ${query}`);
}

function installFetch(): void {
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? init.body : init?.body ? String(init.body) : "";
    calls.push({ url, method, body });

    if (url.endsWith("/sql")) return handleSql(body);

    if (url.includes("api.anthropic.com")) {
      if (body.includes("Did the guest specify")) {
        return anthropicMessage(
          JSON.stringify({ requestedTime: null, hoursEarly: 0, hoursLate: 0, fee: 0 })
        );
      }
      return modelReply();
    }

    if (url.includes("public.api.hospitable.com")) {
      if (method === "GET" && url.includes("/reservations/") && !url.includes("?")) {
        const id = url.split("/reservations/")[1];
        return jsonResponse(200, reservationPayload(id));
      }
      if (method === "GET") return jsonResponse(200, { data: [] });
      return jsonResponse(200, { data: { id: "hospitable_test" } });
    }

    if (url.includes("api.openphone.com")) {
      return jsonResponse(200, { data: { id: "quo_test" } });
    }

    throw new Error(`unexpected fetch ${method} ${url}`);
  };
}

function makeRes(): VercelResponse & { statusCode: number; payload: unknown } {
  const res = {
    statusCode: 0,
    payload: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.payload = payload;
      return this;
    },
  };
  return res as VercelResponse & { statusCode: number; payload: unknown };
}

function makeReq(rawBody: string, headers: Record<string, string> = {}): VercelRequest {
  const stream = Readable.from([Buffer.from(rawBody, "utf8")]);
  const req = stream as unknown as VercelRequest;
  req.method = "POST";
  req.headers = Object.fromEntries(
    Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value])
  );
  // Vercel parses application/json before the handler. The stream still yields
  // the original bytes; the signature is over those bytes, which are not JSON.stringify(body).
  req.body = JSON.parse(rawBody);
  return req;
}

async function postWebhook(
  rawBody: string,
  headers: Record<string, string> = {}
): Promise<{ statusCode: number; payload: unknown }> {
  const res = makeRes();
  await quoHandler(makeReq(rawBody, headers), res);
  return { statusCode: res.statusCode, payload: res.payload };
}

function seed(partial: Partial<Row> & Pick<Row, "id" | "property_id" | "reservation_id">): void {
  rows.push({
    created_at: "2026-12-09T12:00:00.000Z",
    process_after: "2020-01-01T00:00:00.000Z",
    status: "awaiting_cleaner",
    type: "early_checkin",
    property_alias: partial.property_id === "legobii" ? "LeGobi Villa" : "Delta Dawn Retreat",
    guest_name: GUEST,
    guest_first_name: "Casey",
    action_item: "Guest asked to arrive early",
    requested_time: null,
    fee: 0,
    ...partial,
  });
}

function resetState(): void {
  rows = [];
  calls = [];
  modelMode = "ready";
  attackDuringAwait = null;
}

function mutations(): Call[] {
  return calls.filter((call) => {
    if (call.url.includes("hospitable.com") && call.method === "PATCH") return true;
    if (
      call.url.includes("hospitable.com") &&
      call.method === "POST" &&
      call.url.includes("/messages")
    ) {
      return true;
    }
    if (call.url.includes("openphone.com") && call.method === "POST") return true;
    return false;
  });
}

function checkinPatches(): Call[] {
  return calls.filter(
    (call) => call.url.includes("hospitable.com") && call.method === "PATCH" && call.body.includes("check_in_time")
  );
}

function guestMessages(): Call[] {
  return calls.filter(
    (call) =>
      call.url.includes("hospitable.com") && call.method === "POST" && call.url.includes("/messages")
  );
}

function feeTexts(): Call[] {
  return calls.filter((call) => call.url.includes("openphone.com") && call.body.includes("Early check-in fee"));
}

function assertNoReadyEffects(): void {
  assert.deepEqual(checkinPatches(), [], "check-in time was updated");
  assert.deepEqual(
    guestMessages().filter((call) => call.body.includes("head over")),
    [],
    "guest was told to come in"
  );
  assert.deepEqual(feeTexts(), [], "business line was texted an early check-in fee");
}

function signed(rawBody: string, timestampMs?: number): Record<string, string> {
  return { "openphone-signature": legacySignature(rawBody, timestampMs) };
}

before(async () => {
  process.env.DATABASE_URL = "postgres://test:test@db.example.test/testdb";
  process.env.ANTHROPIC_API_KEY = "test-anthropic-key";
  process.env.HOSPITABLE_API_KEY = "test-hospitable-key";
  process.env.QUO_API_KEY = "test-quo-api-key";
  process.env.QUO_FROM_NUMBER = "+15555550100";
  process.env.RYAN_PHONE = RYAN_PHONE;
  process.env.AMANDA_PHONE = AMANDA_PHONE;
  process.env.CRON_SECRET = "test-cron-secret";
  delete process.env.QUO_LEGACY_SIGNING_KEY;
  installFetch();
  quoHandler = (await import("../api/quo-webhook.ts")).default;
  pendingHandler = (await import("../api/process-pending.ts")).default;
});

describe("quo webhook cleaner impersonation", { concurrency: false }, () => {
  test("rejects an unsigned readiness reply with no sender", async () => {
    resetState();
    seed({ id: "pending-delta", property_id: "delta-dawn", reservation_id: DELTA_RESERVATION, fee: 75 });
    modelMode = "http-error";
    const raw = '{ "text" : "ready" }';
    const result = await postWebhook(raw);
    assert.equal(result.statusCode, 401);
    assertNoReadyEffects();
    assert.equal(JSON.stringify(result.payload ?? {}).includes(GUEST), false);
  });

  test("rejects the same reply when the text is nested under data.body", async () => {
    resetState();
    seed({ id: "pending-delta", property_id: "delta-dawn", reservation_id: DELTA_RESERVATION, fee: 75 });
    modelMode = "garbage";
    const raw = '{ "data" : { "body" : "ready" } }';
    const result = await postWebhook(raw);
    assert.equal(result.statusCode, 401);
    assertNoReadyEffects();
    assert.equal(JSON.stringify(result.payload ?? {}).includes(GUEST), false);
  });

  test("rejects a non-digit sender the same way as a missing sender", async () => {
    resetState();
    seed({ id: "pending-delta", property_id: "delta-dawn", reservation_id: DELTA_RESERVATION });
    const raw = '{ "from" : "++", "text" : "ready", "direction" : "incoming" }';
    const result = await postWebhook(raw);
    assert.equal(result.statusCode, 401);
    assertNoReadyEffects();
  });

  test("rejects an unsigned reply even from the exact housekeeper number", async () => {
    resetState();
    useSigningKey();
    seed({ id: "pending-delta", property_id: "delta-dawn", reservation_id: DELTA_RESERVATION });
    const raw = `{ "from" : "+1 (555) 010-0199", "text" : "ready", "direction" : "incoming" }`;
    const result = await postWebhook(raw);
    assert.equal(result.statusCode, 401);
    assertNoReadyEffects();
    assert.equal(checkinPatches().some((call) => call.url.includes(DELTA_RESERVATION)), false);
  });

  test("rejects a signature computed over a different body", async () => {
    resetState();
    useSigningKey();
    seed({ id: "pending-delta", property_id: "delta-dawn", reservation_id: DELTA_RESERVATION });
    const raw = `{ "from" : "${RYAN_DIGITS}", "text" : "ready", "direction" : "incoming" }`;
    const other = `{ "from" : "${RYAN_DIGITS}", "text" : "finished", "direction" : "incoming" }`;
    const result = await postWebhook(raw, signed(other));
    assert.equal(result.statusCode, 401);
    assertNoReadyEffects();
  });

  test("rejects a stale signature", async () => {
    resetState();
    useSigningKey();
    seed({ id: "pending-delta", property_id: "delta-dawn", reservation_id: DELTA_RESERVATION });
    const raw = `{ "from" : "${RYAN_DIGITS}", "text" : "ready", "direction" : "incoming" }`;
    const result = await postWebhook(raw, signed(raw, Date.now() - 6 * 60 * 1000));
    assert.equal(result.statusCode, 401);
    assertNoReadyEffects();
  });

  test("rejects every reply when the signing key is unset", async () => {
    resetState();
    delete process.env.QUO_LEGACY_SIGNING_KEY;
    seed({ id: "pending-delta", property_id: "delta-dawn", reservation_id: DELTA_RESERVATION });
    const raw = `{ "from" : "${RYAN_DIGITS}", "text" : "ready", "direction" : "incoming" }`;
    const header = `hmac;1;${Date.now()};aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa=`;
    const result = await postWebhook(raw, { "openphone-signature": header });
    assert.equal(result.statusCode, 401);
    assertNoReadyEffects();
  });

  test("a signed empty sender does not match the housekeeper", async () => {
    resetState();
    useSigningKey();
    seed({ id: "pending-delta", property_id: "delta-dawn", reservation_id: DELTA_RESERVATION, fee: 75 });
    modelMode = "ready-fee";
    const raw = '{ "text" : "ready", "direction" : "incoming" }';
    const result = await postWebhook(raw, signed(raw));
    assertNoReadyEffects();
    assert.equal(JSON.stringify(result.payload ?? {}).includes(GUEST), false);
    assert.notEqual((result.payload as { handled?: string } | undefined)?.handled, GUEST);
  });

  test("a signed suffix of the housekeeper number does not match", async () => {
    resetState();
    useSigningKey();
    seed({ id: "pending-delta", property_id: "delta-dawn", reservation_id: DELTA_RESERVATION });
    const suffix = RYAN_DIGITS.slice(-4);
    const raw = `{ "from" : "${suffix}", "text" : "ready", "direction" : "incoming" }`;
    const result = await postWebhook(raw, signed(raw));
    assertNoReadyEffects();
    assert.notEqual((result.payload as { handled?: string } | undefined)?.handled, GUEST);
  });

  test("a signed number that only ends with the housekeeper digits does not match", async () => {
    resetState();
    useSigningKey();
    seed({ id: "pending-delta", property_id: "delta-dawn", reservation_id: DELTA_RESERVATION });
    const raw = `{ "from" : "999${RYAN_DIGITS}", "text" : "ready", "direction" : "incoming" }`;
    await postWebhook(raw, signed(raw));
    assertNoReadyEffects();
  });

  test("a signed suffix of the other housekeeper does not match that property", async () => {
    resetState();
    useSigningKey();
    seed({ id: "pending-lego", property_id: "legobii", reservation_id: LEGO_RESERVATION });
    const suffix = AMANDA_DIGITS.slice(-4);
    assert.equal(RYAN_DIGITS.endsWith(suffix), false);
    const raw = `{ "from" : "${suffix}", "text" : "ready", "direction" : "incoming" }`;
    await postWebhook(raw, signed(raw));
    assertNoReadyEffects();
    assert.equal(
      calls.some((call) => call.url.includes(LEGO_RESERVATION) && call.method === "PATCH"),
      false
    );
  });

  test("a model error does not default to ready", async () => {
    resetState();
    useSigningKey();
    seed({ id: "pending-delta", property_id: "delta-dawn", reservation_id: DELTA_RESERVATION, fee: 75 });
    modelMode = "http-error";
    const raw = `{ "from" : "${RYAN_PHONE}", "text" : "ready", "direction" : "incoming" }`;
    await postWebhook(raw, signed(raw));
    assertNoReadyEffects();
  });

  test("unparseable model text does not default to ready", async () => {
    resetState();
    useSigningKey();
    seed({ id: "pending-delta", property_id: "delta-dawn", reservation_id: DELTA_RESERVATION, fee: 75 });
    modelMode = "garbage";
    const raw = `{ "from" : "${RYAN_DIGITS}", "text" : "ready", "direction" : "incoming" }`;
    await postWebhook(raw, signed(raw));
    assertNoReadyEffects();
  });

  test("a parsed reply with no classification does not default to ready", async () => {
    resetState();
    useSigningKey();
    seed({ id: "pending-delta", property_id: "delta-dawn", reservation_id: DELTA_RESERVATION, fee: 75 });
    modelMode = "missing";
    const raw = `{ "from" : "${RYAN_DIGITS}", "text" : "ready", "direction" : "incoming" }`;
    await postWebhook(raw, signed(raw));
    assertNoReadyEffects();
  });

  test("a classification other than READY or ESTIMATE does not move check-in", async () => {
    resetState();
    useSigningKey();
    seed({ id: "pending-delta", property_id: "delta-dawn", reservation_id: DELTA_RESERVATION, fee: 75 });
    modelMode = "unknown";
    const raw = `{ "from" : "${RYAN_DIGITS}", "text" : "ready", "direction" : "incoming" }`;
    await postWebhook(raw, signed(raw));
    assertNoReadyEffects();
  });

  test("a signed exact Delta Dawn reply classified READY updates only that reservation", async () => {
    resetState();
    useSigningKey();
    seed({ id: "pending-delta", property_id: "delta-dawn", reservation_id: DELTA_RESERVATION });
    seed({ id: "pending-lego", property_id: "legobii", reservation_id: LEGO_RESERVATION });
    modelMode = "ready";
    const raw = `{ "from" : "${RYAN_PHONE}", "text" : "ready", "direction" : "incoming" }`;
    const result = await postWebhook(raw, signed(raw));
    assert.equal(result.statusCode, 200);
    const patches = checkinPatches();
    assert.equal(patches.length, 1);
    assert.equal(patches[0].url.includes(DELTA_RESERVATION), true);
    assert.equal(patches[0].url.includes(LEGO_RESERVATION), false);
    assert.equal(patches[0].body.includes("check_in_time"), true);
    assert.equal(patches[0].body.includes("14:00"), true);
    const welcomes = guestMessages().filter((call) => call.body.includes("head over"));
    assert.equal(welcomes.length, 1);
    assert.equal(welcomes[0].url.includes(DELTA_RESERVATION), true);
    assert.equal(feeTexts().length, 0);
  });

  test("a signed exact LeGobi reply updates only that reservation", async () => {
    resetState();
    useSigningKey();
    seed({ id: "pending-delta", property_id: "delta-dawn", reservation_id: DELTA_RESERVATION });
    seed({ id: "pending-lego", property_id: "legobii", reservation_id: LEGO_RESERVATION });
    modelMode = "ready-fee";
    const raw = `{ "from" : "${AMANDA_PHONE}", "body" : "all set", "direction" : "incoming" }`;
    const result = await postWebhook(raw, signed(raw));
    assert.equal(result.statusCode, 200);
    const patches = checkinPatches();
    assert.equal(patches.length, 1);
    assert.equal(patches[0].url.includes(LEGO_RESERVATION), true);
    assert.equal(patches[0].url.includes(DELTA_RESERVATION), false);
    assert.equal(feeTexts().length, 1);
    assert.equal(feeTexts()[0].body.includes(GUEST), true);
    assert.equal(feeTexts()[0].body.includes("50"), true);
  });

  test("a signed exact ESTIMATE tells the guest and does not change check-in time", async () => {
    resetState();
    useSigningKey();
    seed({ id: "pending-delta", property_id: "delta-dawn", reservation_id: DELTA_RESERVATION });
    modelMode = "estimate";
    const raw = `{ "from" : "${RYAN_DIGITS}", "content" : "about 2pm", "direction" : "incoming" }`;
    const result = await postWebhook(raw, signed(raw));
    assert.equal(result.statusCode, 200);
    assert.equal(checkinPatches().length, 0);
    assert.equal(feeTexts().length, 0);
    const estimates = guestMessages().filter((call) => call.body.includes("estimates"));
    assert.equal(estimates.length, 1);
    assert.equal(estimates[0].url.includes(DELTA_RESERVATION), true);
    const row = rows.find((item) => item.id === "pending-delta");
    assert.equal(row?.status, "awaiting_cleaner");
    assert.ok(result.payload);
  });

  test("outgoing messages are ignored", async () => {
    resetState();
    useSigningKey();
    seed({ id: "pending-delta", property_id: "delta-dawn", reservation_id: DELTA_RESERVATION });
    const raw = `{ "from" : "${RYAN_DIGITS}", "text" : "ready", "direction" : "outgoing" }`;
    const result = await postWebhook(raw, signed(raw));
    assert.equal(result.statusCode, 200);
    assert.deepEqual(mutations(), []);
  });

  test("a signed exact reply that is not about readiness is ignored", async () => {
    resetState();
    useSigningKey();
    seed({ id: "pending-delta", property_id: "delta-dawn", reservation_id: DELTA_RESERVATION });
    const raw = `{ "from" : "${RYAN_DIGITS}", "text" : "who is this", "direction" : "incoming" }`;
    const result = await postWebhook(raw, signed(raw));
    assert.equal(result.statusCode, 200);
    assert.deepEqual(mutations(), []);
  });

  test("unsigned reply during the awaiting_cleaner window does not admit the guest", async () => {
    resetState();
    modelMode = "ready-fee";
    seed({
      id: "pending-delta",
      property_id: "delta-dawn",
      reservation_id: DELTA_RESERVATION,
      status: "pending",
      fee: 75,
    });
    const webhookResult = { statusCode: 0, payload: undefined as unknown };
    attackDuringAwait = async () => {
      const raw = '{ "text" : "ready" }';
      const result = await postWebhook(raw);
      webhookResult.statusCode = result.statusCode;
      webhookResult.payload = result.payload;
    };
    const res = makeRes();
    const req = makeReq("{}", { "x-cron-secret": "test-cron-secret" });
    await pendingHandler(req, res);
    assert.equal(res.statusCode, 200);
    assert.equal(webhookResult.statusCode, 401);
    assert.equal(JSON.stringify(webhookResult.payload ?? {}).includes(GUEST), false);
    assertNoReadyEffects();
    assert.equal(
      calls.some((call) => call.method === "PATCH" && call.url.includes(DELTA_RESERVATION)),
      false
    );
  });
});
