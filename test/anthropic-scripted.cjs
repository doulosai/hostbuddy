"use strict";

/**
 * Stand-in for @anthropic-ai/sdk@0.51.0 messages.create.
 * The product reads content[0].text and JSON.parses it (lib/checkinout.ts
 * getCheckInOutDecision and lib/claude.ts getRoutingDecision). This returns
 * that text block. It does not decide whether an event is new or complete.
 */

const calls = [];

const CHECK_IN_OUT_DECISION = {
  requestedTime: "13:00",
  hoursEarly: 0,
  hoursLate: 3,
  fee: 75,
};

const ROUTING_DECISION = {
  guest_requesting_visit: true,
  issue_needs_attention: true,
  corrected_category: "MAINTENANCE",
  send_sms: true,
  sms_to_key: "ryan",
  sms_message: "*AI Msg* Casey at Delta Dawn asking if someone can come look at the AC.",
  send_call: true,
  call_to_key: "ryan",
  create_task: true,
  task_title: "AC visit",
  task_description: "Guest asked for someone to look at the AC.",
  task_priority: "high",
  task_assignee_key: "ryan",
  task_type: "urgent",
  reasoning: "guest asked for a visit",
};

function messageText(body) {
  const parts = [];
  if (typeof body?.system === "string") parts.push(body.system);
  for (const message of body?.messages ?? []) {
    if (typeof message.content === "string") parts.push(message.content);
  }
  return parts.join("\n");
}

function textMessage(value) {
  return {
    id: "msg-test",
    type: "message",
    role: "assistant",
    model: "claude-sonnet-4-5",
    content: [{ type: "text", text: JSON.stringify(value) }],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  };
}

class Anthropic {
  constructor() {
    this.messages = {
      create: async (body) => {
        const text = messageText(body);
        calls.push(text);
        if (text.includes("Did the guest specify a specific time?")) {
          return textMessage(CHECK_IN_OUT_DECISION);
        }
        if (text.includes("Classify this issue")) {
          return textMessage(ROUTING_DECISION);
        }
        throw new Error("Scripted model received an unexpected prompt");
      },
    };
  }
}

module.exports = Anthropic;
module.exports.default = Anthropic;
module.exports.__esModule = true;
module.exports.__reset = () => {
  calls.length = 0;
};
module.exports.__calls = () => calls.slice();
