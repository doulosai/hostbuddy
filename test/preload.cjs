"use strict";

/**
 * Installed with node --require before the suite loads application modules.
 * Replaces the Neon driver and the Anthropic SDK so the real intake,
 * scheduler, Hospitable client, and SMS client run against local stand-ins.
 */

const Module = require("module");
const neonMemory = require("./neon-memory.cjs");
const anthropicScripted = require("./anthropic-scripted.cjs");

process.env.DATABASE_URL = "postgres://test:test@127.0.0.1/hostbuddy_test";
process.env.ANTHROPIC_API_KEY = "test-anthropic-key";
process.env.HOSPITABLE_API_KEY = "test-hospitable-key";
process.env.QUO_API_KEY = "test-quo-key";
process.env.QUO_FROM_NUMBER = "+15555550100";
process.env.CRON_SECRET = "test-cron-secret";
process.env.RYAN_PHONE = "+15555550101";
process.env.AMANDA_PHONE = "+15555550102";
process.env.ASANA_API_KEY = "test-asana-key";
process.env.ASANA_PROJECT_DELTA_DAWN = "1200748932634513";
process.env.ASANA_PROJECT_LEGOBII = "1204026608001469";
process.env.ASANA_USER_RYAN = "1202811494442466";
process.env.ASANA_USER_AMANDA = "1204089449363429";

const originalRequire = Module.prototype.require;
Module.prototype.require = function (id) {
  if (id === "@neondatabase/serverless") return neonMemory;
  if (id === "@anthropic-ai/sdk") return anthropicScripted;
  return originalRequire.apply(this, arguments);
};
