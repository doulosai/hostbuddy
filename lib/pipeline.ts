/**
 * lib/pipeline.ts
 */

import { getRoutingDecision } from "./claude";
import { getReservationMessages, getCheckoutDate, getReservationDetails, getPaymentRequestUrl } from "./hospitable";
import { sendSMS, sendUrgentCallSMS } from "./quo";
import { oneLine, safeLabel } from "./sanitize";

/**
 * The model's routing JSON is shaped by guest text, so a contact key it returns
 * is honored only when it is the property's own contact (the prompt already
 * says to always route to the contact matching the property). Anything else is
 * logged and dropped rather than texting someone the property doesn't use.
 */
function allowedContact(key: unknown, property: { contactKey: string } | null, what: string) {
  if (typeof key !== "string" || !Object.prototype.hasOwnProperty.call(TEAM, key)) return null;
  if (property && key !== property.contactKey) {
    console.warn(`[Pipeline] Ignoring ${what} contact "${key}" — not the property's contact (${property.contactKey})`);
    return null;
  }
  return TEAM[key];
}

/** Model-written staff SMS: one line, no links, capped; must keep the *AI Msg* prefix. */
function safeModelSms(text: unknown): string {
  const line = oneLine(text, 200);
  if (!line) return "";
  return line.startsWith("*AI Msg*") ? line : `*AI Msg* ${line}`;
}
import { createTask } from "./asana";
import { saveIssue, savePendingCheckInOut } from "./db";
import { TEAM, PROPERTIES, STR_TASKS_PROJECT_GID, STR_TASKS_JORDAN_SECTION_GID, JORDAN_USER_GID } from "./team";
import type { Decision, HostbuddyActionItem, HostbuddyPayload, PipelineResult } from "./types";
import { randomUUID } from "crypto";

// Categories that should SMS Ryan/Amanda
const HOUSEKEEPER_SMS_CATEGORIES = ["MAINTENANCE", "SUPPLY", "CLEANLINESS"];

// Business number for payment request reminders
const BUSINESS_PHONE = "+18652811917";

// Only new, still-open action items may text staff, message guests, or change
// reservations. Completion notices repeat the original item text and must be
// ignored, or an already-handled request is acted on again.
const NEW_ITEMS_HOOK_TYPE = "action_items";
const OPEN_ITEM_STATUS = "incomplete";

export async function processWebhook(
  payload: HostbuddyPayload
): Promise<PipelineResult[]> {
  const hookType = payload.hook_type;
  const results: PipelineResult[] = [];

  if (hookType !== NEW_ITEMS_HOOK_TYPE) {
    console.log(`[Pipeline] Ignoring webhook type: ${describeValue(hookType)}`);
    for (const _ of payload.action_items) {
      results.push({ skipped: true, skip_reason: `Webhook type is not "${NEW_ITEMS_HOOK_TYPE}"` });
    }
    return results;
  }

  for (const actionItem of payload.action_items) {
    const status = actionItem?.status;
    if (status !== OPEN_ITEM_STATUS) {
      console.log(`[Pipeline] Ignoring action item with status: ${describeValue(status)}`);
      results.push({ skipped: true, skip_reason: `Action item status is not "${OPEN_ITEM_STATUS}"` });
      continue;
    }
    const result = await processActionItem(actionItem, new Date().toISOString());
    results.push(result);
  }
  return results;
}

function describeValue(value: unknown): string {
  return typeof value === "string" ? JSON.stringify(value.slice(0, 50)) : typeof value;
}

// receivedAt is the issue timestamp and the feed's sort key. The intake is unauthenticated,
// so it is the server's receipt time and never the caller-supplied created_at_utc.
async function processActionItem(
  actionItem: HostbuddyActionItem,
  receivedAt: string
): Promise<PipelineResult> {
  console.log(`[Pipeline] Action item: "${actionItem.item.slice(0, 80)}"`);

  // ── Check-in/out requests: save as pending, GitHub Action processes after delay
  const isCheckInOut = isCheckInOutRequest(actionItem.item);
  if (isCheckInOut) {
    return await handleCheckInOutRequest(actionItem, isCheckInOut, receivedAt);
  }

  // A pet-fee mention never replaces issue routing: the item is still classified,
  // logged, and sent to staff, and the fee check runs afterwards.
  const petFeeSuspected = isPetFeeRequest(actionItem.item);
  const result = await routeIssue(actionItem, receivedAt);

  if (petFeeSuspected) {
    try {
      await handlePetFeeRequest(actionItem);
    } catch (err) {
      console.error(`[Pipeline] Pet fee check failed:`, err);
    }
  }

  return result;
}

