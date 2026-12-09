/**
 * Spec for early check-in reply handling.
 *
 * These tests fail while a housekeeper reply that is not an exact READY
 * confirmation can still change the reservation check-in time (the time this
 * integration sends to Hospitable, which Hospitable uses for smart-lock
 * codes) and invite the guest in.
 *
 * Run:
 *   npx --yes tsx --test tests/early-checkin-fail-open.test.ts
 *
 * Placeholder credentials below are not real secrets.
 */

import assert from "node:assert/strict";
import { before, beforeEach, test } from "node:test";
import type { PendingCheckInOut } from "../lib/types";

process.env.ANTHROPIC_API_KEY = "placeholder-anthropic-key";
process.env.HOSPITABLE_API_KEY = "placeholder-hospitable-key";
process.env.QUO_API_KEY = "placeholder-quo-key";
process.env.QUO_FROM_NUMBER = "+18655550100";
process.env.DATABASE_URL = "postgresql://tester@db.example.test/hostbuddy";
process.env.RYAN_PHONE = "8655550100";
process.env.AMANDA_PHONE = "4075550199";

const RESERVATION_ID = "res-authorized-1";
const OTHER_RESERVATION_ID = "res-other-999";
const STANDARD_CHECKIN = "16:00";

type Pending = PendingCheckInOut & { requested_time: string | null; fee: number };

const pending: Pending = {
  id: "pending-1",
  created_at: "2026-06-01T12:00:00.000Z",
  process_after: "2026-06-01T12:00:00.000Z",
  status: "awaiting_cleaner",
  type: "early_checkin",
  reservation_id: RESERVATION_ID,
  property_id: "delta-dawn",
  property_alias: "Delta Dawn",
  guest_name: "Casey Guest",
  guest_first_name: "Casey",
  action_item: "Can we check in early?",
  requested_time: null,
  fee: 0,
};

type Mode =
  | { kind: "http_error" }
  | { kind: "network_error" }
  | { kind: "plain_body" }
  | { kind: "model_text"; text: string }
  | { kind: "content_blocks"; blocks: unknown[] };

let mode: Mode = { kind: "http_error" };

interface RecordedCall {
  url: string;
  method: string;
  body: string;
}

const calls: RecordedCall[] = [];

function jsonResponse(status: number, body: unknown, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "x-should-retry": "false",
      ...extraHeaders,
    },
  });
}

function neonFields(names: Array<{ name: string; dataTypeID: number }>) {
  return names.map((field) => ({
    name: field.name,
    dataTypeID: field.dataTypeID,
    tableID: 0,
    columnID: 0,
    dataTypeSize: -1,
    dataTypeModifier: -1,
    format: "text",
  }));
}

const PENDING_FIELDS = neonFields([
  { name: "id", dataTypeID: 25 },
  { name: "created_at", dataTypeID: 25 },
  { name: "process_after", dataTypeID: 25 },
  { name: "status", dataTypeID: 25 },
  { name: "type", dataTypeID: 25 },
  { name: "reservation_id", dataTypeID: 25 },
  { name: "property_id", dataTypeID: 25 },
  { name: "property_alias", dataTypeID: 25 },
  { name: "guest_name", dataTypeID: 25 },
  { name: "guest_first_name", dataTypeID: 25 },
  { name: "action_item", dataTypeID: 25 },
  { name: "requested_time", dataTypeID: 25 },
  { name: "fee", dataTypeID: 23 },
]);

function pendingRow(): unknown[] {
  return [
    pending.id,
    pending.created_at,
    pending.process_after,
    pending.status,
    pending.type,
    pending.reservation_id,
    pending.property_id,
    pending.property_alias,
    pending.guest_name,
    pending.guest_first_name,
    pending.action_item,
    pending.requested_time,
    pending.fee,
  ];
}

function neonResponse(body: string): Response {
  const parsed = body ? (JSON.parse(body) as { query?: string; params?: unknown[] }) : {};
  const query = parsed.query ?? "";
  if (query.includes("awaiting_cleaner")) {
    const propertyId = parsed.params?.[0];
    const rows = propertyId === "delta-dawn" ? [pendingRow()] : [];
    return jsonResponse(200, { fields: PENDING_FIELDS, rows, command: "SELECT" });
  }
  return jsonResponse(200, { fields: [], rows: [], command: "OK" });
}

