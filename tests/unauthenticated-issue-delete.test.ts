/**
 * Authorization spec for DELETE /api/delete-issue.
 *
 * These tests exercise the shipped handler (api/delete-issue.ts) and the
 * database calls it makes (lib/db.ts deleteIssue / getAllIssues / saveIssue).
 * They fail while any caller who knows an issue id can delete that row.
 *
 * Operator credentials are not a secret store. Tests use obvious placeholders.
 * A request is authenticated only when the Authorization header is
 * "Bearer <token>" and process.env.ISSUE_OPERATORS is a JSON object mapping
 * that exact token string to the property_id values the caller may manage:
 *
 *   {"placeholder-token-delta-dawn":["delta-dawn"],
 *    "placeholder-token-legobii":["legobii"]}
 *
 * Required behavior:
 * - No header, an empty bearer, or a token that is not in ISSUE_OPERATORS:
 *   HTTP 401, and no issue row is removed.
 * - A known token whose property list does not include the target issue's
 *   property_id: HTTP 403, and no issue row is removed.
 * - A known token whose property list includes the target issue's property_id:
 *   HTTP 200 and body { status: "ok", deleted: <that id> }, and only that
 *   issue row is removed.
 * - The row removed is the issue whose id equals the single id query
 *   parameter that was authorized. Authorizing one issue and deleting
 *   another, or deleting every issue for a property, fails these tests.
 * - A repeated id query parameter is ambiguous: HTTP 400, and no row is
 *   removed, including when the caller could delete one of the ids alone.
 * - The decision uses the issue's stored property_id, not its display name.
 *
 * ISSUE_OPERATORS is read per request. The comparison is against the row
 * that will be deleted, loaded in the same decision as the delete, so a
 * check against a different id than the one passed to the delete fails.
 */

import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { after, before, beforeEach, describe, it } from "node:test";
import { neonConfig } from "@neondatabase/serverless";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import deleteIssueHandler from "../api/delete-issue";
import issuesHandler from "../api/issues";
import { saveIssue, type IssueRecord } from "../lib/db";

process.env.DATABASE_URL = "postgresql://placeholder:placeholder@db.local/issues";
process.env.ISSUE_OPERATORS = JSON.stringify({
  "placeholder-token-delta-dawn": ["delta-dawn"],
  "placeholder-token-legobii": ["legobii"],
});

const TOKEN_DELTA = "placeholder-token-delta-dawn";
const TOKEN_LEGOBI = "placeholder-token-legobii";

let database: DatabaseSync;
let baseUrl: string;
let server: Server;

/**
 * Executes the SQL body produced by @neondatabase/serverless 0.10.4.
 * The driver turns a tagged template into { query, params } and POSTs it
 * (index.mjs neon()/execute). $n placeholders are bound positionally.
 */
function executeNeonBatch(bodyText: string): unknown {
  const parsed = JSON.parse(bodyText) as {
    query?: string;
    params?: unknown[];
    queries?: { query: string; params: unknown[] }[];
  };
  const statements =
    parsed.queries ??
    (parsed.query !== undefined
      ? [{ query: parsed.query, params: parsed.params ?? [] }]
      : []);

  const results = statements.map((statement) => {
    const params: unknown[] = [];
    const sqlText = statement.query.replace(/\$(\d+)/g, (_match, index: string) => {
      params.push(statement.params[Number(index) - 1]);
      return "?";
    });
    const statementHandle = database.prepare(sqlText);
    const leading = sqlText.trimStart().toLowerCase();
    if (leading.startsWith("select")) {
      const rows = statementHandle.all(...params) as Array<Record<string, unknown>>;
      const columns = statementHandle.columns();
      return {
        command: "SELECT",
        rowCount: rows.length,
        fields: columns.map((column) => ({
          name: column.name,
          dataTypeID: 25,
        })),
        rows: rows.map((row) => columns.map((column) => row[column.name] ?? null)),
      };
    }
    const outcome = statementHandle.run(...params);
    return {
      command: leading.startsWith("delete") ? "DELETE" : "OK",
      rowCount: outcome.changes,
      fields: [],
      rows: [],
    };
  });

  if (parsed.queries) return { results };
  return results[0];
}

