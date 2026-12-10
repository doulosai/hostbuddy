/**
 * Caller-supplied issue timestamps must not hide later guest issues.
 *
 * These tests fail while the vulnerability is present. They pass once an
 * accepted action item is stored at the server clock (or a future
 * created_at_utc is refused before any row, text, or task is created) and
 * the operations dashboard still shows a later current issue.
 *
 * Run from the repository root:
 *   node --test --test-concurrency=1 tests/caller-supplied-timestamp-hiding.test.cjs
 *
 * Requires PostgreSQL reachable with peer auth as:
 *   psql -d hostbuddy_ts
 *
 * Not covered: early check-in and late checkout requests. That path stores
 * the server clock in pending_checkinout and does not write the issues feed.
 * Reservation-change items are not covered either: they return before any
 * issue row is saved.
 */

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const REPO = path.resolve(__dirname, "..");
const BUILD = path.join(REPO, ".test-build");
const DB_NAME = "hostbuddy_ts";
const FUTURE = "2099-06-01T00:00:00.000Z";
const REAL_MARK = "REAL-CURRENT-ISSUE";
const VISIT_MARK = "VISIT-REQUESTED";
const PAGE_RANGES = ["all", "3mo", "6mo", "ytd"];

delete process.env.HOSTBUDDY_WEBHOOK_SECRET;
delete process.env.DASHBOARD_STAFF_TOKEN;
process.env.DATABASE_URL = "postgres://localhost/" + DB_NAME;
process.env.RYAN_PHONE = "+15555550100";
process.env.ASANA_PROJECT_DELTA_DAWN = "project-placeholder";
process.env.ASANA_USER_RYAN = "user-placeholder";

const smsCalls = [];
const taskCalls = [];

function compileApp() {
  fs.rmSync(BUILD, { recursive: true, force: true });
  const tsconfig = {
    compilerOptions: {
      target: "ES2022",
      module: "commonjs",
      lib: ["ES2022", "DOM"],
      strict: false,
      esModuleInterop: true,
      skipLibCheck: true,
      outDir: BUILD,
      rootDir: REPO,
    },
    files: [
      "api/hostbuddy-webhook.ts",
      "api/issues.ts",
      "lib/pipeline.ts",
      "lib/db.ts",
    ].map((file) => path.join(REPO, file)),
  };
  const configPath = "/tmp/hostbuddy-test-tsconfig.json";
  fs.writeFileSync(configPath, JSON.stringify(tsconfig));
  const result = spawnSync(
    "npx",
    ["tsc", "-p", configPath],
    { cwd: REPO, encoding: "utf8" }
  );
  if (result.status !== 0) {
    throw new Error(result.stdout + "\n" + result.stderr);
  }
}

function literal(value) {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("non-finite SQL parameter");
    return String(value);
  }
  if (typeof value === "string") return "'" + value.replace(/'/g, "''") + "'";
  throw new Error("unsupported SQL parameter type " + typeof value);
}

// Same placeholder numbering as @neondatabase/serverless 0.10.4
// (index.mjs, neon() template function): each interpolated value becomes $1, $2, ...
function parameterize(strings, values) {
  if (typeof strings === "string") {
    return { text: strings, params: values[0] ?? [] };
  }
  let text = "";
  for (let i = 0; i < strings.length; i++) {
    text += strings[i];
    if (i < values.length) text += "$" + (i + 1);
  }
  return { text, params: values };
}

function bind(text, params) {
  return text.replace(/\$(\d+)/g, (match, number) => {
    const index = Number(number) - 1;
    if (index < 0 || index >= params.length) return match;
    return literal(params[index]);
  });
}

function psql(sql) {
  const result = spawnSync(
    "psql",
    ["-d", DB_NAME, "-v", "ON_ERROR_STOP=1", "-q", "-X"],
    { input: sql, encoding: "utf8" }
  );
  if (result.status !== 0) {
    throw new Error((result.stderr || result.stdout || "psql failed").trim());
  }
  return result.stdout;
}

