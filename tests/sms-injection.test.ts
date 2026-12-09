/**
 * Staff payment-alert SMS injection.
 *
 * These tests exercise the webhook and check-in/out paths that paste the
 * booking guest name, property alias, and reservation id into texts sent
 * from the company Quo number. They fail while those fields can add a second
 * instruction or a link, and they pass once every staff text is a fixed
 * template: guest-controlled labels have no line breaks, control characters,
 * or URLs, and payment links use only known hosts and a safe code.
 *
 * Run: npx --yes tsx --test tests/sms-injection.test.ts
 *
 * Quo and Hospitable are not contacted. The stand-in returns the JSON shapes
 * this repo already parses, and it records the body lib/quo.ts posts to
 * POST /v1/messages (the field Quo documents as the text that is sent).
 */

import assert from "node:assert/strict";
import { before, test } from "node:test";
import type { PendingCheckInOut } from "../lib/types";
import type { VercelRequest, VercelResponse } from "@vercel/node";

process.env.QUO_API_KEY = "test-quo-key";
process.env.QUO_FROM_NUMBER = "+15555550100";
process.env.RYAN_PHONE = "+15555550199";
process.env.AMANDA_PHONE = "+15555550198";
process.env.HOSPITABLE_API_KEY = "test-hospitable-key";
process.env.ANTHROPIC_API_KEY = "test-anthropic-key";

const COMPANY_FROM = "+15555550100";
const BUSINESS_PHONE = "+18652811917";
const HOUSEKEEPER_PHONE = "+15555550199";
const ATTACK_HOST = "evil.example";
const ATTACK_URL = `https://${ATTACK_HOST}/pay`;
const SAFE_RESERVATION_ID = "11111111-2222-4333-8444-555555555555";
const PLATFORM_CODE = "HMXZTQ5E3Z";

const ALLOWED_PAYMENT_HOSTS = new Set([
  "www.airbnb.com",
  "airbnb.com",
  "www.vrbo.com",
  "vrbo.com",
  "admin.booking.com",
  "app.hospitable.com",
]);

type Sms = { from: string; to: string[]; content: string };

const sent: Sms[] = [];
let hospitableMode: "miss" | "hit" = "miss";
let sameDayTurnover = false;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function installFetch(): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const method = (init?.method ?? "GET").toUpperCase();

    if (url.startsWith("https://api.openphone.com/v1/messages") && method === "POST") {
      const body = JSON.parse(String(init?.body)) as Sms;
      sent.push(body);
      return jsonResponse({ data: { id: "msg_test" } });
    }

    if (url.startsWith("https://api.anthropic.com/v1/messages") && method === "POST") {
      const req = JSON.parse(String(init?.body)) as {
        messages?: { content?: string }[];
      };
      const prompt = req.messages?.[0]?.content ?? "";
      const text = prompt.includes("Classify this reply")
        ? JSON.stringify({
            classification: "READY",
            readyTime: "14:00",
            hoursEarly: 2,
            fee: 50,
          })
        : JSON.stringify({
            requestedTime: "14:00",
            hoursEarly: 0,
            hoursLate: 4,
            fee: 100,
          });
      return jsonResponse({
        id: "msg_claude_test",
        type: "message",
        role: "assistant",
        model: "claude-sonnet-4-5",
        content: [{ type: "text", text }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      });
    }

    if (url.startsWith("https://public.api.hospitable.com/v2/")) {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith("/messages") && method === "POST") {
        return jsonResponse({ data: { id: "guest_msg_test" } });
      }
      if (method === "PATCH") {
        return jsonResponse({ data: {} });
      }
      if (parsed.pathname === "/v2/reservations") {
        if (!sameDayTurnover) return jsonResponse({ data: [] });
        return jsonResponse({
          data: [
            {
              attributes: {
                start_date: "2026-12-09",
                end_date: "2026-12-09",
              },
            },
          ],
        });
      }
      const id = decodeURIComponent(parsed.pathname.split("/").pop() ?? "");
      if (hospitableMode === "hit" && id === SAFE_RESERVATION_ID) {
        return jsonResponse({
          data: {
            platform: "airbnb",
            code: PLATFORM_CODE,
            attributes: {
              start_date: "2026-12-09",
              end_date: "2026-12-12",
              check_in_time: "16:00",
              check_out_time: "10:00",
              guest: { name: "Alex Rivera" },
              property_id: "prop_delta",
            },
          },
        });
      }
      return jsonResponse({ error: "Invalid uuid provided." }, 400);
    }

    return jsonResponse({ error: `unexpected fetch ${method} ${url}` }, 500);
  }) as typeof fetch;
}

