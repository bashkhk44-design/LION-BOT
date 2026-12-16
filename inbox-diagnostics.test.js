"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { summarizeInboxRecord } = require("./inbox-diagnostics");

test("inbox summary exposes only safe metadata and never payload content", () => {
  const summary = summarizeInboxRecord({
    updateId: 151661740,
    status: "processing",
    receivedAt: "2026-12-16T00:00:00.000Z",
    startedAt: "2026-12-16T00:00:02.000Z",
    update: {
      update_id: 151661740,
      message: {
        text: "PRIVATE MESSAGE AND PASSWORD",
        from: { id: 123456, first_name: "Private Name" }
      }
    },
    lastError: "SyntheticFailure"
  });
  assert.deepEqual(summary, {
    updateId: 151661740, status: "processing",
    receivedAt: "2026-12-16T00:00:00.000Z",
    startedAt: "2026-12-16T00:00:02.000Z", completedAt: null,
    hasPayload: true, updateTypes: ["message"], lastError: "SyntheticFailure"
  });
  assert.equal(JSON.stringify(summary).includes("PRIVATE MESSAGE"), false);
  assert.equal(JSON.stringify(summary).includes("123456"), false);
  assert.equal(JSON.stringify(summary).includes("Private Name"), false);
});

test("inbox summary rejects malformed metadata and unknown update keys", () => {
  const summary = summarizeInboxRecord({
    updateId: "not-an-id", status: "unexpected", receivedAt: "not-a-date",
    startedAt: 123, update: { update_id: 7, custom_secret_field: "must-not-leak" },
    lastError: "PRIVATE ERROR TEXT with spaces"
  });
  assert.deepEqual(summary, {
    updateId: null, status: "unknown", receivedAt: null, startedAt: null,
    completedAt: null, hasPayload: true, updateTypes: [], lastError: "redacted"
  });
  assert.equal(JSON.stringify(summary).includes("must-not-leak"), false);
  assert.equal(JSON.stringify(summary).includes("PRIVATE ERROR TEXT"), false);
});

test("missing inbox payload is reported without fabricating timestamps", () => {
  assert.deepEqual(summarizeInboxRecord({ updateId: 99, status: "failed" }), {
    updateId: 99, status: "failed", receivedAt: null, startedAt: null,
    completedAt: null, hasPayload: false, updateTypes: [], lastError: null
  });
});