async function routeIssue(
  actionItem: HostbuddyActionItem,
  receivedAt: string
): Promise<PipelineResult> {
  // ── Skip reservation changes
  const SKIP_CATEGORIES = ["RESERVATION CHANGES"];
  if (SKIP_CATEGORIES.includes(actionItem.category)) {
    console.log(`[Pipeline] Skipping category: ${actionItem.category}`);
    return { skipped: true, skip_reason: `Category "${actionItem.category}" is excluded`, decision: undefined };
  }

  // ── Standard issue pipeline ──────────────────────────────────────────────────

  let messages = [];
  let checkoutDate: string | null = null;

  try {
    [messages, checkoutDate] = await Promise.all([
      getReservationMessages(actionItem.reservation_id),
      getCheckoutDate(actionItem.reservation_id),
    ]);
  } catch (err) {
    console.error(`[Pipeline] Hospitable fetch failed: ${err instanceof Error ? err.message : err}`);
  }

  const decision = await getRoutingDecision(actionItem, messages);
  console.log(`[Pipeline] Decision: ${decision.reasoning} | type: ${decision.task_type}`);

  const propertyId = resolvePropertyId(actionItem.property_alias, actionItem.property_name);
  const property = propertyId ? PROPERTIES[propertyId] : null;
  const result: PipelineResult = { decision };

  if (!decision.guest_requesting_visit && !decision.issue_needs_attention) {
    console.log("[Pipeline] No action needed — skipping");
    await saveIssue({
      id: randomUUID(),
      timestamp: receivedAt,
      property: actionItem.property_alias,
      property_id: propertyId ?? "unknown",
      guest_name: actionItem.guest_name,
      reservation_id: actionItem.reservation_id,
      category: actionItem.category,
      action_item: actionItem.item,
      guest_requested_visit: false,
      task_type: "none",
      sms_sent: false,
      task_created: false,
      asana_task_id: null,
      asana_task_url: null,
      claude_reasoning: storedReasoning(decision),
      conversation_length: messages.length,
      notified_contact: null,
    });
    return { skipped: true, skip_reason: decision.reasoning, decision };
  }

  const today = new Date().toISOString().slice(0, 10);
  const dueDate = decision.task_type === "next_clean" && checkoutDate
    ? checkoutDate
    : today;

  console.log(`[Pipeline] Task type: ${decision.task_type}, due: ${dueDate}`);

  let taskId: string | null = null;
  let taskUrl: string | null = null;
  let taskCreated = false;

  if (decision.create_task) {
    // Use Claude's corrected category for routing — it may fix HostbuddyAI misclassifications
    const effectiveCategory = decision.corrected_category || actionItem.category;

    // Housekeeper categories → property Asana project (Ryan/Amanda)
    // Everything else → STR Tasks → Jordan section
    const isHousekeeperTask = HOUSEKEEPER_SMS_CATEGORIES.includes(effectiveCategory);

    const projectGid = isHousekeeperTask
      ? property?.asanaProjectId || ""
      : STR_TASKS_PROJECT_GID;

    const sectionGid = isHousekeeperTask
      ? property?.asanaSectionId || null
      : STR_TASKS_JORDAN_SECTION_GID;

    const assignee = isHousekeeperTask
      ? (decision.task_assignee_key ? allowedContact(decision.task_assignee_key, property, "task") : null)
      : null; // Jordan is assigned via section, not by user GID

    if (projectGid) {
      result.task = await createTask({
        title: decision.task_title,
        description: [
          decision.task_description,
          "",
          `Guest: ${actionItem.guest_name}`,
          `Reservation: ${actionItem.reservation_id}`,
          `Property: ${actionItem.property_alias}`,
          `Task Type: ${decision.task_type === "urgent" ? "URGENT — visit required" : "NEXT CLEAN — address at turnover"}`,
          `Source: HostbuddyAI`,
        ].join("\n"),
        priority: decision.task_priority,
        assigneeGid: assignee?.asanaUserId || null,
        projectGid,
        sectionGid,
        dueDate,
      });
      taskCreated = result.task.success;
      taskId = result.task.taskId ?? null;
      taskUrl = result.task.taskUrl ?? null;
    }
  }

  let smsSent = false;
  let notifiedContact: string | null = null;

  // Use Claude's corrected category for SMS routing
  const effectiveCategoryForSms = decision.corrected_category || actionItem.category;
  const shouldSmsHousekeeper = HOUSEKEEPER_SMS_CATEGORIES.includes(effectiveCategoryForSms);

  if (shouldSmsHousekeeper && decision.send_sms && decision.sms_to_key) {
    const recipient = allowedContact(decision.sms_to_key, property, "sms");
    const smsText = safeModelSms(decision.sms_message);
    if (recipient?.phone && smsText) {
      const fullMessage = taskUrl ? `${smsText}\n${taskUrl}` : smsText;
      result.sms = await sendSMS(recipient.phone, fullMessage);
      smsSent = result.sms.success;
      notifiedContact = recipient.name;
    }
  }

  if (decision.send_call && decision.call_to_key) {
    const recipient = allowedContact(decision.call_to_key, property, "call");
    if (recipient?.phone) {
      const context = `${safeLabel(actionItem.category, "Issue")} at ${safeLabel(actionItem.property_alias, "the property")}.`;
      result.call = await sendUrgentCallSMS(recipient.phone, context);
    }
  }

  await saveIssue({
    id: randomUUID(),
    timestamp: receivedAt,
    property: actionItem.property_alias,
    property_id: propertyId ?? "unknown",
    guest_name: actionItem.guest_name,
    reservation_id: actionItem.reservation_id,
    category: actionItem.category,
    action_item: actionItem.item,
    guest_requested_visit: decision.guest_requesting_visit === true,
    task_type: storedTaskType(decision),
    sms_sent: smsSent,
    task_created: taskCreated,
    asana_task_id: taskId,
    asana_task_url: taskUrl,
    claude_reasoning: storedReasoning(decision),
    conversation_length: messages.length,
    notified_contact: notifiedContact,
  });

  console.log("[Pipeline] Done:", {
    type: decision.task_type,
    dueDate,
    sms: result.sms?.success ?? "skipped",
    task: result.task?.success ?? "skipped",
  });

  return result;
}

