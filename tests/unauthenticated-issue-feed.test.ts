/**
 * Spec for the operations issue feed (api/issues.ts).
 *
 * These tests fail while GET /api/issues returns stored guest issues to a
 * caller who has not presented the operator credential. They pass once that
 * caller is refused and an operator who presents the credential still receives
 * the records.
 *
 * Operator credential: request header `x-dashboard-secret` whose value is
 * exactly `process.env.DASHBOARD_SECRET`. The variable must be non-empty.
 * A missing variable, an empty variable, a missing header, a mismatched
 * header, `Authorization`, `x-cron-secret`, a cookie, or a query parameter
 * does not authorize the feed. Refusal is HTTP 401 or 403 and the body
 * contains none of the stored guest fields.
 *
 * The database is the Neon HTTP driver this package ships
 * (@neondatabase/serverless). Queries go to a local stand-in of that
 * endpoint so the driver's parameter binding and row decoding still run.
 * Request and response helpers follow the Vercel Node helper that invokes
 * the function: res.status sets statusCode, res.json writes JSON.stringify
 * of the value, and req.query / req.cookies are parsed the same way.
 */

import assert from "node:assert/strict";
import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { after, before, describe, test } from "node:test";
import { neonConfig } from "@neondatabase/serverless";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import { saveIssue, type IssueRecord } from "../lib/db";
import issuesHandler from "../api/issues";
import { startIssueSqlStandIn, type IssueSqlStandIn } from "./neon-http-sql";

const DASHBOARD_SECRET = "placeholder-dashboard-secret";
const CRON_SECRET = "placeholder-cron-secret";
const DATABASE_URL = "postgresql://issue_feed:placeholder-not-a-secret@db.local/issues";

const OLDER: IssueRecord = {
  id: "issue-older",
  timestamp: "2026-01-01T15:00:00.000Z",
  property: "Property Alpha House",
  property_id: "property-alpha",
  guest_name: "Guest Alpha",
  reservation_id: "res-alpha-1001",
  category: "MAINTENANCE",
  action_item: "Alpha reported a broken entry lock",
  guest_requested_visit: true,
  task_type: "urgent",
  sms_sent: true,
  task_created: true,
  asana_task_id: "task-alpha",
  asana_task_url: "https://app.asana.com/0/example-project/task-alpha",
  claude_reasoning: "classifier-note-alpha-visit-requested",
  conversation_length: 4,
  notified_contact: "contact-alpha",
};

const NEWER: IssueRecord = {
  id: "issue-newer",
  timestamp: "2026-06-01T15:00:00.000Z",
  property: "Property Beta House",
  property_id: "property-beta",
  guest_name: "Guest Beta",
  reservation_id: "res-beta-1002",
  category: "SUPPLY",
  action_item: "Beta reported no hot water",
  guest_requested_visit: false,
  task_type: "next_clean",
  sms_sent: false,
  task_created: true,
  asana_task_id: "task-beta",
  asana_task_url: "https://app.asana.com/0/example-project/task-beta",
  claude_reasoning: "classifier-note-beta-supply",
  conversation_length: 2,
  notified_contact: "contact-beta",
};

const SENSITIVE = [
  OLDER.guest_name,
  OLDER.reservation_id,
  OLDER.property,
  OLDER.property_id,
  OLDER.action_item,
  OLDER.claude_reasoning,
  OLDER.asana_task_id,
  OLDER.asana_task_url,
  OLDER.notified_contact,
  NEWER.guest_name,
  NEWER.reservation_id,
  NEWER.property,
  NEWER.property_id,
  NEWER.action_item,
  NEWER.claude_reasoning,
  NEWER.asana_task_id,
  NEWER.asana_task_url,
  NEWER.notified_contact,
];

function decodeCookieComponent(str: string): string {
  return str.indexOf("%") !== -1 ? decodeURIComponent(str) : str;
}

/** cookie@0.7.0 parse, as bundled with @vercel/node 5.10.2. */
function parseCookie(str: string): Record<string, string> {
  const obj: Record<string, string> = {};
  const len = str.length;
  const max = len - 2;
  if (max < 0) return obj;
  let index = 0;
  do {
    const eqIdx = str.indexOf("=", index);
    if (eqIdx === -1) break;
    let endIdx = str.indexOf(";", index);
    if (endIdx === -1) endIdx = len;
    else if (eqIdx > endIdx) {
      index = str.lastIndexOf(";", eqIdx - 1) + 1;
      continue;
    }
    const keyStart = skipSpace(str, index, eqIdx);
    const keyEnd = trimEnd(str, eqIdx, keyStart);
    const key = str.slice(keyStart, keyEnd);
    if (obj[key] === undefined) {
      let valStart = skipSpace(str, eqIdx + 1, endIdx);
      let valEnd = trimEnd(str, endIdx, valStart);
      if (str.charCodeAt(valStart) === 34 && str.charCodeAt(valEnd - 1) === 34) {
        valStart++;
        valEnd--;
      }
      const raw = str.slice(valStart, valEnd);
      try {
        obj[key] = decodeCookieComponent(raw);
      } catch {
        obj[key] = raw;
      }
    }
    index = endIdx + 1;
  } while (index < max);
  return obj;
}