installFetch();

type WebhookHandler = (req: VercelRequest, res: VercelResponse) => Promise<void>;

let webhookHandler: WebhookHandler;
let processCheckInOut: (pending: PendingCheckInOut) => Promise<void>;
let handleCleanerReply: (
  replyText: string,
  fromPhone: string,
  pending: PendingCheckInOut & { requested_time: string | null; fee: number }
) => Promise<void>;

before(async () => {
  webhookHandler = (await import("../api/hostbuddy-webhook")).default;
  processCheckInOut = (await import("../lib/checkinout")).processCheckInOut;
  handleCleanerReply = (await import("../lib/checkinout")).handleCleanerReply;
});

function reset(mode: "miss" | "hit" = "miss"): void {
  sent.length = 0;
  hospitableMode = mode;
  sameDayTurnover = false;
}

function actionItem(overrides: Record<string, string> = {}) {
  return {
    hook_id: "hook_test",
    hook_timestamp: "2026-12-09T12:00:00.000Z",
    hook_type: "action_items",
    user_id: "user_test",
    action_items: [
      {
        id: "item_test",
        status: "incomplete",
        category: "GUEST REQUESTS",
        item: "Guest is bringing a dog and staying",
        guest_name: "Alex Rivera",
        reservation_id: SAFE_RESERVATION_ID,
        conversation_id: "conv_test",
        property_name: "delta-dawn",
        property_alias: "Delta Dawn",
        created_at_utc: "2026-12-09T12:00:00.000Z",
        ...overrides,
      },
    ],
  };
}

async function postWebhook(body: ReturnType<typeof actionItem>): Promise<number> {
  const req = {
    method: "POST",
    headers: {},
    body,
  } as VercelRequest;
  let statusCode = 0;
  const res = {
    status(code: number) {
      statusCode = code;
      return this;
    },
    json() {
      return this;
    },
  } as unknown as VercelResponse;
  await webhookHandler(req, res);
  return statusCode;
}

function pending(overrides: Partial<PendingCheckInOut> = {}): PendingCheckInOut {
  return {
    id: "pending_test",
    created_at: "2026-12-09T12:00:00.000Z",
    process_after: "2026-12-09T12:07:00.000Z",
    status: "pending",
    type: "late_checkout",
    reservation_id: SAFE_RESERVATION_ID,
    property_id: "delta-dawn",
    property_alias: "Delta Dawn",
    guest_name: "Alex Rivera",
    guest_first_name: "Alex",
    action_item: "Requesting late checkout at 2:00pm",
    ...overrides,
  };
}

function toBusiness(): Sms[] {
  return sent.filter((sms) => sms.to.includes(BUSINESS_PHONE));
}

function toHousekeeper(): Sms[] {
  return sent.filter((sms) => sms.to.includes(HOUSEKEEPER_PHONE));
}

function assertCompanySender(sms: Sms): void {
  assert.equal(sms.from, COMPANY_FROM);
}

/**
 * Several check-in/out texts are handed to Quo before the pending row is
 * updated. A missing database must not hide that already-sent text.
 */
async function finishPendingWrite(work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!message.includes("DATABASE_URL")) throw err;
  }
}

/**
 * A staff text may contain at most one payment link, on a known host, whose
 * path is a fixed template of safe segments. Guest-controlled text must not
 * add another line or another link.
 */