const BOOLEAN_COLUMNS = new Set([
  "guest_requested_visit",
  "sms_sent",
  "task_created",
]);
const TIME_COLUMNS = new Set(["timestamp", "created_at", "process_after"]);

function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  let fieldQuoted = false;
  const pushField = () => {
    row.push({ value: field, quoted: fieldQuoted });
    field = "";
    fieldQuoted = false;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        field += c;
      }
      continue;
    }
    if (c === '"') {
      quoted = true;
      fieldQuoted = true;
    } else if (c === ",") {
      pushField();
    } else if (c === "\n") {
      pushField();
      rows.push(row);
      row = [];
    } else if (c !== "\r") {
      field += c;
    }
  }
  if (field.length > 0 || fieldQuoted || row.length > 0) {
    pushField();
    rows.push(row);
  }
  if (rows.length === 0) return [];
  const header = rows[0].map((cell) => cell.value);
  return rows.slice(1).filter((cells) => cells.some((cell) => cell.value !== "" || cell.quoted)).map((cells) => {
    const record = {};
    header.forEach((column, index) => {
      const cell = cells[index] || { value: "", quoted: false };
      if (!cell.quoted && cell.value === "") {
        record[column] = null;
        return;
      }
      if (BOOLEAN_COLUMNS.has(column)) {
        record[column] = cell.value === "t";
        return;
      }
      if (TIME_COLUMNS.has(column)) {
        const parsed = new Date(cell.value);
        record[column] = Number.isNaN(parsed.getTime()) ? cell.value : parsed;
        return;
      }
      if (column === "conversation_length" && /^-?\d+$/.test(cell.value)) {
        record[column] = Number(cell.value);
        return;
      }
      record[column] = cell.value;
    });
    return record;
  });
}

function query(text, params) {
  const sqlText = bind(text, params);
  const kind = sqlText.trim().slice(0, 6).toUpperCase();
  if (kind === "SELECT") {
    const csv = psql(
      "COPY (" + sqlText + ") TO STDOUT WITH (FORMAT csv, HEADER true, FORCE_QUOTE *)"
    );
    return parseCsv(csv);
  }
  psql(sqlText);
  return [];
}

function installMocks() {
  function mockCompiled(relativePath, exports) {
    const filename = path.join(BUILD, relativePath);
    require.cache[filename] = {
      id: filename,
      filename,
      loaded: true,
      exports,
    };
  }

  mockCompiled("lib/claude.js", {
    async getRoutingDecision(actionItem) {
      if (String(actionItem.item).includes(VISIT_MARK)) {
        return {
          guest_requesting_visit: true,
          issue_needs_attention: true,
          corrected_category: "MAINTENANCE",
          send_sms: true,
          sms_to_key: "ryan",
          sms_message: "*AI Msg* visit requested",
          send_call: false,
          call_to_key: null,
          create_task: true,
          task_title: "Smoke detector",
          task_description: "Detector is chirping",
          task_priority: "high",
          task_assignee_key: "ryan",
          task_type: "urgent",
          reasoning: "Guest asked for a visit",
        };
      }
      return {
        guest_requesting_visit: false,
        issue_needs_attention: false,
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
        task_type: "next_clean",
        reasoning: "No action needed",
      };
    },
  });

  mockCompiled("lib/hospitable.js", {
    async getReservationMessages() {
      return [];
    },
    async getCheckoutDate() {
      return null;
    },
    async getReservationDetails() {
      return null;
    },
    getPaymentRequestUrl() {
      return "https://example.invalid/pay";
    },
  });

  mockCompiled("lib/quo.js", {
    async sendSMS(to, message) {
      smsCalls.push({ to, message });
      return { success: true, messageId: "sms-test" };
    },
    async sendUrgentCallSMS(to, context) {
      smsCalls.push({ to, context, call: true });
      return { success: true, messageId: "call-test" };
    },
  });

  mockCompiled("lib/asana.js", {
    async createTask(options) {
      taskCalls.push(options);
      return {
        success: true,
        taskId: "task-test",
        taskUrl: "https://app.asana.com/0/project-placeholder/task-test",
      };
    },
  });

  const neonPath = require.resolve("@neondatabase/serverless");
  require.cache[neonPath] = {
    id: neonPath,
    filename: neonPath,
    loaded: true,
    exports: {
      neon() {
        return function sql(strings, ...values) {
          const { text, params } = parameterize(strings, values);
          return Promise.resolve(query(text, params));
        };
      },
    },
  };
}

