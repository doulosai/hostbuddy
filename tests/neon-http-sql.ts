/**
 * Local stand-in for the Neon HTTP SQL endpoint that
 * @neondatabase/serverless 0.10.4 posts to.
 *
 * The driver (index.mjs, function neon / execute) POSTs
 * { query, params } and, because it sends Neon-Array-Mode: true,
 * expects { fields: [{ name, dataTypeID }], rows: unknown[][] }.
 * Null cells stay null. Text OID 25 is returned unchanged, bool OID 16
 * parses "t"/"f", int4 OID 23 parses a decimal string.
 *
 * This server only runs the statements lib/db.ts actually sends for
 * the issues table: CREATE TABLE, INSERT, and
 * SELECT * FROM issues ORDER BY timestamp DESC.
 */

import http from "node:http";

const TEXT = 25;
const BOOL = 16;
const INT4 = 23;

const ISSUE_COLUMNS = [
  "id",
  "timestamp",
  "property",
  "property_id",
  "guest_name",
  "reservation_id",
  "category",
  "action_item",
  "guest_requested_visit",
  "task_type",
  "sms_sent",
  "task_created",
  "asana_task_id",
  "asana_task_url",
  "claude_reasoning",
  "conversation_length",
  "notified_contact",
] as const;

const BOOL_INDEXES = new Set([8, 10, 11]);
const INT_INDEXES = new Set([15]);

type StoredRow = unknown[];

export interface IssueSqlStandIn {
  url: string;
  close: () => Promise<void>;
  /** Rows currently stored, newest timestamp first. Same order SELECT returns. */
  storedIssues: () => StoredRow[];
}

function normalize(sql: string): string {
  return sql.replace(/\s+/g, " ").trim();
}

function asBoolRaw(value: unknown): string {
  if (value === true || value === "true" || value === "t" || value === "1") return "t";
  if (value === false || value === "false" || value === "f" || value === "0") return "f";
  throw new Error(`issues stand-in: expected a boolean parameter, got ${String(value)}`);
}

function cell(value: unknown, index: number): { raw: unknown; dataTypeID: number } {
  if (value === null || value === undefined) {
    return { raw: null, dataTypeID: TEXT };
  }
  if (BOOL_INDEXES.has(index)) {
    return { raw: asBoolRaw(value), dataTypeID: BOOL };
  }
  if (INT_INDEXES.has(index)) {
    return { raw: String(value), dataTypeID: INT4 };
  }
  return { raw: String(value), dataTypeID: TEXT };
}

function emptyResult(command: string) {
  return { command, rowCount: 0, fields: [] as { name: string; dataTypeID: number }[], rows: [] as unknown[][] };
}

export function startIssueSqlStandIn(): Promise<IssueSqlStandIn> {
  const issues: StoredRow[] = [];

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    let payload: { query?: string; params?: unknown[] };
    try {
      payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "issues stand-in: body was not JSON" }));
      return;
    }

    const query = normalize(payload.query ?? "");
    const params = payload.params ?? [];
    let result: ReturnType<typeof emptyResult> & { rowCount: number };

    if (/^CREATE TABLE\b/i.test(query)) {
      result = emptyResult("CREATE");
    } else if (/^INSERT INTO issues\b/i.test(query)) {
      if (params.length !== ISSUE_COLUMNS.length) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({
          message: `issues stand-in: INSERT has ${params.length} params, expected ${ISSUE_COLUMNS.length}`,
        }));
        return;
      }
      issues.push(params.slice());
      result = { ...emptyResult("INSERT"), rowCount: 1 };
    } else if (/^SELECT \* FROM issues ORDER BY timestamp DESC$/i.test(query)) {
      const ordered = issues.slice().sort((a, b) => String(b[1]).localeCompare(String(a[1])));
      const rows = ordered.map((row) => row.map((value, index) => cell(value, index).raw));
      const fields = ISSUE_COLUMNS.map((name, index) => ({
        name,
        dataTypeID: cell(ordered[0]?.[index] ?? "", index).dataTypeID,
      }));
      // Field types follow the column, not the first row's nullability.
      for (let index = 0; index < ISSUE_COLUMNS.length; index++) {
        if (BOOL_INDEXES.has(index)) fields[index].dataTypeID = BOOL;
        else if (INT_INDEXES.has(index)) fields[index].dataTypeID = INT4;
        else fields[index].dataTypeID = TEXT;
      }
      result = { command: "SELECT", rowCount: rows.length, fields, rows };
    } else {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: `issues stand-in: unhandled SQL: ${query.slice(0, 180)}` }));
      return;
    }

    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(result));
  });

  return new Promise((resolve, reject) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("issues stand-in failed to bind"));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${address.port}/sql`,
        close: () => new Promise((done, fail) => {
          server.close((err) => (err ? fail(err) : done()));
        }),
        storedIssues: () => issues.slice().sort((a, b) => String(b[1]).localeCompare(String(a[1]))),
      });
    });
    server.on("error", reject);
  });
}
