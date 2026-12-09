/**
 * Stored XSS: action-item fields saved by the webhook pipeline are written
 * into the operations dashboard with innerHTML.
 *
 * These tests fail while that bug is present and pass once every attacker-
 * controlled field is inserted as text (or encoded) on every dashboard sink
 * that renders it.
 *
 * Sinks covered:
 *   - issue table: guest_name, category (catBadge), action_item
 *   - detail modal: property alias, guest_name, reservation_id, category,
 *     claude_reasoning
 *   - repeat-issues fallback label: action_item (same innerHTML as the
 *     summarize-success path in renderRepeatRows)
 *
 * Not covered here, because this attacker cannot supply the value:
 *   - notified_contact (team directory name, set only after an SMS send)
 *   - asana_task_url (URL returned by the Asana API after createTask)
 *   - issue.id (randomUUID assigned in the pipeline, then placed in attributes)
 *   - chart labels (drawn as canvas text by Chart.js, not as HTML)
 *   - modal title (action_item assigned with textContent)
 */

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const REPO = path.resolve(__dirname, "..");
const BUILD = path.join(REPO, ".xss-build");

// Obvious placeholder. The suite never sends this to Anthropic; fetch to that
// host is answered locally so the real client parser still runs.
process.env.ANTHROPIC_API_KEY = "placeholder-not-a-real-key";
delete process.env.HOSPITABLE_API_KEY;
delete process.env.DATABASE_URL;

const FIELD = {
  g: "guest_name",
  c: "category",
  i: "action_item",
  p: "property",
  r: "reservation_id",
  w: "claude_reasoning",
};

function marker(code) {
  // Short enough that renderRepeatRows' 55-character fallback keeps the tag intact.
  const html = `<img src=x onerror="document.body.id+='${code}'">`;
  if (html.length > 55) throw new Error(`marker(${code}) is ${html.length} chars`);
  return html;
}

function decision(needsAttention, reasoning) {
  return {
    guest_requesting_visit: false,
    issue_needs_attention: needsAttention,
    corrected_category: "OTHER",
    send_sms: false,
    sms_to_key: null,
    sms_message: "",
    send_call: false,
    call_to_key: null,
    create_task: false,
    task_title: "t",
    task_description: "d",
    task_priority: "low",
    task_assignee_key: null,
    task_type: "next_clean",
    reasoning,
  };
}

function actionItem(fields) {
  return {
    id: "ai-test",
    status: "open",
    category: fields.category,
    item: fields.item,
    guest_name: fields.guest_name,
    reservation_id: fields.reservation_id,
    conversation_id: "conv-test",
    property_name: "Test Property",
    property_alias: fields.property_alias,
    created_at_utc: "2026-06-01T15:04:00.000Z",
  };
}

function webhookBody(item) {
  return {
    hook_id: "hook-test",
    hook_timestamp: "2026-06-01T15:04:00.000Z",
    hook_type: "action_item.created",
    user_id: "user-test",
    action_items: [item],
  };
}

function compile() {
  fs.rmSync(BUILD, { recursive: true, force: true });
  const tsc = path.join(REPO, "node_modules", "typescript", "bin", "tsc");
  const result = spawnSyncNode(process.execPath, [
    tsc,
    "--pretty",
    "false",
    "--outDir",
    BUILD,
    "--rootDir",
    REPO,
    "--module",
    "commonjs",
    "--target",
    "ES2022",
    "--esModuleInterop",
    "--skipLibCheck",
    path.join(REPO, "api", "hostbuddy-webhook.ts"),
  ]);
  if (result.status !== 0) {
    throw new Error(`tsc failed\n${result.stdout}\n${result.stderr}`);
  }
}

function spawnSyncNode(cmd, args) {
  const { spawnSync } = require("node:child_process");
  return spawnSync(cmd, args, { encoding: "utf8" });
}

function installDbCapture(saved) {
  const original = Module.prototype.require;
  Module.prototype.require = function (id) {
    if (id === "./db" && this.filename && this.filename.endsWith(`${path.sep}pipeline.js`)) {
      return {
        saveIssue: async (record) => {
          saved.push(JSON.parse(JSON.stringify(record)));
        },
        savePendingCheckInOut: async () => {
          throw new Error("check-in/out path should not run for these fixtures");
        },
      };
    }
    return original.apply(this, arguments);
  };
  return () => {
    Module.prototype.require = original;
  };
}