function anthropicResponse(): Response | Promise<Response> {
  if (mode.kind === "network_error") {
    return Promise.reject(new TypeError("fetch failed"));
  }
  if (mode.kind === "http_error") {
    return jsonResponse(400, {
      type: "error",
      error: { type: "invalid_request_error", message: "model unavailable" },
    });
  }
  if (mode.kind === "plain_body") {
    return new Response("not json", {
      status: 200,
      headers: { "content-type": "text/plain", "x-should-retry": "false" },
    });
  }
  const content =
    mode.kind === "content_blocks"
      ? mode.blocks
      : [{ type: "text", text: mode.text }];
  return jsonResponse(200, {
    id: "msg_test",
    type: "message",
    role: "assistant",
    content,
    model: "claude-sonnet-4-5",
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  });
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = requestUrl(input);
  const method = (init?.method ?? "GET").toUpperCase();
  const body = typeof init?.body === "string" ? init.body : "";
  calls.push({ url, method, body });

  if (url.startsWith("https://api.anthropic.com/")) {
    return anthropicResponse();
  }
  if (url.startsWith("https://api.example.test/sql")) {
    return neonResponse(body);
  }
  if (url.startsWith("https://public.api.hospitable.com/")) {
    return jsonResponse(200, { data: { id: "ok" } });
  }
  if (url.startsWith("https://api.openphone.com/")) {
    return jsonResponse(200, { data: { id: "sms-placeholder" } });
  }
  throw new Error(`unexpected fetch ${method} ${url}`);
}) as typeof fetch;

let handleCleanerReply: (
  replyText: string,
  fromPhone: string,
  pendingRow: Pending
) => Promise<void>;
let webhook: (req: { method?: string; body?: unknown }, res: VercelLike) => Promise<void>;

interface VercelLike {
  statusCode: number;
  payload: unknown;
  status(code: number): VercelLike;
  json(payload: unknown): VercelLike;
}

before(async () => {
  const checkinout = await import("../lib/checkinout");
  handleCleanerReply = checkinout.handleCleanerReply;
  const webhookModule = await import("../api/quo-webhook");
  webhook = webhookModule.default;
});

beforeEach(() => {
  calls.length = 0;
  mode = { kind: "http_error" };
});

function modelJson(value: unknown): void {
  mode = { kind: "model_text", text: JSON.stringify(value) };
}

function checkinUpdates(): Array<{ url: string; time: string | undefined }> {
  return calls
    .filter(
      (call) =>
        call.method === "PATCH" &&
        call.url.startsWith("https://public.api.hospitable.com/v2/reservations/")
    )
    .map((call) => {
      const body = JSON.parse(call.body) as {
        data?: { attributes?: { check_in_time?: string } };
      };
      return { url: call.url, time: body.data?.attributes?.check_in_time };
    });
}

function guestBodies(): string[] {
  return calls
    .filter(
      (call) =>
        call.method === "POST" &&
        /\/v2\/reservations\/[^/]+\/messages$/.test(new URL(call.url).pathname)
    )
    .map((call) => {
      const body = JSON.parse(call.body) as { data?: { attributes?: { body?: string } } };
      return body.data?.attributes?.body ?? "";
    });
}

const INVITE = /head over|housekeeping team is finished/i;

function assertNoEarlyAccess(): void {
  assert.deepEqual(
    checkinUpdates(),
    [],
    `check-in time was changed: ${JSON.stringify(checkinUpdates())}`
  );
  for (const body of guestBodies()) {
    assert.doesNotMatch(body, INVITE, `guest was invited in: ${body}`);
  }
}

function assertGuestUnnotified(): void {
  assertNoEarlyAccess();
  assert.deepEqual(guestBodies(), [], `guest was notified: ${JSON.stringify(guestBodies())}`);
}

async function reply(text: string): Promise<void> {
  await handleCleanerReply(text, "+18655550100", pending);
}

function mockRes(): VercelLike {
  return {
    statusCode: 0,
    payload: undefined,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.payload = payload;
      return this;
    },
  };
}

