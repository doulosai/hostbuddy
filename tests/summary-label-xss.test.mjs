/**
 * Stored XSS in the operations dashboard.
 *
 * These tests encode the safe behavior: summary labels and the other
 * issue fields written with the same innerHTML pattern must show up as
 * text, and the summary route must refuse a model response that is not
 * a plain string array of bounded length.
 *
 * They fail while the dashboard assigns those strings with innerHTML and
 * while the summary route returns JSON.parse of the model text as-is.
 *
 * Bounds, taken from the dashboard sending at most 10 clusters and the
 * summary prompt asking for a 4–7 word label:
 *   - at most 10 groups
 *   - one string label per group
 *   - each label at most 80 characters
 *
 * Run from the repository root:
 *   npm install
 *   npm run test:summary-xss
 */

import assert from "node:assert/strict";
import { test, before, after } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import * as esbuild from "esbuild";
import { setAnthropicResponder } from "./anthropic-test-double.mjs";

const MAX_GROUPS = 10;
const MAX_LABEL_CHARS = 80;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const stubPath = path.join(root, "tests", "anthropic-test-double.mjs");

let summarize;
const openWindows = [];

after(() => {
  for (const window of openWindows) window.close();
});

before(async () => {
  process.env.ANTHROPIC_API_KEY = "placeholder-not-a-real-key";
  const outfile = path.join(os.tmpdir(), "hostbuddy-summarize-issues-under-test.mjs");
  await esbuild.build({
    absWorkingDir: root,
    entryPoints: ["api/summarize-issues.ts"],
    bundle: true,
    format: "esm",
    platform: "node",
    outfile,
    plugins: [
      {
        name: "alias-anthropic-sdk",
        setup(build) {
          build.onResolve({ filter: /^@anthropic-ai\/sdk$/ }, () => ({
            path: stubPath,
            external: true,
          }));
        },
      },
    ],
  });
  const loaded = await import(pathToFileURL(outfile).href + "?once=1");
  summarize = loaded.default;
  await esbuild.stop();
});

function modelReturns(text) {
  setAnthropicResponder(async (body) => {
    modelReturns.lastBody = body;
    return {
      id: "msg_test",
      type: "message",
      role: "assistant",
      model: body.model,
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
      content: [{ type: "text", text }],
    };
  });
}
modelReturns.lastBody = null;

