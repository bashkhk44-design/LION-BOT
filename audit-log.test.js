"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { appendAuditEvent } = require("./audit-log");

test("audit events append in order with only approved non-sensitive fields", () => {
  const db = { audit: [] };
  const first = appendAuditEvent(db, {
    entityType: "deposit", requestId: "DEP-1001", action: "completed",
    actorId: 9001, occurredAt: "2026-12-17T00:00:00.000Z",
    telegramId: "12345", proof: "private-proof", amount: 250, address: "private-address"
  });
  const second = appendAuditEvent(db, {
    entityType: "withdrawal", requestId: "WDR-2001", action: "rejected",
    actorId: "9001", occurredAt: "2026-12-17T00:01:00.000Z"
  });

  assert.equal(first.id, "AUD-000001");
  assert.equal(second.id, "AUD-000002");
  assert.deepEqual(Object.keys(first), ["id", "entityType", "requestId", "action", "actorId", "occurredAt"]);
  assert.equal(first.proof, undefined);
  assert.equal(first.address, undefined);
  assert.equal(first.telegramId, undefined);
  assert.equal(first.amount, undefined);
  assert.equal(db.audit.length, 2);
  assert.equal(db.audit[0].action, "completed");
  assert.equal(Object.isFrozen(first), true);
});

test("audit rejects invalid events without appending", () => {
  const db = { audit: [] };
  assert.throws(() => appendAuditEvent(db, {
    entityType: "deposit", requestId: "DEP-1", action: "approved", actorId: "not-numeric"
  }), /invalid_audit_actor/);
  assert.throws(() => appendAuditEvent(db, {
    entityType: "player", requestId: "P-1", action: "approved", actorId: "9001"
  }), /invalid_audit_entity/);
  assert.equal(db.audit.length, 0);
});
