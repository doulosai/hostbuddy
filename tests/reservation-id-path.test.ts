/**
 * Spec for reservation ids on the unsigned alert intake.
 *
 * A reservation id is accepted only when it is a UUID. The webhook rejects any
 * other id before Hospitable is called. Every Hospitable read or write places
 * that UUID in a single path segment, so dot segments, slashes, and question
 * marks cannot change the route the company bearer token is sent to.
 *
 * These tests fail while the id is concatenated into the path.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { MockAgent, setGlobalDispatcher } from "undici";

const HOSPITABLE_ORIGIN = "https://public.api.hospitable.com";
const PLACEHOLDER_HOSPITABLE_KEY = "placeholder-hospitable-key";
const PLACEHOLDER_ANTHROPIC_KEY = "placeholder-anthropic-key";

process.env.HOSPITABLE_API_KEY = PLACEHOLDER_HOSPITABLE_KEY;
process.env.ANTHROPIC_API_KEY = PLACEHOLDER_ANTHROPIC_KEY;
delete process.env.QUO_API_KEY;
delete process.env.QUO_FROM_NUMBER;
delete process.env.DATABASE_URL;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VALID_ID = "550e8400-e29b-41d4-a716-446655440000";

// Ids an unsigned caller can put on an alert. Each one either resolves off the
// reservation route or is not a single UUID segment.
const UNTRUSTED_IDS = [
  "../../v2/properties",
  "%2e%2e/%2e%2e/v2/properties",
  "%2e%2e%2f%2e%2e%2fv2%2fproperties",
  `${VALID_ID}/../../v2/properties`,
  `${VALID_ID}?include=all`,
  "../../v2/properties?include=listings",
  "?status=accepted",
  "not-a-uuid",
];

interface CapturedRequest {
  method: string;
  path: string;
  hasAuthorization: boolean;
  authorizationMatchesPlaceholder: boolean;
  body: string;
}

const hospitableRequests: CapturedRequest[] = [];

function headerValue(headers: unknown, name: string): string | undefined {
  const want = name.toLowerCase();
  if (!headers) return undefined;
  if (Array.isArray(headers)) {
    for (let i = 0; i < headers.length; i += 2) {
      if (String(headers[i]).toLowerCase() === want) return String(headers[i + 1]);
    }
    return undefined;
  }
  if (typeof headers === "object" && headers !== null && "get" in headers && typeof (headers as { get: unknown }).get === "function") {
    const value = (headers as { get: (n: string) => unknown }).get(name);
    return value == null ? undefined : String(value);
  }
  if (typeof headers === "object") {
    for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
      if (key.toLowerCase() === want && value != null) return String(value);
    }
  }
  return undefined;
}

const agent = new MockAgent();
agent.disableNetConnect();
setGlobalDispatcher(agent);

agent
  .get(HOSPITABLE_ORIGIN)
  .intercept({ path: () => true, method: () => true })
  .reply((opts) => {
    const authorization = headerValue(opts.headers, "authorization");
    const path = String(opts.path);
    const method = String(opts.method).toUpperCase();
    const pathname = path.split("?")[0] ?? path;
    const reservationRecord = method === "GET" && /^\/v2\/reservations\/[^/]+$/.test(pathname);
    const responseBody = reservationRecord
      ? {
          data: {
            attributes: {
              start_date: "2026-06-01",
              end_date: "2026-06-04",
              check_in_time: "16:00",
              check_out_time: "10:00",
            },
            platform: "airbnb",
            code: "HMXZTQ5E3Z",
          },
        }
      : { data: [] };
    const body = typeof opts.body === "string"
      ? opts.body
      : opts.body == null
        ? ""
        : JSON.stringify(opts.body);
    hospitableRequests.push({
      method,
      path,
      hasAuthorization: authorization != null,
      authorizationMatchesPlaceholder: authorization === `Bearer ${PLACEHOLDER_HOSPITABLE_KEY}`,
      body,
    });
    return {
      statusCode: 200,
      data: JSON.stringify(responseBody),
      responseOptions: { headers: { "content-type": "application/json" } },
    };
  })
  .persist();

// The late-checkout path asks the model for a clock time before it writes.
// The stand-in returns that time so the real checkout code reaches the PATCH.
agent
  .get("https://api.anthropic.com")
  .intercept({ path: () => true, method: () => true })
  .reply(() => ({
    statusCode: 200,
    data: JSON.stringify({
      id: "msg_placeholder",
      type: "message",
      role: "assistant",
      model: "claude-sonnet-4-5",
      content: [{ type: "text", text: '{"requestedTime":"14:00"}' }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    }),
    responseOptions: { headers: { "content-type": "application/json" } },
  }))
  .persist();

function resetCaptured(): void {
  hospitableRequests.length = 0;
}

function describeCaptured(): string {
  if (hospitableRequests.length === 0) return "(no Hospitable requests)";
  return hospitableRequests
    .map((request) => `${request.method} ${request.path} authorization=${request.hasAuthorization} placeholderBearer=${request.authorizationMatchesPlaceholder}`)
    .join("\n");
}

function assertNoHospitableRequests(reason: string): void {
  assert.equal(
    hospitableRequests.length,
    0,
    `${reason}\nCompany bearer token was sent:\n${describeCaptured()}`
  );
}

function isSingleReservationPath(path: string, suffix: "" | "/messages"): boolean {
  const queryAt = path.indexOf("?");
  if (queryAt !== -1) return false;
  const match = path.match(/^\/v2\/reservations\/([^/]+)(\/messages)?$/);
  if (!match) return false;
  if (match[2] !== (suffix === "" ? undefined : suffix) && !(suffix === "" && match[2] === undefined)) {
    if ((match[2] ?? "") !== suffix) return false;
  }
  return UUID.test(match[1] ?? "");
}

function actionItem(reservationId: string, item: string, category = "MAINTENANCE") {
  return {
    id: "item-1",
    status: "incomplete",
    category,
    item,
    guest_name: "Guest Name",
    reservation_id: reservationId,
    conversation_id: "conv-1",
    property_name: "delta dawn cabin",
    property_alias: "Delta Dawn",
    created_at_utc: "2026-06-01T15:00:00.000Z",
  };
}

function intakePayload(reservationId: string, item: string, category = "MAINTENANCE") {
  return {
    hook_id: "hook-1",
    hook_timestamp: "2026-06-01T15:00:00.000Z",
    hook_type: "action_items",
    user_id: "caller",
    action_items: [actionItem(reservationId, item, category)],
  };
}

test("unsigned alert intake cannot steer the Hospitable bearer token", { concurrency: 1 }, async (t) => {
  const hospitable = await import("../lib/hospitable.ts");
  const { processCheckInOut } = await import("../lib/checkinout.ts");
  const { processWebhook } = await import("../lib/pipeline.ts");
  const webhook = (await import("../api/hostbuddy-webhook.ts")).default;

  async function postIntake(body: unknown): Promise<{ statusCode?: number; body?: unknown }> {
    const out: { statusCode?: number; body?: unknown } = {};
    const res = {
      status(code: number) {
        out.statusCode = code;
        return this;
      },
      json(payload: unknown) {
        out.body = payload;
        return this;
      },
    };
    await webhook({ method: "POST", body, headers: {} } as never, res as never);
    return out;
  }

  await t.test("a maintenance note whose reservation id is a relative path is rejected before any Hospitable request", async () => {
    resetCaptured();
    const response = await postIntake(intakePayload("../../v2/properties", "The bathroom light bulb is out"));
    assertNoHospitableRequests("alert intake accepted a relative reservation path");
    assert.equal(response.statusCode, 400, describeCaptured());
  });

  await t.test("a question mark in the reservation id is rejected before any Hospitable request", async () => {
    resetCaptured();
    const response = await postIntake(
      intakePayload("../../v2/properties?include=listings", "The bathroom light bulb is out")
    );
    assertNoHospitableRequests("alert intake accepted a reservation id that ends the path");
    assert.equal(response.statusCode, 400, describeCaptured());
  });

  await t.test("an id that merely contains a UUID is rejected before any Hospitable request", async () => {
    resetCaptured();
    const response = await postIntake(
      intakePayload(`${VALID_ID}/../../v2/properties`, "The bathroom light bulb is out")
    );
    assertNoHospitableRequests("a UUID substring was treated as a validated reservation id");
    assert.equal(response.statusCode, 400, describeCaptured());
  });

  await t.test("the issue router does not fetch messages or the reservation for a non-UUID id", async () => {
    resetCaptured();
    await processWebhook(intakePayload("%2e%2e/%2e%2e/v2/properties", "The bathroom light bulb is out")).catch(() => {});
    assertNoHospitableRequests("issue routing fetched Hospitable with an unvalidated reservation id");
  });

  await t.test("each Hospitable reservation operation refuses a non-UUID id before sending the bearer token", async () => {
    for (const reservationId of UNTRUSTED_IDS) {
      for (const call of [
        () => hospitable.getReservationMessages(reservationId),
        () => hospitable.getCheckoutDate(reservationId),
        () => hospitable.getReservationDetails(reservationId),
        () => hospitable.sendGuestMessage(reservationId, "placeholder guest note"),
        () => hospitable.updateReservationTime(reservationId, "checkout", "14:00"),
      ]) {
        resetCaptured();
        await call().catch(() => {});
        assertNoHospitableRequests(`operation accepted reservation id ${JSON.stringify(reservationId)}`);
      }
    }
  });

  await t.test("a queued late checkout does not GET, POST, or PATCH with the attacker's reservation id", async () => {
    resetCaptured();
    await processCheckInOut({
      id: "pending-1",
      created_at: "2026-06-01T15:00:00.000Z",
      process_after: "2026-06-01T15:07:00.000Z",
      status: "pending",
      type: "late_checkout",
      reservation_id: "../../v2/properties",
      property_id: "delta-dawn",
      property_alias: "Delta Dawn",
      guest_name: "Guest Name",
      guest_first_name: "Guest",
      action_item: "Can we have a late checkout at 2pm?",
    }).catch(() => {});
    assertNoHospitableRequests(
      "late checkout sent the lock-time update or the guest message to the path the reservation id resolved to"
    );
  });

  await t.test("a queued late checkout with a question mark in the id does not send the bearer token", async () => {
    resetCaptured();
    await processCheckInOut({
      id: "pending-2",
      created_at: "2026-06-01T15:00:00.000Z",
      process_after: "2026-06-01T15:07:00.000Z",
      status: "pending",
      type: "late_checkout",
      reservation_id: "../../v2/properties?include=listings",
      property_id: "delta-dawn",
      property_alias: "Delta Dawn",
      guest_name: "Guest Name",
      guest_first_name: "Guest",
      action_item: "Please allow a late checkout at 2:00pm",
    }).catch(() => {});
    assertNoHospitableRequests("late checkout followed a reservation id that rewrote the query string");
  });

  await t.test("a valid UUID is still read and written as one reservation path segment", async () => {
    resetCaptured();
    await hospitable.getReservationMessages(VALID_ID);
    assert.equal(hospitableRequests.length, 1, describeCaptured());
    assert.equal(hospitableRequests[0]?.method, "GET");
    assert.equal(isSingleReservationPath(hospitableRequests[0]?.path ?? "", "/messages"), true, describeCaptured());
    assert.equal(hospitableRequests[0]?.path, `/v2/reservations/${VALID_ID}/messages`);
    assert.equal(hospitableRequests[0]?.authorizationMatchesPlaceholder, true);

    resetCaptured();
    await hospitable.getCheckoutDate(VALID_ID);
    assert.equal(hospitableRequests.length, 1, describeCaptured());
    assert.equal(hospitableRequests[0]?.method, "GET");
    assert.equal(hospitableRequests[0]?.path, `/v2/reservations/${VALID_ID}`);
    assert.equal(hospitableRequests[0]?.authorizationMatchesPlaceholder, true);

    resetCaptured();
    await hospitable.getReservationDetails(VALID_ID);
    assert.equal(hospitableRequests.length, 1, describeCaptured());
    assert.equal(hospitableRequests[0]?.method, "GET");
    assert.equal(hospitableRequests[0]?.path, `/v2/reservations/${VALID_ID}`);
    assert.equal(hospitableRequests[0]?.authorizationMatchesPlaceholder, true);

    resetCaptured();
    const sent = await hospitable.sendGuestMessage(VALID_ID, "placeholder guest note");
    assert.equal(sent, true);
    assert.equal(hospitableRequests.length, 1, describeCaptured());
    assert.equal(hospitableRequests[0]?.method, "POST");
    assert.equal(hospitableRequests[0]?.path, `/v2/reservations/${VALID_ID}/messages`);
    assert.equal(hospitableRequests[0]?.authorizationMatchesPlaceholder, true);

    resetCaptured();
    const updated = await hospitable.updateReservationTime(VALID_ID, "checkout", "14:00");
    assert.equal(updated, true);
    assert.equal(hospitableRequests.length, 1, describeCaptured());
    assert.equal(hospitableRequests[0]?.method, "PATCH");
    assert.equal(hospitableRequests[0]?.path, `/v2/reservations/${VALID_ID}`);
    assert.equal(hospitableRequests[0]?.authorizationMatchesPlaceholder, true);
    assert.equal(hospitableRequests[0]?.body.includes("14:00"), true);
  });
});