function installModelFetch(queue) {
  const realFetch = global.fetch;
  global.fetch = async (url, options) => {
    const target = String(url);
    if (target.startsWith("https://api.anthropic.com/")) {
      const next = queue.shift();
      if (!next) throw new Error(`unexpected model call for ${target}`);
      const body = JSON.stringify({
        id: "msg_test",
        type: "message",
        role: "assistant",
        model: "claude-sonnet-4-5",
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
        content: [{ type: "text", text: JSON.stringify(next) }],
      });
      return new Response(body, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return realFetch(url, options);
  };
  return () => {
    global.fetch = realFetch;
  };
}

function mockRes() {
  return {
    statusCode: 0,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

async function storeViaWebhook() {
  compile();
  const saved = [];
  const restoreDb = installDbCapture(saved);
  const decisions = [
    decision(false, marker("w")),
    decision(true, "Noted a hallway lamp."),
  ];
  const restoreFetch = installModelFetch(decisions);

  try {
    const loaded = require(path.join(BUILD, "api", "hostbuddy-webhook.js"));
    const handler = loaded.default || loaded;
    const noAction = mockRes();
    await handler(
      {
        method: "POST",
        headers: {},
        body: webhookBody(
          actionItem({
            category: "MAINTENANCE",
            item: marker("i"),
            guest_name: marker("g"),
            reservation_id: marker("r"),
            property_alias: marker("p"),
          })
        ),
      },
      noAction
    );
    if (noAction.statusCode !== 200 || !noAction.body || noAction.body.status !== "ok") {
      throw new Error(`no-action webhook did not store: ${noAction.statusCode} ${JSON.stringify(noAction.body)}`);
    }

    const acted = mockRes();
    await handler(
      {
        method: "POST",
        headers: {},
        body: webhookBody(
          actionItem({
            category: marker("c"),
            item: "Lamp flickers in the hallway.",
            guest_name: "Sam",
            reservation_id: "abc123",
            property_alias: "Cabin",
          })
        ),
      },
      acted
    );
    if (acted.statusCode !== 200 || !acted.body || acted.body.status !== "ok") {
      throw new Error(`acted webhook did not store: ${acted.statusCode} ${JSON.stringify(acted.body)}`);
    }
  } finally {
    restoreFetch();
    restoreDb();
  }

  if (saved.length !== 2) {
    throw new Error(`expected 2 stored issues, got ${saved.length}`);
  }
  return saved;
}

function dashboardHtml() {
  const raw = fs.readFileSync(path.join(REPO, "public", "dashboard.html"), "utf8");
  return raw.replace(
    '<script src="https://cdnjs.cloudflare.com/ajax/libs/Chart.js/4.4.1/chart.umd.min.js"></script>',
    '<script src="/chart-stub.js"></script>'
  );
}

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

function startServer(issues) {
  const html = dashboardHtml();
  const script = fs.readFileSync(path.join(REPO, "public", "dashboard.js"));
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/") {
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.end(html);
      return;
    }
    if (req.method === "GET" && url.pathname === "/dashboard.js") {
      res.setHeader("content-type", "text/javascript; charset=utf-8");
      res.end(script);
      return;
    }
    if (req.method === "GET" && url.pathname === "/chart-stub.js") {
      res.setHeader("content-type", "text/javascript");
      res.end("function Chart(){this.destroy=function(){}}");
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/issues") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ issues }));
      return;
    }
    // Non-JSON body makes response.json() reject, which is the dashboard's
    // fallback in renderRepeatIssues: the raw action_item becomes the label.
    if (req.method === "POST" && url.pathname === "/api/summarize-issues") {
      res.statusCode = 500;
      res.setHeader("content-type", "text/plain");
      res.end("unavailable");
      return;
    }
    res.statusCode = 404;
    res.end("not found");
  });
  return server;
}

function waitForMatch(stream, regex, timeoutMs) {
  return new Promise((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => {
      stream.off("data", onData);
      reject(new Error(`timed out waiting for chrome (${regex}). output:\n${buf}`));
    }, timeoutMs);
    function onData(chunk) {
      buf += chunk.toString();
      const match = buf.match(regex);
      if (match) {
        clearTimeout(timer);
        stream.off("data", onData);
        resolve(match);
      }
    }
    stream.on("data", onData);
  });
}

