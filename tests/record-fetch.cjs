"use strict";

/**
 * Test-only fetch wrapper. The Anthropic SDK calls global fetch after it has
 * already built the messages request. This records that request and returns a
 * local response so the suite never dials the network.
 */

const fs = require("fs");

const logPath = process.env.FETCH_LOG;
const configuredKey = process.env.ANTHROPIC_API_KEY || "";
const originalFetch = globalThis.fetch;

if (!logPath) {
  throw new Error("FETCH_LOG must be set for tests/record-fetch.cjs");
}

function headerMap(headers) {
  const out = {};
  if (!headers) return out;
  if (typeof headers.forEach === "function") {
    headers.forEach((value, key) => {
      out[String(key).toLowerCase()] = String(value);
    });
    return out;
  }
  if (Array.isArray(headers)) {
    for (const pair of headers) {
      out[String(pair[0]).toLowerCase()] = String(pair[1]);
    }
    return out;
  }
  for (const [key, value] of Object.entries(headers)) {
    out[key.toLowerCase()] = Array.isArray(value) ? value.map(String).join(",") : String(value);
  }
  return out;
}

function requestUrl(input) {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  if (input && typeof input.url === "string") return input.url;
  return String(input);
}

function bodyText(body) {
  if (body == null) return "";
  if (typeof body === "string") return body;
  if (Buffer.isBuffer(body)) return body.toString("utf8");
  if (body instanceof Uint8Array) return Buffer.from(body).toString("utf8");
  return String(body);
}

globalThis.fetch = async function recordedFetch(input, init = {}) {
  const url = requestUrl(input);
  const headers = headerMap(init.headers || (input && input.headers));
  const sentKey = headers["x-api-key"] || "";
  const record = {
    url,
    method: (init.method || (input && input.method) || "GET").toUpperCase(),
    body: bodyText(init.body),
    apiKeyHeaderSet: sentKey.length > 0,
    apiKeyMatchesConfigured: configuredKey.length > 0 && sentKey === configuredKey,
  };
  fs.appendFileSync(logPath, JSON.stringify(record) + "\n");

  const message = {
    id: "msg_test",
    type: "message",
    role: "assistant",
    content: [{ type: "text", text: '["summary"]' }],
    model: "claude-sonnet-4-5",
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  };
  return new Response(JSON.stringify(message), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
};

void originalFetch;