neonConfig.fetchFunction = async (_url: string, options: { body?: string }) => {
  try {
    const payload = executeNeonBatch(String(options.body ?? ""));
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return new Response(JSON.stringify({ message }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  }
};

/**
 * Query parsing copied from @vercel/node 5.10.2
 * dist/dev-server.mjs getQueryParser (the helper addHelpers installs
 * before invoking the function). Duplicate keys become arrays.
 */
function parseQuery(url: string | undefined): Record<string, string | string[]> {
  const urlObj = new URL(url ?? "/", "http://localhost");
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

function attachVercelHelpers(req: IncomingMessage, res: ServerResponse): void {
  Object.defineProperty(req, "query", {
    configurable: true,
    enumerable: true,
    writable: true,
    value: parseQuery(req.url),
  });
  const response = res as ServerResponse & {
    status: (code: number) => typeof res;
    json: (body: unknown) => typeof res;
  };
  response.status = (code: number) => {
    res.statusCode = code;
    return response;
  };
  response.json = (body: unknown) => {
    if (!res.getHeader("content-type")) {
      res.setHeader("content-type", "application/json; charset=utf-8");
    }
    res.end(JSON.stringify(body));
    return response;
  };
}

async function startServer(): Promise<void> {
  server = createServer(async (req, res) => {
    attachVercelHelpers(req, res);
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    try {
      const vercelReq = req as VercelRequest;
      const vercelRes = res as VercelResponse;
      if (pathname === "/api/issues") {
        await issuesHandler(vercelReq, vercelRes);
      } else if (pathname === "/api/delete-issue") {
        await deleteIssueHandler(vercelReq, vercelRes);
      } else {
        res.statusCode = 404;
        res.end(JSON.stringify({ error: "not found" }));
      }
      if (!res.writableEnded) res.end();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!res.headersSent) {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: message }));
      }
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
}

async function request(
  method: string,
  path: string,
  headers: Record<string, string> = {}
): Promise<{ status: number; body: any }> {
  const response = await fetch(baseUrl + path, { method, headers });
  const text = await response.text();
  let body: any = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }
  return { status: response.status, body };
}

function bearer(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

function issue(partial: Pick<IssueRecord, "id" | "property" | "property_id"> & Partial<IssueRecord>): IssueRecord {
  return {
    timestamp: "2026-05-08T20:00:00.000Z",
    guest_name: "Guest Example",
    reservation_id: "reservation-example",
    category: "MAINTENANCE",
    action_item: "AC not cooling",
    guest_requested_visit: true,
    task_type: "urgent",
    sms_sent: true,
    task_created: true,
    asana_task_id: "asana-task-example",
    asana_task_url: "https://app.asana.com/0/project/task",
    claude_reasoning: "guest asked for a visit",
    conversation_length: 4,
    notified_contact: "ryan",
    ...partial,
  };
}

async function listedIds(): Promise<string[]> {
  const response = await request("GET", "/api/issues");
  assert.equal(response.status, 200);
  const issues = response.body?.issues;
  assert.ok(Array.isArray(issues));
  return issues.map((row: { id: string }) => row.id);
}

before(async () => {
  await startServer();
});

after(async () => {
  server.close();
  await once(server, "close");
});

beforeEach(() => {
  database = new DatabaseSync(":memory:");
});

describe("unauthenticated delete of guest issue log", () => {
  it("refuses a delete of an id copied from the public issue feed", async () => {
    const target = issue({
      id: "issue delta 1",
      property: "Delta Dawn Retreat",
      property_id: "delta-dawn",
    });
    await saveIssue(target);

    const beforeIds = await listedIds();
    assert.deepEqual(beforeIds, [target.id]);

    const encoded = encodeURIComponent(target.id);
    const deleted = await request("DELETE", `/api/delete-issue?id=${encoded}`);
    assert.ok(
      deleted.status === 401,
      `unauthenticated delete must be refused with 401, got ${deleted.status} ${JSON.stringify(deleted.body)}`
    );
    assert.notEqual(deleted.body?.status, "ok");
    assert.deepEqual(await listedIds(), [target.id]);
  });

  it("refuses to clear the log by repeating the delete for every feed id", async () => {
    await saveIssue(issue({
      id: "issue-delta-1",
      property: "Delta Dawn Retreat",
      property_id: "delta-dawn",
      timestamp: "2026-05-08T20:00:00.000Z",
    }));
    await saveIssue(issue({
      id: "issue-legobi-1",
      property: "LeGobi Villa",
      property_id: "legobii",
      timestamp: "2026-05-09T20:00:00.000Z",
    }));

    const ids = await listedIds();
    assert.deepEqual(ids, ["issue-legobi-1", "issue-delta-1"]);

    for (const id of ids) {
      const deleted = await request("DELETE", `/api/delete-issue?id=${encodeURIComponent(id)}`);
      assert.equal(deleted.status, 401, JSON.stringify(deleted.body));
    }
    assert.deepEqual(await listedIds(), ["issue-legobi-1", "issue-delta-1"]);
  });

  it("refuses an unknown bearer token and an empty bearer token", async () => {
    await saveIssue(issue({
      id: "issue-delta-unknown-token",
      property: "Delta Dawn Retreat",
      property_id: "delta-dawn",
    }));

    const unknown = await request(
      "DELETE",
      "/api/delete-issue?id=issue-delta-unknown-token",
      bearer("placeholder-token-not-issued")
    );
    assert.equal(unknown.status, 401, JSON.stringify(unknown.body));

    const empty = await request(
      "DELETE",
      "/api/delete-issue?id=issue-delta-unknown-token",
      { authorization: "Bearer " }
    );
    assert.equal(empty.status, 401, JSON.stringify(empty.body));
    assert.deepEqual(await listedIds(), ["issue-delta-unknown-token"]);
  });

  it("refuses a delete when the caller may manage a different property", async () => {
    await saveIssue(issue({
      id: "issue-delta-cross",
      property: "Delta Dawn Retreat",
      property_id: "delta-dawn",
    }));
    await saveIssue(issue({
      id: "issue-legobi-cross",
      property: "LeGobi Villa",
      property_id: "legobii",
      timestamp: "2026-05-09T20:00:00.000Z",
    }));

    const deleted = await request(
      "DELETE",
      "/api/delete-issue?id=issue-delta-cross",
      bearer(TOKEN_LEGOBI)
    );
    assert.equal(deleted.status, 403, JSON.stringify(deleted.body));
    assert.notEqual(deleted.body?.status, "ok");
    assert.deepEqual(
      (await listedIds()).sort(),
      ["issue-delta-cross", "issue-legobi-cross"]
    );
  });

  it("does not treat the display name as the property the caller may manage", async () => {
    await saveIssue(issue({
      id: "issue-delta-display-name",
      property: "delta-dawn",
      property_id: "not-a-managed-property",
    }));

    const deleted = await request(
      "DELETE",
      "/api/delete-issue?id=issue-delta-display-name",
      bearer(TOKEN_DELTA)
    );
    assert.equal(deleted.status, 403, JSON.stringify(deleted.body));
    assert.deepEqual(await listedIds(), ["issue-delta-display-name"]);
  });

  it("deletes only the authorized issue and leaves every other row", async () => {
    await saveIssue(issue({
      id: "issue-delta-allowed",
      property: "Delta Dawn Retreat",
      property_id: "delta-dawn",
      timestamp: "2026-05-08T20:00:00.000Z",
    }));
    await saveIssue(issue({
      id: "issue-legobi-untouched",
      property: "LeGobi Villa",
      property_id: "legobii",
      timestamp: "2026-05-09T20:00:00.000Z",
    }));

    const deleted = await request(
      "DELETE",
      "/api/delete-issue?id=issue-delta-allowed&also=issue-legobi-untouched",
      bearer(TOKEN_DELTA)
    );
    assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
    assert.deepEqual(deleted.body, { status: "ok", deleted: "issue-delta-allowed" });
    assert.deepEqual(await listedIds(), ["issue-legobi-untouched"]);

    const removedOther = await request(
      "DELETE",
      "/api/delete-issue?id=issue-legobi-untouched",
      bearer(TOKEN_LEGOBI)
    );
    assert.equal(removedOther.status, 200, JSON.stringify(removedOther.body));
    assert.deepEqual(removedOther.body, {
      status: "ok",
      deleted: "issue-legobi-untouched",
    });
    assert.deepEqual(await listedIds(), []);
  });

  it("refuses a repeated id parameter instead of deleting a different issue than the one checked", async () => {
    await saveIssue(issue({
      id: "issue-delta-checked",
      property: "Delta Dawn Retreat",
      property_id: "delta-dawn",
      timestamp: "2026-05-08T20:00:00.000Z",
    }));
    await saveIssue(issue({
      id: "issue-legobi-victim",
      property: "LeGobi Villa",
      property_id: "legobii",
      timestamp: "2026-05-09T20:00:00.000Z",
    }));

    const deleted = await request(
      "DELETE",
      "/api/delete-issue?id=issue-delta-checked&id=issue-legobi-victim",
      bearer(TOKEN_DELTA)
    );
    assert.equal(deleted.status, 400, JSON.stringify(deleted.body));
    assert.notEqual(deleted.body?.status, "ok");
    assert.deepEqual(
      (await listedIds()).sort(),
      ["issue-delta-checked", "issue-legobi-victim"]
    );
  });

  it("still rejects a missing id and a non-DELETE method without removing rows", async () => {
    await saveIssue(issue({
      id: "issue-delta-stays",
      property: "Delta Dawn Retreat",
      property_id: "delta-dawn",
    }));

    const missing = await request("DELETE", "/api/delete-issue", bearer(TOKEN_DELTA));
    assert.equal(missing.status, 400, JSON.stringify(missing.body));

    const posted = await request(
      "POST",
      "/api/delete-issue?id=issue-delta-stays",
      bearer(TOKEN_DELTA)
    );
    assert.equal(posted.status, 405, JSON.stringify(posted.body));
    assert.deepEqual(await listedIds(), ["issue-delta-stays"]);
  });
});
