"use strict";

const ENTITY_TYPES = new Set(["deposit", "withdrawal", "cashier_registration", "site_link"]);
const ACTIONS = new Set(["completed", "rejected", "approved"]);

function appendAuditEvent(database, input) {
  if (!database || typeof database !== "object") throw new TypeError("database_required");
  const { entityType, requestId, action, actorId, occurredAt = new Date().toISOString() } = input || {};
  if (!ENTITY_TYPES.has(entityType)) throw new TypeError("invalid_audit_entity");
  if (!ACTIONS.has(action)) throw new TypeError("invalid_audit_action");
  if (typeof requestId !== "string" || !requestId.trim()) throw new TypeError("invalid_audit_request_id");
  if (actorId == null || !/^\d+$/.test(String(actorId))) throw new TypeError("invalid_audit_actor");
  if (typeof occurredAt !== "string" || !Number.isFinite(Date.parse(occurredAt))) throw new TypeError("invalid_audit_timestamp");

  if (!Array.isArray(database.audit)) database.audit = [];
  const event = Object.freeze({
    id: "AUD-" + String(database.audit.length + 1).padStart(6, "0"),
    entityType,
    requestId,
    action,
    actorId: String(actorId),
    occurredAt
  });
  database.audit.push(event);
  return event;
}

module.exports = { appendAuditEvent };