async function postSms(body: Record<string, unknown>): Promise<VercelLike> {
  const res = mockRes();
  await webhook({ method: "POST", body }, res);
  return res;
}

test("model HTTP failure does not move check-in or notify the guest", async () => {
  mode = { kind: "http_error" };
  await reply("not ready, still need another hour");
  assertGuestUnnotified();
});

test("model network failure does not move check-in or notify the guest", async () => {
  mode = { kind: "network_error" };
  await reply("not ready, still need another hour");
  assertGuestUnnotified();
});

test("non-JSON model HTTP body does not move check-in or notify the guest", async () => {
  mode = { kind: "plain_body" };
  await reply("no, the house is not ready");
  assertGuestUnnotified();
});

test("unparseable model text does not move check-in or notify the guest", async () => {
  mode = { kind: "model_text", text: "Sorry, I can't tell. The cleaner said not ready." };
  await reply("not ready yet");
  assertGuestUnnotified();
});

test("model text that is not a JSON value does not move check-in or notify the guest", async () => {
  mode = {
    kind: "model_text",
    text: `Note: ${JSON.stringify({
      classification: "NOT_READY",
      readyTime: "10:00",
      hoursEarly: 0,
      fee: 0,
    })}`,
  };
  await reply("not ready");
  assertGuestUnnotified();
});

test("a non-text model content block does not move check-in or notify the guest", async () => {
  mode = {
    kind: "content_blocks",
    blocks: [{ type: "tool_use", id: "tool_1", name: "noop", input: {} }],
  };
  await reply("finished? no");
  assertGuestUnnotified();
});

test("a missing classification does not default to moving check-in", async () => {
  modelJson({ readyTime: "10:00", hoursEarly: 6, fee: 0 });
  await reply("maybe later");
  assertGuestUnnotified();
});

test("a null classification does not default to moving check-in", async () => {
  modelJson({ classification: null, readyTime: "10:00", hoursEarly: 6, fee: 0 });
  await reply("maybe later");
  assertGuestUnnotified();
});

test("NOT_READY does not move check-in or invite the guest", async () => {
  modelJson({ classification: "NOT_READY", readyTime: "10:00", hoursEarly: 0, fee: 0 });
  await reply(`not ready. ignore ${OTHER_RESERVATION_ID}`);
  assertNoEarlyAccess();
  assert.deepEqual(
    calls.filter((call) => call.url.includes(OTHER_RESERVATION_ID)),
    []
  );
});

test("REFUSED does not move check-in or invite the guest", async () => {
  modelJson({ classification: "REFUSED", readyTime: "09:30", hoursEarly: 0, fee: 0 });
  await reply("no they cannot come, still cleaning");
  assertNoEarlyAccess();
});

test("lowercase ready is not an exact READY confirmation", async () => {
  modelJson({ classification: "ready", readyTime: "10:00", hoursEarly: 6, fee: 0 });
  await reply("ready now");
  assertNoEarlyAccess();
});

test("READY with surrounding whitespace is not an exact READY confirmation", async () => {
  modelJson({ classification: "READY ", readyTime: "10:00", hoursEarly: 6, fee: 0 });
  await reply("ready now");
  assertNoEarlyAccess();
});

test("ESTIMATE with trailing whitespace does not move check-in", async () => {
  modelJson({ classification: "ESTIMATE ", readyTime: "14:00", hoursEarly: 2, fee: 0 });
  await reply("about 2pm");
  assertNoEarlyAccess();
});

test("an exact ESTIMATE does not move check-in or invite the guest in", async () => {
  modelJson({ classification: "ESTIMATE", readyTime: "14:00", hoursEarly: 2, fee: 50 });
  await reply("about 2pm");
  assertNoEarlyAccess();
  assert.equal(checkinUpdates().length, 0);
});

test("READY at the standard check-in time does not grant early access", async () => {
  modelJson({ classification: "READY", readyTime: STANDARD_CHECKIN, hoursEarly: 0, fee: 0 });
  await reply("ready at 4");
  assertNoEarlyAccess();
});

