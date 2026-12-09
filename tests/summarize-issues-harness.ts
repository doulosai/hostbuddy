/**
 * Shared harness for the summarize-issues authorization tests.
 *
 * Installs a fetch stand-in before the route module is loaded. The installed
 * Anthropic SDK (@anthropic-ai/sdk 0.51.0) captures global fetch in its
 * constructor (client.js getDefaultFetch) and later POSTs /v1/messages with
 * the apiKey it was given. The route passes process.env.ANTHROPIC_API_KEY.
 * The stand-in records that outbound request and returns a stub message so
 * the real Anthropic service is never contacted.
 *
 * The placeholder values below are not credentials.
 */

process.env.ANTHROPIC_API_KEY = "placeholder-anthropic-key";
process.env.DASHBOARD_SECRET = "placeholder-dashboard-secret";
delete process.env.ANTHROPIC_AUTH_TOKEN;
delete process.env.ANTHROPIC_BASE_URL;

export const MAX_GROUPS = 10;
export const MAX_STRINGS_PER_GROUP = 30;
export const MAX_STRING_LENGTH = 1000;
export const MAX_CALLS_PER_ADDRESS_PER_MINUTE = 10;
export const MAX_CALLS_PER_PROCESS_PER_MINUTE = 50;

export type RecordedCall = {
  url: string;
  method: string;
  body: string;
  apiKeyMatchesEnv: boolean;
  model: string | undefined;
  maxTokens: number | undefined;
};

export const calls: RecordedCall[] = [];

function bodyText(body: BodyInit | null | undefined): string {
  if (typeof body === "string") return body;
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  return "";
}

globalThis.fetch = async function summarizeTestFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const rawBody = bodyText(init?.body);
  let model: string | undefined;
  let maxTokens: number | undefined;
  try {
    const parsed = JSON.parse(rawBody) as { model?: string; max_tokens?: number };
    model = parsed.model;
    maxTokens = parsed.max_tokens;
  } catch {
    model = undefined;
    maxTokens = undefined;
  }
  const headers = new Headers(init?.headers);
  const sentKey = headers.get("x-api-key");
  calls.push({
    url: String(input),
    method: String(init?.method ?? ""),
    body: rawBody,
    apiKeyMatchesEnv: sentKey !== null && sentKey.length > 0 && sentKey === process.env.ANTHROPIC_API_KEY,
    model,
    maxTokens,
  });
  return new Response(
    JSON.stringify({
      id: "msg_test",
      type: "message",
      role: "assistant",
      content: [{ type: "text", text: "[\"stub-label\"]" }],
      model: "claude-sonnet-4-5",
      stop_reason: "end_turn",
      usage: { input_tokens: 1, output_tokens: 1 },
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
};

const handlerModule = await import("../api/summarize-issues.ts");
const handler = handlerModule.default;

export type InvokeResult = {
  statusCode: number;
  payload: unknown;
};

export async function post(options: {
  groups?: unknown;
  body?: unknown;
  method?: string;
  secret?: string;
  omitSecret?: boolean;
  ip?: string;
  includeForwardedFor?: boolean;
  extraHeaders?: Record<string, string>;
}): Promise<InvokeResult> {
  const ip = options.ip ?? "203.0.113.10";
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...(options.includeForwardedFor === false ? {} : { "x-forwarded-for": ip }),
    ...options.extraHeaders,
  };
  if (!options.omitSecret) {
    headers["x-dashboard-secret"] =
      options.secret === undefined ? String(process.env.DASHBOARD_SECRET ?? "") : options.secret;
  }
  const req = {
    method: options.method ?? "POST",
    headers,
    body: options.body !== undefined ? options.body : { groups: options.groups },
    socket: { remoteAddress: ip },
  };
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
  await handler(req as never, res as never);
  return { statusCode: res.statusCode, payload: res.payload };
}

export function assertNoModelCallSince(since: number, marker?: string): void {
  const fresh = calls.slice(since);
  if (fresh.length === 0) return;
  const forwarded = marker !== undefined && fresh.some((call) => call.body.includes(marker));
  const urls = fresh.map((call) => call.url).join(", ");
  throw new Error(
    `expected no Anthropic request, observed ${fresh.length} to ${urls}; attacker text forwarded=${forwarded}`
  );
}

export function assertSpentModel(call: RecordedCall, parts: string[]): void {
  if (call.url !== "https://api.anthropic.com/v1/messages") {
    throw new Error(`model request URL was ${call.url}`);
  }
  if (call.method !== "POST") {
    throw new Error(`model request method was ${call.method}`);
  }
  if (!call.apiKeyMatchesEnv) {
    throw new Error("model request did not attach ANTHROPIC_API_KEY");
  }
  if (call.model !== "claude-sonnet-4-5") {
    throw new Error(`model request used ${String(call.model)}`);
  }
  if (call.maxTokens !== 400) {
    throw new Error(`model request max_tokens was ${String(call.maxTokens)}`);
  }
  for (const part of parts) {
    if (!call.body.includes(part)) {
      throw new Error(`model request body did not include the posted group text (${part})`);
    }
  }
}