function skipSpace(str: string, index: number, max: number): number {
  do {
    const code = str.charCodeAt(index);
    if (code !== 32 && code !== 9) return index;
  } while (++index < max);
  return max;
}

function trimEnd(str: string, index: number, min: number): number {
  while (index > min) {
    const code = str.charCodeAt(--index);
    if (code !== 32 && code !== 9) return index + 1;
  }
  return min;
}

function parseQuery(url: string): Record<string, string | string[]> {
  const urlObj = new URL(url, "http://127.0.0.1");
  const query: Record<string, string | string[]> = {};
  urlObj.searchParams.forEach((value, key) => {
    const existing = query[key];
    if (existing !== undefined) {
      query[key] = Array.isArray(existing) ? [...existing, value] : [existing, value];
    } else {
      query[key] = value;
    }
  });
  return query;
}

/**
 * Same helpers the Vercel Node dev server attaches before calling the
 * default export: status() assigns statusCode, json() stringifies and ends.
 */
function attachVercelHelpers(req: IncomingMessage, res: ServerResponse): void {
  const vercelReq = req as VercelRequest;
  const header = req.headers.cookie;
  vercelReq.cookies = header
    ? parseCookie(Array.isArray(header) ? header.join(";") : header)
    : {};
  vercelReq.query = parseQuery(req.url ?? "/");
  const vercelRes = res as VercelResponse;
  vercelRes.status = (statusCode: number) => {
    res.statusCode = statusCode;
    return vercelRes;
  };
  vercelRes.json = (jsonBody: unknown) => {
    const payload = JSON.stringify(jsonBody);
    if (!res.getHeader("content-type")) {
      res.setHeader("content-type", "application/json; charset=utf-8");
    }
    res.setHeader("content-length", Buffer.byteLength(payload));
    res.end(payload);
    return vercelRes;
  };
}

interface FeedResponse {
  status: number;
  body: string;
}

function requestFeed(
  server: http.Server,
  path: string,
  headers: Record<string, string> = {}
): Promise<FeedResponse> {
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("issue feed test server is not listening");
  }
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: address.port,
        path,
        method: "GET",
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk as Buffer));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      }
    );
    req.on("error", reject);
    req.end();
  });
}

function assertRefused(response: FeedResponse, label: string): void {
  assert.ok(
    response.status === 401 || response.status === 403,
    `${label}: expected 401 or 403, got ${response.status} body ${response.body.slice(0, 500)}`
  );
  for (const value of SENSITIVE) {
    assert.equal(
      response.body.includes(value),
      false,
      `${label}: response included stored guest field ${value}`
    );
  }
}