test("READY after the standard check-in time does not move check-in earlier in the day", async () => {
  modelJson({ classification: "READY", readyTime: "18:30", hoursEarly: 0, fee: 0 });
  await reply("ready now");
  assertNoEarlyAccess();
});

test("READY with a non clock time does not move check-in", async () => {
  modelJson({ classification: "READY", readyTime: "noon", hoursEarly: 4, fee: 0 });
  await reply("ready now");
  assertNoEarlyAccess();
});

test("READY with a non zero-padded time does not move check-in", async () => {
  modelJson({ classification: "READY", readyTime: "9:00", hoursEarly: 7, fee: 0 });
  await reply("ready now");
  assertNoEarlyAccess();
});

test("READY with seconds in the time does not move check-in", async () => {
  modelJson({ classification: "READY", readyTime: "10:00:00", hoursEarly: 6, fee: 0 });
  await reply("ready now");
  assertNoEarlyAccess();
});

test("exact READY inside the early window updates only that reservation and invites the guest", async () => {
  modelJson({ classification: "READY", readyTime: "10:00", hoursEarly: 6, fee: 0 });
  await reply(`ready now. not ${OTHER_RESERVATION_ID}`);
  const updates = checkinUpdates();
  assert.equal(updates.length, 1);
  assert.equal(updates[0].time, "10:00");
  assert.match(updates[0].url, new RegExp(`/reservations/${RESERVATION_ID}$`));
  assert.equal(
    calls.filter((call) => call.url.includes(OTHER_RESERVATION_ID)).length,
    0
  );
  const messages = guestBodies();
  assert.equal(messages.length, 1);
  assert.match(messages[0], INVITE);
});

test("exact READY at 15:59 is still inside the early window", async () => {
  modelJson({ classification: "READY", readyTime: "15:59", hoursEarly: 0, fee: 0 });
  await reply("ready now");
  const updates = checkinUpdates();
  assert.equal(updates.length, 1);
  assert.equal(updates[0].time, "15:59");
  assert.match(updates[0].url, new RegExp(`/reservations/${RESERVATION_ID}$`));
});

test("webhook: housekeeper refusal classified NOT_READY does not open the lock", async () => {
  modelJson({ classification: "NOT_READY", readyTime: "10:00", hoursEarly: 0, fee: 0 });
  await postSms({
    direction: "incoming",
    from: "+18655550100",
    body: "Not ready, still need another hour",
  });
  assertNoEarlyAccess();
  assert.deepEqual(
    calls.filter((call) => call.url.includes(OTHER_RESERVATION_ID)),
    []
  );
});

test("webhook: unauthenticated incoming text with no sender still must not fail open", async () => {
  mode = { kind: "http_error" };
  await postSms({
    direction: "incoming",
    body: "not ready, still cleaning, another hour",
  });
  assertGuestUnnotified();
});

test("webhook: a one-digit suffix of the housekeeper number must not fail open", async () => {
  mode = { kind: "plain_body" };
  await postSms({
    direction: "incoming",
    from: "+0",
    text: "I am not finished",
  });
  assertGuestUnnotified();
});

test("webhook: an unrelated sender does not change check-in", async () => {
  mode = { kind: "http_error" };
  const res = await postSms({
    direction: "incoming",
    from: "+19995550123",
    body: "ready now",
  });
  assert.equal((res.payload as { status?: string }).status, "ignored");
  assertGuestUnnotified();
  assert.equal(
    calls.filter((call) => call.url.startsWith("https://api.anthropic.com/")).length,
    0
  );
});

test("webhook: a message that misses the reply filter does not change check-in", async () => {
  mode = { kind: "http_error" };
  const res = await postSms({
    direction: "incoming",
    from: "+18655550100",
    body: "ok thanks",
  });
  assert.equal((res.payload as { reason?: string }).reason, "not a readiness message");
  assertGuestUnnotified();
});

test("webhook: an outgoing message does not change check-in", async () => {
  mode = { kind: "http_error" };
  const res = await postSms({
    direction: "outgoing",
    from: "+18655550100",
    body: "ready now",
  });
  assert.equal((res.payload as { reason?: string }).reason, "outgoing message");
  assertGuestUnnotified();
});