function mockRes() {
  return {
    statusCode: 200,
    body: undefined,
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

async function postGroups(groups) {
  const res = mockRes();
  await summarize({ method: "POST", body: { groups } }, res);
  return res;
}

function dashboardShell() {
  return `<!DOCTYPE html><html><body>
    <span id="lastUpdated"></span>
    <div id="timeToggle"></div>
    <div id="statsGrid"></div>
    <canvas id="chartCategory"></canvas>
    <canvas id="chartProperty"></canvas>
    <div id="repeatIssuesCard"></div>
    <select id="filterProperty"><option value="all">All</option></select>
    <select id="filterCategory"><option value="all">All</option></select>
    <select id="filterType"><option value="all">All</option></select>
    <span id="issueCount"></span>
    <div id="tableContent"></div>
    <div id="modalOverlay"></div>
    <h2 id="modalTitle"></h2>
    <button id="modalClose"></button>
    <div id="modalBody"></div>
  </body></html>`;
}

function loadDashboard() {
  const dom = new JSDOM(dashboardShell(), {
    url: "https://dashboard.local/",
    runScripts: "dangerously",
  });
  const { window } = dom;
  window.Chart = function Chart() {
    this.destroy = function () {};
  };
  window.fetch = async function () {
    return { ok: true, json: async () => ({ issues: [], metrics: {} }) };
  };
  // The fixture is still "interactive", so the dashboard's DOMContentLoaded
  // listener would call loadData and replace the card under test.
  window.document.addEventListener(
    "DOMContentLoaded",
    function (event) {
      event.stopImmediatePropagation();
    },
    true
  );
  const script = window.document.createElement("script");
  script.textContent = fs.readFileSync(path.join(root, "public", "dashboard.js"), "utf8");
  window.document.body.appendChild(script);
  assert.equal(typeof window.renderRepeatIssues, "function");
  assert.equal(typeof window.render, "function");
  assert.equal(typeof window.openModal, "function");
  openWindows.push(window);
  return window;
}

function issue(overrides) {
  return Object.assign(
    {
      id: "11111111-1111-1111-1111-111111111111",
      timestamp: "2026-06-01T15:00:00.000Z",
      property: "Delta Dawn",
      property_id: "delta-dawn",
      guest_name: "Sam Guest",
      reservation_id: "HMBT00000001",
      category: "MAINTENANCE",
      action_item: "Hot tub heater broken completely",
      guest_requested_visit: false,
      task_type: "next_clean",
      sms_sent: false,
      task_created: false,
      asana_task_id: null,
      asana_task_url: null,
      claude_reasoning: "Guest reported a heater problem.",
      conversation_length: 2,
      notified_contact: null,
    },
    overrides
  );
}

function settle() {
  return new Promise((resolve) => setTimeout(resolve, 30));
}

function assertRenderedAsText(root, marker) {
  assert.equal(
    root.querySelector("img, svg, iframe, script, object, embed, a[href]"),
    null,
    "markup from issue data was parsed into a live element"
  );
  assert.equal(
    root.querySelector("[onerror], [onload], [onclick]"),
    null,
    "markup from issue data installed an event handler"
  );
  assert.match(root.textContent, new RegExp(marker));
}

test("repeat card renders model summary labels as text", async () => {
  const window = loadDashboard();
  const labelA = '</span><img id="xss-model-a" src=x onerror=fetch("/api/delete-issue?id=1")>';
  const labelB = '</span><img id="xss-model-b" src=x onerror=fetch("/api/delete-issue?id=2")>';
  assert.ok(labelA.length <= MAX_LABEL_CHARS);
  assert.ok(labelB.length <= MAX_LABEL_CHARS);

  const posted = [];
  window.fetch = async function (_url, opts) {
    posted.push(JSON.parse(opts.body));
    return {
      ok: true,
      json: async () => ({ labels: [labelA, labelB] }),
    };
  };

  window.renderRepeatIssues([
    issue({ action_item: "Hot tub heater broken completely" }),
    issue({
      id: "22222222-2222-2222-2222-222222222222",
      category: "SUPPLY",
      action_item: "Bath towels missing nightly",
    }),
  ]);
  await settle();

  assert.equal(posted.length, 1);
  assert.deepEqual(posted[0].groups, [
    ["Hot tub heater broken completely"],
    ["Bath towels missing nightly"],
  ]);
  const card = window.document.getElementById("repeatIssuesCard");
  assertRenderedAsText(card, "xss-model-a");
  assertRenderedAsText(card, "xss-model-b");
});

test("repeat card fallback renders the stored action item as text", async () => {
  const window = loadDashboard();
  // The fallback keeps the first 55 characters. The payload must survive that cut intact.
  const actionItem = 'heater </span><img id="xss-fb" src=x>';
  assert.ok(actionItem.length <= 55, "payload must fit the fallback slice");

  window.fetch = async function () {
    throw new Error("summary route unavailable");
  };

  window.renderRepeatIssues([
    issue({ category: "CLEANLINESS", action_item: actionItem }),
  ]);
  await settle();

  assertRenderedAsText(window.document.getElementById("repeatIssuesCard"), "xss-fb");
});

test("issue table renders action item, guest name, and category as text", () => {
  const window = loadDashboard();
  window.allIssues = [
    issue({
      action_item: '</span><img id="xss-table" src=x onerror=fetch("/api/delete-issue?id=1")>',
      guest_name: '<img id="xss-guest" src=x onerror=fetch("/api/delete-issue?id=1")>',
      category: '</span><img id="xss-cat" src=x>',
    }),
  ];
  window.render();
  const table = window.document.getElementById("tableContent");
  assertRenderedAsText(table, "xss-table");
  assertRenderedAsText(table, "xss-guest");
  assertRenderedAsText(table, "xss-cat");
});

test("issue modal renders reasoning, guest, property, reservation, and category as text", () => {
  const window = loadDashboard();
  window.allIssues = [
    issue({
      guest_name: '<img id="xss-modal-guest" src=x>',
      property: '</span><img id="xss-prop" src=x>',
      reservation_id: '</span><img id="xss-res" src=x>',
      category: '</span><img id="xss-modal-cat" src=x>',
      claude_reasoning: '<img id="xss-reason" src=x onerror=fetch("/api/delete-issue?id=1")>',
      sms_sent: false,
      asana_task_url: null,
    }),
  ];
  window.openModal(0);
  const body = window.document.getElementById("modalBody");
  assertRenderedAsText(body, "xss-modal-guest");
  assertRenderedAsText(body, "xss-prop");
  assertRenderedAsText(body, "xss-res");
  assertRenderedAsText(body, "xss-modal-cat");
  assertRenderedAsText(body, "xss-reason");
  assert.equal(window.document.getElementById("modalTitle").querySelector("img"), null);
});

test("a plain summary label is still shown in the repeat card", async () => {
  const window = loadDashboard();
  const label = "Hot tub not reaching temperature";
  window.fetch = async function () {
    return { ok: true, json: async () => ({ labels: [label] }) };
  };
  window.renderRepeatIssues([issue()]);
  await settle();
  const card = window.document.getElementById("repeatIssuesCard");
  assert.match(card.textContent, /Hot tub not reaching temperature/);
  assert.equal(card.querySelector("img"), null);
});

test("summary route returns one short string per group", async () => {
  modelReturns('["Hot tub not reaching temperature"]');
  const res = await postGroups([["Hot tub heater broken completely"]]);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.labels, ["Hot tub not reaching temperature"]);
});

test("summary route still accepts a fenced JSON array of short strings", async () => {
  modelReturns('```json\n["Insufficient towels for group size"]\n```');
  const res = await postGroups([["Bath towels missing nightly"]]);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.labels, ["Insufficient towels for group size"]);
});