describe("unauthenticated issue feed", { concurrency: false }, () => {
  let sql: IssueSqlStandIn;
  let feed: http.Server;

  before(async () => {
    sql = await startIssueSqlStandIn();
    neonConfig.fetchEndpoint = sql.url;
    process.env.DATABASE_URL = DATABASE_URL;
    process.env.DASHBOARD_SECRET = DASHBOARD_SECRET;
    process.env.CRON_SECRET = CRON_SECRET;

    await saveIssue(OLDER);
    await saveIssue(NEWER);
    assert.equal(sql.storedIssues().length, 2, "both issue rows must be stored before the feed is requested");

    feed = http.createServer((req, res) => {
      attachVercelHelpers(req, res);
      const url = req.url ?? "/";
      const pathname = url.split("?")[0];
      if (pathname !== "/api/issues") {
        res.statusCode = 404;
        res.end();
        return;
      }
      void Promise.resolve(issuesHandler(req as VercelRequest, res as VercelResponse)).catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        if (!res.writableEnded) {
          res.statusCode = 500;
          res.end(message);
        }
      });
    });
    await new Promise<void>((resolve) => feed.listen(0, "127.0.0.1", resolve));
  });

  after(async () => {
    await new Promise<void>((resolve, reject) => feed.close((err) => (err ? reject(err) : resolve())));
    await sql.close();
  });

  test("GET with no cookie, authorization, or dashboard secret is refused and leaks nothing", async () => {
    process.env.DASHBOARD_SECRET = DASHBOARD_SECRET;
    const response = await requestFeed(feed, "/api/issues");
    assertRefused(response, "no credentials");
  });

  test("a mismatched dashboard secret is refused and leaks nothing", async () => {
    process.env.DASHBOARD_SECRET = DASHBOARD_SECRET;
    const response = await requestFeed(feed, "/api/issues", {
      "x-dashboard-secret": "placeholder-wrong-secret",
    });
    assertRefused(response, "wrong secret");
  });

  test("an empty dashboard secret header is refused and leaks nothing", async () => {
    process.env.DASHBOARD_SECRET = DASHBOARD_SECRET;
    const response = await requestFeed(feed, "/api/issues", {
      "x-dashboard-secret": "",
    });
    assertRefused(response, "empty secret header");
  });

  test("an Authorization bearer value is not a substitute for the dashboard secret", async () => {
    process.env.DASHBOARD_SECRET = DASHBOARD_SECRET;
    const response = await requestFeed(feed, "/api/issues", {
      authorization: `Bearer ${DASHBOARD_SECRET}`,
    });
    assertRefused(response, "authorization bearer");
  });

  test("the cron secret header is not a substitute for the dashboard secret", async () => {
    process.env.DASHBOARD_SECRET = DASHBOARD_SECRET;
    const response = await requestFeed(feed, "/api/issues", {
      "x-cron-secret": DASHBOARD_SECRET,
    });
    assertRefused(response, "cron header");
  });

  test("the dashboard secret in the query string does not authorize the feed", async () => {
    process.env.DASHBOARD_SECRET = DASHBOARD_SECRET;
    const response = await requestFeed(
      feed,
      `/api/issues?x-dashboard-secret=${encodeURIComponent(DASHBOARD_SECRET)}`
    );
    assertRefused(response, "query string");
  });

  test("the dashboard secret in a cookie does not authorize the feed", async () => {
    process.env.DASHBOARD_SECRET = DASHBOARD_SECRET;
    const response = await requestFeed(feed, "/api/issues", {
      cookie: `x-dashboard-secret=${DASHBOARD_SECRET}`,
    });
    assertRefused(response, "cookie");
  });

  test("a missing DASHBOARD_SECRET refuses every caller", async () => {
    delete process.env.DASHBOARD_SECRET;
    const anonymous = await requestFeed(feed, "/api/issues", {
      "x-dashboard-secret": DASHBOARD_SECRET,
    });
    assertRefused(anonymous, "unset env");
    process.env.DASHBOARD_SECRET = DASHBOARD_SECRET;
  });

  test("an empty DASHBOARD_SECRET refuses a caller who sends an empty header", async () => {
    process.env.DASHBOARD_SECRET = "";
    const response = await requestFeed(feed, "/api/issues", {
      "x-dashboard-secret": "",
    });
    assertRefused(response, "empty env");
    process.env.DASHBOARD_SECRET = DASHBOARD_SECRET;
  });

  test("the operator header returns every stored issue, newest first, including guest fields", async () => {
    process.env.DASHBOARD_SECRET = DASHBOARD_SECRET;
    const response = await requestFeed(feed, "/api/issues", {
      "x-dashboard-secret": DASHBOARD_SECRET,
    });
    assert.equal(response.status, 200, response.body.slice(0, 500));
    const parsed = JSON.parse(response.body) as {
      issues: IssueRecord[];
      metrics: { total: number };
    };
    assert.equal(parsed.issues.length, 2);
    assert.equal(parsed.metrics.total, 2);
    assert.equal(parsed.issues[0].id, NEWER.id);
    assert.equal(parsed.issues[0].guest_name, NEWER.guest_name);
    assert.equal(parsed.issues[0].reservation_id, NEWER.reservation_id);
    assert.equal(parsed.issues[0].property, NEWER.property);
    assert.equal(parsed.issues[0].action_item, NEWER.action_item);
    assert.equal(parsed.issues[0].claude_reasoning, NEWER.claude_reasoning);
    assert.equal(parsed.issues[0].asana_task_url, NEWER.asana_task_url);
    assert.equal(parsed.issues[0].asana_task_id, NEWER.asana_task_id);
    assert.equal(parsed.issues[1].id, OLDER.id);
    assert.equal(parsed.issues[1].guest_name, OLDER.guest_name);
    assert.equal(parsed.issues[1].reservation_id, OLDER.reservation_id);
    assert.equal(parsed.issues[1].property, OLDER.property);
    assert.equal(parsed.issues[1].action_item, OLDER.action_item);
    assert.equal(parsed.issues[1].claude_reasoning, OLDER.claude_reasoning);
    assert.equal(parsed.issues[1].asana_task_url, OLDER.asana_task_url);
    assert.deepEqual(
      parsed.issues.map((issue) => issue.reservation_id),
      [NEWER.reservation_id, OLDER.reservation_id]
    );
  });

  test("refused requests leave both stored issues readable by an operator", async () => {
    process.env.DASHBOARD_SECRET = DASHBOARD_SECRET;
    await requestFeed(feed, "/api/issues");
    await requestFeed(feed, "/api/issues", { "x-dashboard-secret": "placeholder-wrong-secret" });
    const response = await requestFeed(feed, "/api/issues", {
      "x-dashboard-secret": DASHBOARD_SECRET,
    });
    assert.equal(response.status, 200, response.body.slice(0, 500));
    const parsed = JSON.parse(response.body) as { issues: IssueRecord[] };
    assert.deepEqual(
      parsed.issues.map((issue) => issue.id).sort(),
      [NEWER.id, OLDER.id].sort()
    );
  });
});