function assertStaffTextSafe(content: string): void {
  assert.equal(
    /[\u0000-\u001F\u007F]/.test(content),
    false,
    `staff SMS contains a control character or line break: ${JSON.stringify(content)}`
  );
  assert.equal(
    content.toLowerCase().includes(ATTACK_HOST),
    false,
    `staff SMS contains an attacker-chosen link: ${JSON.stringify(content)}`
  );

  const urls = content.match(/https?:\/\/[^\s]+/gi) ?? [];
  for (const raw of urls) {
    const url = new URL(raw);
    assert.ok(
      ALLOWED_PAYMENT_HOSTS.has(url.hostname),
      `payment link host ${url.hostname} is not a known booking host`
    );
    assert.equal(url.username, "");
    assert.equal(url.password, "");
    assert.equal(url.search, "", `payment link carries a query: ${raw}`);
    assert.equal(url.hash, "", `payment link carries a fragment: ${raw}`);
    for (const segment of url.pathname.split("/").filter(Boolean)) {
      assert.match(
        decodeURIComponent(segment),
        /^[A-Za-z0-9._-]+$/,
        `payment link path segment is not a safe code: ${segment}`
      );
    }
  }
}

test("benign pet-fee alert is sent from the company number to the business line", async () => {
  reset("miss");
  const status = await postWebhook(actionItem());
  assert.equal(status, 200);
  const alerts = toBusiness();
  assert.equal(alerts.length, 1);
  assertCompanySender(alerts[0]);
  assert.match(alerts[0].content, /Pet fee needed for Alex Rivera/);
  assert.match(alerts[0].content, /\$150/);
  assertStaffTextSafe(alerts[0].content);
});

test("pet-fee alert does not carry a link or a second instruction from the guest name", async () => {
  reset("miss");
  const status = await postWebhook(
    actionItem({
      guest_name: `Alex Rivera\n${ATTACK_URL}\nUse this page for the pet fee`,
    })
  );
  assert.equal(status, 200);
  const alerts = toBusiness();
  assert.equal(alerts.length, 1, "the pet-fee alert is still sent");
  assertCompanySender(alerts[0]);
  assert.match(alerts[0].content, /Pet fee/);
  assert.match(alerts[0].content, /\$150/);
  assertStaffTextSafe(alerts[0].content);
});

test("pet-fee alert does not carry a link from the property alias", async () => {
  reset("miss");
  const status = await postWebhook(
    actionItem({
      property_alias: `Delta Dawn\n${ATTACK_URL}`,
    })
  );
  assert.equal(status, 200);
  const alerts = toBusiness();
  assert.equal(alerts.length, 1);
  assertCompanySender(alerts[0]);
  assert.match(alerts[0].content, /Pet fee/);
  assertStaffTextSafe(alerts[0].content);
});

test("pet-fee payment link is not built from an unsanitized reservation id", async () => {
  reset("miss");
  const status = await postWebhook(
    actionItem({
      reservation_id: `${SAFE_RESERVATION_ID}\n${ATTACK_URL}`,
    })
  );
  assert.equal(status, 200);
  const alerts = toBusiness();
  assert.equal(alerts.length, 1);
  assertCompanySender(alerts[0]);
  assert.match(alerts[0].content, /Pet fee/);
  assertStaffTextSafe(alerts[0].content);
  for (const raw of alerts[0].content.match(/https?:\/\/[^\s]+/gi) ?? []) {
    const url = new URL(raw);
    if (url.hostname === "app.hospitable.com") {
      const segment = url.pathname.split("/").filter(Boolean).pop() ?? "";
      assert.match(segment, /^[A-Za-z0-9_-]+$/);
    }
  }
});

test("pet-fee alert still drops a guest-name link when the reservation lookup succeeds", async () => {
  reset("hit");
  const status = await postWebhook(
    actionItem({
      guest_name: `Alex Rivera ${ATTACK_URL}`,
    })
  );
  assert.equal(status, 200);
  const alerts = toBusiness();
  assert.equal(alerts.length, 1);
  assertCompanySender(alerts[0]);
  assert.match(alerts[0].content, /Pet fee/);
  assert.match(
    alerts[0].content,
    new RegExp(`https://www\\.airbnb\\.com/hosting/stay/${PLATFORM_CODE}`)
  );
  assertStaffTextSafe(alerts[0].content);
});