test("summary route rejects a model response that is not a string array", async () => {
  modelReturns('{"0":"</span><img id=\\"xss-obj\\" src=x>"}');
  const res = await postGroups([["Hot tub heater broken completely"]]);
  assert.ok(res.statusCode >= 400 && res.statusCode < 500);
  assert.equal(Array.isArray(res.body && res.body.labels), false);
});

test("summary route rejects label entries that are not strings", async () => {
  modelReturns('[{"html":"</span><img id=\\"xss-entry\\" src=x>"}]');
  const res = await postGroups([["Hot tub heater broken completely"]]);
  assert.ok(res.statusCode >= 400 && res.statusCode < 500);
  assert.equal(Array.isArray(res.body && res.body.labels), false);
});

test("summary route rejects a label longer than 80 characters", async () => {
  const tooLong = "a".repeat(MAX_LABEL_CHARS + 1);
  modelReturns(JSON.stringify([tooLong]));
  const res = await postGroups([["Hot tub heater broken completely"]]);
  assert.ok(res.statusCode >= 400 && res.statusCode < 500);
  assert.equal(Array.isArray(res.body && res.body.labels), false);
});

test("summary route rejects more labels than groups", async () => {
  modelReturns('["Hot tub not reaching temperature","Second label"]');
  const res = await postGroups([["Hot tub heater broken completely"]]);
  assert.ok(res.statusCode >= 400 && res.statusCode < 500);
  assert.equal(Array.isArray(res.body && res.body.labels), false);
});

test("summary route rejects more than 10 groups", async () => {
  const groups = Array.from({ length: MAX_GROUPS + 1 }, () => ["Bath towels missing nightly"]);
  modelReturns(JSON.stringify(groups.map(() => "Insufficient towels")));
  const res = await postGroups(groups);
  assert.ok(res.statusCode >= 400 && res.statusCode < 500);
  assert.equal(Array.isArray(res.body && res.body.labels), false);
});

test("summary labels that the route returns are not parsed as HTML", async () => {
  const actionItem = "Hot tub heater broken completely";
  const label = '</span><img id="xss-fwd" src=x onerror=fetch("/api/delete-issue?id=1")>';
  assert.ok(label.length <= MAX_LABEL_CHARS);
  modelReturns("```json\n" + JSON.stringify([label]) + "\n```");

  const res = await postGroups([[actionItem]]);
  const prompt = modelReturns.lastBody.messages[0].content;
  assert.equal(typeof prompt, "string");
  assert.match(prompt, /Hot tub heater broken completely/);

  if (res.statusCode === 200) {
    assert.ok(Array.isArray(res.body.labels));
    assert.equal(res.body.labels.length, 1);
    assert.equal(typeof res.body.labels[0], "string");
    assert.ok(res.body.labels[0].length <= MAX_LABEL_CHARS);

    const window = loadDashboard();
    window.fetch = async function () {
      return { ok: true, json: async () => res.body };
    };
    window.renderRepeatIssues([issue({ action_item: actionItem })]);
    await settle();
    assertRenderedAsText(window.document.getElementById("repeatIssuesCard"), "xss-fwd");
  } else {
    assert.ok(res.statusCode >= 400 && res.statusCode < 500);
    assert.equal(Array.isArray(res.body && res.body.labels), false);
  }
});
