/**
 * Stored XSS on the operations dashboard.
 *
 * An unauthenticated POST to /api/hostbuddy-webhook is stored by the pipeline
 * and later inserted with innerHTML by public/dashboard.js. These tests fail
 * while that markup is parsed as HTML, and pass once every stored issue field
 * the dashboard prints is rendered as text.
 *
 * Run from the repository root:
 *   npm install
 *   node --test tests/stored-xss-dashboard.test.mjs
 *
 * Requires Google Chrome (google-chrome on PATH) so the page is parsed by a
 * browser, not a string compare.
 *
 * Sinks covered: issue-log guest name, action item, and category badge; the
 * detail dialog property, reservation id, category, guest, and classifier
 * note; the repeat-issue fallback label (stored action item) and the summary
 * label returned for those clusters.
 *
 * Not covered, because they are not HTML sinks or the webhook caller cannot
 * choose the value:
 * - Chart.js 4.4.1 draws category and property labels on a canvas (the bundle
 *   has no innerHTML).
 * - The detail title uses textContent for the action item.
 * - notified_contact is the team directory name after a successful SMS, not a
 *   webhook field.
 * - asana_task_url is built from the Asana task id, not a webhook field.
 * - issue.id is a server-generated UUID.
 * - The load-error string is the fetch error, not a stored issue.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { once } from "node:events";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { after, before, describe, test } from "node:test";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const BUILD = path.join(ROOT, ".xss-test-build");

const SUMMARY_ITEM = "hinge <img src=x onerror=window.__sum=1>";
const GUEST_PAYLOAD =
  "Ada<img src=x onerror=\"window.__hits=(window.__hits||[]);window.__hits.push('guest');document.querySelectorAll('tr').forEach(function(tr){if(tr.textContent.indexOf('HVAC filter')!==-1)tr.remove()})\">";
const CATEGORY_PAYLOAD = "SUPPLY<img src=x onerror=window.__cat=1>";
const PROPERTY_PAYLOAD = "Villa<img src=x onerror=window.__prop=1>";
const RESERVATION_PAYLOAD = "R1<img src=x onerror=window.__res=1>";
const NOTE_PAYLOAD = "checked<img src=x onerror=window.__note=1>";
const ATTENTION_GUEST = "Sam<img src=x onerror=window.__attn=1>";
const LABEL_PAYLOAD = "Hot tub<img src=x onerror=window.__label=1>";

const COLUMNS = [
  ["id", 25],
  ["timestamp", 1184],
  ["property", 25],
  ["property_id", 25],
  ["guest_name", 25],
  ["reservation_id", 25],
  ["category", 25],
  ["action_item", 25],
  ["guest_requested_visit", 16],
  ["task_type", 25],
  ["sms_sent", 16],
  ["task_created", 16],
  ["asana_task_id", 25],
  ["asana_task_url", 25],
  ["claude_reasoning", 25],
  ["conversation_length", 23],
  ["notified_contact", 25],
];

let server;
let port;
let handler;
let getAllIssues;
let chrome;
let storedReport;
let labelReport;
let webhookStatus;

function decisionFor(userText) {
  const attention = userText.includes("asked for a visit");
  return {
    guest_requesting_visit: attention,
    issue_needs_attention: attention,
    corrected_category: "MAINTENANCE",
    send_sms: false,
    sms_to_key: null,
    sms_message: "",
    send_call: false,
    call_to_key: null,
    create_task: false,
    task_title: "",
    task_description: "",
    task_priority: "low",
    task_assignee_key: null,
    task_type: attention ? "urgent" : "next_clean",
    reasoning: NOTE_PAYLOAD,
  };
}

function asDbText(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean") return value ? "true" : "false";
  return String(value);
}

function startServices() {
  const issues = [];
  server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    const url = new URL(req.url || "/", "http://127.0.0.1");

    if (url.pathname === "/v1/messages") {
      const body = JSON.parse(raw);
      const userText = body?.messages?.[0]?.content || "";
      const decision = decisionFor(typeof userText === "string" ? userText : JSON.stringify(userText));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: "msg_test",
        type: "message",
        role: "assistant",
        model: "claude-sonnet-4-5",
        content: [{ type: "text", text: JSON.stringify(decision) }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      }));
      return;
    }

    if (url.pathname === "/sql") {
      const body = JSON.parse(raw);
      const query = String(body.query || "");
      const params = Array.isArray(body.params) ? body.params : [];
      if (query.includes("INSERT INTO issues")) {
        const row = {};
        COLUMNS.forEach(([name], index) => {
          row[name] = asDbText(params[index]);
        });
        issues.push(row);
      }
      let rows = [];
      if (query.includes("SELECT * FROM issues")) {
        rows = issues
          .slice()
          .sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)))
          .map((row) => COLUMNS.map(([name]) => row[name]));
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        fields: COLUMNS.map(([name, dataTypeID]) => ({ name, dataTypeID })),
        rows,
      }));
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found", path: url.pathname }));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      port = server.address().port;
      resolve();
    });
  });
}

function compileApp() {
  fs.rmSync(BUILD, { recursive: true, force: true });
  const tsc = spawn("npx", ["tsc", "--outDir", BUILD, "--pretty", "false", "--noCheck"], {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return new Promise((resolve, reject) => {
    let out = "";
    tsc.stdout.on("data", (d) => { out += d; });
    tsc.stderr.on("data", (d) => { out += d; });
    tsc.on("exit", (code) => {
      if (code !== 0) reject(new Error("tsc failed\n" + out));
      else resolve();
    });
  });
}

function item(fields) {
  return {
    id: fields.id,
    status: "incomplete",
    category: fields.category,
    item: fields.item,
    guest_name: fields.guest_name,
    reservation_id: fields.reservation_id,
    conversation_id: "conv-test",
    property_name: fields.property_name,
    property_alias: fields.property_alias,
    created_at_utc: fields.created_at_utc,
  };
}

async function postWebhook(actionItems) {
  const req = {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      hook_id: "hook-test",
      hook_timestamp: "2026-05-01 12:00:00+00",
      hook_type: "action_items",
      user_id: "internet-caller",
      action_items: actionItems,
    }),
  };
  const res = {
    statusCode: 0,
    body: undefined,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  await handler(req, res);
  webhookStatus = res.statusCode;
  if (res.statusCode !== 200 || res.body?.status !== "ok") {
    throw new Error("webhook did not accept the payload: " + JSON.stringify(res));
  }
}

function dashboardHtml(issues, mode) {
  const dashboard = fs.readFileSync(path.join(ROOT, "public/dashboard.js"), "utf8");
  const issuesJson = JSON.stringify(issues).replace(/</g, "\\u003c");
  const labelJson = JSON.stringify(LABEL_PAYLOAD).replace(/</g, "\\u003c");
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"></head><body>
<span id="lastUpdated"></span>
<div id="timeToggle"></div>
<div id="statsGrid"></div>
<span id="issueCount"></span>
<select id="filterProperty"><option value="all" selected>All</option></select>
<select id="filterCategory"><option value="all" selected>All</option></select>
<select id="filterType"><option value="all" selected>All</option></select>
<canvas id="chartCategory"></canvas>
<canvas id="chartProperty"></canvas>
<div id="repeatIssuesCard"></div>
<div id="tableContent"></div>
<div id="modalOverlay"><h2 id="modalTitle"></h2><div id="modalBody"></div></div>
<button id="modalClose"></button>
<script>
window.__mode = ${JSON.stringify(mode)};
window.__issues = ${issuesJson};
window.__label = null;
window.Chart = function Chart() { this.destroy = function () {}; };
window.fetch = function (url, opts) {
  var target = String(url);
  if (target.indexOf("summarize") !== -1) {
    if (window.__mode === "labels") {
      var parsed = JSON.parse(opts.body);
      return Promise.resolve({
        ok: true,
        json: function () {
          return Promise.resolve({
            labels: parsed.groups.map(function () { return ${labelJson}; })
          });
        }
      });
    }
    return Promise.reject(new Error("summarize unavailable"));
  }
  return Promise.resolve({
    ok: true,
    json: function () { return Promise.resolve({ issues: window.__issues }); }
  });
};
</script>
<script>${dashboard}</script>
<script>
window.addEventListener("load", function () {
  setTimeout(function () {
    document.querySelectorAll("tbody tr").forEach(function (tr) {
      if (tr.textContent.indexOf("Bedroom lamp") !== -1) tr.click();
    });
    setTimeout(function () {
      var modal = document.getElementById("modalBody");
      var table = document.getElementById("tableContent");
      window.__report = {
        hits: window.__hits || [],
        sum: window.__sum || null,
        cat: window.__cat || null,
        prop: window.__prop || null,
        res: window.__res || null,
        note: window.__note || null,
        attn: window.__attn || null,
        label: window.__label || null,
        imgs: document.querySelectorAll("img").length,
        text: document.body.innerText,
        modal: modal ? modal.innerText : "",
        tableHvac: table ? table.innerText.indexOf("HVAC filter") !== -1 : false
      };
    }, 300);
  }, 300);
});
</script>
</body></html>`;
}

async function launchChrome() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "xss-chrome-"));
  chrome = spawn("google-chrome", [
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--no-first-run",
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    "about:blank",
  ], { stdio: ["ignore", "pipe", "pipe"] });
  let buf = "";
  const browserWs = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Chrome did not open a DevTools port\n" + buf)), 15000);
    const onData = (chunk) => {
      buf += chunk.toString();
      const match = buf.match(/DevTools listening on (ws:\/\/\S+)/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    };
    chrome.stderr.on("data", onData);
    chrome.stdout.on("data", onData);
    chrome.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error("Chrome exited " + code + "\n" + buf));
    });
  });
  chrome.browserWs = browserWs;
  chrome.profile = profile;
}

function httpBase() {
  return chrome.browserWs.replace(/^ws:/, "http:").replace(/\/devtools\/browser\/.*$/, "");
}

async function cdp(ws, method, params) {
  const id = cdp.id = (cdp.id || 0) + 1;
  const result = new Promise((resolve, reject) => {
    cdp.pending = cdp.pending || new Map();
    cdp.pending.set(id, { resolve, reject });
  });
  ws.send(JSON.stringify({ id, method, params: params || {} }));
  return result;
}

function attachSocket(ws) {
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (message.id && cdp.pending && cdp.pending.has(message.id)) {
      const waiter = cdp.pending.get(message.id);
      cdp.pending.delete(message.id);
      if (message.error) waiter.reject(new Error(JSON.stringify(message.error)));
      else waiter.resolve(message.result);
    }
  });
}

async function renderPage(issues, mode) {
  const file = path.join(os.tmpdir(), `xss-dashboard-${mode}.html`);
  fs.writeFileSync(file, dashboardHtml(issues, mode));
  const listRes = await fetch(httpBase() + "/json/new?" + encodeURIComponent(pathToFileURL(file).href), { method: "PUT" });
  if (!listRes.ok) {
    throw new Error("Unable to open a Chrome tab: " + listRes.status + " " + await listRes.text());
  }
  const tab = await listRes.json();
  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  await once(ws, "open");
  attachSocket(ws);
  const started = Date.now();
  let report;
  while (Date.now() - started < 10000) {
    const evaluated = await cdp(ws, "Runtime.evaluate", {
      expression: "window.__report",
      returnByValue: true,
    });
    report = evaluated.result && evaluated.result.value;
    if (report) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  ws.close();
  if (!report) throw new Error("Dashboard page did not finish rendering");
  return report;
}

before(async () => {
  delete process.env.HOSPITABLE_API_KEY;
  delete process.env.ASANA_API_KEY;
  delete process.env.QUO_API_KEY;
  delete process.env.QUO_FROM_NUMBER;

  const realFetch = globalThis.fetch;
  globalThis.fetch = (url, opts) => {
    const target = String(url);
    if (target.startsWith("http://127.0.0.1:") || target.startsWith("http://localhost:") || target.startsWith("ws://127.0.0.1:")) {
      return realFetch(url, opts);
    }
    return Promise.reject(new Error("test blocked outbound request " + target));
  };

  await startServices();
  process.env.DATABASE_URL = "postgresql://user:password@localhost/hostbuddy";
  process.env.ANTHROPIC_API_KEY = "placeholder";
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${port}`;
  const { neonConfig } = require("@neondatabase/serverless");
  neonConfig.fetchEndpoint = () => `http://127.0.0.1:${port}/sql`;

  await compileApp();
  handler = require(path.join(BUILD, "api/hostbuddy-webhook.js")).default;
  getAllIssues = require(path.join(BUILD, "lib/db.js")).getAllIssues;

  assert.ok(SUMMARY_ITEM.length <= 55, "summary payload must fit the 55-character label slice");

  await postWebhook([
    item({
      id: "benign",
      category: "MAINTENANCE",
      item: "Replace the HVAC filter",
      guest_name: "Ada Lovelace",
      reservation_id: "res-benign",
      property_name: "Delta Dawn Retreat",
      property_alias: "Delta Dawn",
      created_at_utc: "2026-05-01 12:00:00+00",
    }),
    item({
      id: "guest",
      category: "MAINTENANCE",
      item: "Loose cabinet hinge",
      guest_name: GUEST_PAYLOAD,
      reservation_id: "res-guest",
      property_name: "Delta Dawn Retreat",
      property_alias: "Delta Dawn",
      created_at_utc: "2026-05-02 12:00:00+00",
    }),
    item({
      id: "summary",
      category: "MAINTENANCE",
      item: SUMMARY_ITEM,
      guest_name: "Grace Hopper",
      reservation_id: "res-summary",
      property_name: "Delta Dawn Retreat",
      property_alias: "Delta Dawn",
      created_at_utc: "2026-05-03 12:00:00+00",
    }),
    item({
      id: "category",
      category: CATEGORY_PAYLOAD,
      item: "Missing towels in the closet",
      guest_name: "Ken Thompson",
      reservation_id: "res-category",
      property_name: "Other House",
      property_alias: "Other House",
      created_at_utc: "2026-05-04 12:00:00+00",
    }),
    item({
      id: "dialog",
      category: "MAINTENANCE",
      item: "Bedroom lamp will not turn on",
      guest_name: "Lin",
      reservation_id: RESERVATION_PAYLOAD,
      property_name: "Other House",
      property_alias: PROPERTY_PAYLOAD,
      created_at_utc: "2026-05-05 12:00:00+00",
    }),
    item({
      id: "attention",
      category: "MAINTENANCE",
      item: "Guest asked for a visit about the lock",
      guest_name: ATTENTION_GUEST,
      reservation_id: "res-attention",
      property_name: "Delta Dawn Retreat",
      property_alias: "Delta Dawn",
      created_at_utc: "2026-05-06 12:00:00+00",
    }),
  ]);

  const issues = await getAllIssues();
  if (issues.length !== 6) {
    throw new Error("pipeline stored " + issues.length + " issues, expected 6");
  }
  await launchChrome();
  storedReport = await renderPage(issues, "stored");
  const benign = issues.find((issue) => issue.guest_name === "Ada Lovelace");
  labelReport = await renderPage([benign], "labels");
}, { timeout: 60000 });

after(() => {
  if (chrome) chrome.kill();
  if (server) server.close();
  fs.rmSync(BUILD, { recursive: true, force: true });
});

describe("stored issue text from the public webhook", { timeout: 60000 }, () => {
  test("does not run a guest-name payload or hide another maintenance row", () => {
    assert.equal(webhookStatus, 200);
    assert.equal(storedReport.tableHvac, true, JSON.stringify(storedReport));
    assert.ok(!storedReport.hits.includes("guest"), JSON.stringify(storedReport));
    assert.ok(storedReport.text.includes("Ada"), JSON.stringify(storedReport));
  });

  test("does not run an action-item payload in the log or the repeat-issue label", () => {
    assert.equal(storedReport.sum, null, JSON.stringify(storedReport));
    assert.ok(storedReport.text.includes("hinge"), JSON.stringify(storedReport));
  });

  test("does not run a category payload in the badge", () => {
    assert.equal(storedReport.cat, null, JSON.stringify(storedReport));
    assert.ok(storedReport.text.includes("SUPPLY"), JSON.stringify(storedReport));
  });

  test("does not run property, reservation, or classifier-note markup in the detail dialog", () => {
    assert.equal(storedReport.prop, null, JSON.stringify(storedReport));
    assert.equal(storedReport.res, null, JSON.stringify(storedReport));
    assert.equal(storedReport.note, null, JSON.stringify(storedReport));
    assert.ok(storedReport.modal.includes("Villa"), JSON.stringify(storedReport));
    assert.ok(storedReport.modal.includes("R1"), JSON.stringify(storedReport));
    assert.ok(storedReport.modal.includes("checked"), JSON.stringify(storedReport));
  });

  test("does not run a guest-name payload stored on the attention path", () => {
    assert.equal(storedReport.attn, null, JSON.stringify(storedReport));
    assert.ok(storedReport.text.includes("Sam"), JSON.stringify(storedReport));
  });

  test("does not parse any stored field into an element", () => {
    assert.equal(storedReport.imgs, 0, JSON.stringify(storedReport));
  });

  test("does not run a summary label returned for a stored cluster", () => {
    assert.equal(labelReport.label, null, JSON.stringify(labelReport));
    assert.equal(labelReport.imgs, 0, JSON.stringify(labelReport));
    assert.ok(labelReport.text.includes("Hot tub"), JSON.stringify(labelReport));
  });
});