// Issue records are served by the unauthenticated /api/issues feed, and the model's
// free text can quote the guest thread, so only server-chosen values are stored.
function storedTaskType(decision: Decision): "urgent" | "next_clean" | "none" {
  return decision.task_type === "urgent" || decision.task_type === "next_clean"
    ? decision.task_type
    : "none";
}

function storedReasoning(decision: Decision): string {
  if (decision.guest_requesting_visit === true) {
    return "Guest asked for someone to come out — urgent visit.";
  }
  if (decision.issue_needs_attention === true) {
    return "Guest reported an issue without asking for a visit — fix at next clean.";
  }
  return "Not an actionable issue — no action needed.";
}

/** Detect if an action item is an early check-in or late checkout request */
function isCheckInOutRequest(
  item: string
): "early_checkin" | "late_checkout" | null {
  const lower = item.toLowerCase();

  if (
    lower.includes("early check") ||
    lower.includes("check in early") ||
    lower.includes("check-in early") ||
    lower.includes("early arrival") ||
    lower.includes("arrive early") ||
    lower.includes("drop our bag") ||
    lower.includes("drop bags") ||
    lower.includes("drop luggage") ||
    lower.includes("drop our stuff") ||
    lower.includes("drop our things") ||
    lower.includes("already here") ||
    lower.includes("already in town") ||
    lower.includes("already arrived") ||
    lower.includes("just arrived") ||
    lower.includes("just got here") ||
    lower.includes("head over early") ||
    lower.includes("get in early") ||
    lower.includes("come early") ||
    lower.includes("check inn") ||
    lower.includes("see if we could check") ||
    lower.includes("in before") ||
    lower.includes("in earlier") ||
    lower.includes("available early") ||
    lower.includes("ready early")
  ) {
    return "early_checkin";
  }

  if (
    lower.includes("late check") ||
    lower.includes("check out late") ||
    lower.includes("check-out late") ||
    lower.includes("late departure") ||
    lower.includes("stay later") ||
    lower.includes("leave late") ||
    lower.includes("late checkout") ||
    lower.includes("later checkout") ||
    lower.includes("stay a bit longer") ||
    lower.includes("stay longer") ||
    lower.includes("few extra hours") ||
    lower.includes("extra hour") ||
    lower.includes("out later") ||
    lower.includes("leave later") ||
    lower.includes("check out a little") ||
    lower.includes("push checkout") ||
    lower.includes("extend checkout") ||
    lower.includes("extend our stay")
  ) {
    return "late_checkout";
  }

  return null;
}

const PET_WORD = /\b(pets?|dogs?|puppy|puppies|cats?|kittens?|animals?)\b/;
const FEE_WORD = /\b(fees?|deposits?|charge[sd]?|charging)\b/;

/** Detect an explicit pet-fee mention: a whole pet word and a whole fee word */
function isPetFeeRequest(item: string): boolean {
  const lower = item.toLowerCase();
  return PET_WORD.test(lower) && FEE_WORD.test(lower);
}