async function renderDashboard(issues) {
  const server = startServer(issues);
  const port = await listen(server);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "xss-chrome-"));
  const chrome = spawn(
    "google-chrome",
    [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--disable-dev-shm-usage",
      `--user-data-dir=${profile}`,
      "--remote-debugging-port=0",
      `http://127.0.0.1:${port}/`,
    ],
    { stdio: ["ignore", "pipe", "pipe"] }
  );
  let browserError = "";
  chrome.stderr.on("data", (chunk) => {
    browserError += chunk.toString();
  });

  try {
    const match = await waitForMatch(chrome.stderr, /ws:\/\/127\.0\.0\.1:(\d+)\//, 15000);
    const debugPort = match[1];
    const page = await probeWhenReady(debugPort);
    return page;
  } catch (err) {
    throw new Error(`${err instanceof Error ? err.message : err}\nchrome:\n${browserError.slice(-2000)}`);
  } finally {
    chrome.kill("SIGKILL");
    await new Promise((resolve) => {
      if (chrome.exitCode !== null || chrome.signalCode !== null) resolve();
      else chrome.once("exit", resolve);
    });
    server.close();
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function probeWhenReady(debugPort) {
  const deadline = Date.now() + 20000;
  let lastError = "no attempt";
  while (Date.now() < deadline) {
    let target;
    try {
      target = await waitForPage(debugPort);
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      await new Promise((resolve) => setTimeout(resolve, 100));
      continue;
    }
    let socket;
    try {
      socket = new WebSocket(target.webSocketDebuggerUrl);
      await new Promise((resolve, reject) => {
        socket.addEventListener("open", resolve, { once: true });
        socket.addEventListener("error", reject, { once: true });
      });
      const ready = await evaluate(
        socket,
        "document.readyState + ' ' + location.href + ' rows=' + document.querySelectorAll('tbody tr').length"
      );
      if (typeof ready === "string" && ready.includes("127.0.0.1") && ready.includes("rows=")) {
        const rows = Number(ready.split("rows=")[1]);
        if (rows >= 2) {
          const page = await evaluate(socket, probeExpression());
          socket.close();
          return page;
        }
      }
      lastError = `not ready: ${ready}`;
      socket.close();
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      if (socket) socket.close();
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`dashboard probe did not become ready: ${lastError}`);
}

async function waitForPage(debugPort) {
  const deadline = Date.now() + 15000;
  let last = "";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
      const targets = await res.json();
      last = JSON.stringify(targets);
      const page = targets.find((target) => target.type === "page" && target.webSocketDebuggerUrl);
      if (page) return page;
    } catch (err) {
      last = err instanceof Error ? err.message : String(err);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`no chrome page target: ${last}`);
}

let rpcId = 0;
function evaluate(socket, expression) {
  const id = ++rpcId;
  return new Promise((resolve, reject) => {
    function onMessage(event) {
      const message = JSON.parse(event.data);
      if (message.id !== id) return;
      socket.removeEventListener("message", onMessage);
      if (message.error) {
        reject(new Error(JSON.stringify(message.error)));
        return;
      }
      const result = message.result.result;
      if (result.subtype === "error" || message.result.exceptionDetails) {
        reject(new Error(JSON.stringify(message.result.exceptionDetails || result)));
        return;
      }
      resolve(result.value);
    }
    socket.addEventListener("message", onMessage);
    socket.send(
      JSON.stringify({
        id,
        method: "Runtime.evaluate",
        params: { expression, awaitPromise: true, returnByValue: true },
      })
    );
  });
}

function probeExpression() {
  return `new Promise((resolve) => {
    const start = Date.now();
    const tick = () => {
      const rows = document.querySelectorAll('tbody tr');
      const card = document.getElementById('repeatIssuesCard');
      const cardText = card ? card.innerText : '';
      const cardReady = card && (card.querySelector('img') || cardText.indexOf("document.body.id+='i'") !== -1);
      if (rows.length >= 2 && cardReady) {
        let text = document.getElementById('tableContent').innerText + '\\n' + cardText;
        rows.forEach((row) => {
          row.click();
          text += '\\n' + document.getElementById('modalBody').innerText;
          text += '\\n' + document.getElementById('modalTitle').innerText;
        });
        // img onerror fires after the broken image request returns.
        setTimeout(() => {
          resolve({
            bodyId: document.body.id || '',
            imgs: document.querySelectorAll('img').length,
            text,
            timedOut: false,
          });
        }, 400);
        return;
      }
      if (Date.now() - start > 8000) {
        resolve({
          bodyId: document.body.id || '',
          imgs: document.querySelectorAll('img').length,
          text: document.body.innerText,
          timedOut: true,
          rows: rows.length,
          card: card ? card.innerHTML.slice(0, 500) : null,
        });
        return;
      }
      setTimeout(tick, 50);
    };
    tick();
  })`;
}

test("webhook-stored issue fields do not run in the operations dashboard", { timeout: 60000 }, async () => {
  const stored = await storeViaWebhook();
  const noAction = stored.find((issue) => issue.task_type === "none");
  const acted = stored.find((issue) => issue.task_type === "next_clean");
  assert.ok(noAction, "no-action pipeline path did not store an issue");
  assert.ok(acted, "acted pipeline path did not store an issue");
  assert.equal(noAction.guest_name, marker("g"));
  assert.equal(noAction.action_item, marker("i"));
  assert.equal(noAction.property, marker("p"));
  assert.equal(noAction.reservation_id, marker("r"));
  assert.equal(noAction.claude_reasoning, marker("w"));
  assert.equal(noAction.category, "MAINTENANCE");
  assert.equal(acted.category, marker("c"));

  const page = await renderDashboard(stored);
  assert.equal(page.timedOut, false, `dashboard did not finish rendering: ${JSON.stringify(page)}`);
  assert.equal(
    page.bodyId,
    "",
    `script handlers in stored issue fields rewrote the dashboard (body id ${JSON.stringify(page.bodyId)}, img elements ${page.imgs})`
  );
  assert.equal(
    page.imgs,
    0,
    "stored issue fields were parsed as HTML elements in the dashboard"
  );
  for (const [code, field] of Object.entries(FIELD)) {
    assert.ok(
      page.text.includes(`document.body.id+='${code}'`),
      `${field} should be visible as text, got: ${page.text.slice(0, 500)}`
    );
  }
});