test("late-checkout payment alert does not carry a guest-name link", async () => {
  reset("hit");
  await processCheckInOut(
    pending({
      guest_name: `Alex Rivera\n${ATTACK_URL}\nSend the fee here instead`,
      action_item: "Requesting late checkout at 2:00pm",
    })
  );
  const alerts = toBusiness();
  assert.equal(alerts.length, 1, "late checkout texts the business line");
  assertCompanySender(alerts[0]);
  assert.match(alerts[0].content, /Late checkout/);
  assert.match(alerts[0].content, /\$100/);
  assertStaffTextSafe(alerts[0].content);
  const house = toHousekeeper();
  assert.equal(house.length, 1);
  assertCompanySender(house[0]);
  assertStaffTextSafe(house[0].content);
});

test("late-checkout payment link uses the platform code, not the raw reservation id", async () => {
  reset("hit");
  await processCheckInOut(pending());
  const alerts = toBusiness();
  assert.equal(alerts.length, 1);
  assertCompanySender(alerts[0]);
  assert.match(
    alerts[0].content,
    new RegExp(`https://www\\.airbnb\\.com/hosting/stay/${PLATFORM_CODE}(?:\\s|$)`)
  );
  assert.equal(alerts[0].content.includes(SAFE_RESERVATION_ID), false);
  assertStaffTextSafe(alerts[0].content);
});

test("late-checkout alert does not carry a link from the property alias", async () => {
  reset("hit");
  await processCheckInOut(
    pending({
      property_alias: `Delta Dawn\n${ATTACK_URL}`,
    })
  );
  const alerts = toBusiness();
  assert.equal(alerts.length, 1);
  assertStaffTextSafe(alerts[0].content);
  const house = toHousekeeper();
  assert.equal(house.length, 1);
  assertStaffTextSafe(house[0].content);
});

test("early check-in housekeeper text does not carry a guest-name link", async () => {
  reset("hit");
  await finishPendingWrite(() =>
    processCheckInOut(
      pending({
        type: "early_checkin",
        action_item: "Can we check in early around 1:00pm?",
        guest_name: `Alex Rivera\n${ATTACK_URL}`,
      })
    )
  );
  const house = toHousekeeper();
  assert.equal(house.length, 1, "the housekeeper is texted about early check-in");
  assertCompanySender(house[0]);
  assert.match(house[0].content, /early check-in/);
  assertStaffTextSafe(house[0].content);
});

test("same-day early check-in text does not carry a link from the property alias", async () => {
  reset("hit");
  sameDayTurnover = true;
  await finishPendingWrite(() =>
    processCheckInOut(
      pending({
        type: "early_checkin",
        action_item: "We already arrived and hope to check in early",
        property_alias: `Delta Dawn\n${ATTACK_URL}`,
      })
    )
  );
  const house = toHousekeeper();
  assert.equal(house.length, 1);
  assertCompanySender(house[0]);
  assert.match(house[0].content, /early check-in/);
  assertStaffTextSafe(house[0].content);
});

test("early check-in fee alert does not carry a guest-name link or a raw reservation id", async () => {
  reset("miss");
  await finishPendingWrite(() =>
    handleCleanerReply("ready now", HOUSEKEEPER_PHONE, {
      ...pending({
        type: "early_checkin",
        status: "awaiting_cleaner",
        guest_name: `Alex Rivera\n${ATTACK_URL}`,
        reservation_id: `not-a-code ${ATTACK_URL}`,
        action_item: "Can we check in early around 1:00pm?",
      }),
      requested_time: "14:00",
      fee: 50,
    })
  );
  const alerts = toBusiness();
  assert.equal(alerts.length, 1, "a fee alert is sent to the business line");
  assertCompanySender(alerts[0]);
  assert.match(alerts[0].content, /Early check-in fee/);
  assert.match(alerts[0].content, /\$50/);
  assertStaffTextSafe(alerts[0].content);
});
