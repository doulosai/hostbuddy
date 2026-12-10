"use strict";

/**
 * Speaks the Neon SQL-over-HTTP body that @neondatabase/serverless 0.10.4
 * actually posts (index.js, function An / ye): one query is
 * {"query","params"}; a transaction is {"queries":[{query,params},...]}.
 * Rows are returned as raw text arrays because the client sends
 * Neon-Array-Mode and Neon-Raw-Text-Output and parses them itself.
 */

const http = require("http");
const { Pool } = require("pg");

const rawTypes = {
  getTypeParser: () => (value) => value,
};

function rowsAsArrays(result) {
  const fields = (result.fields || []).map((field) => ({
    name: field.name,
    dataTypeID: field.dataTypeID,
  }));
  const names = fields.map((field) => field.name);
  const rows = (result.rows || []).map((row) => names.map((name) => {
    const value = row[name];
    return value === undefined ? null : value;
  }));
  return {
    command: result.command || "",
    rowCount: result.rowCount == null ? rows.length : result.rowCount,
    fields,
    rows,
  };
}

function createSqlBridge(connectionString) {
  const pool = new Pool({ connectionString, max: 8 });
  let delayMs = 0;

  const server = http.createServer(async (req, res) => {
    if (req.method !== "POST") {
      res.writeHead(405);
      res.end("method");
      return;
    }
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const wait = delayMs;
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));

      if (Array.isArray(body.queries)) {
        const client = await pool.connect();
        const results = [];
        try {
          await client.query("BEGIN");
          for (const query of body.queries) {
            const result = await client.query({
              text: query.query,
              values: query.params || [],
              types: rawTypes,
            });
            results.push(rowsAsArrays(result));
          }
          await client.query("COMMIT");
        } catch (err) {
          try { await client.query("ROLLBACK"); } catch {}
          throw err;
        } finally {
          client.release();
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ results }));
        return;
      }

      const result = await pool.query({
        text: body.query,
        values: body.params || [],
        types: rawTypes,
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(rowsAsArrays(result)));
    } catch (err) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({
        message: err.message,
        severity: err.severity || "ERROR",
        code: err.code,
        detail: err.detail,
        hint: err.hint,
        position: err.position,
      }));
    }
  });

  return {
    pool,
    server,
    setDelay(ms) { delayMs = ms; },
    listen() {
      return new Promise((resolve) => {
        server.listen(0, "127.0.0.1", () => {
          const { port } = server.address();
          resolve(port);
        });
      });
    },
    close() {
      return new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }).then(() => pool.end());
    },
  };
}

module.exports = { createSqlBridge };