function response() {
  return {
    statusCode: 200,
    body: null,
    headers: {},
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    setHeader(name, value) {
      this.headers[name] = value;
      return this;
    },
  };
}

function webhookRequest(payload) {
  const raw = Buffer.from(JSON.stringify(payload));
  return {
    method: "POST",
    headers: {},
    query: {},
    body: payload,
    async *[Symbol.asyncIterator]() {
      yield raw;
    },
  };
}

function actionItem(overrides) {
  return {
    id: "action-item",
    status: "incomplete",
    category: "MAINTENANCE",
    item: "Furnace filter is clogged and airflow is weak.",
    guest_name: "Jordan Lee",
    reservation_id: "res-current",
    conversation_id: "conv-current",
    property_name: "Delta Dawn Retreat",
    property_alias: "Delta Dawn",
    created_at_utc: new Date().toISOString(),
    ...overrides,
  };
}

function webhookPayload(items) {
  return {
    hook_id: "hook-test",
    hook_timestamp: new Date().toISOString(),
    hook_type: "action_items",
    user_id: "user-test",
    action_items: items,
  };
}

compileApp();
installMocks();

const db = require(path.join(BUILD, "lib/db.js"));
const webhook = require(path.join(BUILD, "api/hostbuddy-webhook.js"));
const issuesApi = require(path.join(BUILD, "api/issues.js"));

function resetIssues() {
  psql("DROP TABLE IF EXISTS issues");
  smsCalls.length = 0;
  taskCalls.length = 0;
}

async function postItems(items) {
  const res = response();
  await webhook.default(webhookRequest(webhookPayload(items)), res);
  return res;
}

async function everyIssue() {
  const issues = [];
  let cursor = null;
  do {
    const page = await db.getIssuesPage(50, cursor);
    issues.push(...page.issues);
    cursor = page.nextCursor;
  } while (cursor);
  return issues;
}

function chunk(items, size) {
  const groups = [];
  for (let i = 0; i < items.length; i += size) groups.push(items.slice(i, i + size));
  return groups;
}

