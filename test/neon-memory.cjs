"use strict";

/**
 * Stand-in for @neondatabase/serverless@0.10.4 neon() tagged-template queries.
 * Parameter binding matches index.mjs resolve(): static SQL fragments are
 * concatenated and each interpolated value becomes $1, $2, ... in order.
 * The statements implemented here are the ones lib/db.ts sends. Rows are not
 * deduped, matching the INSERT in savePendingCheckInOut.
 */

const tables = {
  pending: [],
  issues: [],
};

let clockMs = null;

function nowMs() {
  return clockMs == null ? Date.now() : clockMs;
}

function setClockMs(value) {
  clockMs = value;
}

function reset() {
  tables.pending.length = 0;
  tables.issues.length = 0;
  clockMs = null;
}

function normalize(query) {
  return query.replace(/\s+/g, " ").trim();
}

function copyRows(rows) {
  return rows.map((row) => ({ ...row }));
}

function execute(query, params) {
  const sql = normalize(query);

  if (/^CREATE TABLE\b/i.test(sql) || /^ALTER TABLE\b/i.test(sql)) {
    return [];
  }

  if (/^INSERT INTO pending_checkinout\b/i.test(sql)) {
    if (params.length !== 11) {
      throw new Error(`pending insert expected 11 params, got ${params.length}`);
    }
    tables.pending.push({
      id: params[0],
      created_at: params[1],
      process_after: params[2],
      status: params[3],
      type: params[4],
      reservation_id: params[5],
      property_id: params[6],
      property_alias: params[7],
      guest_name: params[8],
      guest_first_name: params[9],
      action_item: params[10],
      requested_time: null,
      fee: 0,
    });
    return [];
  }

  if (/^INSERT INTO issues\b/i.test(sql)) {
    if (params.length !== 17) {
      throw new Error(`issue insert expected 17 params, got ${params.length}`);
    }
    tables.issues.push({
      id: params[0],
      timestamp: params[1],
      property: params[2],
      property_id: params[3],
      guest_name: params[4],
      reservation_id: params[5],
      category: params[6],
      action_item: params[7],
      guest_requested_visit: params[8],
      task_type: params[9],
      sms_sent: params[10],
      task_created: params[11],
      asana_task_id: params[12],
      asana_task_url: params[13],
      claude_reasoning: params[14],
      conversation_length: params[15],
      notified_contact: params[16],
    });
    return [];
  }

  if (/^SELECT \* FROM pending_checkinout WHERE status = 'pending' AND process_after <= NOW\(\)/i.test(sql)) {
    return copyRows(
      tables.pending
        .filter((row) => row.status === "pending" && Date.parse(row.process_after) <= nowMs())
        .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))
    );
  }

  if (/^SELECT \* FROM pending_checkinout WHERE status = 'awaiting_cleaner'/i.test(sql)) {
    const propertyId = params[0];
    return copyRows(
      tables.pending
        .filter(
          (row) =>
            row.status === "awaiting_cleaner" &&
            row.property_id === propertyId &&
            row.type === "early_checkin"
        )
        .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
        .slice(0, 1)
    );
  }

  if (/^SELECT \* FROM issues ORDER BY timestamp DESC/i.test(sql)) {
    return copyRows(
      tables.issues.slice().sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)))
    );
  }

  if (/^DELETE FROM issues WHERE id = \$1$/i.test(sql)) {
    const id = params[0];
    for (let i = tables.issues.length - 1; i >= 0; i--) {
      if (tables.issues[i].id === id) tables.issues.splice(i, 1);
    }
    return [];
  }

  if (/^UPDATE pending_checkinout SET status = \$1 WHERE id = \$2$/i.test(sql)) {
    const row = tables.pending.find((item) => item.id === params[1]);
    if (row) row.status = params[0];
    return [];
  }

  if (/^UPDATE pending_checkinout SET requested_time = \$1, fee = \$2 WHERE id = \$3$/i.test(sql)) {
    const row = tables.pending.find((item) => item.id === params[2]);
    if (row) {
      row.requested_time = params[0];
      row.fee = params[1];
    }
    return [];
  }

  throw new Error(`No stand-in for SQL: ${sql}`);
}

function neon(connectionString) {
  if (!connectionString) {
    throw new Error("No database connection string was provided to neon()");
  }

  function sql(strings, ...values) {
    let query;
    let params;
    if (typeof strings === "string") {
      query = strings;
      params = values[0] ?? [];
    } else {
      query = "";
      for (let i = 0; i < strings.length; i++) {
        query += strings[i];
        if (i < values.length) query += "$" + (i + 1);
      }
      params = values;
    }
    return Promise.resolve(execute(query, params));
  }

  return sql;
}

module.exports = {
  neon,
  __reset: reset,
  __setClockMs: setClockMs,
  __pending: () => tables.pending.map((row) => ({ ...row })),
  __issues: () => tables.issues.map((row) => ({ ...row })),
};