/**
 * Alert the business line to collect a pet fee, but only when the booking itself
 * records a pet. The action item text is guest- or caller-supplied and is never
 * enough on its own to tell staff to bill the guest.
 */
async function handlePetFeeRequest(actionItem: HostbuddyActionItem): Promise<void> {
  console.log(`[Pipeline] Pet fee mention detected`);

  const reservation = await getReservationDetails(actionItem.reservation_id);
  if (!reservation || reservation.pet_count < 1) {
    console.log(`[Pipeline] No pet recorded on reservation — pet fee alert not sent`);
    return;
  }

  const paymentUrl = getPaymentRequestUrl(
    actionItem.reservation_id,
    reservation.platform,
    reservation.airbnb_code,
    reservation.platform_reservation_id
  );
  const platformLabel = reservation.platform === "unknown" ? "hosting platform" : reservation.platform;

  await sendSMS(
    BUSINESS_PHONE,
    `*AI Msg* Pet fee needed for ${safeLabel(actionItem.guest_name)} at ${safeLabel(actionItem.property_alias, "the property")} ($150). Reservation lists ${reservation.pet_count} pet(s). Send payment request on ${platformLabel}: ${paymentUrl}`
  );

  console.log(`[Pipeline] Pet fee alert sent to business number`);
}

/** Save check-in/out request as pending for delayed processing */
async function handleCheckInOutRequest(
  actionItem: HostbuddyActionItem,
  type: "early_checkin" | "late_checkout",
  receivedAt: string
): Promise<PipelineResult> {
  console.log(`[Pipeline] Check-in/out request detected: ${type}`);

  const propertyId = resolvePropertyId(actionItem.property_alias, actionItem.property_name);
  const firstName = actionItem.guest_name.split(" ")[0];

  // Process after 7 minutes
  const processAfter = new Date(Date.now() + 7 * 60 * 1000).toISOString();

  await savePendingCheckInOut({
    id: randomUUID(),
    created_at: new Date().toISOString(),
    process_after: processAfter,
    status: "pending",
    type,
    reservation_id: actionItem.reservation_id,
    property_id: propertyId ?? "unknown",
    property_alias: actionItem.property_alias,
    guest_name: actionItem.guest_name,
    guest_first_name: firstName,
    action_item: actionItem.item,
  });

  console.log(`[Pipeline] Saved pending ${type} for processing after ${processAfter}`);

  // A stay-time request can share an item with a real problem. This path does not
  // run the issue router (no texts or tasks change here), so record the item in
  // the issue log for the dashboard and warn, rather than letting it disappear.
  if (mentionsPropertyProblem(actionItem.item)) {
    console.warn(`[Pipeline] Check-in/out item also mentions a property problem — logged for staff review`);
    try {
      await saveIssue({
        id: randomUUID(),
        timestamp: receivedAt,
        property: actionItem.property_alias,
        property_id: propertyId ?? "unknown",
        guest_name: actionItem.guest_name,
        reservation_id: actionItem.reservation_id,
        category: actionItem.category,
        action_item: actionItem.item,
        guest_requested_visit: false,
        task_type: "none",
        sms_sent: false,
        task_created: false,
        asana_task_id: null,
        asana_task_url: null,
        claude_reasoning: "Stay-time request that also mentions a property problem; not routed automatically. Review manually.",
        conversation_length: 0,
        notified_contact: null,
      });
    } catch (err) {
      console.error(`[Pipeline] Could not log mixed check-in/out item:`, err);
    }
  }

  return { skipped: true, skip_reason: `Check-in/out request queued for delayed processing`, decision: undefined };
}

export function resolvePropertyId(alias: string, name: string): string | null {
  const combined = `${alias} ${name}`.toLowerCase();
  if (combined.includes("delta") || combined.includes("dawn")) return "delta-dawn";
  if (combined.includes("legob") || combined.includes("lego")) return "legobii";
  return null;
}

const PROPERTY_PROBLEM_WORDS = /\b(leak\w*|gas|smoke|fire|carbon monoxide|co detector|alarm|flood\w*|broken|not working|doesn'?t work|won'?t (?:work|turn)|no (?:hot water|heat|power|water)|mold|mildew|sewage|toilet|clog\w*|spark\w*|electrical|injur\w*|unsafe|danger\w*|pest\w*|bugs?|roach\w*|mice|rats?|dirty|stain\w*)\b/i;

function mentionsPropertyProblem(text: unknown): boolean {
  return typeof text === "string" && PROPERTY_PROBLEM_WORDS.test(text);
}