async function loadDashboard() {
  const source = fs.readFileSync(path.join(REPO, "public/dashboard.js"), "utf8");
  const issueRequests = [];
  const elements = {};
  function element() {
    return {
      textContent: "",
      innerHTML: "",
      value: "all",
      classList: { add() {}, remove() {}, contains() { return false; } },
      addEventListener() {},
      querySelectorAll() { return []; },
      setAttribute() {},
      getAttribute() { return null; },
    };
  }
  const sandbox = {
    console,
    URL,
    setTimeout,
    clearTimeout,
    setInterval() { return 0; },
    clearInterval() {},
    alert() {},
    document: {
      addEventListener() {},
      getElementById(id) {
        if (!elements[id]) elements[id] = element();
        return elements[id];
      },
      querySelectorAll() { return []; },
    },
    Chart: function Chart() {
      return { destroy() {} };
    },
    fetch: async (url) => {
      const parsed = new URL(url, "http://dashboard.local");
      if (parsed.pathname === "/api/summarize-issues") {
        return { ok: true, json: async () => ({ labels: [] }) };
      }
      if (parsed.pathname !== "/api/issues") {
        throw new Error("unexpected dashboard fetch " + url);
      }
      const query = {};
      for (const [key, value] of parsed.searchParams) query[key] = value;
      issueRequests.push(query);
      const res = response();
      await issuesApi.default({ method: "GET", query, headers: {} }, res);
      if (res.statusCode !== 200) {
        throw new Error("issues feed returned " + res.statusCode);
      }
      return { ok: true, json: async () => res.body };
    },
  };
  vm.runInNewContext(source, sandbox, { filename: "public/dashboard.js" });
  sandbox.loadData();
  for (let turn = 0; turn < 30; turn++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  return {
    requests: issueRequests,
    visible(range) {
      sandbox.activeRange = range;
      return sandbox.getFiltered();
    },
  };
}

test("fifty future-dated intake rows hide a later guest issue from the operations dashboard", async () => {
  resetIssues();
  const fillers = Array.from({ length: 50 }, (_, index) => actionItem({
    id: "future-" + index,
    item: "Furnace filter " + index + " is clogged and airflow is weak.",
    created_at_utc: FUTURE,
  }));
  for (const group of chunk(fillers, 20)) {
    await postItems(group);
  }
  const current = await postItems([
    actionItem({
      id: "current-issue",
      item: REAL_MARK + " The hallway water heater is leaking onto the floor.",
      created_at_utc: new Date().toISOString(),
    }),
  ]);
  assert.ok(
    current.statusCode < 400,
    "current guest issue was refused: " + JSON.stringify(current.body)
  );

  const stored = await everyIssue();
  const real = stored.find((issue) => String(issue.action_item).includes(REAL_MARK));
  assert.ok(real, "current guest issue was not saved");

  const dashboard = await loadDashboard();
  assert.ok(dashboard.requests.length >= 1, "dashboard did not request the issues feed");
  for (const range of PAGE_RANGES) {
    const visible = dashboard.visible(range);
    assert.ok(
      visible.some((issue) => String(issue.action_item).includes(REAL_MARK)),
      "range " + range + " hides the current issue behind " + visible.length +
        " row(s); first timestamp " + (visible[0] && visible[0].timestamp)
    );
  }
});

test("an actionable future timestamp does not sort ahead of an issue recorded later", async () => {
  resetIssues();
  const beforeSms = smsCalls.length;
  const beforeTasks = taskCalls.length;
  const planted = await postItems([
    actionItem({
      id: "future-visit",
      item: VISIT_MARK + " The bedroom smoke detector is chirping.",
      created_at_utc: FUTURE,
    }),
  ]);
  if (planted.statusCode >= 400) {
    assert.equal(smsCalls.length, beforeSms, "SMS was sent before the future item was refused");
    assert.equal(taskCalls.length, beforeTasks, "Asana task was created before the future item was refused");
    const stored = await everyIssue();
    assert.equal(
      stored.some((issue) => String(issue.action_item).includes(VISIT_MARK)),
      false,
      "refused future item was still saved"
    );
  }

  const current = await postItems([
    actionItem({
      id: "after-visit",
      item: REAL_MARK + " The kitchen outlet sparked during checkout.",
      created_at_utc: new Date().toISOString(),
    }),
  ]);
  assert.ok(current.statusCode < 400, "later issue was refused: " + JSON.stringify(current.body));

  const page = await db.getIssuesPage(50, null);
  const later = page.issues.find((issue) => String(issue.action_item).includes(REAL_MARK));
  const future = page.issues.find((issue) => String(issue.action_item).includes(VISIT_MARK));
  assert.ok(later, "later issue is missing from the first page of the feed");
  if (future) {
    assert.ok(
      Date.parse(later.timestamp) + 2000 >= Date.parse(future.timestamp),
      "caller timestamp " + future.timestamp + " sorts ahead of later issue " + later.timestamp
    );
  }
});
