"use strict";

const UPDATE_TYPES = new Set([
  "message", "edited_message", "channel_post", "edited_channel_post",
  "business_connection", "business_message", "edited_business_message",
  "deleted_business_messages", "message_reaction", "message_reaction_count",
  "inline_query", "chosen_inline_result", "callback_query", "shipping_query",
  "pre_checkout_query", "poll", "poll_answer", "my_chat_member",
  "chat_member", "chat_join_request"
]);

function safeTimestamp(value) {
  return typeof value === "string" &&
    /^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?Z$/.test(value)
    ? value
    : null;
}

function safeErrorCode(value) {
  if (typeof value !== "string") return null;
  return /^[A-Za-z0-9_.:-]{1,80}$/.test(value) ? value : "redacted";
}

function summarizeInboxRecord(item) {
  if (!item || typeof item !== "object") return null;
  const update = item.update && typeof item.update === "object" ? item.update : null;
  const updateTypes = update
    ? Object.keys(update).filter(key => UPDATE_TYPES.has(key)).sort()
    : [];

  return {
    updateId: Number.isSafeInteger(item.updateId) ? item.updateId : null,
    status: ["received", "processing", "failed", "completed"].includes(item.status)
      ? item.status
      : "unknown",
    receivedAt: safeTimestamp(item.receivedAt),
    startedAt: safeTimestamp(item.startedAt),
    completedAt: safeTimestamp(item.completedAt),
    hasPayload: Boolean(update),
    updateTypes,
    lastError: safeErrorCode(item.lastError)
  };
}

module.exports = { summarizeInboxRecord };
